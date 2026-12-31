import assert from 'node:assert/strict';
import {
  DEFAULT_SETTINGS,
  DETAIL_FETCH_MAX_ATTEMPTS,
  DETAIL_FETCH_RETRY_DELAY_MS,
  MAX_REDIRECT_RETRIES,
  MAX_RETRY_FAILURES,
  UPWORK_FEED_URL,
  addTrackedTabId,
  buildIncognitoJobDetailUrl,
  computeNextDelayMinutes,
  decodeUpworkSnowflakeMs,
  diffJobs,
  fetchWithStaticRetry,
  formatDurationShort,
  formatTimeHMS,
  getCandidateRecoveryTabIds,
  getRedirectRetryDelaySeconds,
  getRetryDelaySeconds,
  hasClientHireRate,
  hasClientReview,
  hasClientTotalSpent,
  isJobDetailUrl,
  isMyFeedUrl,
  isUpworkDomainUrl,
  isUpworkOrChallengeUrl,
  isWithinPrimeTime,
  matchesFilters,
  mergeJobWithDetail,
  mergeSettings,
  parsePostedRelativeMs,
  passesSemanticPreFilter,
  pruneSeenMap,
  removeTrackedTabId,
  resolvePostedTimestamp
} from '../extension/lib/logic.js';

// 1. Baseline first run produces 0 new jobs and stores all IDs
const initialJobs = [
  { id: '101', title: 'Node.js API' },
  { id: '102', title: 'React Dashboard' }
];
const base = diffJobs(initialJobs, {}, true, 1000);
assert.equal(base.wasBaseline, true);
assert.equal(base.newJobs.length, 0);
assert.deepEqual(Object.keys(base.nextSeen).sort(), ['101', '102']);

// Also auto-baseline when seenJobMap is empty
const autoBase = diffJobs(initialJobs, {}, false, 1000);
assert.equal(autoBase.wasBaseline, true);
assert.equal(autoBase.newJobs.length, 0);

// 2. Subsequent run detects only new IDs
const secondJobs = [
  { id: '103', title: 'Chrome Extension Dev' },
  { id: '101', title: 'Node.js API' },
  { id: '104', title: 'TypeScript Engineer' }
];
const diff = diffJobs(secondJobs, base.nextSeen, false, 2000);
assert.equal(diff.wasBaseline, false);
assert.deepEqual(diff.newJobs.map((j) => j.id), ['103', '104']);
assert.equal(diff.nextSeen['101'], 1000);
assert.equal(diff.nextSeen['103'], 2000);

// 3. Filters: include/exclude keywords, paymentVerifiedOnly, skipApplied
const filterCfg = mergeSettings({
  includeKeywords: 'react, node.js',
  excludeKeywords: 'wordpress, unpaid',
  paymentVerifiedOnly: true,
  skipApplied: true
});

assert.equal(
  matchesFilters({
    id: '1',
    title: 'Senior React Developer',
    description: 'Build SaaS UI',
    skills: ['TypeScript'],
    paymentVerified: true,
    isApplied: false
  }, filterCfg),
  true
);

assert.equal(
  matchesFilters({
    id: '2',
    title: 'React & WordPress Site',
    description: '',
    skills: ['React'],
    paymentVerified: true,
    isApplied: false
  }, filterCfg),
  false,
  'Should exclude wordpress'
);

assert.equal(
  matchesFilters({
    id: '3',
    title: 'Node.js Engineer',
    description: '',
    skills: ['Node.js'],
    paymentVerified: false,
    isApplied: false
  }, filterCfg),
  false,
  'Should reject unverified payment'
);

assert.equal(
  matchesFilters({
    id: '4',
    title: 'Node.js Engineer',
    description: '',
    skills: ['Node.js'],
    paymentVerified: true,
    isApplied: true
  }, filterCfg),
  false,
  'Should skip applied job'
);

