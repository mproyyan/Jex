import { matchesFilters } from './logic.js';

export const SUPABASE_QUEUE_KEY = 'supabaseQueue';
export const MAX_SUPABASE_QUEUE = 300;
export const SUPABASE_BATCH_SIZE = 50;
export const SUPABASE_TIMEOUT_MS = 12_000;

export function isSupabaseConfigured(settings) {
  return Boolean(
    settings?.supabaseEnabled &&
    String(settings?.supabaseIngestUrl || '').trim()
  );
}

export function selectJobsForUpload({
  scrapedJobs = [],
  rawNewJobs = [],
  filteredNewJobs = [],
  wasBaseline = false,
  settings = {}
} = {}) {
  const safeScraped = Array.isArray(scrapedJobs) ? scrapedJobs : [];
  const safeRawNew = Array.isArray(rawNewJobs) ? rawNewJobs : [];
  const safeFiltered = Array.isArray(filteredNewJobs) ? filteredNewJobs : [];

  const scrapedById = new Map(
    safeScraped.filter((j) => j && j.id).map((j) => [j.id, j])
  );
  const matchedIdSet = new Set(
    safeFiltered.filter((j) => j && j.id).map((j) => j.id)
  );

  const scope = settings?.supabaseUploadScope || 'all_new';
  const detailFetchMode = settings?.detailFetchMode || 'incognito';

  let candidates = [];
  let recordSnapshots = false;

  if (wasBaseline) {
    candidates = settings?.supabaseUploadBaseline ? safeScraped : [];
  } else if (scope === 'filtered_only') {
    candidates = safeFiltered;
  } else if (scope === 'all_scraped') {
    candidates = safeScraped;
    recordSnapshots = true;
  } else {
    candidates = safeRawNew.map((job) => scrapedById.get(job?.id) || job);
  }

  const jobs = candidates
    .filter((job) => job && job.id)
    .map((job) => {
      let matchedFilter;
      if (wasBaseline) {
        matchedFilter = matchesFilters(job, settings);
      } else if (scope === 'all_scraped') {
        matchedFilter = matchedIdSet.has(job.id) || matchesFilters(job, settings);
      } else {
        matchedFilter = matchedIdSet.has(job.id);
      }

      return {
        ...job,
        detailFetched: Boolean(job.detailFetched),
        matchedFilter,
        isBaseline: Boolean(wasBaseline),
        detailFetchMode
      };
    });

  return { jobs, recordSnapshots };
}

export function buildIngestPayload({
  jobs = [],
  run = null,
  settings = {},
  extensionVersion = '',
  recordSnapshots = false
} = {}) {
  return {
    mode: 'ingest',
    source: 'upwork-feed-radar',
    extensionVersion: String(extensionVersion || ''),
    run: run || null,
    jobs: Array.isArray(jobs) ? jobs : [],
    filterSnapshot: {
      includeKeywords: String(settings?.includeKeywords || ''),
      excludeKeywords: String(settings?.excludeKeywords || ''),
      paymentVerifiedOnly: Boolean(settings?.paymentVerifiedOnly),
      skipApplied: Boolean(settings?.skipApplied)
    },
    recordSnapshots: Boolean(recordSnapshots)
  };
}

function validateIngestUrl(rawUrl) {
  const clean = String(rawUrl || '').trim();
  if (!clean) return { ok: false, url: '' };
  try {
    const parsed = new URL(clean);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, url: '' };
    }
    return { ok: true, url: clean };
  } catch {
    return { ok: false, url: '' };
  }
}

