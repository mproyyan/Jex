import {
  DEFAULT_MAX_SEEN,
  DEFAULT_SETTINGS,
  MAX_RETRY_FAILURES,
  UPWORK_FEED_URL,
  addTrackedTabId,
  buildIncognitoJobDetailUrl,
  computeNextDelayMinutes,
  diffJobs,
  formatDurationShort,
  formatTimeHMS,
  getCandidateRecoveryTabIds,
  getRetryDelaySeconds,
  isJobDetailUrl,
  isMyFeedUrl,
  isUpworkDomainUrl,
  isUpworkOrChallengeUrl,
  isWithinPrimeTime,
  matchesFilters,
  mergeJobWithDetail,
  mergeSettings,
  passesSemanticPreFilter,
  pruneSeenMap,
  removeTrackedTabId,
  resolvePostedTimestamp
} from './lib/logic.js';
import {
  consumeNotificationUrl,
  dispatchAlerts,
  formatDetailFailureNotice,
  playAlertSound,
  sendTelegramAlert,
  sendTelegramSystemNotice,
  sendWebhookAlert,
  showSystemDesktopNotification
} from './lib/notifier.js';
import {
  isSemanticConfigured,
  scoreJobsWithMatcher,
  testMatcherConnection,
  testSinglePair
} from './lib/semanticMatcher.js';
import {
  buildDetailFailureRunLog,
  enqueueFailedJobs,
  flushSupabaseQueue,
  getSupabaseQueue,
  isSupabaseConfigured,
  selectJobsForUpload,
  sendSupabaseRunLog,
  testSupabaseConnection,
  uploadJobsToSupabase
} from './lib/supabaseUploader.js';

const ALARM_NAME = 'upwork-feed-check';
const STATE_KEY = 'radarState';
const SETTINGS_KEY = 'radarSettings';
const STALE_CHECK_MS = 70_000;
const TAB_LOAD_TIMEOUT_MS = 25_000;
const MAX_STORED_LATEST_JOBS = 50;
const MAX_DETAIL_FETCH_PER_RUN = 5;

let pendingRecoveredTabId = null;

// Tab detail job yang sengaja dipertahankan setelah seluruh percobaan gagal.
const retainedDetailTabIds = new Set();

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
  lastRedirectUrl: '',
  lastSupabaseSyncAt: null,
  lastSupabaseError: '',
  supabasePendingCount: 0
};

function getExtensionVersion() {
  try {
    return chrome.runtime.getManifest?.()?.version || '';
  } catch {
    return '';
  }
}