assert.equal(
  matchesFilters({
    id: '5',
    title: 'Flutter Mobile App',
    description: 'iOS and Android',
    skills: ['Flutter'],
    paymentVerified: true,
    isApplied: false
  }, filterCfg),
  false,
  'Should require at least one include keyword'
);

// 4. Prime time window checks (normal & overnight)
const normalCfg = { ...DEFAULT_SETTINGS, primeTimeEnabled: true, primeTimeStart: '09:00', primeTimeEnd: '17:00' };
assert.equal(isWithinPrimeTime(new Date('2026-12-22T08:59:00'), normalCfg), false);
assert.equal(isWithinPrimeTime(new Date('2026-12-22T09:00:00'), normalCfg), true);
assert.equal(isWithinPrimeTime(new Date('2026-12-22T16:59:00'), normalCfg), true);
assert.equal(isWithinPrimeTime(new Date('2026-12-22T17:00:00'), normalCfg), false);

const overnightCfg = { ...DEFAULT_SETTINGS, primeTimeEnabled: true, primeTimeStart: '19:00', primeTimeEnd: '02:00' };
assert.equal(isWithinPrimeTime(new Date('2026-12-22T18:59:00'), overnightCfg), false);
assert.equal(isWithinPrimeTime(new Date('2026-12-22T19:00:00'), overnightCfg), true);
assert.equal(isWithinPrimeTime(new Date('2026-12-22T23:30:00'), overnightCfg), true);
assert.equal(isWithinPrimeTime(new Date('2026-12-23T01:59:00'), overnightCfg), true);
assert.equal(isWithinPrimeTime(new Date('2026-12-23T02:00:00'), overnightCfg), false);

const disabledCfg = { ...overnightCfg, primeTimeEnabled: false };
assert.equal(isWithinPrimeTime(new Date('2026-12-22T12:00:00'), disabledCfg), true);

// 5. Prune seen map keeping the newest entries
const bigMap = {};
for (let i = 1; i <= 10; i += 1) {
  bigMap[`job-${i}`] = i * 100;
}
const pruned = pruneSeenMap(bigMap, 4);
assert.equal(Object.keys(pruned).length, 4);
assert.deepEqual(Object.keys(pruned).sort(), ['job-10', 'job-7', 'job-8', 'job-9']);

// 6. Delay calculation with and without jitter
assert.equal(computeNextDelayMinutes({ intervalMinutes: 4, jitterEnabled: false }), 4);
const minJitter = computeNextDelayMinutes({ intervalMinutes: 3, jitterEnabled: true }, () => 0);
const maxJitter = computeNextDelayMinutes({ intervalMinutes: 3, jitterEnabled: true }, () => 1);
assert.ok(Math.abs(minJitter - (3 + 5 / 60)) < 1e-9);
assert.ok(Math.abs(maxJitter - (3 + 25 / 60)) < 1e-9);

// 7. mergeSettings bounds and tabMode exclusivity
assert.equal(DEFAULT_SETTINGS.tabMode, 'replace');
assert.equal(DEFAULT_SETTINGS.detailFetchMode, 'incognito');
assert.equal(mergeSettings({ detailFetchMode: 'incognito' }).detailFetchMode, 'incognito');
assert.equal(mergeSettings({ detailFetchMode: 'normal' }).detailFetchMode, 'normal');
assert.equal(mergeSettings({ detailFetchMode: 'off' }).detailFetchMode, 'off');
assert.equal(mergeSettings({ detailFetchMode: 'invalid' }).detailFetchMode, 'incognito');

const sReplace = mergeSettings({ tabMode: 'replace', autoCloseTab: true, reuseTab: true });
assert.equal(sReplace.tabMode, 'replace');
assert.equal(sReplace.reuseTab, false);
assert.equal(sReplace.autoCloseTab, false);

