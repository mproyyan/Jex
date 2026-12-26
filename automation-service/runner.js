import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  buildConsoleFetchScript,
  buildPasteProbeScript,
  detectCloudflareResponse,
  extractHtmlTitle,
  isValidUpworkJobUrl,
  parseClipboardPayload
} from './validators.js';

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeReqId() {
  return crypto.randomBytes(8).toString('hex');
}

export function createAutomationRunner({
  x11,
  stateFile = '',
  jobTimeoutMs = 25_000,
  clipboardPollMs = 300,
  probeTimeoutMs = 2_000,
  keyDelayMs = 250,
  openDevToolsDelayMs = 900,
  sleep = defaultSleep
}) {
  let state = 'idle'; // idle | running | awaiting_paste_confirmation | cloudflare_challenge | error
  let pastingConfirmed = false;
  let activeJob = null;
  let pausedJob = null;
  let lastError = '';
  let lastUpdatedAt = new Date().toISOString();
  const queue = [];
  const logs = [];
  let processing = false;

  function logStage(stage, details = {}) {
    const entry = {
      at: new Date().toISOString(),
      stage,
      ...details
    };
    logs.push(entry);
    if (logs.length > 50) logs.shift();
    lastUpdatedAt = entry.at;
    console.info(`[Automation][${stage}]`, JSON.stringify(details));
  }

  function persistState() {
    if (!stateFile) return;
    try {
      const snapshot = {
        state,
        pastingConfirmed,
        pausedJob: pausedJob
          ? { jobId: pausedJob.jobId, url: pausedJob.url, title: pausedJob.title, createdAt: pausedJob.createdAt }
          : null,
        queue: queue.map((j) => ({
          jobId: j.jobId,
          url: j.url,
          title: j.title,
          createdAt: j.createdAt
        })),
        lastError,
        lastUpdatedAt
      };
      fs.writeFileSync(stateFile, JSON.stringify(snapshot, null, 2), 'utf8');
    } catch {
      // Best-effort persistence
    }
  }

  function loadPersistedState() {
    if (!stateFile || !fs.existsSync(stateFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (raw && typeof raw === 'object') {
        pastingConfirmed = Boolean(raw.pastingConfirmed);
        if (raw.pausedJob && isValidUpworkJobUrl(raw.pausedJob.url)) {
          pausedJob = {
            ...raw.pausedJob,
            resolvers: []
          };
          state = raw.state === 'cloudflare_challenge' ? 'cloudflare_challenge' : 'awaiting_paste_confirmation';
          lastError = String(raw.lastError || '');
        }
        if (Array.isArray(raw.queue)) {
          for (const item of raw.queue) {
            if (item && isValidUpworkJobUrl(item.url)) {
              queue.push({ ...item, resolvers: [] });
            }
          }
        }
      }
    } catch {
      // Ignore corrupt persisted state
    }
  }

  loadPersistedState();

  function resolveJob(job, result) {
    if (Array.isArray(job.resolvers)) {
      for (const resolve of job.resolvers) {
        try {
          resolve(result);
        } catch {
          // Ignore
        }
      }
      job.resolvers = [];
    }
  }

  async function waitForClipboardMatch(matcher, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const raw = await x11.readClipboard();
      const matched = matcher(raw);
      if (matched !== null && matched !== undefined && matched !== false) {
        return matched;
      }
      await sleep(clipboardPollMs);
    }
    return null;
  }

  async function runPasteProbe() {
    const probeToken = `UPWORK_RADAR_PASTE_OK_${makeReqId()}`;
    const probeScript = buildPasteProbeScript(probeToken);

    await x11.writeClipboard(probeScript);
    await sleep(keyDelayMs);
    await x11.sendKey('ctrl+v');
    await sleep(keyDelayMs);
    await x11.sendKey('Return');

    const ok = await waitForClipboardMatch(
      (raw) => (String(raw || '').trim() === probeToken ? true : null),
      probeTimeoutMs
    );
    return Boolean(ok);
  }

  async function ensureConsoleReadyForPaste(job) {
    let win = await x11.focusChromiumWindow({ preferDevTools: true });
    logStage('window_focused', { jobId: job.jobId, windowId: win.windowId, title: win.title, isDevToolsWindow: win.isDevToolsWindow });

    // If pasting was never confirmed yet, open DevTools once (unless already focused on DevTools)
    // and probe pasting once. Never auto-type "allow pasting".
    if (!pastingConfirmed) {
      if (!win.isDevToolsWindow) {
        await x11.sendKey('ctrl+shift+j');
        logStage('devtools_toggle', { jobId: job.jobId, combo: 'ctrl+shift+j', reason: 'initial_open' });
        await sleep(openDevToolsDelayMs);
        win = await x11.focusChromiumWindow({ preferDevTools: true });
      }
      const probeOk = await runPasteProbe();
      if (!probeOk) {
        logStage('paste_protection_detected', { jobId: job.jobId });
        return {
          ready: false,
          status: 'awaiting_paste_confirmation',
          message: "DevTools Console memerlukan konfirmasi manual. Ketik 'allow pasting' lalu tekan Enter di Console Chromium, kemudian klik Lanjutkan Automation."
        };
      }
      pastingConfirmed = true;
      logStage('paste_confirmed', { jobId: job.jobId });
      return { ready: true };
    }

    // Subsequent runs: probe first (0 toggles if Console is already open & focused).
    // If probe fails, toggle DevTools up to 2 times to recover if closed or unfocused.
    let probeOk = await runPasteProbe();
    if (probeOk) {
      return { ready: true };
    }

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await x11.focusChromiumWindow({ preferDevTools: attempt === 1 });
      await x11.sendKey('ctrl+shift+j');
      logStage('devtools_toggle', { jobId: job.jobId, combo: 'ctrl+shift+j', attempt });
      await sleep(openDevToolsDelayMs);
      probeOk = await runPasteProbe();
      if (probeOk) {
        return { ready: true };
      }
    }

    logStage('paste_probe_failed', { jobId: job.jobId });
    return {
      ready: false,
      status: 'awaiting_paste_confirmation',
      message: "Tidak dapat menempel skrip ke DevTools Console. Pastikan DevTools Console terbuka dan pasting diizinkan ('allow pasting'), lalu klik Lanjutkan Automation."
    };
  }

  async function executeSingleJob(job) {
    activeJob = job;
    state = 'running';
    lastError = '';
    persistState();
    logStage('job_started', { jobId: job.jobId, url: job.url });

    try {
      const consoleStatus = await ensureConsoleReadyForPaste(job);
      if (!consoleStatus.ready) {
        state = 'awaiting_paste_confirmation';
        pausedJob = { ...job, resolvers: [] };
        lastError = consoleStatus.message;
        persistState();
        return {
          ok: false,
          status: 'awaiting_paste_confirmation',
          jobId: job.jobId,
          url: job.url,
          error: consoleStatus.message
        };
      }

      const reqId = makeReqId();
      const script = buildConsoleFetchScript(job.url, reqId);
      await x11.writeClipboard(script);
      await sleep(keyDelayMs);
      await x11.sendKey('ctrl+v');
      await sleep(keyDelayMs);
      await x11.sendKey('Return');
      logStage('script_executed', { jobId: job.jobId, reqId });

      const payload = await waitForClipboardMatch(
        (raw) => parseClipboardPayload(raw, reqId),
        jobTimeoutMs
      );

      if (!payload) {
        const msg = `Timeout menunggu hasil fetch dari clipboard (${Math.round(jobTimeoutMs / 1000)}s).`;
        lastError = msg;
        state = 'error';
        logStage('clipboard_timeout', { jobId: job.jobId, reqId });
        persistState();
        return {
          ok: false,
          status: 'timeout',
          jobId: job.jobId,
          url: job.url,
          error: msg
        };
      }

      const title = extractHtmlTitle(payload.html);
      const htmlLength = payload.html.length;
      logStage('clipboard_received', {
        jobId: job.jobId,
        reqId,
        ok: payload.ok,
        httpStatus: payload.status,
        responseUrl: payload.url,
        cfMitigated: payload.cfMitigated,
        title,
        htmlLength
      });

      const isCloudflare = detectCloudflareResponse({
        status: payload.status,
        cfMitigated: payload.cfMitigated,
        html: payload.html,
        title
      });

      if (isCloudflare) {
        const msg = payload.status
          ? `Cloudflare challenge (HTTP ${payload.status}${payload.cfMitigated ? `, cf: ${payload.cfMitigated}` : ''})`
          : 'Cloudflare challenge';
        state = 'cloudflare_challenge';
        pausedJob = { ...job, resolvers: [] };
        lastError = msg;
        logStage('cloudflare_challenge', {
          jobId: job.jobId,
          httpStatus: payload.status,
          cfMitigated: payload.cfMitigated,
          title
        });
        persistState();
        return {
          ok: false,
          status: 'cloudflare_challenge',
          jobId: job.jobId,
          url: job.url,
          httpStatus: payload.status,
          cfMitigated: payload.cfMitigated,
          title,
          error: msg
        };
      }

      if (!payload.ok) {
        const msg = payload.status ? `HTTP ${payload.status}` : (payload.error || 'Fetch gagal');
        lastError = msg;
        state = 'idle';
        logStage('fetch_failed', { jobId: job.jobId, httpStatus: payload.status, error: msg });
        persistState();
        return {
          ok: false,
          status: 'fetch_error',
          jobId: job.jobId,
          url: job.url,
          httpStatus: payload.status,
          title,
          error: msg
        };
      }

      if (!payload.html) {
        const msg = 'HTML kosong';
        lastError = msg;
        state = 'idle';
        persistState();
        return {
          ok: false,
          status: 'fetch_error',
          jobId: job.jobId,
          url: job.url,
          httpStatus: payload.status,
          title,
          error: msg
        };
      }

      state = 'idle';
      lastError = '';
      logStage('job_succeeded', { jobId: job.jobId, httpStatus: payload.status, htmlLength });
      persistState();
      return {
        ok: true,
        status: 'ok',
        jobId: job.jobId,
        url: payload.url || job.url,
        httpStatus: payload.status,
        cfMitigated: payload.cfMitigated,
        title,
        html: payload.html
      };
    } catch (err) {
      const msg = String(err?.message || err);
      lastError = msg;
      state = 'error';
      logStage('job_error', { jobId: job.jobId, error: msg });
      persistState();
      return {
        ok: false,
        status: 'error',
        jobId: job.jobId,
        url: job.url,
        error: msg
      };
    } finally {
      activeJob = null;
    }
  }

  async function drainQueue() {
    if (processing) return;
    processing = true;
    try {
      while (queue.length > 0 && !pausedJob) {
        const nextJob = queue.shift();
        persistState();
        const result = await executeSingleJob(nextJob);
        resolveJob(nextJob, result);
        if (result.status === 'awaiting_paste_confirmation' || result.status === 'cloudflare_challenge') {
          break;
        }
      }
    } finally {
      processing = false;
    }
  }

  function enqueueFetchJob({ url, jobId = '', title = '' }) {
    if (!isValidUpworkJobUrl(url)) {
      return Promise.resolve({
        ok: false,
        status: 'invalid_url',
        error: 'Only valid https://www.upwork.com/jobs/... URLs are allowed.'
      });
    }

    if (pausedJob) {
      return Promise.resolve({
        ok: false,
        status: state === 'cloudflare_challenge' ? 'cloudflare_challenge' : 'awaiting_paste_confirmation',
        jobId: pausedJob.jobId,
        url: pausedJob.url,
        error: lastError || 'Automation sedang dijeda menunggu konfirmasi manual.'
      });
    }

    return new Promise((resolve) => {
      const job = {
        jobId: String(jobId || makeReqId()),
        url: url.trim(),
        title: String(title || '').slice(0, 120),
        createdAt: new Date().toISOString(),
        resolvers: [resolve]
      };
      queue.push(job);
      persistState();
      void drainQueue();
    });
  }

  async function resume({ confirmPasting = true } = {}) {
    if (processing) {
      return {
        ok: false,
        status: 'busy',
        error: 'Automation job sedang berjalan.'
      };
    }

    if (confirmPasting && state === 'awaiting_paste_confirmation') {
      pastingConfirmed = true;
    }

    const jobToResume = pausedJob;
    pausedJob = null;
    lastError = '';
    state = 'idle';
    persistState();

    if (!jobToResume && queue.length === 0) {
      logStage('resume_no_pending', {});
      return { ok: true, status: 'idle', resumed: false };
    }

    logStage('resumed', {
      jobId: jobToResume?.jobId || null,
      queuedCount: queue.length,
      pastingConfirmed
    });

    if (jobToResume) {
      return await new Promise((resolve) => {
        jobToResume.resolvers = [resolve];
        queue.unshift(jobToResume);
        persistState();
        void drainQueue();
      });
    }

    void drainQueue();
    return { ok: true, status: 'resumed', resumed: true, queuedCount: queue.length };
  }

  function clearPause() {
    pausedJob = null;
    lastError = '';
    if (!processing) {
      state = 'idle';
    }
    persistState();
    logStage('pause_cleared', {});
    return { ok: true, state };
  }

  function getStatus() {
    return {
      ok: true,
      state,
      pastingConfirmed,
      activeJob: activeJob
        ? { jobId: activeJob.jobId, url: activeJob.url, title: activeJob.title }
        : null,
      pausedJob: pausedJob
        ? { jobId: pausedJob.jobId, url: pausedJob.url, title: pausedJob.title }
        : null,
      queueLength: queue.length,
      lastError,
      lastUpdatedAt,
      recentLogs: logs.slice(-15)
    };
  }

  return {
    enqueueFetchJob,
    resume,
    clearPause,
    getStatus
  };
}
