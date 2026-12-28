import assert from 'node:assert/strict';
import {
  MAX_SUPABASE_QUEUE,
  SUPABASE_BATCH_SIZE,
  SUPABASE_QUEUE_KEY,
  buildDetailFailureRunLog,
  buildIngestPayload,
  enqueueFailedJobs,
  flushSupabaseQueue,
  getSupabaseQueue,
  isSupabaseConfigured,
  mergeQueueEntries,
  selectJobsForUpload,
  sendSupabaseRunLog,
  testSupabaseConnection,
  uploadJobsToSupabase
} from '../extension/lib/supabaseUploader.js';

function createMemoryStorage(initial = {}) {
  const store = { ...initial };
  return {
    async get(key) {
      if (typeof key === 'string') {
        return { [key]: store[key] };
      }
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) out[k] = store[k];
        return out;
      }
      return { ...store };
    },
    async set(patch) {
      Object.assign(store, patch);
    },
    dump() {
      return store;
    }
  };
}

function createMockResponse(status, body, { isJson = true } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      if (!isJson) throw new Error('Invalid JSON');
      return body;
    },
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    }
  };
}

// 1. isSupabaseConfigured
assert.equal(isSupabaseConfigured({ supabaseEnabled: false, supabaseIngestUrl: 'https://x.supabase.co/functions/v1/ingest-jobs' }), false);
assert.equal(isSupabaseConfigured({ supabaseEnabled: true, supabaseIngestUrl: '   ' }), false);
assert.equal(isSupabaseConfigured({ supabaseEnabled: true, supabaseIngestUrl: 'https://x.supabase.co/functions/v1/ingest-jobs' }), true);

// 2. selectJobsForUpload across all scopes & baseline
const feedJob1 = { id: 'j1', title: 'Golang API', skills: ['Golang'], paymentVerified: true, isApplied: false, description: 'short' };
const feedJob2 = { id: 'j2', title: 'WordPress Fix', skills: ['WordPress'], paymentVerified: true, isApplied: false, description: 'wp' };
const enrichedJob1 = { ...feedJob1, description: 'full enriched desc', detailFetched: true, connectsRequired: 12 };
const oldJob3 = { id: 'j3', title: 'Laravel Job', skills: ['Laravel'], paymentVerified: false, isApplied: false };

const baseSettings = {
  includeKeywords: 'golang, laravel',
  excludeKeywords: 'wordpress',
  paymentVerifiedOnly: true,
  skipApplied: true,
  detailFetchMode: 'normal',
  supabaseUploadScope: 'all_new',
  supabaseUploadBaseline: true
};

// all_new: uses enriched version from scrapedJobs, tags matchedFilter accurately, does not mutate originals
const selAllNew = selectJobsForUpload({
  scrapedJobs: [enrichedJob1, feedJob2, oldJob3],
  rawNewJobs: [feedJob1, feedJob2],
  filteredNewJobs: [enrichedJob1],
  wasBaseline: false,
  settings: baseSettings
});
assert.equal(selAllNew.recordSnapshots, false);
assert.deepEqual(selAllNew.jobs.map((j) => j.id), ['j1', 'j2']);
assert.equal(selAllNew.jobs[0].description, 'full enriched desc');
assert.equal(selAllNew.jobs[0].detailFetched, true);
assert.equal(selAllNew.jobs[0].matchedFilter, true);
assert.equal(selAllNew.jobs[0].isBaseline, false);
assert.equal(selAllNew.jobs[0].detailFetchMode, 'normal');
assert.equal(selAllNew.jobs[1].matchedFilter, false);
assert.equal(selAllNew.jobs[1].detailFetched, false);
assert.equal('matchedFilter' in feedJob1, false, 'Must not mutate original job object');

// filtered_only
const selFiltered = selectJobsForUpload({
  scrapedJobs: [enrichedJob1, feedJob2, oldJob3],
  rawNewJobs: [feedJob1, feedJob2],
  filteredNewJobs: [enrichedJob1],
  wasBaseline: false,
  settings: { ...baseSettings, supabaseUploadScope: 'filtered_only' }
});
assert.equal(selFiltered.recordSnapshots, false);
assert.deepEqual(selFiltered.jobs.map((j) => j.id), ['j1']);
assert.equal(selFiltered.jobs[0].matchedFilter, true);