const sAutoClose = mergeSettings({ tabMode: 'autoClose', reuseTab: true });
assert.equal(sAutoClose.tabMode, 'autoClose');
assert.equal(sAutoClose.reuseTab, false);
assert.equal(sAutoClose.autoCloseTab, true);

const s1 = mergeSettings({ intervalMinutes: 0, tabMode: 'reuse', autoCloseTab: true });
assert.equal(s1.intervalMinutes, 1);
assert.equal(s1.tabMode, 'reuse');
assert.equal(s1.reuseTab, true);
assert.equal(s1.autoCloseTab, false);

const sInvalid = mergeSettings({ tabMode: 'unknown' });
assert.equal(sInvalid.tabMode, 'replace');

const s2 = mergeSettings({ intervalMinutes: 999 });
assert.equal(s2.intervalMinutes, 60);

assert.equal(DEFAULT_SETTINGS.telegramLogBotToken, '');
assert.equal(DEFAULT_SETTINGS.telegramLogChatId, '');
const sLog = mergeSettings({ telegramLogBotToken: '  123:abc  ', telegramLogChatId: '  -100999  ' });
assert.equal(sLog.telegramLogBotToken, '123:abc');
assert.equal(sLog.telegramLogChatId, '-100999');

// 8. isMyFeedUrl helper
assert.equal(UPWORK_FEED_URL, 'https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1');
assert.equal(isMyFeedUrl('https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1'), true);
assert.equal(isMyFeedUrl('https://www.upwork.com/nx/find-work/my-feed'), true);
assert.equal(isMyFeedUrl('https://www.upwork.com/nx/find-work/my-feed/'), true);
assert.equal(isMyFeedUrl('https://example.com/nx/find-work/my-feed'), false);
assert.equal(isMyFeedUrl('https://www.upwork.com/nx/s/find-work/my-feed'), true);
assert.equal(isMyFeedUrl('https://www.upwork.com/nx/s/find-work/my-feed/'), true);
assert.equal(isMyFeedUrl('https://www.upwork.com/nx/s/find-work/my-feed?foo=bar'), true);
assert.equal(isMyFeedUrl('https://www.upwork.com/jobs/Node-Backend-Engineer_~02123/'), false);
assert.equal(isMyFeedUrl('https://example.com/nx/s/find-work/my-feed'), false);
assert.equal(isMyFeedUrl('not-a-url'), false);

// 9. Timestamp helpers (Snowflake decoding + relative fallback + HH:mm:ss)
const sampleRefMs = Date.UTC(2026, 11, 22, 14, 49, 0); // 2026-12-22 14:49:00 UTC
const job0SnowMs = decodeUpworkSnowflakeMs('2135385190639732035', sampleRefMs);
assert.equal(new Date(job0SnowMs).toISOString(), '2026-12-22T14:41:17.643Z');
assert.equal(decodeUpworkSnowflakeMs('not-a-snowflake', sampleRefMs), null);
assert.equal(decodeUpworkSnowflakeMs('12345', sampleRefMs), null);

assert.deepEqual(parsePostedRelativeMs('Posted just now'), { offsetMs: 15_000, toleranceMs: 180_000 });
assert.deepEqual(parsePostedRelativeMs('Posted 7 minutes ago'), { offsetMs: 420_000, toleranceMs: 240_000 });
assert.deepEqual(parsePostedRelativeMs('Posted 1 hour ago'), { offsetMs: 3_600_000, toleranceMs: 3_600_000 });
assert.equal(parsePostedRelativeMs('unknown text'), null);

// Exact Snowflake match for Job #0 (posted 7 minutes ago vs ~7.7m decoded)
const resolved0 = resolvePostedTimestamp(
  { id: '2135385190639732035', postedText: 'Posted 7 minutes ago' },
  sampleRefMs
);
assert.equal(resolved0.postedAtExact, true);
assert.equal(resolved0.postedAt, job0SnowMs);

