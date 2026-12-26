export const UPWORK_FEED_URL = 'https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1';
export const DEFAULT_MAX_SEEN = 500;
export const UPWORK_SNOWFLAKE_EPOCH_MS = 1288834974657n;
export const MAX_REDIRECT_RETRIES = 10;
export const MAX_RETRY_FAILURES = MAX_REDIRECT_RETRIES;
export const REDIRECT_RETRY_DELAYS_SECONDS = [20, 30, 50, 80, 120, 170, 230, 300, 380];

export function getRedirectRetryDelaySeconds(attemptNumber) {
  const n = Math.max(1, Math.round(Number(attemptNumber) || 1));
  const idx = Math.min(n - 1, REDIRECT_RETRY_DELAYS_SECONDS.length - 1);
  return REDIRECT_RETRY_DELAYS_SECONDS[idx];
}

export const getRetryDelaySeconds = getRedirectRetryDelaySeconds;

export function formatDurationShort(totalSeconds) {
  const secs = Math.max(0, Math.round(Number(totalSeconds) || 0));
  if (secs < 60) return `${secs} detik`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem === 0 ? `${mins} menit` : `${mins} menit ${rem} detik`;
}

export function formatTimeHMS(timestamp) {
  if (timestamp == null || timestamp === '') return '';
  const d = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(d.getTime())) return '';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function decodeUpworkSnowflakeMs(id, referenceNowMs = Date.now()) {
  const raw = String(id || '').trim();
  if (!/^\d{16,20}$/.test(raw)) return null;
  try {
    const ms = Number((BigInt(raw) >> 22n) + UPWORK_SNOWFLAKE_EPOCH_MS);
    const minMs = Date.UTC(2015, 0, 1);
    const maxMs = referenceNowMs + 600_000;
    if (!Number.isFinite(ms) || ms < minMs || ms > maxMs) {
      return null;
    }
    return ms;
  } catch {
    return null;
  }
}

export function parsePostedRelativeMs(postedText) {
  const text = String(postedText || '').trim().toLowerCase();
  if (!text) return null;

  if (/\b(just now|moments ago|a few seconds ago)\b/.test(text)) {
    return { offsetMs: 15_000, toleranceMs: 180_000 };
  }

  let m = text.match(/\b(\d+)\s+seconds?\s+ago\b/);
  if (m) {
    return { offsetMs: Number.parseInt(m[1], 10) * 1000, toleranceMs: 180_000 };
  }

  if (/\ba\s+minute\s+ago\b/.test(text)) {
    return { offsetMs: 60_000, toleranceMs: 180_000 };
  }

  m = text.match(/\b(\d+)\s+minutes?\s+ago\b/);
  if (m) {
    const mins = Number.parseInt(m[1], 10);
    return { offsetMs: mins * 60_000, toleranceMs: Math.max(240_000, mins * 15_000) };
  }

  if (/\ban\s+hour\s+ago\b/.test(text)) {
    return { offsetMs: 3_600_000, toleranceMs: 3_600_000 };
  }

  m = text.match(/\b(\d+)\s+hours?\s+ago\b/);
  if (m) {
    return { offsetMs: Number.parseInt(m[1], 10) * 3_600_000, toleranceMs: 3_600_000 };
  }

  if (/\byesterday\b/.test(text)) {
    return { offsetMs: 86_400_000, toleranceMs: 86_400_000 };
  }

  m = text.match(/\b(\d+)\s+days?\s+ago\b/);
  if (m) {
    return { offsetMs: Number.parseInt(m[1], 10) * 86_400_000, toleranceMs: 86_400_000 };
  }

  return null;
}

export function resolvePostedTimestamp(job, referenceNowMs = Date.now()) {
  const snowMs = decodeUpworkSnowflakeMs(job?.id, referenceNowMs);
  const rel = parsePostedRelativeMs(job?.postedText);

  if (snowMs != null && rel != null) {
    const estMs = referenceNowMs - rel.offsetMs;
    if (Math.abs(snowMs - estMs) <= rel.toleranceMs) {
      return { postedAt: snowMs, postedAtExact: true };
    }
    return { postedAt: estMs, postedAtExact: false };
  }

  if (snowMs != null) {
    return { postedAt: snowMs, postedAtExact: true };
  }

  if (rel != null) {
    return { postedAt: referenceNowMs - rel.offsetMs, postedAtExact: false };
  }

  return { postedAt: null, postedAtExact: false };
}