async function syncCheckToSupabase({
  scrapedJobs,
  rawNewJobs,
  filteredNewJobs,
  wasBaseline,
  settings,
  runMeta,
  prevSyncAt = null
}) {
  try {
    if (!isSupabaseConfigured(settings)) {
      const pending = await getSupabaseQueue().catch(() => []);
      return {
        skipped: true,
        lastSupabaseSyncAt: prevSyncAt,
        lastSupabaseError: '',
        supabasePendingCount: pending.length
      };
    }

    const extensionVersion = getExtensionVersion();
    const flushRes = await flushSupabaseQueue({ settings, extensionVersion }).catch((err) => ({
      ok: false,
      flushedCount: 0,
      pendingCount: 0,
      error: String(err?.message || err || 'Gagal sync antrean Supabase.')
    }));

    const { jobs, recordSnapshots } = selectJobsForUpload({
      scrapedJobs,
      rawNewJobs,
      filteredNewJobs,
      wasBaseline,
      settings
    });

    let lastSupabaseSyncAt = flushRes.flushedCount > 0 ? Date.now() : prevSyncAt;
    let lastSupabaseError = flushRes.ok ? '' : String(flushRes.error || '');

    if (jobs.length > 0 || settings.supabaseLogRuns) {
      const uploadRes = await uploadJobsToSupabase({
        jobs,
        run: runMeta,
        settings,
        extensionVersion,
        recordSnapshots
      });

      if (uploadRes.ok) {
        lastSupabaseSyncAt = Date.now();
        if (flushRes.ok) {
          lastSupabaseError = '';
        }
      } else {
        if (jobs.length > 0) {
          await enqueueFailedJobs(jobs).catch(() => {});
        }
        lastSupabaseError = String(uploadRes.error || 'Gagal mengunggah ke Supabase.');
      }
    }

    const pending = await getSupabaseQueue().catch(() => []);
    return {
      skipped: false,
      lastSupabaseSyncAt,
      lastSupabaseError,
      supabasePendingCount: pending.length
    };
  } catch (err) {
    const pending = await getSupabaseQueue().catch(() => []);
    return {
      skipped: false,
      lastSupabaseSyncAt: prevSyncAt,
      lastSupabaseError: String(err?.message || err || 'Gagal sinkronisasi Supabase.'),
      supabasePendingCount: pending.length
    };
  }
}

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
      if (
        tab.id != null &&
        tab.id !== keepTabId &&
        !retainedDetailTabIds.has(tab.id) &&
        isUpworkDomainUrl(tab.url)
      ) {
        idsToClose.add(tab.id);
      }
    }
  } catch {
    // Ignore query errors
  }

  const tracked = Array.isArray(trackedTabIds) ? trackedTabIds : [];
  for (const id of tracked) {
    if (id == null || id === keepTabId || retainedDetailTabIds.has(id) || idsToClose.has(id)) continue;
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
    const failureStatus = isChallenge ? 'challenge_detected' : (isRedirect ? 'redirected' : 'error');
    await updateState({
      isChecking: false,
      checkingStartedAt: 0,
      lastCheckAt: nowDone,
      status: failureStatus,
      lastRedirectUrl: cleanUrl,
      challengeTabIds: nextChallengeTabIds,
      statusMessage: `${cleanReason} Aktifkan pemantauan untuk retry otomatis.`,
      lastNewCount: 0
    });
    void sendSupabaseRunLog({
      run: {
        startedAt: curState.checkingStartedAt || nowDone,
        finishedAt: nowDone,
        status: failureStatus,
        recoveredFromChallenge: false,
        isBaseline: false,
        totalScraped: 0,
        rawNewCount: 0,
        matchedFilterCount: 0,
        detailFetchedCount: 0,
        tabMode: settings.tabMode || 'replace',
        detailFetchMode: settings.detailFetchMode || 'incognito',
        errorMessage: cleanReason,
        redirectUrl: cleanUrl || null
      },
      settings,
      extensionVersion: getExtensionVersion()
    }).catch(() => {});
    return {
      shouldCloseTab: false,
      skipDefaultReschedule: false,
      response: {
        ok: false,
        status: failureStatus,
        error: cleanReason,
        url: cleanUrl
      }
    };
  }

  const nextFailures = getFailureCount(curState) + 1;
  const failureStatus = nextFailures >= MAX_RETRY_FAILURES
    ? 'retry_limit'
    : (isChallenge ? 'challenge_detected' : (isRedirect ? 'redirected' : 'error'));
  void sendSupabaseRunLog({
    run: {
      startedAt: curState.checkingStartedAt || nowDone,
      finishedAt: nowDone,
      status: failureStatus,
      recoveredFromChallenge: false,
      isBaseline: false,
      totalScraped: 0,
      rawNewCount: 0,
      matchedFilterCount: 0,
      detailFetchedCount: 0,
      tabMode: settings.tabMode || 'replace',
      detailFetchMode: settings.detailFetchMode || 'incognito',
      errorMessage: cleanReason,
      redirectUrl: cleanUrl || null
    },
    settings,
    extensionVersion: getExtensionVersion()
  }).catch(() => {});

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