// Estimated fallback for Job #3 (draft created 3.5h earlier, published "32 minutes ago")
const resolved3 = resolvePostedTimestamp(
  { id: '2135333788420801859', postedText: 'Posted 32 minutes ago' },
  sampleRefMs
);
assert.equal(resolved3.postedAtExact, false);
assert.equal(resolved3.postedAt, sampleRefMs - 32 * 60_000);

// formatTimeHMS returns HH:mm:ss with colons
const localSample = new Date(2026, 11, 22, 22, 5, 9);
assert.equal(formatTimeHMS(localSample), '22:05:09');
assert.equal(formatTimeHMS(localSample.getTime()), '22:05:09');
assert.equal(formatTimeHMS(null), '');

// 10. Redirect incremental retry backoff & duration formatter
assert.equal(MAX_REDIRECT_RETRIES, 10);
assert.equal(MAX_RETRY_FAILURES, 10);
assert.equal(getRetryDelaySeconds(1), 20);
assert.equal(getRedirectRetryDelaySeconds(1), 20);
assert.equal(getRetryDelaySeconds(2), 30);
assert.equal(getRetryDelaySeconds(3), 50);
assert.equal(getRetryDelaySeconds(4), 80);
assert.equal(getRetryDelaySeconds(5), 120);
assert.equal(getRetryDelaySeconds(6), 170);
assert.equal(getRetryDelaySeconds(7), 230);
assert.equal(getRetryDelaySeconds(8), 300);
assert.equal(getRetryDelaySeconds(9), 380);
assert.equal(getRetryDelaySeconds(12), 380);

assert.equal(formatDurationShort(20), '20 detik');
assert.equal(formatDurationShort(60), '1 menit');
assert.equal(formatDurationShort(120), '2 menit');
assert.equal(formatDurationShort(170), '2 menit 50 detik');

// 11. Challenge tab tracking & URL safety helpers
assert.equal(isUpworkOrChallengeUrl('https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1'), true);
assert.equal(isUpworkOrChallengeUrl('https://upwork.com/ab/account-security/login'), true);
assert.equal(isUpworkOrChallengeUrl('https://challenges.cloudflare.com/cdn-cgi/challenge-platform'), true);
assert.equal(isUpworkOrChallengeUrl('https://cloudflare.com/'), true);
assert.equal(isUpworkOrChallengeUrl('about:blank'), true);
assert.equal(isUpworkOrChallengeUrl(''), true);
assert.equal(isUpworkOrChallengeUrl('https://google.com'), false);
assert.equal(isUpworkOrChallengeUrl('https://evil-upwork.com'), false);
assert.equal(isUpworkOrChallengeUrl('not-a-url'), false);

assert.equal(isUpworkDomainUrl('https://www.upwork.com/jobs/~02123'), true);
assert.equal(isUpworkDomainUrl('https://upwork.com/nx/find-work/my-feed'), true);
assert.equal(isUpworkDomainUrl('https://challenges.cloudflare.com/cdn-cgi/challenge-platform'), true);
assert.equal(isUpworkDomainUrl('https://cloudflare.com/'), true);
assert.equal(isUpworkDomainUrl('about:blank'), false);
assert.equal(isUpworkDomainUrl(''), false);
assert.equal(isUpworkDomainUrl('https://google.com'), false);
assert.equal(isUpworkDomainUrl('https://evil-upwork.com'), false);
assert.equal(isUpworkDomainUrl('not-a-url'), false);

assert.deepEqual(getCandidateRecoveryTabIds([10, 20], [20, 30, 40], 40), [10, 20, 30]);
assert.deepEqual(getCandidateRecoveryTabIds([40, 10], [40, 50], 40), [40, 10, 50]);
assert.deepEqual(getCandidateRecoveryTabIds([10, 10, null, 'x'], [20, 20], null), [10, 20]);
assert.deepEqual(getCandidateRecoveryTabIds(null, undefined, 99), []);

