import {
  DEFAULT_MAX_SEEN,
  DEFAULT_SETTINGS,
  MAX_RETRY_FAILURES,
  UPWORK_FEED_URL,
  addTrackedTabId,
  computeNextDelayMinutes,
  diffJobs,
  formatDurationShort,
  formatTimeHMS,
  getCandidateRecoveryTabIds,
  getRetryDelaySeconds,
  isMyFeedUrl,
  isUpworkDomainUrl,
  isUpworkOrChallengeUrl,
  isWithinPrimeTime,
  matchesFilters,
  mergeSettings,
  pruneSeenMap,
  removeTrackedTabId,
  resolvePostedTimestamp
} from './lib/logic.js';
import {
  extractJobDetailFromHtml,
  mergeJobWithDetail
} from './lib/job-detail.js';
import {
  consumeNotificationUrl,
  dispatchAlerts,
  playAlertSound,
  sendTelegramAlert,
  sendTelegramSystemNotice,
  sendWebhookAlert,
  showSystemDesktopNotification
} from './lib/notifier.js';

const ALARM_NAME = 'upwork-feed-check';
const STATE_KEY = 'radarState';
const SETTINGS_KEY = 'radarSettings';
const STALE_CHECK_MS = 70_000;
const TAB_LOAD_TIMEOUT_MS = 25_000;
const MAX_STORED_LATEST_JOBS = 50;
const MAX_DETAIL_FETCHES_PER_CHECK = 5;
const DETAIL_FETCH_TIMEOUT_MS = 10_000;

let pendingRecoveredTabId = null;

const DEFAULT_STATE = {
  isMonitoring: false,
  isChecking: false,
  checkingStartedAt: 0,
  status: 'idle', // idle | monitoring | checking | outside_prime_time | retrying | retry_limit | redirected | redirect_limit | auth_required | challenge_detected | error
  statusMessage: 'Siap memantau Upwork My Feed.',
  lastCheckAt: null,
  nextCheckAt: null,
  lastNewCount: 0,
  unreadCount: 0,
  totalScrapedLastRun: 0,
  seenJobIds: {},
  latestJobs: [],
  newJobIds: [],
  reusedTabId: null,
  lastFeedTabId: null,
  challengeTabIds: [],
  consecutiveFailures: 0,
  consecutiveRedirects: 0,
  lastRedirectUrl: ''
};

async function getSettings() {
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  return mergeSettings(data[SETTINGS_KEY]);
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = mergeSettings({ ...current, ...(partial || {}) });
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

async function getState() {
  const data = await chrome.storage.local.get(STATE_KEY);
  return { ...DEFAULT_STATE, ...(data[STATE_KEY] || {}) };
}

async function updateState(patch) {
  const current = await getState();
  const next = { ...current, ...(patch || {}) };
  await chrome.storage.local.set({ [STATE_KEY]: next });
  await updateBadge(next);
  return next;
}

async function updateBadge(state) {
  try {
    if (state.status === 'retry_limit' || state.status === 'redirect_limit' || state.status === 'error') {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
      return;
    }

    if (
      state.status === 'auth_required' ||
      state.status === 'challenge_detected' ||
      state.status === 'retrying' ||
      state.status === 'redirected'
    ) {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#e67e22' });
      return;
    }

    if (state.unreadCount > 0) {
      const label = state.unreadCount > 99 ? '99+' : String(state.unreadCount);
      await chrome.action.setBadgeText({ text: label });
      await chrome.action.setBadgeBackgroundColor({ color: '#14a800' });
      return;
    }

    if (state.isMonitoring) {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#108a00' });
      return;
    }

    await chrome.action.setBadgeText({ text: '' });
  } catch {
    // Ignore badge errors during lifecycle transitions
  }
}

async function scheduleNextAlarm(settings) {
  await chrome.alarms.clear(ALARM_NAME);
  const delayMinutes = computeNextDelayMinutes(settings);
  const nextCheckAt = Date.now() + Math.round(delayMinutes * 60_000);
  await chrome.alarms.create(ALARM_NAME, { delayInMinutes: delayMinutes });
  await updateState({ nextCheckAt });
  return nextCheckAt;
}

async function scheduleAlarmAfterSeconds(delaySeconds) {
  await chrome.alarms.clear(ALARM_NAME);
  const safeSeconds = Math.max(10, Math.round(Number(delaySeconds) || 20));
  const nextCheckAt = Date.now() + safeSeconds * 1000;
  await chrome.alarms.create(ALARM_NAME, { delayInMinutes: safeSeconds / 60 });
  await updateState({ nextCheckAt });
  return nextCheckAt;
}

function summarizeShortUrl(url) {
  if (!url) return 'halaman lain';
  try {
    const parsed = new URL(String(url));
    const full = `${parsed.hostname}${parsed.pathname}`;
    return full.length > 60 ? `${full.slice(0, 57)}…` : full;
  } catch {
    const raw = String(url);
    return raw.length > 60 ? `${raw.slice(0, 57)}…` : raw;
  }
}

function waitForTabComplete(tabId, timeoutMs = TAB_LOAD_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };

    const finish = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve();
    };

    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        finish();
      }
    };

    const onRemoved = (removedTabId) => {
      if (removedTabId === tabId) {
        finish(new Error('Tab pemantau ditutup sebelum selesai memuat.'));
      }
    };

    const timer = setTimeout(() => {
      finish(new Error('Waktu tunggu pemuatan halaman Upwork habis (timeout).'));
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId).then((tab) => {
      if (tab?.status === 'complete') {
        finish();
      }
    }).catch((err) => finish(err));
  });
}

async function closeAllOtherUpworkTabs(keepTabId, trackedTabIds = []) {
  const idsToClose = new Set();

  try {
    const allTabs = await chrome.tabs.query({});
    for (const tab of allTabs) {
      if (tab.id != null && tab.id !== keepTabId && isUpworkDomainUrl(tab.url)) {
        idsToClose.add(tab.id);
      }
    }
  } catch {
    // Ignore query errors
  }

  const tracked = Array.isArray(trackedTabIds) ? trackedTabIds : [];
  for (const id of tracked) {
    if (id == null || id === keepTabId || idsToClose.has(id)) continue;
    try {
      const tab = await chrome.tabs.get(id);
      if (tab?.id != null && isUpworkOrChallengeUrl(tab.url)) {
        idsToClose.add(tab.id);
      }
    } catch {
      // Tab no longer exists
    }
  }

  if (idsToClose.size > 0) {
    await Promise.allSettled(Array.from(idsToClose).map((id) => chrome.tabs.remove(id)));
  }
}