async function scrapeJobDetailInTab(tabId, { isLoggedInMode = false } = {}) {
  await waitForTabComplete(tabId, 20_000);

  const loadedTab = await chrome.tabs.get(tabId);
  const loadedUrl = String(loadedTab?.url || '');
  if (!isJobDetailUrl(loadedUrl)) {
    return {
      ok: false,
      isRedirect: true,
      redirectUrl: loadedUrl,
      reason: `Halaman detail ter-redirect ke ${summarizeShortUrl(loadedUrl)}.`
    };
  }

  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['lib/parser.js']
  });

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    args: [Boolean(isLoggedInMode)],
    func: async (loggedIn) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const parser = globalThis.UpworkFeedParser;
      if (!parser || typeof parser.extractJobDetailFromJobPage !== 'function') {
        return { ok: false, reason: 'Fungsi extractJobDetailFromJobPage tidak tersedia.' };
      }

      function detectChallenge() {
        const title = String(document.title || '').toLowerCase();
        const bodyText = String(document.body?.innerText || '').slice(0, 2000).toLowerCase();
        const hasCloudflareFrame = Boolean(
          document.querySelector(
            'iframe[src*="challenges.cloudflare.com"], #challenge-running, #cf-challenge-running, #challenge-stage, #challenge-form, .cf-turnstile, .cf-browser-verification'
          )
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
        return hasCloudflareFrame || challengeText;
      }

      if (detectChallenge()) {
        return {
          ok: false,
          isChallenge: true,
          abortBatch: true,
          redirectUrl: location.href,
          reason: 'Cloudflare challenge terdeteksi pada halaman detail job.'
        };
      }

      const started = Date.now();
      while (Date.now() - started < 5_000) {
        if (detectChallenge()) {
          return {
            ok: false,
            isChallenge: true,
            abortBatch: true,
            redirectUrl: location.href,
            reason: 'Cloudflare challenge terdeteksi pada halaman detail job.'
          };
        }

        const hasPayload = Boolean(
          document.getElementById('__NUXT_DATA__') ||
          document.querySelector('[data-test="about-client-container"]') ||
          document.querySelector('[data-test="Description"]') ||
          document.querySelector('.cfe-about-client-v2')
        );
        if (hasPayload) {
          if (loggedIn) {
            const hydrateStart = Date.now();
            while (Date.now() - hydrateStart < 1_000) {
              const hasClient = Boolean(document.querySelector('[data-test="about-client-container"]'));
              const hasConnects = /Send a proposal for:\s*\d+\s*Connects?/i.test(String(document.body?.innerText || ''));
              if (hasClient && hasConnects) break;
              await wait(200);
            }
          }
          await wait(250);
          const detail = parser.extractJobDetailFromJobPage(document);
          if (detail) {
            return { ok: true, detail };
          }
        }
        await wait(250);
      }

      const finalDetail = parser.extractJobDetailFromJobPage(document);
      if (finalDetail) {
        return { ok: true, detail: finalDetail };
      }
      return { ok: false, reason: 'Detail job tidak ditemukan pada halaman.' };
    }
  });

  const payload = results?.[0]?.result;
  if (!payload) {
    return { ok: false, reason: 'Gagal mengeksekusi script pembaca detail job.' };
  }
  return payload;
}