assert.deepEqual(addTrackedTabId([], 10), [10]);
assert.deepEqual(addTrackedTabId([10, 20], 10), [10, 20]);
assert.deepEqual(addTrackedTabId([10, 20, 20, 'x', null], 30), [10, 20, 30]);
assert.deepEqual(addTrackedTabId([10], null), [10]);
assert.deepEqual(addTrackedTabId(null, undefined), []);
assert.deepEqual(addTrackedTabId([10], 10.5), [10]);

assert.deepEqual(removeTrackedTabId([10, 20, 30], 20), [10, 30]);
assert.deepEqual(removeTrackedTabId([10, 20], 99), [10, 20]);
assert.deepEqual(removeTrackedTabId([], 10), []);
assert.deepEqual(removeTrackedTabId(null, 10), []);

// 12. Static retry helper (4 attempts, 3s fixed delay)
assert.equal(DETAIL_FETCH_MAX_ATTEMPTS, 4);
assert.equal(DETAIL_FETCH_RETRY_DELAY_MS, 3_000);

{
  const waits = [];
  let calls = 0;
  const r = await fetchWithStaticRetry(
    async () => {
      calls += 1;
      return { ok: true, detail: { connectsRequired: 9 } };
    },
    { waitFn: async (ms) => waits.push(ms) }
  );
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 1);
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
}

{
  const waits = [];
  let calls = 0;
  const r = await fetchWithStaticRetry(
    async () => {
      calls += 1;
      if (calls < 3) return { ok: false, reason: `fail-${calls}` };
      return { ok: true, detail: { connectsRequired: 12 } };
    },
    { waitFn: async (ms) => waits.push(ms) }
  );
  assert.equal(r.ok, true);
  assert.equal(r.attempts, 3);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [3_000, 3_000]);
}

{
  const waits = [];
  let calls = 0;
  const r = await fetchWithStaticRetry(
    async () => {
      calls += 1;
      if (calls === 2) throw new Error('boom');
      return { ok: false, reason: 'timeout' };
    },
    { waitFn: async (ms) => waits.push(ms) }
  );
  assert.equal(r.ok, false);
  assert.equal(r.attempts, 4);
  assert.equal(calls, 4);
  assert.equal(r.error, 'timeout');
  assert.deepEqual(waits, [3_000, 3_000, 3_000]);
}

{
  const waits = [];
  let calls = 0;
  const r = await fetchWithStaticRetry(
    async () => {
      calls += 1;
      return { ok: false, abortBatch: true, reason: 'navigated away' };
    },
    { waitFn: async (ms) => waits.push(ms) }
  );
  assert.equal(r.ok, false);
  assert.equal(r.abortBatch, true);
  assert.equal(r.attempts, 1);
  assert.equal(calls, 1);
  assert.deepEqual(waits, []);
}

// 13. mergeJobWithDetail preserves My Feed fields and enriches new ones
const baseFeedJob = {
  id: '2136770371155617955',
  title: 'Next.js Music App',
  url: 'https://www.upwork.com/jobs/~022136770371155617955?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed',
  proposalCount: 11,
  proposalsTier: '10 to 15',
  description: 'Short feed desc',
  skills: ['Next.js', 'Supabase'],
  paymentVerified: true,
  clientLocation: 'Vietnam'
};

const fallbackMerged = mergeJobWithDetail(baseFeedJob, null);
assert.equal(fallbackMerged.detailFetched, false);
assert.deepEqual(fallbackMerged.skills, ['Next.js', 'Supabase']);
assert.equal(fallbackMerged.proposalCount, 11);