async function openOrReuseFeedTab(settings, state, { forceNewTab = false } = {}) {
  if (!forceNewTab && settings.tabMode === 'reuse' && state.reusedTabId != null) {
    try {
      const existing = await chrome.tabs.get(state.reusedTabId);
      if (existing?.id != null) {
        const loadPromise = waitForTabComplete(existing.id, TAB_LOAD_TIMEOUT_MS);
        const targetUrl = String(existing.url || '').startsWith(UPWORK_FEED_URL);
        if (targetUrl) {
          await chrome.tabs.reload(existing.id, { bypassCache: false });
        } else {
          await chrome.tabs.update(existing.id, { url: UPWORK_FEED_URL, active: false });
        }
        await loadPromise;
        return { tabId: existing.id, created: false };
      }
    } catch {
      // Tab no longer exists; fall through and create a new one
    }
  }

  const createdTab = await chrome.tabs.create({ url: UPWORK_FEED_URL, active: false });
  await waitForTabComplete(createdTab.id, TAB_LOAD_TIMEOUT_MS);
  if (settings.tabMode === 'reuse') {
    await updateState({ reusedTabId: createdTab.id });
  }
  return { tabId: createdTab.id, created: true };
}

async function scrapeTab(tabId, { maxWaitMs = 30_000, settleAfterTilesMs = 3_000, spaGraceMs = 1_500 } = {}) {
  const loadedTab = await chrome.tabs.get(tabId);
  const loadedUrl = String(loadedTab?.url || '');
  if (!loadedUrl.startsWith('https://www.upwork.com/')) {
    return {
      ok: false,
      status: 'redirected',
      url: loadedUrl,
      message: 'Halaman ter-redirect ke luar Upwork My Feed.',
      jobs: []
    };
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['lib/parser.js']
  });

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    args: [maxWaitMs, settleAfterTilesMs, spaGraceMs],
    func: async (waitMs, settleMs, graceMs) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const pollMs = 500;
      const started = Date.now();
      let gaveSpaGrace = false;

      function isOnMyFeed() {
        return (
          String(location.hostname || '').toLowerCase() === 'www.upwork.com' &&
          /^\/nx\/(?:s\/)?find-work\/my-feed\/?$/i.test(String(location.pathname || ''))
        );
      }

      function detectChallenge() {
        const title = String(document.title || '').toLowerCase();
        const bodyText = String(document.body?.innerText || '').slice(0, 2000).toLowerCase();

        const hasCloudflareFrame = Boolean(
          document.querySelector('iframe[src*="challenges.cloudflare.com"], #challenge-running, #cf-challenge-running, #challenge-stage, #challenge-form, .cf-turnstile, .cf-browser-verification')
        );
        const challengeText =
          title.includes('just a moment') ||
          title.includes('attention required') ||
          title.includes('tunggu sebentar') ||
          bodyText.includes('verify you are human') ||
          bodyText.includes('checking your browser') ||
          bodyText.includes('performing security verification') ||
          bodyText.includes('verifikasi bahwa anda manusia') ||
          bodyText.includes('memeriksa keamanan');


        if (hasCloudflareFrame || challengeText) {
          return {
            status: 'challenge_detected',
            message: 'Upwork menampilkan verifikasi keamanan / CAPTCHA. Tab dibiarkan terbuka dan akan dicoba kembali melalui mekanisme retry otomatis.'
          };
        }


        return null;
      }

      const parser = globalThis.UpworkFeedParser;
      if (!parser || typeof parser.extractJobsFromDocument !== 'function') {
        return { ok: false, status: 'error', message: 'Parser Upwork tidak berhasil dimuat.', jobs: [] };
      }

      function getTiles() {
        if (typeof parser.findJobTiles === 'function') {
          return parser.findJobTiles(document);
        }
        return Array.from(document.querySelectorAll('[data-test="job-tile"], [data-test="JobTile"]'));
      }

      function extractJobsSafe() {
        try {
          const extracted = parser.extractJobsFromDocument(document);
          return Array.isArray(extracted) ? extracted : [];
        } catch {
          return [];
        }
      }

      while (Date.now() - started < waitMs) {
        const challenge = detectChallenge();
        if (challenge) {
          return { ok: false, ...challenge, url: location.href, jobs: [] };
        }

        if (!isOnMyFeed()) {
          if (graceMs > 0 && !gaveSpaGrace) {
            gaveSpaGrace = true;
            await wait(graceMs);
            const postGraceChallenge = detectChallenge();
            if (postGraceChallenge) {
              return { ok: false, ...postGraceChallenge, url: location.href, jobs: [] };
            }
          }
          if (!isOnMyFeed()) {
            return {
              ok: false,
              status: 'redirected',
              url: location.href,
              message: 'Halaman ter-redirect dan tidak berada di My Feed.',
              jobs: []
            };
          }
        }

        const tiles = getTiles();
        if (tiles.length > 0) {
          if (settleMs > 0) {
            await wait(settleMs);
          }
          const challengeAfterWait = detectChallenge();
          if (challengeAfterWait) {
            return { ok: false, ...challengeAfterWait, url: location.href, jobs: [] };
          }
          if (!isOnMyFeed()) {
            return {
              ok: false,
              status: 'redirected',
              url: location.href,
              message: 'Halaman ter-redirect dan tidak berada di My Feed.',
              jobs: []
            };
          }
          const jobs = extractJobsSafe();
          if (jobs.length > 0) {
            return { ok: true, status: 'ok', url: location.href, jobs };
          }
        }

        await wait(pollMs);
      }

      const finalChallenge = detectChallenge();
      if (finalChallenge) {
        return { ok: false, ...finalChallenge, url: location.href, jobs: [] };
      }

      if (!isOnMyFeed()) {
        return {
          ok: false,
          status: 'redirected',
          url: location.href,
          message: 'Halaman ter-redirect dan tidak berada di My Feed.',
          jobs: []
        };
      }

      const finalJobs = extractJobsSafe();
      if (finalJobs.length > 0) {
        return { ok: true, status: 'ok', url: location.href, jobs: finalJobs };
      }

      const shortTitle = String(document.title || '').trim().slice(0, 50);
      const finalTileCount = getTiles().length;
      const waitSeconds = Math.round(waitMs / 1000);
      return {
        ok: false,
        status: 'error',
        message: `Tidak menemukan daftar job di halaman My Feed setelah menunggu ${waitSeconds} detik (title: "${shortTitle}", tiles: ${finalTileCount}).`,
        url: location.href,
        jobs: []
      };
    }
  });

  const payload = results?.[0]?.result;
  if (!payload) {
    return { ok: false, status: 'error', message: 'Gagal mengeksekusi script pembaca halaman.', jobs: [] };
  }
  return payload;
}