export const DEFAULT_SETTINGS = {
  intervalMinutes: 3,
  jitterEnabled: true,
  tabMode: 'replace',
  autoCloseTab: false,
  reuseTab: false,
  primeTimeEnabled: false,
  primeTimeStart: '19:00',
  primeTimeEnd: '02:00',
  includeKeywords: '',
  excludeKeywords: '',
  paymentVerifiedOnly: false,
  skipApplied: true,
  notifyDesktop: true,
  notifySound: true,
  telegramBotToken: '',
  telegramChatId: '',
  telegramLogBotToken: '',
  telegramLogChatId: '',
  webhookUrl: '',
  automationServiceUrl: 'http://127.0.0.1:3210',
  automationServiceToken: ''
};

const VALID_TAB_MODES = new Set(['replace', 'autoClose', 'reuse']);

export function isMyFeedUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(String(url));
    return (
      parsed.hostname.toLowerCase() === 'www.upwork.com' &&
      /^\/nx\/(?:s\/)?find-work\/my-feed\/?$/i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}

export function isUpworkDomainUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || raw.toLowerCase() === 'about:blank') return false;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'upwork.com' ||
      host.endsWith('.upwork.com') ||
      host === 'cloudflare.com' ||
      host.endsWith('.cloudflare.com')
    );
  } catch {
    return false;
  }
}

export function isUpworkOrChallengeUrl(url) {
  const raw = String(url || '').trim();
  if (!raw || raw.toLowerCase() === 'about:blank') return true;
  return isUpworkDomainUrl(raw);
}

export function getCandidateRecoveryTabIds(challengeTabIds, openFeedTabIds, lastFeedTabId = null) {
  const result = [];
  const challengeList = Array.isArray(challengeTabIds) ? challengeTabIds : [];
  for (const id of challengeList) {
    if (Number.isInteger(id) && !result.includes(id)) {
      result.push(id);
    }
  }
  const feedList = Array.isArray(openFeedTabIds) ? openFeedTabIds : [];
  for (const id of feedList) {
    if (Number.isInteger(id) && id !== lastFeedTabId && !result.includes(id)) {
      result.push(id);
    }
  }
  return result;
}

export function addTrackedTabId(list, tabId) {
  const ids = Array.isArray(list) ? list.filter((id) => Number.isInteger(id)) : [];
  const result = [];
  for (const id of ids) {
    if (!result.includes(id)) result.push(id);
  }
  if (Number.isInteger(tabId) && !result.includes(tabId)) {
    result.push(tabId);
  }
  return result;
}

export function removeTrackedTabId(list, tabId) {
  if (!Array.isArray(list)) return [];
  return list.filter((id) => Number.isInteger(id) && id !== tabId);
}

export function mergeSettings(partial) {
  const merged = { ...DEFAULT_SETTINGS, ...(partial || {}) };
  const interval = Number(merged.intervalMinutes);
  merged.intervalMinutes = Number.isFinite(interval) ? Math.min(60, Math.max(1, Math.round(interval))) : DEFAULT_SETTINGS.intervalMinutes;
  merged.jitterEnabled = Boolean(merged.jitterEnabled);
  const tabMode = VALID_TAB_MODES.has(merged.tabMode) ? merged.tabMode : 'replace';
  merged.tabMode = tabMode;
  merged.reuseTab = tabMode === 'reuse';
  merged.autoCloseTab = tabMode === 'autoClose';
  merged.primeTimeEnabled = Boolean(merged.primeTimeEnabled);
  merged.primeTimeStart = normalizeTimeString(merged.primeTimeStart, DEFAULT_SETTINGS.primeTimeStart);
  merged.primeTimeEnd = normalizeTimeString(merged.primeTimeEnd, DEFAULT_SETTINGS.primeTimeEnd);
  merged.includeKeywords = String(merged.includeKeywords || '').trim();
  merged.excludeKeywords = String(merged.excludeKeywords || '').trim();
  merged.paymentVerifiedOnly = Boolean(merged.paymentVerifiedOnly);
  merged.skipApplied = Boolean(merged.skipApplied);
  merged.notifyDesktop = Boolean(merged.notifyDesktop);
  merged.notifySound = Boolean(merged.notifySound);
  merged.telegramBotToken = String(merged.telegramBotToken || '').trim();
  merged.telegramChatId = String(merged.telegramChatId || '').trim();
  merged.telegramLogBotToken = String(merged.telegramLogBotToken || '').trim();
  merged.telegramLogChatId = String(merged.telegramLogChatId || '').trim();
  merged.webhookUrl = String(merged.webhookUrl || '').trim();
  merged.automationServiceUrl = normalizeAutomationServiceUrl(
    merged.automationServiceUrl,
    DEFAULT_SETTINGS.automationServiceUrl
  );
  merged.automationServiceToken = String(merged.automationServiceToken || '').trim();
  return merged;
}