const enriched = mergeJobWithDetail(baseFeedJob, {
  proposalsTier: '15 to 20',
  description: 'Full multiline description from drawer\nSecond line',
  skills: [],
  connectsRequired: 9,
  availableConnects: 86,
  locationScope: 'Worldwide',
  projectType: 'Ongoing project',
  interviewsCount: 0,
  invitesSent: 0,
  unansweredInvites: 0,
  hiresCount: 0,
  lastViewedByClient: '21 min ago',
  phoneVerified: true,
  clientLocalTime: '5:46 PM',
  clientHireRate: '0% hire rate, 1 open job',
  clientMemberSince: 'Member since Dec 22, 2026',
  clientHires: '5 hires, 1 active',
  clientHistoryCount: 3,
  clientHistory: [
    {
      title: 'Portfolio Site',
      rating: '5.0',
      feedback: 'Great client!',
      dateRange: 'May 2026 - Jul 2026',
      stats: 'Fixed-price $200'
    }
  ],
  screeningQuestions: ['Share 2 links.', 'When can you start?'],
  preferredQualifications: [{ label: 'Location', value: 'India', met: false }]
});
assert.equal(enriched.detailFetched, true);
assert.equal(enriched.proposalCount, 11);
assert.equal(enriched.proposalsTier, '15 to 20');
assert.deepEqual(enriched.skills, ['Next.js', 'Supabase']);
assert.equal(enriched.connectsRequired, 9);
assert.equal(enriched.availableConnects, 86);
assert.equal(enriched.locationScope, 'Worldwide');
assert.equal(enriched.projectType, 'Ongoing project');
assert.equal(enriched.interviewsCount, 0);
assert.equal(enriched.invitesSent, 0);
assert.equal(enriched.unansweredInvites, 0);
assert.equal(enriched.hiresCount, 0);
assert.equal(enriched.lastViewedByClient, '21 min ago');
assert.equal(enriched.phoneVerified, true);
assert.equal(enriched.clientLocalTime, '5:46 PM');
assert.equal(enriched.clientHireRate, '0% hire rate, 1 open job');
assert.equal(enriched.clientHires, '5 hires, 1 active');
assert.equal(enriched.clientHistoryCount, 3);
assert.equal(enriched.clientHistory.length, 1);
assert.equal(enriched.clientMemberSince, 'Member since Dec 22, 2026');
assert.deepEqual(enriched.screeningQuestions, ['Share 2 links.', 'When can you start?']);
assert.deepEqual(enriched.preferredQualifications, [{ label: 'Location', value: 'India', met: false }]);
assert.ok(enriched.description.includes('\nSecond line'));

// Existing arrays preserved if detail has empty arrays
const kept = mergeJobWithDetail(enriched, { screeningQuestions: [], preferredQualifications: [], clientHistory: [] });
assert.deepEqual(kept.screeningQuestions, ['Share 2 links.', 'When can you start?']);
assert.deepEqual(kept.preferredQualifications, [{ label: 'Location', value: 'India', met: false }]);
assert.equal(kept.clientHistory.length, 1);
assert.equal(kept.clientHistoryCount, 3);

// Prefer fresher detail.proposalCount and exact detail.postedAt when feed timestamp is estimated
const exactMs = Date.parse('2026-12-26T11:37:40.239Z');
const upgraded = mergeJobWithDetail(
  { ...baseFeedJob, postedAt: exactMs - 60_000, postedAtExact: false },
  { proposalCount: 52, postedAt: exactMs, postedAtExact: true }
);
assert.equal(upgraded.proposalCount, 52);
assert.equal(upgraded.postedAt, exactMs);
assert.equal(upgraded.postedAtExact, true);

// 14. buildIncognitoJobDetailUrl & isJobDetailUrl
assert.equal(
  buildIncognitoJobDetailUrl({
    id: '2136788530034767806',
    url: 'https://www.upwork.com/jobs/~022136788530034767806?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed'
  }),
  'https://www.upwork.com/jobs/~022136788530034767806?referrer_url_path=%2Fmy-feed%2Fdetails%2F~022136788530034767806'
);
assert.equal(
  buildIncognitoJobDetailUrl({ id: '2136788530034767806' }),
  'https://www.upwork.com/jobs/~022136788530034767806?referrer_url_path=%2Fmy-feed%2Fdetails%2F~022136788530034767806'
);
assert.equal(buildIncognitoJobDetailUrl({ id: 'not-numeric', url: '' }), '');