// all_scraped sets recordSnapshots = true and evaluates matchedFilter for re-seen jobs
const selScraped = selectJobsForUpload({
  scrapedJobs: [enrichedJob1, feedJob2, oldJob3],
  rawNewJobs: [feedJob1],
  filteredNewJobs: [enrichedJob1],
  wasBaseline: false,
  settings: { ...baseSettings, supabaseUploadScope: 'all_scraped' }
});
assert.equal(selScraped.recordSnapshots, true);
assert.deepEqual(selScraped.jobs.map((j) => j.id), ['j1', 'j2', 'j3']);
assert.equal(selScraped.jobs[0].matchedFilter, true);
assert.equal(selScraped.jobs[1].matchedFilter, false);
assert.equal(selScraped.jobs[2].matchedFilter, false); // unverified fails paymentVerifiedOnly

// baseline enabled computes matchedFilter via matchesFilters
const selBaseline = selectJobsForUpload({
  scrapedJobs: [feedJob1, feedJob2, oldJob3],
  rawNewJobs: [],
  filteredNewJobs: [],
  wasBaseline: true,
  settings: baseSettings
});
assert.equal(selBaseline.recordSnapshots, false);
assert.deepEqual(selBaseline.jobs.map((j) => j.id), ['j1', 'j2', 'j3']);
assert.equal(selBaseline.jobs[0].isBaseline, true);
assert.equal(selBaseline.jobs[0].matchedFilter, true);
assert.equal(selBaseline.jobs[1].matchedFilter, false);
assert.equal(selBaseline.jobs[2].matchedFilter, false);

// baseline disabled uploads nothing
const selNoBaseline = selectJobsForUpload({
  scrapedJobs: [feedJob1, feedJob2],
  rawNewJobs: [],
  filteredNewJobs: [],
  wasBaseline: true,
  settings: { ...baseSettings, supabaseUploadBaseline: false }
});
assert.deepEqual(selNoBaseline.jobs, []);

// 3. buildIngestPayload
const payload = buildIngestPayload({
  jobs: selAllNew.jobs,
  run: { status: 'ok', totalScraped: 3 },
  settings: baseSettings,
  extensionVersion: '1.0.0',
  recordSnapshots: true
});
assert.equal(payload.mode, 'ingest');
assert.equal(payload.source, 'upwork-feed-radar');
assert.equal(payload.extensionVersion, '1.0.0');
assert.equal(payload.recordSnapshots, true);
assert.deepEqual(payload.run, { status: 'ok', totalScraped: 3 });
assert.deepEqual(payload.filterSnapshot, {
  includeKeywords: 'golang, laravel',
  excludeKeywords: 'wordpress',
  paymentVerifiedOnly: true,
  skipApplied: true
});
assert.equal(payload.jobs.length, 2);

// 4. mergeQueueEntries deduplicates, prefers detailFetched=true, caps at MAX_SUPABASE_QUEUE keeping newest
const merged1 = mergeQueueEntries(
  [{ id: 'a', detectedAt: 100, detailFetched: false, description: 'short' }],
  [
    { id: 'a', detectedAt: 90, detailFetched: true, description: 'full' },
    { id: 'b', detectedAt: 200, detailFetched: false }
  ],
  10
);
assert.equal(merged1.length, 2);
assert.equal(merged1[0].id, 'b');
assert.equal(merged1[1].id, 'a');
assert.equal(merged1[1].detailFetched, true);
assert.equal(merged1[1].description, 'full');

// Must not downgrade enriched entry with newer feed-only entry
const merged2 = mergeQueueEntries(
  [{ id: 'a', detectedAt: 100, detailFetched: true, description: 'full' }],
  [{ id: 'a', detectedAt: 500, detailFetched: false, description: 'short' }],
  10
);
assert.equal(merged2[0].detailFetched, true);
assert.equal(merged2[0].description, 'full');

// Enforce cap keeping newest detectedAt
const manyJobs = Array.from({ length: MAX_SUPABASE_QUEUE + 25 }, (_, i) => ({
  id: `job-${i}`,
  detectedAt: i + 1
}));
const capped = mergeQueueEntries([], manyJobs);
assert.equal(capped.length, MAX_SUPABASE_QUEUE);
assert.equal(capped[0].id, `job-${MAX_SUPABASE_QUEUE + 24}`);
assert.equal(capped[capped.length - 1].id, 'job-25');

// 5. uploadJobsToSupabase headers, 200 OK, 401 non-retryable, 500/429 retryable, network error, invalid URL
{
  let captured = null;
  const res = await uploadJobsToSupabase({
    jobs: [selAllNew.jobs[0]],
    run: { status: 'ok' },
    settings: {
      supabaseEnabled: true,
      supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs',
      supabaseIngestKey: 'my-secret'
    },
    extensionVersion: '1.2.3',
    fetchFn: async (url, init) => {
      captured = { url, init };
      return createMockResponse(200, { ok: true, upsertedCount: 1, snapshotsInserted: 0, runId: 'run-1' });
    }
  });
  assert.equal(res.ok, true);
  assert.equal(res.upsertedCount, 1);
  assert.equal(res.runId, 'run-1');
  assert.equal(captured.url, 'https://proj.supabase.co/functions/v1/ingest-jobs');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.headers['Content-Type'], 'application/json');
  assert.equal(captured.init.headers['x-ingest-key'], 'my-secret');
}