export function normalizeAutomationServiceUrl(value, fallback = 'http://127.0.0.1:3210') {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'http:' || (host !== '127.0.0.1' && host !== 'localhost')) {
      return fallback;
    }
    return parsed.origin.replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}

export function normalizeTimeString(value, fallback = '19:00') {
  const match = String(value || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const hh = Number.parseInt(match[1], 10);
  const mm = Number.parseInt(match[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

export function parseKeywords(raw) {
  return String(raw || '')
    .split(/[\n,]+/)
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);
}

export function matchesFilters(job, settings) {
  if (!job) return false;
  const cfg = settings || DEFAULT_SETTINGS;

  if (cfg.skipApplied && job.isApplied) {
    return false;
  }

  if (cfg.paymentVerifiedOnly && job.paymentVerified !== true) {
    return false;
  }

  const haystack = [
    job.title,
    job.description,
    Array.isArray(job.skills) ? job.skills.join(' ') : '',
    job.budget,
    job.clientLocation
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();

  const excludes = parseKeywords(cfg.excludeKeywords);
  for (const kw of excludes) {
    if (haystack.includes(kw)) {
      return false;
    }
  }

  const includes = parseKeywords(cfg.includeKeywords);
  if (includes.length > 0) {
    return includes.some((kw) => haystack.includes(kw));
  }

  return true;
}

export function diffJobs(scrapedJobs, seenJobMap, isInitialBaseline = false, nowMs = Date.now()) {
  const safeJobs = Array.isArray(scrapedJobs) ? scrapedJobs : [];
  const nextSeen = { ...(seenJobMap && typeof seenJobMap === 'object' ? seenJobMap : {}) };
  const newJobs = [];
  const baseline = Boolean(isInitialBaseline) || Object.keys(nextSeen).length === 0;

  for (const job of safeJobs) {
    if (!job || !job.id) continue;
    if (!(job.id in nextSeen)) {
      nextSeen[job.id] = nowMs;
      if (!baseline) {
        newJobs.push(job);
      }
    }
  }

  return {
    newJobs,
    nextSeen,
    wasBaseline: baseline
  };
}

export function pruneSeenMap(seenMap, maxEntries = DEFAULT_MAX_SEEN) {
  const entries = Object.entries(seenMap && typeof seenMap === 'object' ? seenMap : {});
  if (entries.length <= maxEntries) {
    return Object.fromEntries(entries);
  }
  entries.sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
  return Object.fromEntries(entries.slice(0, maxEntries));
}

function timeToMinutes(hhmm) {
  const normalized = normalizeTimeString(hhmm, '00:00');
  const [hh, mm] = normalized.split(':').map((n) => Number.parseInt(n, 10));
  return hh * 60 + mm;
}

export function isWithinPrimeTime(nowDate, settings) {
  const cfg = settings || DEFAULT_SETTINGS;
  if (!cfg.primeTimeEnabled) return true;

  const date = nowDate instanceof Date ? nowDate : new Date(nowDate);
  const current = date.getHours() * 60 + date.getMinutes();
  const start = timeToMinutes(cfg.primeTimeStart);
  const end = timeToMinutes(cfg.primeTimeEnd);

  if (start === end) return true;
  if (start < end) {
    return current >= start && current < end;
  }
  // Overnight window (e.g. 19:00 -> 02:00)
  return current >= start || current < end;
}

export function computeNextDelayMinutes(settings, randomFn = Math.random) {
  const cfg = mergeSettings(settings);
  const baseMinutes = cfg.intervalMinutes;
  if (!cfg.jitterEnabled) {
    return baseMinutes;
  }
  const r = typeof randomFn === 'function' ? randomFn() : Math.random();
  const jitterSeconds = 5 + r * 20; // +5 to +25 seconds
  return baseMinutes + jitterSeconds / 60;
}