assert.equal(
  isJobDetailUrl('https://www.upwork.com/jobs/~022136788530034767806?referrer_url_path=%2Fmy-feed%2Fdetails%2F~022136788530034767806'),
  true
);
assert.equal(
  isJobDetailUrl('https://www.upwork.com/freelance-jobs/apply/Full-Stack-Developer_~022136788530034767806/'),
  true
);
assert.equal(isJobDetailUrl('https://www.upwork.com/nx/find-work/my-feed'), false);
assert.equal(isJobDetailUrl('https://www.upwork.com/ab/account-security/login'), false);
assert.equal(isJobDetailUrl('https://example.com/jobs/~02123'), false);
assert.equal(isJobDetailUrl('invalid-url'), false);

// 15. Supabase upload settings defaults & normalization
assert.equal(DEFAULT_SETTINGS.supabaseEnabled, false);
assert.equal(DEFAULT_SETTINGS.supabaseIngestUrl, '');
assert.equal(DEFAULT_SETTINGS.supabaseIngestKey, '');
assert.equal(DEFAULT_SETTINGS.supabaseUploadScope, 'all_new');
assert.equal(DEFAULT_SETTINGS.supabaseUploadBaseline, true);
assert.equal(DEFAULT_SETTINGS.supabaseLogRuns, true);

const sSupa = mergeSettings({
  supabaseEnabled: 1,
  supabaseIngestUrl: '  https://proj.supabase.co/functions/v1/ingest-jobs  ',
  supabaseIngestKey: '  secret-key  ',
  supabaseUploadScope: 'all_scraped',
  supabaseUploadBaseline: 0,
  supabaseLogRuns: false
});
assert.equal(sSupa.supabaseEnabled, true);
assert.equal(sSupa.supabaseIngestUrl, 'https://proj.supabase.co/functions/v1/ingest-jobs');
assert.equal(sSupa.supabaseIngestKey, 'secret-key');
assert.equal(sSupa.supabaseUploadScope, 'all_scraped');
assert.equal(sSupa.supabaseUploadBaseline, false);
assert.equal(sSupa.supabaseLogRuns, false);

assert.equal(mergeSettings({ supabaseUploadScope: 'filtered_only' }).supabaseUploadScope, 'filtered_only');
assert.equal(mergeSettings({ supabaseUploadScope: 'invalid' }).supabaseUploadScope, 'all_new');

// Semantic matcher & matched Telegram bot settings
assert.equal(DEFAULT_SETTINGS.telegramMatchedBotToken, '');
assert.equal(DEFAULT_SETTINGS.telegramMatchedChatId, '');
assert.equal(DEFAULT_SETTINGS.semanticEnabled, false);
assert.equal(DEFAULT_SETTINGS.semanticEndpoint, 'http://matcher:8787');
assert.equal(DEFAULT_SETTINGS.semanticThreshold, 0.70);
assert.equal(DEFAULT_SETTINGS.semanticFailOpen, true);

const sSem = mergeSettings({
  telegramMatchedBotToken: '  123:ABC  ',
  telegramMatchedChatId: '  -100999  ',
  semanticEnabled: 1,
  semanticEndpoint: '  http://127.0.0.1:8787  ',
  semanticThreshold: 0.99,
  semanticExperiences: '  Built Laravel store\nBuilt Go API  ',
  semanticNegatives: '  Figma mockups  ',
  semanticFailOpen: false
});
assert.equal(sSem.telegramMatchedBotToken, '123:ABC');
assert.equal(sSem.telegramMatchedChatId, '-100999');
assert.equal(sSem.semanticEnabled, true);
assert.equal(sSem.semanticEndpoint, 'http://127.0.0.1:8787');
assert.equal(sSem.semanticThreshold, 0.95);
assert.equal(sSem.semanticExperiences, 'Built Laravel store\nBuilt Go API');
assert.equal(sSem.semanticNegatives, 'Figma mockups');
assert.equal(sSem.semanticFailOpen, false);