async function findReadyExistingTab(state) {
  const trackedChallengeIds = Array.isArray(state?.challengeTabIds) ? state.challengeTabIds : [];
  let openFeedTabIds = [];
  try {
    const feedTabs = await chrome.tabs.query({
      url: [
        'https://www.upwork.com/nx/find-work/my-feed*',
        'https://www.upwork.com/nx/s/find-work/my-feed*'
      ]
    });
    openFeedTabIds = feedTabs.map((t) => t.id).filter((id) => Number.isInteger(id));
  } catch {
    // Ignore query errors
  }

  const candidateIds = getCandidateRecoveryTabIds(
    trackedChallengeIds,
    openFeedTabIds,
    state?.lastFeedTabId ?? null
  );

  for (const tabId of candidateIds) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (!tab?.id || !isMyFeedUrl(tab.url)) continue;
      const res = await scrapeTab(tabId, {
        maxWaitMs: 1_500,
        settleAfterTilesMs: 600,
        spaGraceMs: 0
      });
      if (res.ok && Array.isArray(res.jobs) && res.jobs.length > 0) {
        return { tabId, scrapeResult: res };
      }
    } catch {
      // Tab gone or not scriptable; try next candidate
    }
  }

  return null;
}

function getFailureCount(state) {
  return Number(state?.consecutiveFailures ?? state?.consecutiveRedirects ?? 0) || 0;
}

