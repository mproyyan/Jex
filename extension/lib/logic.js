export const UPWORK_FEED_URL = 'https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1';
export const DEFAULT_MAX_SEEN = 500;
export const UPWORK_SNOWFLAKE_EPOCH_MS = 1288834974657n;

export function buildIncognitoJobDetailUrl(job) {
  const rawUrl = String(job?.url || '').trim();
  const rawId = String(job?.id || '').trim();
  let cipher = '';

  if (rawUrl) {
    const match = rawUrl.match(/(~[0-9a-zA-Z]+)/);
    if (match && match[1]) {
      cipher = match[1];
    }
  }

  if (!cipher && /^\d+$/.test(rawId)) {
    cipher = `~02${rawId}`;
  }

  if (!cipher) return '';
  return `https://www.upwork.com/jobs/${cipher}?referrer_url_path=${encodeURIComponent(`/my-feed/details/${cipher}`)}`;
}

export const buildJobDetailUrl = buildIncognitoJobDetailUrl;

export function isJobDetailUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(String(url));
    return (
      parsed.hostname.toLowerCase() === 'www.upwork.com' &&
      /^\/(?:jobs\/|freelance-jobs\/apply\/)/i.test(parsed.pathname)
    );
  } catch {
    return false;
  }
}
export const MAX_REDIRECT_RETRIES = 10;
export const MAX_RETRY_FAILURES = MAX_REDIRECT_RETRIES;
export const REDIRECT_RETRY_DELAYS_SECONDS = [20, 30, 50, 80, 120, 170, 230, 300, 380];
export const DETAIL_FETCH_MAX_ATTEMPTS = 4;
export const DETAIL_FETCH_RETRY_DELAY_MS = 3_000;

export async function fetchWithStaticRetry(
  attemptFn,
  {
    maxAttempts = DETAIL_FETCH_MAX_ATTEMPTS,
    retryDelayMs = DETAIL_FETCH_RETRY_DELAY_MS,
    waitFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  } = {}
) {
  const totalAttempts = Math.max(1, Math.round(Number(maxAttempts) || 1));
  const delayMs = Math.max(0, Number(retryDelayMs) || 0);
  let lastError = '';

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    let shouldAbort = false;
    try {
      const res = await attemptFn(attempt);
      if (res && res.ok === true) {
        return { ...res, ok: true, attempts: attempt };
      }
      lastError = String(res?.error || res?.reason || 'Gagal mengambil detail job.');
      shouldAbort = Boolean(res?.abortBatch);
    } catch (err) {
      lastError = String(err?.message || err || 'Terjadi kesalahan saat mengambil detail job.');
    }

    if (shouldAbort) {
      return { ok: false, attempts: attempt, abortBatch: true, error: lastError };
    }

    if (attempt < totalAttempts && delayMs > 0) {
      await waitFn(delayMs);
    }
  }

  return { ok: false, attempts: totalAttempts, error: lastError };
}