assert.equal(mergeSettings({ semanticThreshold: 0.01 }).semanticThreshold, 0.10);
assert.equal(mergeSettings({ semanticThreshold: 'abc' }).semanticThreshold, 0.70);

// Semantic pre-filter defaults & client quality helpers
assert.equal(DEFAULT_SETTINGS.semanticRequirePaymentVerified, true);
assert.equal(DEFAULT_SETTINGS.semanticRequireClientReview, true);
assert.equal(DEFAULT_SETTINGS.semanticRequireClientSpent, true);
assert.equal(DEFAULT_SETTINGS.semanticRequireClientHireRate, true);

const sPreOff = mergeSettings({
  semanticRequirePaymentVerified: false,
  semanticRequireClientReview: false,
  semanticRequireClientSpent: false,
  semanticRequireClientHireRate: false
});
assert.equal(sPreOff.semanticRequirePaymentVerified, false);
assert.equal(sPreOff.semanticRequireClientReview, false);
assert.equal(sPreOff.semanticRequireClientSpent, false);
assert.equal(sPreOff.semanticRequireClientHireRate, false);

assert.equal(hasClientReview({ clientRating: '4.9' }), true);
assert.equal(hasClientReview({ clientReviewsText: '4.99 of 1,639 reviews' }), true);
assert.equal(hasClientReview({ clientReviewsText: '3 reviews' }), true);
assert.equal(hasClientReview({ clientRating: '0', clientReviewsText: '0 reviews' }), false);
assert.equal(hasClientReview({ clientRating: null, clientReviewsText: '' }), false);

assert.equal(hasClientTotalSpent({ clientTotalSpent: '$8K total spent' }), true);
assert.equal(hasClientTotalSpent({ clientTotalSpent: '$1,200+ spent' }), true);
assert.equal(hasClientTotalSpent({ clientTotalSpent: '$0 spent' }), false);
assert.equal(hasClientTotalSpent({ clientTotalSpent: '' }), false);

assert.equal(hasClientHireRate({ clientHireRate: '60% hire rate, 2 open jobs' }), true);
assert.equal(hasClientHireRate({ clientHireRate: '100% hire rate' }), true);
assert.equal(hasClientHireRate({ clientHireRate: '0% hire rate' }), false);
assert.equal(hasClientHireRate({ clientHireRate: '' }), false);

const qualifiedJob = {
  paymentVerified: true,
  clientRating: '4.9',
  clientReviewsText: '4.9 of 12 reviews',
  clientTotalSpent: '$8K total spent',
  clientHireRate: '60% hire rate, 2 open jobs'
};
assert.equal(passesSemanticPreFilter(qualifiedJob, DEFAULT_SETTINGS), true);
assert.equal(passesSemanticPreFilter({ ...qualifiedJob, paymentVerified: false }, DEFAULT_SETTINGS), false);
assert.equal(passesSemanticPreFilter({ ...qualifiedJob, clientRating: null, clientReviewsText: '' }, DEFAULT_SETTINGS), false);
assert.equal(passesSemanticPreFilter({ ...qualifiedJob, clientTotalSpent: '$0 spent' }, DEFAULT_SETTINGS), false);
assert.equal(passesSemanticPreFilter({ ...qualifiedJob, clientHireRate: '0% hire rate' }, DEFAULT_SETTINGS), false);
assert.equal(
  passesSemanticPreFilter(
    { paymentVerified: false, clientRating: null, clientTotalSpent: '$0', clientHireRate: '0%' },
    sPreOff
  ),
  true
);

console.log('ALL logic tests passed!');