async function handleCheckFailure({ reason, detailUrl = '', isRedirect = false, isChallenge = false, tabId = null, settings }) {
  const curState = await getState();
  const nowDone = Date.now();
  const cleanUrl = String(detailUrl || '');
  const cleanReason = String(reason || 'Gagal memeriksa halaman Upwork My Feed.');
  const nextChallengeTabIds = isChallenge && tabId != null
    ? addTrackedTabId(curState.challengeTabIds, tabId)
    : (Array.isArray(curState.challengeTabIds) ? curState.challengeTabIds : []);

  if (!curState.isMonitoring) {
    await updateState({
      isChecking: false,
      checkingStartedAt: 0,
      lastCheckAt: nowDone,
      status: isChallenge ? 'challenge_detected' : (isRedirect ? 'redirected' : 'error'),
      lastRedirectUrl: cleanUrl,
      challengeTabIds: nextChallengeTabIds,
      statusMessage: `${cleanReason} Aktifkan pemantauan untuk retry otomatis.`,
      lastNewCount: 0
    });
    return {
      shouldCloseTab: false,
      skipDefaultReschedule: false,
      response: {
        ok: false,
        status: isChallenge ? 'challenge_detected' : (isRedirect ? 'redirected' : 'error'),
        error: cleanReason,
        url: cleanUrl
      }
    };
  }

  const nextFailures = getFailureCount(curState) + 1;

  if (nextFailures >= MAX_RETRY_FAILURES) {
    await chrome.alarms.clear(ALARM_NAME);
    const stopMsg = `Dihentikan otomatis setelah gagal ${nextFailures}/${MAX_RETRY_FAILURES}x berturut-turut: ${cleanReason}`;
    const hasLogTelegram = Boolean(settings.telegramLogBotToken && settings.telegramLogChatId);
    await updateState({
      isMonitoring: false,
      isChecking: false,
      checkingStartedAt: 0,
      nextCheckAt: null,
      lastCheckAt: nowDone,
      status: 'retry_limit',
      consecutiveFailures: nextFailures,
      consecutiveRedirects: isRedirect ? nextFailures : 0,
      lastRedirectUrl: cleanUrl,
      challengeTabIds: nextChallengeTabIds,
      statusMessage: hasLogTelegram ? `${stopMsg} Laporan dikirim ke Telegram Log.` : stopMsg,
      lastNewCount: 0
    });

    const noticeLines = [
      `Alasan: ${cleanReason}`,
      cleanUrl ? `URL: ${cleanUrl}` : null,
      `Waktu: ${formatTimeHMS(nowDone)}`,
      `Percobaan: ${nextFailures}/${MAX_RETRY_FAILURES}`,
      'Status: Pemantauan otomatis DIMATIKAN. Tab terakhir dibiarkan terbuka untuk pengecekan manual.'
    ].filter(Boolean);

    if (hasLogTelegram) {
      await sendTelegramSystemNotice(
        `🛑 Upwork Feed Radar Dihentikan (Gagal ${nextFailures}/${MAX_RETRY_FAILURES})`,
        noticeLines,
        settings.telegramLogBotToken,
        settings.telegramLogChatId,
        UPWORK_FEED_URL
      ).catch(() => { });
    }
    if (settings.notifyDesktop) {
      await showSystemDesktopNotification(
        `🛑 Upwork Feed Radar Dihentikan (${nextFailures}/${MAX_RETRY_FAILURES})`,
        cleanReason,
        cleanUrl || UPWORK_FEED_URL
      ).catch(() => { });
    }
    if (settings.notifySound) {
      await playAlertSound().catch(() => { });
    }

    return {
      shouldCloseTab: false,
      skipDefaultReschedule: true,
      response: {
        ok: false,
        status: 'retry_limit',
        error: stopMsg,
        failures: nextFailures,
        url: cleanUrl
      }
    };
  }

  const delaySeconds = getRetryDelaySeconds(nextFailures);
  const delayLabel = formatDurationShort(delaySeconds);
  const retryMsg = isChallenge
    ? `Gagal (${nextFailures}/${MAX_RETRY_FAILURES}): ${cleanReason} Tab challenge dibiarkan terbuka; buka tab baru lagi dalam ${delayLabel}...`
    : `Gagal (${nextFailures}/${MAX_RETRY_FAILURES}): ${cleanReason} Buka tab baru lagi dalam ${delayLabel}...`;

  await updateState({
    isChecking: false,
    checkingStartedAt: 0,
    lastCheckAt: nowDone,
    status: 'retrying',
    consecutiveFailures: nextFailures,
    consecutiveRedirects: isRedirect ? nextFailures : 0,
    lastRedirectUrl: cleanUrl,
    challengeTabIds: nextChallengeTabIds,
    statusMessage: retryMsg,
    lastNewCount: 0
  });
  await scheduleAlarmAfterSeconds(delaySeconds);

  if (settings.telegramLogBotToken && settings.telegramLogChatId) {
    const attemptLines = [
      `Alasan: ${cleanReason}`,
      cleanUrl ? `URL: ${cleanUrl}` : null,
      `Waktu: ${formatTimeHMS(nowDone)}`,
      isChallenge
        ? `Tindakan: Tab challenge dibiarkan terbuka dan akan coba buka tab baru lagi dalam ${delayLabel}.`
        : `Tindakan: Akan coba buka tab baru lagi dalam ${delayLabel}.`
    ].filter(Boolean);

    await sendTelegramSystemNotice(
      `⚠️ Gagal Cek Upwork Feed (Percobaan ${nextFailures}/${MAX_RETRY_FAILURES})`,
      attemptLines,
      settings.telegramLogBotToken,
      settings.telegramLogChatId,
      UPWORK_FEED_URL
    ).catch(() => { });
  }

  return {
    shouldCloseTab: !isChallenge,
    skipDefaultReschedule: true,
    response: {
      ok: false,
      status: 'retrying',
      error: cleanReason,
      retryInSeconds: delaySeconds,
      failures: nextFailures,
      url: cleanUrl
    }
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function hasCloudflareChallengeIndicators(title, html, cfMitigated = '') {
  if (String(cfMitigated || '').trim()) {
    return true;
  }
  const lowerTitle = String(title || '').toLowerCase();
  const lowerSnippet = String(html || '').slice(0, 4000).toLowerCase();
  return (
    lowerTitle.includes('just a moment') ||
    lowerTitle.includes('attention required') ||
    lowerTitle.includes('tunggu sebentar') ||
    lowerSnippet.includes('just a moment') ||
    lowerSnippet.includes('attention required') ||
    lowerSnippet.includes('tunggu sebentar') ||
    lowerSnippet.includes('cf-turnstile') ||
    lowerSnippet.includes('challenge-stage') ||
    lowerSnippet.includes('challenge-running') ||
    lowerSnippet.includes('verify you are human') ||
    lowerSnippet.includes('verifikasi bahwa anda manusia')
  );
}

async function fetchJobDetailInTab(tabId, jobUrl) {
  const url = String(jobUrl || '').trim();
  if (!url.startsWith('https://www.upwork.com/')) {
    return { detail: null, error: 'URL tidak valid' };
  }

  let currentTabUrl = '';
  try {
    const tab = await chrome.tabs.get(tabId);
    currentTabUrl = String(tab?.url || '');
  } catch (err) {
    console.warn('[JobDetail][CDP] Failed to read tab info', {
      tabId,
      targetJobUrl: url,
      error: String(err?.message || err)
    });
    return { detail: null, error: 'Tab tidak ditemukan' };
  }

  console.info('[JobDetail][CDP] Starting detail fetch', {
    tabId,
    currentTabUrl,
    targetJobUrl: url
  });

  const debuggee = { tabId };
  let attached = false;

  try {
    try {
      await chrome.debugger.attach(debuggee, '1.3');
      attached = true;
      console.info('[JobDetail][CDP] Debugger attached', { tabId });
    } catch (err) {
      const msg = String(err?.message || err);
      console.warn('[JobDetail][CDP] Debugger attach failed', {
        tabId,
        currentTabUrl,
        targetJobUrl: url,
        error: msg
      });
      const alreadyAttached = /already attached|another debugger/i.test(msg);
      return {
        detail: null,
        error: alreadyAttached ? 'Debugger sudah terpasang di tab' : msg.slice(0, 60)
      };
    }

    const expression = `(async () => {
      const targetUrl = ${JSON.stringify(url)};
      const timeoutMs = ${JSON.stringify(DETAIL_FETCH_TIMEOUT_MS)};
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(targetUrl, {
          method: 'GET',
          credentials: 'include',
          headers: {
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          },
          signal: controller.signal
        });
        const cfMitigated = response.headers.get('cf-mitigated') || '';
        const html = await response.text();
        const titleMatch = html.match(/<title[^>]*>([\\s\\S]*?)<\\/title>/i);
        const title = titleMatch ? titleMatch[1].replace(/\\s+/g, ' ').trim().slice(0, 120) : '';
        return {
          ok: response.ok,
          status: response.status,
          url: response.url || targetUrl,
          cfMitigated,
          title,
          html,
          error: response.ok ? '' : ('HTTP ' + response.status)
        };
      } catch (err) {
        return {
          ok: false,
          status: 0,
          url: targetUrl,
          cfMitigated: '',
          title: '',
          html: '',
          error: String(err && err.message ? err.message : err)
        };
      } finally {
        clearTimeout(timer);
      }
    })()`;

    let evalResult;
    try {
      evalResult = await chrome.debugger.sendCommand(
        debuggee,
        'Runtime.evaluate',
        {
          expression,
          awaitPromise: true,
          returnByValue: true,
          userGesture: true
        }
      );
    } catch (err) {
      const msg = String(err?.message || err);
      console.warn('[JobDetail][CDP] Runtime.evaluate failed', {
        tabId,
        targetJobUrl: url,
        error: msg
      });
      return { detail: null, error: msg.slice(0, 60) };
    }

    if (evalResult?.exceptionDetails) {
      const exDesc =
        evalResult.exceptionDetails.exception?.description ||
        evalResult.exceptionDetails.text ||
        'Runtime.evaluate exception';
      console.warn('[JobDetail][CDP] Runtime.evaluate exception', {
        tabId,
        targetJobUrl: url,
        error: exDesc
      });
      return { detail: null, error: String(exDesc).slice(0, 60) };
    }

    const payload = evalResult?.result?.value;
    if (!payload || typeof payload !== 'object') {
      console.warn('[JobDetail][CDP] Missing evaluation result', {
        tabId,
        targetJobUrl: url,
        resultType: evalResult?.result?.type || 'unknown'
      });
      return { detail: null, error: 'Hasil evaluasi kosong' };
    }

    const htmlLength = typeof payload.html === 'string' ? payload.html.length : 0;
    console.info('[JobDetail][CDP] Fetch response', {
      tabId,
      currentTabUrl,
      targetJobUrl: url,
      ok: payload.ok,
      status: payload.status,
      responseUrl: payload.url,
      cfMitigated: payload.cfMitigated,
      title: payload.title,
      htmlLength,
      fetchError: payload.error || ''
    });

    const isCloudflare = hasCloudflareChallengeIndicators(
      payload.title,
      payload.html,
      payload.cfMitigated
    );

    if (!payload.ok) {
      if (isCloudflare) {
        const error = payload.status ? `Cloudflare challenge (HTTP ${payload.status})` : 'Cloudflare challenge';
        console.warn('[JobDetail][CDP] Blocked by Cloudflare challenge', {
          tabId,
          status: payload.status,
          cfMitigated: payload.cfMitigated,
          title: payload.title
        });
        return { detail: null, error };
      }
      const error = payload.status
        ? `HTTP ${payload.status}`
        : String(payload.error || 'fetch gagal').slice(0, 60);
      return { detail: null, error };
    }

    if (!payload.html) {
      console.warn('[JobDetail][CDP] Empty HTML body', { tabId, targetJobUrl: url, status: payload.status });
      return { detail: null, error: 'HTML kosong' };
    }

    if (isCloudflare) {
      console.warn('[JobDetail][CDP] Challenge page returned with HTTP 200', {
        tabId,
        status: payload.status,
        cfMitigated: payload.cfMitigated,
        title: payload.title
      });
      return { detail: null, error: 'Cloudflare challenge' };
    }

    const detail = extractJobDetailFromHtml(payload.html);
    if (!detail) {
      console.warn('[JobDetail][CDP] Parsing failed (__NUXT_DATA__ not found)', {
        tabId,
        targetJobUrl: url,
        title: payload.title,
        htmlLength
      });
      return { detail: null, error: '__NUXT_DATA__ tidak ditemukan' };
    }

    console.info('[JobDetail][CDP] Parsing succeeded', {
      tabId,
      targetJobUrl: url,
      requiredConnects: detail.requiredConnects,
      totalApplicants: detail.activity?.totalApplicants ?? null,
      city: detail.client?.city || null,
      country: detail.client?.country || null
    });
    return { detail, error: '' };
  } catch (err) {
    const msg = String(err?.message || 'gagal fetch');
    console.warn('[JobDetail][CDP] Unexpected error', {
      tabId,
      targetJobUrl: url,
      error: msg
    });
    return { detail: null, error: msg.slice(0, 60) };
  } finally {
    if (attached) {
      try {
        await chrome.debugger.detach(debuggee);
        console.info('[JobDetail][CDP] Debugger detached', { tabId });
      } catch (err) {
        console.warn('[JobDetail][CDP] Debugger detach failed', {
          tabId,
          error: String(err?.message || err)
        });
      }
    }
  }
}

async function enrichNewJobsWithDetails(tabId, jobs) {
  if (!Array.isArray(jobs) || jobs.length === 0 || tabId == null) {
    return jobs;
  }

  const enriched = [];
  for (let i = 0; i < jobs.length; i += 1) {
    const job = jobs[i];
    if (i >= MAX_DETAIL_FETCHES_PER_CHECK) {
      enriched.push({
        ...job,
        detailStatus: 'fallback',
        detailError: `batas maks ${MAX_DETAIL_FETCHES_PER_CHECK} detail/cek`
      });
      continue;
    }

    if (i > 0) {
      const jitterDelayMs = 800 + Math.round(Math.random() * 700);
      await sleep(jitterDelayMs);
    }

    try {
      const { detail, error } = await fetchJobDetailInTab(tabId, job.url);
      if (detail) {
        enriched.push({
          ...mergeJobWithDetail(job, detail),
          detailStatus: 'detail',
          detailError: ''
        });
      } else {
        enriched.push({
          ...job,
          detailStatus: 'fallback',
          detailError: error || 'detail tidak tersedia'
        });
      }
    } catch (err) {
      enriched.push({
        ...job,
        detailStatus: 'fallback',
        detailError: String(err?.message || 'detail tidak tersedia').slice(0, 60)
      });
    }
  }

  return enriched;
}

async function completeSuccessfulCheck({
  openedTabId,
  rawScrapedJobs,
  settings,
  tabMode,
  recoveredFromChallenge = false
}) {
  const currentState = await getState();
  await closeAllOtherUpworkTabs(openedTabId, [
    ...(Array.isArray(currentState.challengeTabIds) ? currentState.challengeTabIds : []),
    currentState.lastFeedTabId,
    currentState.reusedTabId
  ]);

  const scrapedAt = Date.now();
  const prevFailureCount = getFailureCount(currentState);
  const hadPreviousFailures = prevFailureCount > 0 || recoveredFromChallenge;
  const shouldMonitor = Boolean(
    currentState.isMonitoring || (recoveredFromChallenge && currentState.status === 'retry_limit')
  );
  const prevDetectedMap = new Map(
    (currentState.latestJobs || []).filter((j) => j?.id && j?.detectedAt).map((j) => [j.id, j.detectedAt])
  );
  const scrapedJobs = rawScrapedJobs.map((job) => {
    const { postedAt, postedAtExact } = resolvePostedTimestamp(job, scrapedAt);
    return {
      ...job,
      postedAt,
      postedAtExact,
      detectedAt: prevDetectedMap.get(job.id) || scrapedAt
    };
  });

  const isBaseline = Object.keys(currentState.seenJobIds || {}).length === 0;
  const { newJobs: rawNewJobs, nextSeen, wasBaseline } = diffJobs(
    scrapedJobs,
    currentState.seenJobIds,
    isBaseline,
    scrapedAt
  );

  const prunedSeen = pruneSeenMap(nextSeen, DEFAULT_MAX_SEEN);
  const filteredNewJobs = wasBaseline ? [] : rawNewJobs.filter((job) => matchesFilters(job, settings));
  const newIdSet = new Set(filteredNewJobs.map((j) => j.id));

  const prevNewIds = new Set(currentState.newJobIds || []);
  const mergedNewIds = Array.from(new Set([...newIdSet, ...prevNewIds])).slice(0, 100);

  const scrapedMap = new Map(scrapedJobs.map((j) => [j.id, j]));
  const updatedLatest = [
    ...scrapedJobs,
    ...(currentState.latestJobs || []).filter((old) => !scrapedMap.has(old.id))
  ].slice(0, MAX_STORED_LATEST_JOBS);

  let alertResults = null;
  if (filteredNewJobs.length > 0) {
    const jobsToAlert = openedTabId != null
      ? await enrichNewJobsWithDetails(openedTabId, filteredNewJobs).catch(() => filteredNewJobs)
      : filteredNewJobs;
    alertResults = await dispatchAlerts(jobsToAlert, settings);
  }

  const nextUnread = wasBaseline ? 0 : (currentState.unreadCount || 0) + filteredNewJobs.length;
  let statusMessage;
  if (wasBaseline) {
    statusMessage = `Baseline disimpan (${scrapedJobs.length} job). Notifikasi aktif mulai pengecekan berikutnya.`;
  } else if (filteredNewJobs.length > 0) {
    statusMessage = `Ditemukan ${filteredNewJobs.length} job baru yang cocok!`;
  } else if (rawNewJobs.length > 0) {
    statusMessage = `${rawNewJobs.length} job baru terlewati oleh filter.`;
  } else {
    statusMessage = `Tidak ada job baru (${scrapedJobs.length} job diperiksa).`;
  }

  if (hadPreviousFailures && settings.telegramLogBotToken && settings.telegramLogChatId) {
    const recoveryDetail = recoveredFromChallenge
      ? 'Tab challenge yang sudah lolos Cloudflare berhasil dibaca. Tab Upwork lain ditutup dan siklus dimulai dari awal.'
      : `Berhasil membaca Upwork My Feed setelah ${prevFailureCount}x gagal sebelumnya.`;
    await sendTelegramSystemNotice(
      '✅ Upwork Feed Radar Pulih',
      [
        recoveryDetail,
        `Job terbaca: ${scrapedJobs.length}`,
        `Waktu: ${formatTimeHMS(scrapedAt)}`
      ],
      settings.telegramLogBotToken,
      settings.telegramLogChatId,
      UPWORK_FEED_URL
    ).catch(() => { });
  }

  await chrome.alarms.clear(ALARM_NAME);
  await updateState({
    isChecking: false,
    checkingStartedAt: 0,
    isMonitoring: shouldMonitor,
    lastCheckAt: Date.now(),
    status: shouldMonitor ? 'monitoring' : 'idle',
    statusMessage,
    lastNewCount: filteredNewJobs.length,
    unreadCount: nextUnread,
    totalScrapedLastRun: scrapedJobs.length,
    seenJobIds: prunedSeen,
    latestJobs: updatedLatest,
    newJobIds: mergedNewIds,
    consecutiveFailures: 0,
    consecutiveRedirects: 0,
    lastRedirectUrl: '',
    challengeTabIds: [],
    lastFeedTabId: tabMode === 'autoClose' ? null : openedTabId,
    ...(tabMode === 'reuse' ? { reusedTabId: openedTabId } : {})
  });

  return {
    ok: true,
    wasBaseline,
    scrapedCount: scrapedJobs.length,
    newCount: filteredNewJobs.length,
    skippedByFilter: rawNewJobs.length - filteredNewJobs.length,
    alertResults,
    shouldMonitor,
    recoveredFromChallenge
  };
}

async function handleChallengeTabRecovered(tabId) {
  const state = await getState();
  const trackedChallengeIds = Array.isArray(state.challengeTabIds) ? state.challengeTabIds : [];
  if (!trackedChallengeIds.includes(tabId)) return;

  const now = Date.now();
  if (state.isChecking && now - (state.checkingStartedAt || 0) < STALE_CHECK_MS) {
    pendingRecoveredTabId = tabId;
    return;
  }

  const prevStatus = state.status;
  const prevStatusMessage = state.statusMessage;
  const settings = await getSettings();
  const tabMode = settings.tabMode || 'replace';

  await updateState({
    isChecking: true,
    checkingStartedAt: now
  });

  let succeeded = false;
  try {
    const scrapeResult = await scrapeTab(tabId, {
      maxWaitMs: 15_000,
      settleAfterTilesMs: 3_000,
      spaGraceMs: 1_500
    });

    if (scrapeResult.ok && Array.isArray(scrapeResult.jobs) && scrapeResult.jobs.length > 0) {
      pendingRecoveredTabId = null;
      const result = await completeSuccessfulCheck({
        openedTabId: tabId,
        rawScrapedJobs: scrapeResult.jobs,
        settings,
        tabMode,
        recoveredFromChallenge: true
      });
      succeeded = true;

      if (tabMode === 'autoClose') {
        chrome.tabs.remove(tabId).catch(() => { });
      }
      if (result.shouldMonitor) {
        await scheduleNextAlarm(settings);
      }
    }
  } catch {
    // Ignore transient probe errors; keep tab open and retry schedule intact
  } finally {
    if (!succeeded) {
      await updateState({
        isChecking: false,
        checkingStartedAt: 0,
        status: prevStatus,
        statusMessage: prevStatusMessage
      });
    }
  }
}

async function runCheck({ manual = false } = {}) {
  const settings = await getSettings();
  const state = await getState();
  const now = Date.now();

  if (state.isChecking && now - (state.checkingStartedAt || 0) < STALE_CHECK_MS) {
    return { ok: false, skipped: true, reason: 'Pengecekan sedang berlangsung.' };
  }

  if (!manual && !isWithinPrimeTime(new Date(now), settings)) {
    await updateState({
      status: 'outside_prime_time',
      statusMessage: `Di luar jam prime time (${settings.primeTimeStart}–${settings.primeTimeEnd}). Menunggu jadwal berikutnya.`,
      lastCheckAt: now
    });
    if (state.isMonitoring) {
      await scheduleNextAlarm(settings);
    }
    return { ok: true, skipped: true, reason: 'outside_prime_time' };
  }

  await updateState({
    isChecking: true,
    checkingStartedAt: now,
    status: 'checking',
    statusMessage: 'Membuka & membaca Upwork My Feed...'
  });

  let openedTabId = null;
  let shouldCloseTab = false;
  let skipDefaultReschedule = false;
  let checkSucceeded = false;
  const tabMode = settings.tabMode || 'replace';
  const prevFailures = getFailureCount(state);

  const trackedChallengeIds = Array.isArray(state.challengeTabIds) ? state.challengeTabIds : [];

  try {
    if (prevFailures > 0 || trackedChallengeIds.length > 0) {
      const recovered = await findReadyExistingTab(state);
      if (recovered) {
        openedTabId = recovered.tabId;
        shouldCloseTab = tabMode === 'autoClose';
        pendingRecoveredTabId = null;
        checkSucceeded = true;
        return await completeSuccessfulCheck({
          openedTabId,
          rawScrapedJobs: recovered.scrapeResult.jobs,
          settings,
          tabMode,
          recoveredFromChallenge: true
        });
      }
    }

    const forceNewTab =
      prevFailures > 0 ||
      (state.reusedTabId != null && trackedChallengeIds.includes(state.reusedTabId));
    const tabInfo = await openOrReuseFeedTab(settings, state, { forceNewTab });
    openedTabId = tabInfo.tabId;
    shouldCloseTab = tabMode === 'autoClose' && tabInfo.created;

    const scrapeResult = await scrapeTab(openedTabId);

    if (!scrapeResult.ok) {
      const isChallenge = scrapeResult.status === 'challenge_detected';
      const isRedirect = scrapeResult.status === 'redirected';
      const shortUrl = summarizeShortUrl(scrapeResult.url);

      let reason;

      if (isChallenge) {
        reason = `Cloudflare Challenge terdeteksi: ${scrapeResult.message || 'Upwork meminta verifikasi keamanan.'
          }`;
      } else if (isRedirect) {
        reason = `Ter-redirect ke ${shortUrl} (halaman bukan My Feed).`;
      } else {
        reason = scrapeResult.message ||
          'Gagal memverifikasi halaman Upwork My Feed.';
      }

      const outcome = await handleCheckFailure({
        reason,
        detailUrl: scrapeResult.url || '',
        isRedirect,
        isChallenge,
        tabId: openedTabId,
        settings
      });

      shouldCloseTab = outcome.shouldCloseTab && openedTabId != null;
      skipDefaultReschedule = outcome.skipDefaultReschedule;

      return outcome.response;
    }


    const rawScrapedJobs = Array.isArray(scrapeResult.jobs) ? scrapeResult.jobs : [];
    if (rawScrapedJobs.length === 0) {
      const outcome = await handleCheckFailure({
        reason: 'Daftar job di halaman Upwork My Feed kosong.',
        detailUrl: scrapeResult.url || '',
        isRedirect: false,
        isChallenge: false,
        tabId: openedTabId,
        settings
      });
      shouldCloseTab = outcome.shouldCloseTab && openedTabId != null;
      skipDefaultReschedule = outcome.skipDefaultReschedule;
      return outcome.response;
    }

    pendingRecoveredTabId = null;
    checkSucceeded = true;
    return await completeSuccessfulCheck({
      openedTabId,
      rawScrapedJobs,
      settings,
      tabMode,
      recoveredFromChallenge: false
    });
  } catch (err) {
    const message = String(err?.message || err || 'Terjadi kesalahan tidak diketahui.');
    let detailUrl = '';
    if (openedTabId != null) {
      try {
        const t = await chrome.tabs.get(openedTabId);
        detailUrl = String(t?.url || '');
      } catch {
        // Tab already gone
      }
    }
    const outcome = await handleCheckFailure({
      reason: message,
      detailUrl,
      isRedirect: false,
      settings
    });
    shouldCloseTab = outcome.shouldCloseTab && openedTabId != null;
    skipDefaultReschedule = outcome.skipDefaultReschedule;
    return outcome.response;
  } finally {
    if (shouldCloseTab && openedTabId != null) {
      chrome.tabs.remove(openedTabId).catch(() => { });
    }
    const latestState = await getState();
    if (!skipDefaultReschedule && latestState.isMonitoring) {
      await scheduleNextAlarm(settings);
    }
    if (!checkSucceeded && pendingRecoveredTabId != null) {
      const nextRecovered = pendingRecoveredTabId;
      pendingRecoveredTabId = null;
      void handleChallengeTabRecovered(nextRecovered);
    }
  }
}

async function startMonitoring() {
  const settings = await getSettings();
  await updateState({
    isMonitoring: true,
    status: 'monitoring',
    consecutiveFailures: 0,
    consecutiveRedirects: 0,
    lastRedirectUrl: '',
    statusMessage: `Pemantauan aktif setiap ${settings.intervalMinutes} menit.`
  });
  const checkPromise = runCheck({ manual: true });
  // runCheck already schedules next alarm in finally when isMonitoring is true
  return await checkPromise;
}

async function stopMonitoring() {
  await chrome.alarms.clear(ALARM_NAME);
  await updateState({
    isMonitoring: false,
    isChecking: false,
    checkingStartedAt: 0,
    nextCheckAt: null,
    consecutiveFailures: 0,
    consecutiveRedirects: 0,
    lastRedirectUrl: '',
    status: 'idle',
    statusMessage: 'Pemantauan dijeda (Standby).'
  });
  return { ok: true };
}

chrome.runtime.onInstalled.addListener(async () => {
  const data = await chrome.storage.local.get([SETTINGS_KEY, STATE_KEY]);
  if (!data[SETTINGS_KEY]) {
    await chrome.storage.local.set({ [SETTINGS_KEY]: DEFAULT_SETTINGS });
  }
  const state = { ...DEFAULT_STATE, ...(data[STATE_KEY] || {}) };
  await chrome.storage.local.set({ [STATE_KEY]: state });
  await updateBadge(state);
});

chrome.runtime.onStartup.addListener(async () => {
  const state = await getState();
  const settings = await getSettings();
  await updateBadge(state);
  if (state.isMonitoring) {
    await scheduleNextAlarm(settings);
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  const state = await getState();
  if (!state.isMonitoring) return;
  await runCheck({ manual: false });
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  const url = await consumeNotificationUrl(notificationId);
  await chrome.notifications.clear(notificationId).catch(() => { });
  if (url) {
    await chrome.tabs.create({ url, active: true });
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete') return;
  if (!isMyFeedUrl(tab?.url)) return;

  const state = await getState();
  const trackedChallengeIds = Array.isArray(state.challengeTabIds) ? state.challengeTabIds : [];
  if (!trackedChallengeIds.includes(tabId)) return;

  if (state.isChecking && Date.now() - (state.checkingStartedAt || 0) < STALE_CHECK_MS) {
    pendingRecoveredTabId = tabId;
    return;
  }

  await handleChallengeTabRecovered(tabId);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await getState();
  const patch = {};
  if (state.reusedTabId === tabId) patch.reusedTabId = null;
  if (state.lastFeedTabId === tabId) patch.lastFeedTabId = null;
  if (Array.isArray(state.challengeTabIds) && state.challengeTabIds.includes(tabId)) {
    patch.challengeTabIds = removeTrackedTabId(state.challengeTabIds, tabId);
  }
  if (Object.keys(patch).length > 0) {
    await updateState(patch);
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const type = message?.type;

  const handle = async () => {
    switch (type) {
      case 'GET_STATE': {
        const [state, settings] = await Promise.all([getState(), getSettings()]);
        return {
          ok: true,
          state: {
            ...state,
            seenCount: Object.keys(state.seenJobIds || {}).length
          },
          settings
        };
      }

      case 'START_MONITORING': {
        const result = await startMonitoring();
        const [state, settings] = await Promise.all([getState(), getSettings()]);
        return { ok: true, result, state: { ...state, seenCount: Object.keys(state.seenJobIds || {}).length }, settings };
      }

      case 'STOP_MONITORING': {
        await stopMonitoring();
        const [state, settings] = await Promise.all([getState(), getSettings()]);
        return { ok: true, state: { ...state, seenCount: Object.keys(state.seenJobIds || {}).length }, settings };
      }

      case 'CHECK_NOW': {
        const result = await runCheck({ manual: true });
        const [state, settings] = await Promise.all([getState(), getSettings()]);
        return { ok: result.ok !== false, result, state: { ...state, seenCount: Object.keys(state.seenJobIds || {}).length }, settings };
      }

      case 'SAVE_SETTINGS': {
        const saved = await saveSettings(message.settings || {});
        const state = await getState();
        if (state.isMonitoring) {
          await scheduleNextAlarm(saved);
        }
        const nextState = await getState();
        return { ok: true, settings: saved, state: { ...nextState, seenCount: Object.keys(nextState.seenJobIds || {}).length } };
      }

      case 'MARK_ALL_READ': {
        const nextState = await updateState({ unreadCount: 0, newJobIds: [] });
        return { ok: true, state: { ...nextState, seenCount: Object.keys(nextState.seenJobIds || {}).length } };
      }

      case 'RESET_SEEN': {
        const nextState = await updateState({
          seenJobIds: {},
          latestJobs: [],
          newJobIds: [],
          unreadCount: 0,
          lastNewCount: 0,
          totalScrapedLastRun: 0,
          statusMessage: 'Riwayat job direset. Pengecekan berikutnya akan menjadi baseline baru.'
        });
        return { ok: true, state: { ...nextState, seenCount: 0 } };
      }

      case 'TEST_SOUND': {
        return await playAlertSound();
      }

      case 'TEST_TELEGRAM': {
        const token = message.telegramBotToken ?? (await getSettings()).telegramBotToken;
        const chatId = message.telegramChatId ?? (await getSettings()).telegramChatId;
        const nowTs = Date.now();
        const sample = [{
          id: 'test-telegram',
          title: 'Test Notifikasi — Upwork Feed Radar',
          url: UPWORK_FEED_URL,
          budget: 'Hourly: $45-$70',
          experienceLevel: 'Expert',
          estTime: 'Est. Time: 3 to 6 months',
          hoursPerWeek: '30+ hrs/week',
          proposalsTier: 'Fewer than 5',
          proposalCount: 2,
          postedText: 'Posted just now',
          postedAt: nowTs,
          postedAtExact: true,
          detectedAt: nowTs,
          paymentVerified: true,
          clientRating: '5.0',
          clientLocation: 'Indonesia',
          skills: ['JavaScript', 'Node.js', 'React', 'TypeScript', 'Chrome Extension', 'REST API'],
          description: 'Ini adalah contoh pesan notifikasi detail dari ekstensi Upwork Feed Radar. Jika pesan ini tampil rapi dengan tombol Buka Job di bawah, berarti integrasi Telegram sudah siap digunakan!',
          isHiringNow: true,
          detailStatus: 'detail',
          detail: {
            requiredConnects: 9,
            availableConnects: 86,
            numberOfPositionsToHire: 1,
            questions: [
              'Ceritakan pengalaman Anda dengan Chrome Extension MV3?',
              'Kapan Anda bisa mulai mengerjakan proyek ini?'
            ],
            isFirstJobPost: false,
            client: {
              paymentVerified: true,
              phoneVerified: true,
              city: 'Sydney',
              country: 'Australia',
              offsetFromUtcMillis: 39_600_000,
              postedCount: 12,
              openCount: 1,
              totalJobsWithHires: 9,
              hireRatePercent: 75,
              totalSpent: 12500,
              avgHourlyRate: 45,
              rating: 5.0,
              feedbackCount: 8,
              memberSince: '2024-05-10T00:00:00.000Z'
            },
            activity: {
              totalApplicants: 2,
              interviews: 1,
              invitesSent: 2,
              unansweredInvites: 1,
              hires: 0,
              lastViewedAt: new Date(nowTs - 12 * 60_000).toISOString(),
              bidRange: { min: 40, avg: 55, max: 70 }
            },
            qualifications: {
              total: 6,
              matched: 6,
              unmatchedLabels: []
            }
          }
        }];
        return await sendTelegramAlert(sample, token, chatId);
      }

      case 'TEST_TELEGRAM_LOG': {
        const token = message.telegramLogBotToken ?? (await getSettings()).telegramLogBotToken;
        const chatId = message.telegramLogChatId ?? (await getSettings()).telegramLogChatId;
        return await sendTelegramSystemNotice(
          '🧪 Test Bot Log — Upwork Feed Radar',
          [
            'Ini adalah pesan uji coba untuk bot log/sistem.',
            'Semua pesan selain info job baru (gagal cek, Cloudflare challenge, retry, pulih, dan dihentikan) akan dikirim ke bot ini.',
            `Waktu: ${formatTimeHMS(Date.now())}`
          ],
          token,
          chatId,
          UPWORK_FEED_URL
        );
      }

      case 'TEST_WEBHOOK': {
        const url = message.webhookUrl ?? (await getSettings()).webhookUrl;
        const sample = [{
          id: 'test-webhook',
          title: 'Test Notifikasi — Upwork Feed Radar',
          url: UPWORK_FEED_URL,
          budget: 'Fixed-price: $1,200',
          experienceLevel: 'Intermediate',
          proposalsTier: 'Fewer than 5',
          postedText: 'Posted just now',
          description: 'Ini adalah pesan uji coba dari ekstensi Upwork Feed Radar.',
          paymentVerified: true,
          clientRating: '4.9',
          clientLocation: 'United States',
          skills: ['Node.js', 'React', 'TypeScript'],
          isHiringNow: false
        }];
        return await sendWebhookAlert(sample, url);
      }

      default:
        return { ok: false, error: `Unknown message type: ${type}` };
    }
  };

  handle()
    .then((res) => sendResponse(res))
    .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
  return true;
});