export function mergeJobWithDetail(feedJob, detail) {
  const base = { ...(feedJob && typeof feedJob === 'object' ? feedJob : {}) };
  if (!detail || typeof detail !== 'object') {
    return { ...base, detailFetched: false };
  }

  const pickNonEmpty = (preferred, fallback) => {
    const p = preferred != null ? String(preferred).trim() : '';
    return p ? p : (fallback ?? '');
  };

  const mergedSkills = Array.isArray(base.skills) ? [...base.skills] : [];
  if (Array.isArray(detail.skills) && detail.skills.length > 0) {
    const seen = new Set(mergedSkills.map((s) => String(s).toLowerCase()));
    for (const skill of detail.skills) {
      const clean = String(skill || '').trim();
      if (!clean) continue;
      const key = clean.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        mergedSkills.push(clean);
      }
    }
  }

  const feedDesc = String(base.description || '').trim();
  const detailDesc = String(detail.description || '').trim();
  const description =
    detailDesc && detailDesc.length >= feedDesc.length * 0.8
      ? detailDesc
      : feedDesc;

  const hasDetailProposalCount =
    typeof detail.proposalCount === 'number' && !Number.isNaN(detail.proposalCount);
  const hasDetailPostedAt =
    typeof detail.postedAt === 'number' && Number.isFinite(detail.postedAt);
  const adoptDetailPostedAt =
    hasDetailPostedAt && (!base.postedAt || base.postedAtExact === false);

  return {
    ...base,
    url: pickNonEmpty(base.url, detail.url),
    postedText: pickNonEmpty(base.postedText, detail.postedText),
    postedAt: adoptDetailPostedAt ? detail.postedAt : base.postedAt,
    postedAtExact: adoptDetailPostedAt ? true : base.postedAtExact,
    budget: pickNonEmpty(base.budget, detail.budget),
    experienceLevel: pickNonEmpty(base.experienceLevel, detail.experienceLevel),
    estTime: pickNonEmpty(base.estTime, detail.estTime),
    hoursPerWeek: pickNonEmpty(base.hoursPerWeek, detail.hoursPerWeek),
    proposalsTier: pickNonEmpty(detail.proposalsTier, base.proposalsTier),
    proposalCount: hasDetailProposalCount ? detail.proposalCount : (base.proposalCount ?? null),
    description,
    skills: mergedSkills,
    paymentVerified: base.paymentVerified != null ? base.paymentVerified : (detail.paymentVerified ?? null),
    clientRating: pickNonEmpty(base.clientRating, detail.clientRating) || null,
    clientLocation: pickNonEmpty(base.clientLocation, detail.clientLocation),
    connectsRequired: typeof detail.connectsRequired === 'number' && !Number.isNaN(detail.connectsRequired)
      ? detail.connectsRequired
      : (base.connectsRequired ?? null),
    availableConnects: typeof detail.availableConnects === 'number' && !Number.isNaN(detail.availableConnects)
      ? detail.availableConnects
      : (base.availableConnects ?? null),
    locationScope: pickNonEmpty(detail.locationScope, base.locationScope),
    projectType: pickNonEmpty(detail.projectType, base.projectType),
    interviewsCount: typeof detail.interviewsCount === 'number' && !Number.isNaN(detail.interviewsCount)
      ? detail.interviewsCount
      : (base.interviewsCount ?? null),
    invitesSent: typeof detail.invitesSent === 'number' && !Number.isNaN(detail.invitesSent)
      ? detail.invitesSent
      : (base.invitesSent ?? null),
    unansweredInvites: typeof detail.unansweredInvites === 'number' && !Number.isNaN(detail.unansweredInvites)
      ? detail.unansweredInvites
      : (base.unansweredInvites ?? null),
    hiresCount: typeof detail.hiresCount === 'number' && !Number.isNaN(detail.hiresCount)
      ? detail.hiresCount
      : (base.hiresCount ?? null),
    lastViewedByClient: pickNonEmpty(detail.lastViewedByClient, base.lastViewedByClient),
    phoneVerified: detail.phoneVerified === true ? true : (base.phoneVerified ?? null),
    clientCity: pickNonEmpty(detail.clientCity, base.clientCity),
    clientLocalTime: pickNonEmpty(detail.clientLocalTime, base.clientLocalTime),
    clientJobsPosted: pickNonEmpty(detail.clientJobsPosted, base.clientJobsPosted),
    clientHireRate: pickNonEmpty(detail.clientHireRate, base.clientHireRate),
    clientTotalSpent: pickNonEmpty(detail.clientTotalSpent, base.clientTotalSpent),
    clientHires: pickNonEmpty(detail.clientHires, base.clientHires),
    clientAvgHourlyRate: pickNonEmpty(detail.clientAvgHourlyRate, base.clientAvgHourlyRate),
    clientCompanyProfile: pickNonEmpty(detail.clientCompanyProfile, base.clientCompanyProfile),
    clientMemberSince: pickNonEmpty(detail.clientMemberSince, base.clientMemberSince),
    clientReviewsText: pickNonEmpty(detail.clientReviewsText, base.clientReviewsText),
    screeningQuestions: Array.isArray(detail.screeningQuestions) && detail.screeningQuestions.length > 0
      ? detail.screeningQuestions
      : (Array.isArray(base.screeningQuestions) ? base.screeningQuestions : []),
    preferredQualifications: Array.isArray(detail.preferredQualifications) && detail.preferredQualifications.length > 0
      ? detail.preferredQualifications
      : (Array.isArray(base.preferredQualifications) ? base.preferredQualifications : []),
    clientHistoryCount: typeof detail.clientHistoryCount === 'number' && !Number.isNaN(detail.clientHistoryCount)
      ? detail.clientHistoryCount
      : (base.clientHistoryCount ?? null),
    clientHistory: Array.isArray(detail.clientHistory) && detail.clientHistory.length > 0
      ? detail.clientHistory
      : (Array.isArray(base.clientHistory) ? base.clientHistory : []),
    detailFetched: true
  };
}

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
  detailFetchMode: 'incognito',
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
  telegramMatchedBotToken: '',
  telegramMatchedChatId: '',
  telegramLogBotToken: '',
  telegramLogChatId: '',
  webhookUrl: '',
  semanticEnabled: false,
  semanticEndpoint: 'http://matcher:8787',
  semanticThreshold: 0.70,
  semanticExperiences: '',
  semanticNegatives: '',
  semanticFailOpen: true,
  semanticRequirePaymentVerified: true,
  semanticRequireClientReview: true,
  semanticRequireClientSpent: true,
  semanticRequireClientHireRate: true,
  supabaseEnabled: false,
  supabaseIngestUrl: '',
  supabaseIngestKey: '',
  supabaseUploadScope: 'all_new',
  supabaseUploadBaseline: true,
  supabaseLogRuns: true
};