{
  const res = await uploadJobsToSupabase({
    jobs: [],
    settings: { supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs', supabaseIngestKey: 'bad' },
    fetchFn: async () => createMockResponse(401, { error: 'Unauthorized' })
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 401);
  assert.equal(res.retryable, false);
  assert.ok(res.error.includes('401'));
  assert.ok(res.error.includes('Unauthorized'));
}

{
  const res = await uploadJobsToSupabase({
    jobs: [],
    settings: { supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs' },
    fetchFn: async () => createMockResponse(503, 'Service unavailable', { isJson: false })
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 503);
  assert.equal(res.retryable, true);
}

{
  const res = await uploadJobsToSupabase({
    jobs: [],
    settings: { supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs' },
    fetchFn: async () => createMockResponse(429, { message: 'Too many requests' })
  });
  assert.equal(res.ok, false);
  assert.equal(res.status, 429);
  assert.equal(res.retryable, true);
}

{
  const res = await uploadJobsToSupabase({
    jobs: [],
    settings: { supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs' },
    fetchFn: async () => { throw new Error('network down'); }
  });
  assert.equal(res.ok, false);
  assert.equal(res.retryable, true);
  assert.ok(res.error.includes('network down'));
}

{
  const res = await uploadJobsToSupabase({
    jobs: [],
    settings: { supabaseIngestUrl: 'ftp://invalid-url' },
    fetchFn: async () => { throw new Error('should not call fetch'); }
  });
  assert.equal(res.ok, false);
  assert.equal(res.retryable, false);
}

// 6. flushSupabaseQueue chunks 120 items into 50 + 50 + 20 and preserves progress on partial failure
{
  const storage = createMemoryStorage();
  const items = Array.from({ length: 120 }, (_, i) => ({ id: `q-${i}`, detectedAt: 1000 + i }));
  const count = await enqueueFailedJobs(items, storage);
  assert.equal(count, 120);

  const batchSizes = [];
  const res = await flushSupabaseQueue({
    settings: {
      supabaseEnabled: true,
      supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs',
      supabaseIngestKey: 'k'
    },
    extensionVersion: '1.0.0',
    storage,
    fetchFn: async (_url, init) => {
      const parsed = JSON.parse(init.body);
      batchSizes.push(parsed.jobs.length);
      return createMockResponse(200, { ok: true, upsertedCount: parsed.jobs.length });
    }
  });
  assert.equal(SUPABASE_BATCH_SIZE, 50);
  assert.deepEqual(batchSizes, [50, 50, 20]);
  assert.equal(res.ok, true);
  assert.equal(res.flushedCount, 120);
  assert.equal(res.pendingCount, 0);
  assert.equal((await getSupabaseQueue(storage)).length, 0);
}

{
  const storage = createMemoryStorage();
  const items = Array.from({ length: 120 }, (_, i) => ({ id: `p-${i}`, detectedAt: 2000 + i }));
  await enqueueFailedJobs(items, storage);

  let callCount = 0;
  const res = await flushSupabaseQueue({
    settings: {
      supabaseEnabled: true,
      supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs',
      supabaseIngestKey: 'k'
    },
    storage,
    fetchFn: async (_url, init) => {
      callCount += 1;
      const parsed = JSON.parse(init.body);
      if (callCount === 2) {
        return createMockResponse(500, { error: 'DB busy' });
      }
      return createMockResponse(200, { ok: true, upsertedCount: parsed.jobs.length });
    }
  });
  assert.equal(res.ok, false);
  assert.equal(res.flushedCount, 50);
  assert.equal(res.pendingCount, 70);
  assert.equal(res.retryable, true);
  assert.equal(storage.dump()[SUPABASE_QUEUE_KEY].length, 70);
}

// 7. testSupabaseConnection
{
  let sentBody = null;
  const okRes = await testSupabaseConnection(
    'https://proj.supabase.co/functions/v1/ingest-jobs',
    'secret',
    {
      fetchFn: async (_url, init) => {
        sentBody = JSON.parse(init.body);
        return createMockResponse(200, { ok: true, mode: 'ping', serverTime: '2026-12-27T06:00:00.000Z' });
      }
    }
  );
  assert.deepEqual(sentBody, { mode: 'ping' });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.serverTime, '2026-12-27T06:00:00.000Z');

  const errRes = await testSupabaseConnection(
    'https://proj.supabase.co/functions/v1/ingest-jobs',
    'wrong',
    { fetchFn: async () => createMockResponse(403, { error: 'Forbidden' }) }
  );
  assert.equal(errRes.ok, false);
  assert.ok(errRes.error.includes('403'));
}

// 8. sendSupabaseRunLog
{
  const skipped1 = await sendSupabaseRunLog({
    run: { status: 'error' },
    settings: { supabaseEnabled: false, supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs', supabaseLogRuns: true },
    fetchFn: async () => { throw new Error('must not call'); }
  });
  assert.equal(skipped1.skipped, true);

  const skipped2 = await sendSupabaseRunLog({
    run: { status: 'error' },
    settings: { supabaseEnabled: true, supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs', supabaseLogRuns: false },
    fetchFn: async () => { throw new Error('must not call'); }
  });
  assert.equal(skipped2.skipped, true);

  let sent = null;
  const sentRes = await sendSupabaseRunLog({
    run: { status: 'challenge_detected', errorMessage: 'Cloudflare' },
    settings: { supabaseEnabled: true, supabaseIngestUrl: 'https://proj.supabase.co/functions/v1/ingest-jobs', supabaseIngestKey: 'k', supabaseLogRuns: true },
    extensionVersion: '1.0.0',
    fetchFn: async (_url, init) => {
      sent = JSON.parse(init.body);
      return createMockResponse(200, { ok: true, upsertedCount: 0, runId: 'log-1' });
    }
  });
  assert.equal(sentRes.ok, true);
  assert.deepEqual(sent.jobs, []);
  assert.equal(sent.run.status, 'challenge_detected');
}

// 9. buildDetailFailureRunLog
{
  const settings = { tabMode: 'replace', detailFetchMode: 'normal' };

  const challengeLog = buildDetailFailureRunLog(
    {
      jobId: '2136788530034767806',
      jobTitle: 'Golang API',
      jobUrl: 'https://www.upwork.com/jobs/~022136788530034767806',
      mode: 'incognito',
      reason: 'Cloudflare challenge terdeteksi.',
      isChallenge: true,
      attempts: 4,
      startedAt: 1000,
      finishedAt: 5000
    },
    { settings, tabMode: 'reuse', nowMs: 9999 }
  );
  assert.equal(challengeLog.status, 'detail_challenge_detected');
  assert.equal(challengeLog.startedAt, 1000);
  assert.equal(challengeLog.finishedAt, 5000);
  assert.equal(challengeLog.tabMode, 'reuse');
  assert.equal(challengeLog.detailFetchMode, 'incognito');
  assert.equal(challengeLog.detailFetchedCount, 0);
  assert.equal(challengeLog.redirectUrl, 'https://www.upwork.com/jobs/~022136788530034767806');
  assert.equal(challengeLog.errorMessage, '[Detail] 2136788530034767806 — Golang API: Cloudflare challenge terdeteksi. (4x coba)');

  const redirectLog = buildDetailFailureRunLog(
    {
      jobId: '123',
      jobTitle: 'Laravel Dev',
      jobUrl: 'https://www.upwork.com/jobs/~02123',
      redirectUrl: 'https://www.upwork.com/ab/account-security/login',
      reason: 'Ter-redirect ke login',
      isRedirect: true,
      attempts: 4
    },
    { settings, nowMs: 7777 }
  );
  assert.equal(redirectLog.status, 'detail_redirected');
  assert.equal(redirectLog.redirectUrl, 'https://www.upwork.com/ab/account-security/login');
  assert.equal(redirectLog.startedAt, 7777);
  assert.equal(redirectLog.finishedAt, 7777);
  assert.equal(redirectLog.detailFetchMode, 'normal');

  const blockedLog = buildDetailFailureRunLog(
    {
      reason: 'Izin incognito belum aktif',
      isIncognitoNotAllowed: true,
      attempts: 0
    },
    { settings, nowMs: 8888 }
  );
  assert.equal(blockedLog.status, 'detail_incognito_blocked');
  assert.equal(blockedLog.errorMessage, '[Detail] Izin incognito belum aktif');
  assert.equal(blockedLog.redirectUrl, null);

  const genericLog = buildDetailFailureRunLog(
    {
      jobId: '456',
      reason: 'Timeout halaman detail',
      attempts: 4
    },
    { settings, nowMs: 6666 }
  );
  assert.equal(genericLog.status, 'detail_error');
  assert.equal(genericLog.errorMessage, '[Detail] 456: Timeout halaman detail (4x coba)');
}

console.log('ALL supabase uploader tests passed!');