export async function postToSupabaseIngest(
  url,
  key,
  payload,
  { fetchFn = globalThis.fetch, timeoutMs = SUPABASE_TIMEOUT_MS } = {}
) {
  const validated = validateIngestUrl(url);
  if (!validated.ok) {
    return {
      ok: false,
      status: 0,
      retryable: false,
      error: 'URL Supabase Ingest tidak valid.'
    };
  }

  if (typeof fetchFn !== 'function') {
    return {
      ok: false,
      status: 0,
      retryable: false,
      error: 'Fetch API tidak tersedia.'
    };
  }

  const headers = { 'Content-Type': 'application/json' };
  const trimmedKey = String(key || '').trim();
  if (trimmedKey) {
    headers['x-ingest-key'] = trimmedKey;
  }

  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  let timer = null;
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  try {
    const response = await fetchFn(validated.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      ...(controller ? { signal: controller.signal } : {})
    });

    if (!response.ok) {
      let detail = '';
      try {
        const text = await response.text();
        if (text) {
          try {
            const parsedErr = JSON.parse(text);
            detail = String(parsedErr?.error || parsedErr?.message || text);
          } catch {
            detail = text;
          }
        }
      } catch {
        detail = '';
      }
      const shortDetail = detail.trim().slice(0, 200);
      const retryable = response.status >= 500 || response.status === 429 || response.status === 408;
      return {
        ok: false,
        status: response.status,
        retryable,
        error: shortDetail
          ? `Supabase HTTP ${response.status}: ${shortDetail}`
          : `Supabase HTTP ${response.status}`
      };
    }

    const data = await response.json().catch(() => null);
    return { ok: true, status: response.status, data };
  } catch (err) {
    const error = err?.name === 'AbortError'
      ? 'Timeout koneksi ke Supabase.'
      : String(err?.message || err || 'Gagal terhubung ke Supabase.');
    return { ok: false, status: 0, retryable: true, error };
  } finally {
    if (timer != null) {
      clearTimeout(timer);
    }
  }
}

export function mergeQueueEntries(existingQueue = [], incomingJobs = [], maxEntries = MAX_SUPABASE_QUEUE) {
  const byId = new Map();

  const insert = (job) => {
    if (!job || !job.id) return;
    const prev = byId.get(job.id);
    if (!prev) {
      byId.set(job.id, job);
      return;
    }

    const prevEnriched = Boolean(prev.detailFetched);
    const nextEnriched = Boolean(job.detailFetched);
    if (nextEnriched && !prevEnriched) {
      byId.set(job.id, job);
    } else if (nextEnriched === prevEnriched) {
      const prevTs = Number(prev.detectedAt || 0);
      const nextTs = Number(job.detectedAt || 0);
      if (nextTs >= prevTs) {
        byId.set(job.id, job);
      }
    }
  };

  for (const job of Array.isArray(existingQueue) ? existingQueue : []) insert(job);
  for (const job of Array.isArray(incomingJobs) ? incomingJobs : []) insert(job);

  const merged = Array.from(byId.values());
  merged.sort((a, b) => Number(b.detectedAt || 0) - Number(a.detectedAt || 0));
  const cap = Math.max(0, Math.floor(Number(maxEntries) || 0));
  return merged.slice(0, cap);
}

function resolveStorage(storage) {
  return storage || globalThis.chrome?.storage?.local || null;
}

export async function getSupabaseQueue(storage) {
  const store = resolveStorage(storage);
  if (!store) return [];
  const data = await store.get(SUPABASE_QUEUE_KEY);
  return Array.isArray(data?.[SUPABASE_QUEUE_KEY]) ? data[SUPABASE_QUEUE_KEY] : [];
}

export async function saveSupabaseQueue(queue, storage) {
  const store = resolveStorage(storage);
  if (!store) return [];
  const safeQueue = Array.isArray(queue) ? queue : [];
  await store.set({ [SUPABASE_QUEUE_KEY]: safeQueue });
  return safeQueue;
}

export async function enqueueFailedJobs(jobs, storage) {
  const existing = await getSupabaseQueue(storage);
  const next = mergeQueueEntries(existing, jobs, MAX_SUPABASE_QUEUE);
  await saveSupabaseQueue(next, storage);
  return next.length;
}

export async function uploadJobsToSupabase({
  jobs = [],
  run = null,
  settings = {},
  extensionVersion = '',
  recordSnapshots = false,
  fetchFn = globalThis.fetch,
  timeoutMs = SUPABASE_TIMEOUT_MS
} = {}) {
  const payload = buildIngestPayload({
    jobs,
    run,
    settings,
    extensionVersion,
    recordSnapshots
  });

  const res = await postToSupabaseIngest(
    settings?.supabaseIngestUrl,
    settings?.supabaseIngestKey,
    payload,
    { fetchFn, timeoutMs }
  );

  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      retryable: res.retryable,
      error: res.error
    };
  }

  return {
    ok: true,
    upsertedCount: typeof res.data?.upsertedCount === 'number'
      ? res.data.upsertedCount
      : payload.jobs.length,
    snapshotsInserted: typeof res.data?.snapshotsInserted === 'number'
      ? res.data.snapshotsInserted
      : 0,
    runId: res.data?.runId ?? null,
    data: res.data
  };
}