async function fetchJobDetailWithRetries(job, mode) {
  const startedAt = Date.now();
  const detailUrl = buildIncognitoJobDetailUrl(job);
  if (!detailUrl) {
    return {
      ok: false,
      reason: 'URL detail job tidak valid.',
      attempts: 0,
      detailUrl: '',
      startedAt,
      finishedAt: Date.now()
    };
  }

  // Kedua mode menggunakan alur yang sama: maksimal empat tab percobaan,
  // tab lama tetap terbuka selama retry, dan baru ditutup jika ada sukses.
  const maxAttempts = 4;
  const attemptTabIds = [];
  let lastResult = { ok: false, reason: 'Detail job gagal diambil.' };
  const isIncognito = mode === 'incognito';

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let tabId = null;

    try {
      if (isIncognito) {
        const win = await chrome.windows.create({
          url: detailUrl,
          incognito: true,
          focused: false
        });
        tabId = win?.tabs?.[0]?.id ?? null;
      } else {
        const tab = await chrome.tabs.create({ url: detailUrl, active: false });
        tabId = tab?.id ?? null;
      }

      if (tabId == null) {
        lastResult = {
          ok: false,
          reason: `Gagal membuka tab ${isIncognito ? 'incognito' : 'normal'} untuk detail job.`
        };
      } else {
        attemptTabIds.push(tabId);
        const result = await scrapeJobDetailInTab(tabId, {
          isLoggedInMode: !isIncognito
        });

        if (result?.ok && result.detail) {
          // Tutup seluruh tab milik rangkaian percobaan job ini hanya setelah
          // detail berhasil diperoleh.
          await Promise.allSettled(attemptTabIds.map((id) => chrome.tabs.remove(id)));
          for (const id of attemptTabIds) retainedDetailTabIds.delete(id);
          return result;
        }

        lastResult = result || { ok: false, reason: 'Tidak ada hasil dari parser detail job.' };
      }
    } catch (err) {
      lastResult = {
        ok: false,
        reason: String(err?.message || err || `Gagal membuka tab detail job (${mode}).`)
      };
    }

    if (attempt < maxAttempts) {
      // Beri waktu 3 detik sebelum membuka URL yang sama di tab baru.
      // Tab sebelumnya (termasuk tab Cloudflare) sengaja tidak ditutup.
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }

  // Semua percobaan gagal: tutup seluruh tab dari rangkaian percobaan job ini,
  // lalu kembalikan hasil gagal agar enrichNewJobs memakai data fallback job.
  await Promise.allSettled(attemptTabIds.map((id) => chrome.tabs.remove(id)));
  for (const id of attemptTabIds) retainedDetailTabIds.delete(id);

  return {
    ...lastResult,
    ok: false,
    abortBatch: false,
    attempts: maxAttempts,
    detailUrl,
    startedAt,
    finishedAt: Date.now(),
    retainedTabIds: []
  };
}

async function logDetailScrapeFailures({ detailFailures, targetCount, settings, tabMode }) {
  try {
    const list = Array.isArray(detailFailures) ? detailFailures.filter(Boolean) : [];
    if (list.length === 0) return;

    const tasks = [];

    if (settings.telegramLogBotToken && settings.telegramLogChatId) {
      const notice = formatDetailFailureNotice(list, {
        mode: settings.detailFetchMode || 'incognito',
        targetCount,
        timestampMs: Date.now()
      });
      if (notice) {
        tasks.push(
          sendTelegramSystemNotice(
            notice.title,
            notice.lines,
            settings.telegramLogBotToken,
            settings.telegramLogChatId,
            notice.actionUrl,
            notice.actionLabel
          ).catch(() => {})
        );
      }
    }

    if (isSupabaseConfigured(settings) && settings.supabaseLogRuns) {
      const extensionVersion = getExtensionVersion();
      for (const failure of list) {
        const run = buildDetailFailureRunLog(failure, { settings, tabMode });
        tasks.push(
          sendSupabaseRunLog({
            run,
            settings,
            extensionVersion
          }).catch(() => {})
        );
      }
    }

    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  } catch {
    // Never let failure logging interrupt job alerts or main sync
  }
}