const VALID_TAB_MODES = new Set(['replace', 'autoClose', 'reuse']);
const VALID_DETAIL_FETCH_MODES = new Set(['incognito', 'normal', 'off']);
const VALID_SUPABASE_SCOPES = new Set(['all_new', 'filtered_only', 'all_scraped']);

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
  merged.detailFetchMode = VALID_DETAIL_FETCH_MODES.has(merged.detailFetchMode)
    ? merged.detailFetchMode
    : DEFAULT_SETTINGS.detailFetchMode;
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
  merged.telegramMatchedBotToken = String(merged.telegramMatchedBotToken || '').trim();
  merged.telegramMatchedChatId = String(merged.telegramMatchedChatId || '').trim();
  merged.telegramLogBotToken = String(merged.telegramLogBotToken || '').trim();
  merged.telegramLogChatId = String(merged.telegramLogChatId || '').trim();
  merged.webhookUrl = String(merged.webhookUrl || '').trim();
  merged.semanticEnabled = Boolean(merged.semanticEnabled);
  merged.semanticEndpoint = String(merged.semanticEndpoint || '').trim() || DEFAULT_SETTINGS.semanticEndpoint;
  const semThreshold = Number(merged.semanticThreshold);
  merged.semanticThreshold = Number.isFinite(semThreshold)
    ? Math.min(0.95, Math.max(0.10, semThreshold))
    : DEFAULT_SETTINGS.semanticThreshold;
  merged.semanticExperiences = String(merged.semanticExperiences || '').trim();
  merged.semanticNegatives = String(merged.semanticNegatives || '').trim();
  merged.semanticFailOpen = Boolean(merged.semanticFailOpen);
  merged.semanticRequirePaymentVerified = Boolean(merged.semanticRequirePaymentVerified);
  merged.semanticRequireClientReview = Boolean(merged.semanticRequireClientReview);
  merged.semanticRequireClientSpent = Boolean(merged.semanticRequireClientSpent);
  merged.semanticRequireClientHireRate = Boolean(merged.semanticRequireClientHireRate);
  merged.supabaseEnabled = Boolean(merged.supabaseEnabled);
  merged.supabaseIngestUrl = String(merged.supabaseIngestUrl || '').trim();
  merged.supabaseIngestKey = String(merged.supabaseIngestKey || '').trim();
  merged.supabaseUploadScope = VALID_SUPABASE_SCOPES.has(merged.supabaseUploadScope)
    ? merged.supabaseUploadScope
    : DEFAULT_SETTINGS.supabaseUploadScope;
  merged.supabaseUploadBaseline = Boolean(merged.supabaseUploadBaseline);
  merged.supabaseLogRuns = Boolean(merged.supabaseLogRuns);
  return merged;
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

export function hasClientReview(job) {
  if (!job) return false;
  const rating = Number.parseFloat(String(job.clientRating ?? '').trim());
  if (Number.isFinite(rating) && rating > 0) {
    return true;
  }
  const reviewsText = String(job.clientReviewsText || '').trim();
  if (reviewsText) {
    const ofMatch = reviewsText.match(/of\s+([\d,]+)\s+review/i);
    if (ofMatch) {
      const count = Number.parseInt(ofMatch[1].replace(/,/g, ''), 10);
      if (Number.isFinite(count) && count > 0) return true;
    }
    const directMatch = reviewsText.match(/([\d,]+)\s+review/i);
    if (directMatch) {
      const count = Number.parseInt(directMatch[1].replace(/,/g, ''), 10);
      if (Number.isFinite(count) && count > 0) return true;
    }
  }
  return false;
}

export function hasClientTotalSpent(job) {
  if (!job) return false;
  const raw = String(job.clientTotalSpent || '').trim();
  if (!raw) return false;
  const match = raw.match(/\$\s*([\d,.]+)/);
  if (!match) return false;
  const num = Number.parseFloat(match[1].replace(/,/g, ''));
  return Number.isFinite(num) && num > 0;
}

export function hasClientHireRate(job) {
  if (!job) return false;
  const raw = String(job.clientHireRate || '').trim();
  if (!raw) return false;
  const match = raw.match(/(\d+(?:\.\d+)?)\s*%/);
  if (!match) return false;
  const pct = Number.parseFloat(match[1]);
  return Number.isFinite(pct) && pct > 0;
}

export function passesSemanticPreFilter(job, settings) {
  if (!job) return false;
  const cfg = settings || DEFAULT_SETTINGS;

  if (cfg.semanticRequirePaymentVerified && job.paymentVerified !== true) {
    return false;
  }
  if (cfg.semanticRequireClientReview && !hasClientReview(job)) {
    return false;
  }
  if (cfg.semanticRequireClientSpent && !hasClientTotalSpent(job)) {
    return false;
  }
  if (cfg.semanticRequireClientHireRate && !hasClientHireRate(job)) {
    return false;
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