export async function flushSupabaseQueue({
  settings = {},
  extensionVersion = '',
  storage,
  fetchFn = globalThis.fetch,
  timeoutMs = SUPABASE_TIMEOUT_MS
} = {}) {
  const queue = await getSupabaseQueue(storage);
  if (queue.length === 0) {
    return { ok: true, flushedCount: 0, pendingCount: 0 };
  }

  let remaining = [...queue];
  let flushedCount = 0;

  while (remaining.length > 0) {
    const chunk = remaining.slice(0, SUPABASE_BATCH_SIZE);
    const res = await uploadJobsToSupabase({
      jobs: chunk,
      run: null,
      settings,
      extensionVersion,
      recordSnapshots: false,
      fetchFn,
      timeoutMs
    });

    if (!res.ok) {
      return {
        ok: false,
        flushedCount,
        pendingCount: remaining.length,
        error: res.error,
        retryable: res.retryable
      };
    }

    flushedCount += chunk.length;
    remaining = remaining.slice(chunk.length);
    await saveSupabaseQueue(remaining, storage);
  }

  return { ok: true, flushedCount, pendingCount: 0 };
}

export async function testSupabaseConnection(
  url,
  key,
  { fetchFn = globalThis.fetch, timeoutMs = SUPABASE_TIMEOUT_MS } = {}
) {
  const res = await postToSupabaseIngest(url, key, { mode: 'ping' }, { fetchFn, timeoutMs });
  if (!res.ok) {
    return { ok: false, error: res.error };
  }
  return {
    ok: true,
    serverTime: res.data?.serverTime || null
  };
}

export function buildDetailFailureRunLog(
  failure,
  { settings = {}, tabMode = '', nowMs = Date.now() } = {}
) {
  let status = 'detail_error';
  if (failure?.isIncognitoNotAllowed) {
    status = 'detail_incognito_blocked';
  } else if (failure?.isChallenge) {
    status = 'detail_challenge_detected';
  } else if (failure?.isRedirect) {
    status = 'detail_redirected';
  }

  const jobPart = [failure?.jobId, failure?.jobTitle].filter(Boolean).join(' — ');
  const reason = String(failure?.reason || 'Detail job gagal diambil.').trim();
  const attemptsTag = Number(failure?.attempts) > 0 ? ` (${failure.attempts}x coba)` : '';
  const errorMessage = jobPart
    ? `[Detail] ${jobPart}: ${reason}${attemptsTag}`
    : `[Detail] ${reason}${attemptsTag}`;

  return {
    startedAt: failure?.startedAt || nowMs,
    finishedAt: failure?.finishedAt || nowMs,
    status,
    recoveredFromChallenge: false,
    isBaseline: false,
    totalScraped: 0,
    rawNewCount: 0,
    matchedFilterCount: 0,
    detailFetchedCount: 0,
    tabMode: tabMode || settings?.tabMode || 'replace',
    detailFetchMode: failure?.mode || settings?.detailFetchMode || 'incognito',
    errorMessage,
    redirectUrl: failure?.redirectUrl || failure?.jobUrl || null
  };
}

export async function sendSupabaseRunLog({
  run = null,
  settings = {},
  extensionVersion = '',
  fetchFn = globalThis.fetch,
  timeoutMs = SUPABASE_TIMEOUT_MS
} = {}) {
  if (!isSupabaseConfigured(settings) || !settings?.supabaseLogRuns) {
    return { ok: true, skipped: true };
  }

  try {
    return await uploadJobsToSupabase({
      jobs: [],
      run,
      settings,
      extensionVersion,
      recordSnapshots: false,
      fetchFn,
      timeoutMs
    });
  } catch (err) {
    return {
      ok: false,
      retryable: true,
      error: String(err?.message || err || 'Gagal mengirim log run ke Supabase.')
    };
  }
}