async function enrichNewJobs(newJobs, settings) {
  const list = Array.isArray(newJobs) ? newJobs : [];
  const enrichedJobs = [...list];
  const enrichedMap = new Map();
  const mode = settings?.detailFetchMode || 'incognito';
  const targetCount = Math.min(list.length, MAX_DETAIL_FETCH_PER_RUN);
  let detailSucceededCount = 0;
  const detailFailures = [];

  if (list.length === 0 || mode === 'off') {
    return {
      enrichedJobs,
      enrichedMap,
      detailSucceededCount: 0,
      detailFailures,
      targetCount: 0,
      incognitoNotAllowed: false
    };
  }

  if (mode === 'incognito') {
    let allowed = false;
    try {
      allowed = await chrome.extension.isAllowedIncognitoAccess();
    } catch {
      allowed = false;
    }
    if (!allowed) {
      for (let i = 0; i < list.length; i += 1) {
        const fallback = { ...list[i], detailFetched: false };
        enrichedJobs[i] = fallback;
        enrichedMap.set(list[i].id, fallback);
      }
      const nowTs = Date.now();
      detailFailures.push({
        jobId: list[0]?.id || '',
        jobTitle: list.length === 1 ? (list[0]?.title || '') : `${targetCount} job baru`,
        jobUrl: list.length === 1 ? (list[0]?.url || '') : '',
        mode,
        reason: 'Izin "Allow in Incognito" belum diaktifkan untuk ekstensi.',
        isChallenge: false,
        isRedirect: false,
        isIncognitoNotAllowed: true,
        redirectUrl: '',
        attempts: 0,
        startedAt: nowTs,
        finishedAt: nowTs
      });
      return {
        enrichedJobs,
        enrichedMap,
        detailSucceededCount: 0,
        detailFailures,
        targetCount,
        incognitoNotAllowed: true
      };
    }
  }

  const modeLabel = mode === 'normal' ? 'browser normal' : 'incognito';
  let abortRemaining = false;

  for (let i = 0; i < targetCount; i += 1) {
    const job = list[i];
    if (abortRemaining) {
      const nowTs = Date.now();
      const fallback = { ...job, detailFetched: false };
      enrichedJobs[i] = fallback;
      enrichedMap.set(job.id, fallback);
      detailFailures.push({
        jobId: job?.id || '',
        jobTitle: job?.title || '',
        jobUrl: job?.url || '',
        mode,
        reason: 'Dibatalkan karena percobaan sebelumnya terkena Cloudflare challenge.',
        isChallenge: true,
        isRedirect: false,
        isIncognitoNotAllowed: false,
        redirectUrl: '',
        attempts: 0,
        startedAt: nowTs,
        finishedAt: nowTs
      });
      continue;
    }

    await updateState({
      checkingStartedAt: Date.now(),
      statusMessage: `Mengambil detail job baru via ${modeLabel} (${i + 1}/${targetCount})...`
    });

    const attemptStartedAt = Date.now();
    // Mode normal dan incognito memakai strategi retry serta pengelolaan tab
    // yang identik; perbedaannya hanya cara membuka tab dan status login.
    const res = await fetchJobDetailWithRetries(job, mode);

    if (res.ok && res.detail) {
      const merged = mergeJobWithDetail(job, res.detail);
      enrichedJobs[i] = merged;
      enrichedMap.set(job.id, merged);
      detailSucceededCount += 1;
    } else {
      const fallback = { ...job, detailFetched: false };
      enrichedJobs[i] = fallback;
      enrichedMap.set(job.id, fallback);
      detailFailures.push({
        jobId: job?.id || '',
        jobTitle: job?.title || '',
        jobUrl: res.detailUrl || job?.url || '',
        mode,
        reason: String(res.reason || 'Detail job gagal diambil.'),
        isChallenge: Boolean(res.isChallenge),
        isRedirect: Boolean(res.isRedirect),
        isIncognitoNotAllowed: false,
        redirectUrl: String(res.redirectUrl || ''),
        attempts: typeof res.attempts === 'number' ? res.attempts : 0,
        startedAt: res.startedAt || attemptStartedAt,
        finishedAt: res.finishedAt || Date.now()
      });
      if (res.abortBatch) {
        abortRemaining = true;
      }
    }

    if (i < targetCount - 1 && !abortRemaining) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }

  return {
    enrichedJobs,
    enrichedMap,
    detailSucceededCount,
    detailFailures,
    targetCount,
    incognitoNotAllowed: false
  };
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
  let scrapedJobs = rawScrapedJobs.map((job) => {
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
  let filteredNewJobs = wasBaseline ? [] : rawNewJobs.filter((job) => matchesFilters(job, settings));
  let detailFetchedCount = 0;
  let detailFailures = [];
  let detailTargetCount = 0;

  if (!wasBaseline && filteredNewJobs.length > 0) {
    try {
      const {
        enrichedJobs,
        enrichedMap,
        detailSucceededCount,
        detailFailures: failures,
        targetCount
      } = await enrichNewJobs(filteredNewJobs, settings);
      filteredNewJobs = enrichedJobs;
      detailFetchedCount = detailSucceededCount;
      detailFailures = Array.isArray(failures) ? failures : [];
      detailTargetCount = targetCount;
      if (enrichedMap.size > 0) {
        scrapedJobs = scrapedJobs.map((job) => enrichedMap.get(job.id) || job);
      }
    } catch (err) {
      const nowTs = Date.now();
      detailFailures = [{
        jobId: filteredNewJobs[0]?.id || '',
        jobTitle: filteredNewJobs.length === 1 ? (filteredNewJobs[0]?.title || '') : `${filteredNewJobs.length} job baru`,
        jobUrl: filteredNewJobs.length === 1 ? (filteredNewJobs[0]?.url || '') : '',
        mode: settings.detailFetchMode || 'incognito',
        reason: String(err?.message || err || 'Error tak terduga saat mengambil detail job.'),
        isChallenge: false,
        isRedirect: false,
        isIncognitoNotAllowed: false,
        redirectUrl: '',
        attempts: 0,
        startedAt: nowTs,
        finishedAt: nowTs
      }];
      // Fallback to My Feed data without failing the overall check
    }
  }

  if (detailFailures.length > 0) {
    await logDetailScrapeFailures({
      detailFailures,
      targetCount: detailTargetCount,
      settings,
      tabMode
    });
  }

  const supabaseSync = await syncCheckToSupabase({
    scrapedJobs,
    rawNewJobs,
    filteredNewJobs,
    wasBaseline,
    settings,
    runMeta: {
      startedAt: currentState.checkingStartedAt || scrapedAt,
      finishedAt: Date.now(),
      status: 'ok',
      recoveredFromChallenge: Boolean(recoveredFromChallenge),
      isBaseline: Boolean(wasBaseline),
      totalScraped: scrapedJobs.length,
      rawNewCount: rawNewJobs.length,
      matchedFilterCount: filteredNewJobs.length,
      detailFetchedCount,
      tabMode,
      detailFetchMode: settings.detailFetchMode || 'incognito',
      errorMessage: null,
      redirectUrl: null
    },
    prevSyncAt: currentState.lastSupabaseSyncAt ?? null
  });

  // Semantic scoring runs strictly AFTER syncCheckToSupabase() so Supabase payloads stay 100% untouched.
  if (!wasBaseline && filteredNewJobs.length > 0 && isSemanticConfigured(settings)) {
    const matcherEligibleJobs = filteredNewJobs.filter((job) => passesSemanticPreFilter(job, settings));
    if (matcherEligibleJobs.length > 0) {
      const semanticRes = await scoreJobsWithMatcher(matcherEligibleJobs, settings);
      if (semanticRes.ok && !semanticRes.skipped) {
        const scoredMap = new Map(semanticRes.jobsWithMatch.map((j) => [j.id, j]));
        filteredNewJobs = filteredNewJobs.map((job) => scoredMap.get(job.id) || job);
        scrapedJobs = scrapedJobs.map((job) => scoredMap.get(job.id) || job);
      } else if (!semanticRes.ok && settings.telegramLogBotToken && settings.telegramLogChatId) {
        const failAction = settings.semanticFailOpen
          ? 'Notifikasi tetap dikirim ke Bot Job Reguler (fail-open).'
          : 'Pengecekan semantic dilewati untuk run ini.';
        await sendTelegramSystemNotice(
          '⚠️ Semantic Matcher Tidak Terjangkau',
          [
            `Error: ${semanticRes.error}`,
            failAction,
            `Waktu: ${formatTimeHMS(Date.now())}`
          ],
          settings.telegramLogBotToken,
          settings.telegramLogChatId,
          UPWORK_FEED_URL
        ).catch(() => {});
      }
    }
  }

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
    alertResults = await dispatchAlerts(filteredNewJobs, settings);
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
    lastSupabaseSyncAt: supabaseSync.lastSupabaseSyncAt,
    lastSupabaseError: supabaseSync.lastSupabaseError,
    supabasePendingCount: supabaseSync.supabasePendingCount,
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
          projectType: 'Ongoing project',
          locationScope: 'Worldwide',
          connectsRequired: 9,
          availableConnects: 86,
          proposalsTier: 'Fewer than 5',
          proposalCount: 2,
          interviewsCount: 0,
          invitesSent: 1,
          unansweredInvites: 1,
          hiresCount: 0,
          lastViewedByClient: '5 min ago',
          postedText: 'Posted just now',
          postedAt: nowTs,
          postedAtExact: true,
          detectedAt: nowTs,
          paymentVerified: true,
          phoneVerified: true,
          clientRating: '5.0',
          clientLocation: 'Indonesia',
          clientLocalTime: '5:46 PM',
          clientTotalSpent: '$12K total spent',
          clientHires: '5 hires, 1 active',
          clientHireRate: '75% hire rate, 1 open job',
          clientMemberSince: 'Member since Jan 10, 2024',
          clientHistoryCount: 2,
          clientHistory: [
            {
              title: 'Full-Stack Web Dashboard',
              rating: '5.0',
              feedback: 'Clear communication and fast feedback throughout the project.',
              freelancerName: 'Alex B.',
              ratingToFreelancer: '5.0',
              feedbackToFreelancer: 'Great work and very reliable.',
              dateRange: 'May 2026 - Jul 2026',
              stats: 'Fixed-price $1,200.00'
            }
          ],
          skills: ['JavaScript', 'Node.js', 'React', 'TypeScript', 'Chrome Extension', 'REST API'],
          preferredQualifications: [
            { label: 'Location', value: 'Indonesia', met: true }
          ],
          screeningQuestions: [
            'Bagikan contoh proyek serupa yang pernah Anda kerjakan.',
            'Kapan Anda bisa mulai dan berapa jam per minggu yang tersedia?'
          ],
          description: 'Ini adalah contoh pesan notifikasi detail dari ekstensi Upwork Feed Radar. Jika pesan ini tampil rapi dengan tombol Buka Job di bawah, berarti integrasi Telegram sudah siap digunakan!',
          isHiringNow: true,
          detailFetched: true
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

      case 'TEST_TELEGRAM_MATCHED': {
        const settings = await getSettings();
        const token = message.telegramMatchedBotToken ?? settings.telegramMatchedBotToken;
        const chatId = message.telegramMatchedChatId ?? settings.telegramMatchedChatId;
        const thresholdPct = Math.round((settings.semanticThreshold ?? 0.70) * 100);
        const sample = [{
          id: 'test-telegram-matched',
          title: 'Test Job Match — Upwork Feed Radar',
          url: UPWORK_FEED_URL,
          budget: 'Fixed-price: $1,500',
          experienceLevel: 'Intermediate',
          projectType: 'One-time project',
          locationScope: 'Worldwide',
          postedText: 'Posted just now',
          description: `Ini adalah pesan uji coba untuk Bot Matched Job (score >= ${thresholdPct}%).`,
          paymentVerified: true,
          skills: ['Laravel', 'Web Development', 'E-Commerce'],
          semanticMatch: {
            score: 0.84,
            scorePercent: 84,
            matched: true,
            bestExperience: 'Built custom e-commerce websites and online storefronts for selling physical brand products using PHP Laravel, Vue, TypeScript, and Tailwind CSS.'
          },
          detailFetched: true
        }];
        return await sendTelegramAlert(sample, token, chatId);
      }

      case 'TEST_SEMANTIC_MATCHER': {
        const settings = await getSettings();
        const endpoint = message.semanticEndpoint ?? settings.semanticEndpoint;
        return await testMatcherConnection(endpoint);
      }

      case 'TEST_SEMANTIC_PAIR': {
        const settings = await getSettings();
        const merged = mergeSettings({
          ...settings,
          semanticEndpoint: message.semanticEndpoint ?? settings.semanticEndpoint,
          semanticThreshold: message.semanticThreshold ?? settings.semanticThreshold,
          semanticExperiences: message.semanticExperiences ?? settings.semanticExperiences,
          semanticNegatives: message.semanticNegatives ?? settings.semanticNegatives
        });
        return await testSinglePair(
          {
            title: message.title,
            description: message.description,
            skills: message.skills
          },
          merged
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
          projectType: 'Ongoing project',
          locationScope: 'Worldwide',
          connectsRequired: 9,
          proposalsTier: 'Fewer than 5',
          interviewsCount: 0,
          invitesSent: 0,
          hiresCount: 0,
          lastViewedByClient: '10 min ago',
          postedText: 'Posted just now',
          description: 'Ini adalah pesan uji coba dari ekstensi Upwork Feed Radar.',
          paymentVerified: true,
          phoneVerified: true,
          clientRating: '4.9',
          clientLocation: 'United States',
          clientLocalTime: '9:15 AM',
          clientTotalSpent: '$8K total spent',
          clientHires: '4 hires, 1 active',
          clientHireRate: '60% hire rate, 2 open jobs',
          clientMemberSince: 'Member since Mar 5, 2023',
          clientHistoryCount: 1,
          clientHistory: [
            {
              title: 'React Admin Portal',
              rating: '5.0',
              feedback: 'Great client to work with.',
              dateRange: 'Apr 2026 - Jun 2026',
              stats: 'Fixed-price $800.00'
            }
          ],
          skills: ['Node.js', 'React', 'TypeScript'],
          preferredQualifications: [
            { label: 'Job Success Score', value: 'At least 90%', met: true }
          ],
          screeningQuestions: [
            'Share links to 2 similar projects you have built.'
          ],
          isHiringNow: false,
          detailFetched: true
        }];
        return await sendWebhookAlert(sample, url);
      }

      case 'TEST_SUPABASE': {
        const settings = await getSettings();
        const url = message.supabaseIngestUrl ?? settings.supabaseIngestUrl;
        const key = message.supabaseIngestKey ?? settings.supabaseIngestKey;
        return await testSupabaseConnection(url, key);
      }

      case 'FLUSH_SUPABASE_QUEUE': {
        const [settings, state] = await Promise.all([getSettings(), getState()]);
        const flushRes = await flushSupabaseQueue({
          settings,
          extensionVersion: getExtensionVersion()
        });
        const nextState = await updateState({
          lastSupabaseSyncAt: flushRes.flushedCount > 0 ? Date.now() : (state.lastSupabaseSyncAt ?? null),
          lastSupabaseError: flushRes.ok ? '' : String(flushRes.error || ''),
          supabasePendingCount: flushRes.pendingCount ?? 0
        });
        return {
          ok: flushRes.ok,
          flushedCount: flushRes.flushedCount,
          pendingCount: flushRes.pendingCount,
          error: flushRes.error,
          state: { ...nextState, seenCount: Object.keys(nextState.seenJobIds || {}).length }
        };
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
