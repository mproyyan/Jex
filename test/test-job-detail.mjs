import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  extractJobDetailFromHtml,
  mergeJobWithDetail,
  parseNuxtDataFromHtml
} from '../extension/lib/job-detail.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// 1. Non-Nuxt / Cloudflare HTML returns null safely
assert.equal(parseNuxtDataFromHtml('<html><title>Just a moment...</title></html>'), null);
assert.equal(extractJobDetailFromHtml('<html><title>Just a moment...</title></html>'), null);
assert.equal(extractJobDetailFromHtml('<script id="__NUXT_DATA__">{invalid</script>'), null);
assert.equal(extractJobDetailFromHtml(''), null);

// 2. Synthetic experienced client payload with full stats, bidRange, questions, and unmatched qualification
const syntheticArr = [{ vuex: 1 }, { jobDetails: 2 }, null];
function encode(value) {
  if (value === null || typeof value !== 'object') {
    const idx = syntheticArr.length;
    syntheticArr.push(value);
    return idx;
  }
  if (Array.isArray(value)) {
    const idx = syntheticArr.length;
    syntheticArr.push(null);
    syntheticArr[idx] = value.map(encode);
    return idx;
  }
  const idx = syntheticArr.length;
  syntheticArr.push(null);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = encode(v);
  }
  syntheticArr[idx] = out;
  return idx;
}

const payloadIdx = encode({
  job: {
    publishTime: '2026-12-25T10:00:00.000Z',
    description: 'Full detailed description from SSR job page that is longer than the feed snippet.',
    category: { name: 'Full Stack Development' },
    durationLabel: '3 to 6 months',
    isContractToHire: false,
    numberOfPositionsToHire: 2,
    questions: ['Have you built Nuxt apps before?', 'What is your availability?'],
    clientActivity: {
      totalApplicants: 12,
      totalInvitedToInterview: 3,
      invitationsSent: 4,
      unansweredInvites: 1,
      totalHired: 1,
      lastBuyerActivity: '2026-12-25T12:30:00.000Z'
    },
    annotations: { tags: ['searchable'] }
  },
  buyer: {
    isPaymentMethodVerified: true,
    location: {
      city: 'Sydney',
      country: 'AUS',
      countryTimezone: 'Australia/Sydney (UTC+11:00)',
      offsetFromUtcMillis: 39_600_000
    },
    stats: {
      totalCharges: { amount: 12500 },
      totalJobsWithHires: 8,
      hoursCount: 240,
      score: 4.95,
      feedbackCount: 7,
      totalAssignments: 9,
      activeAssignmentsCount: 2
    },
    jobs: { postedCount: 10, openCount: 2 },
    company: { contractDate: '2023-04-15T00:00:00.000Z', profile: { industry: 'Technology', size: '10-49' } },
    avgHourlyJobsRate: { amount: 42 },
    isEnterprise: false,
    isTopClient: true
  },
  connects: { requiredConnects: 15, availableConnects: 107, pricing: { price: 15 } },
  applicants: {
    applicantsBidsStats: {
      minRateBid: { amount: 30 },
      avgRateBid: { amount: 50 },
      maxRateBid: { amount: 75 }
    }
  },
  isPhoneVerified: true,
  currentUserInfo: {
    freelancerInfo: {
      qualificationsMatches: {
        matches: [
          { qualification: 4, clientPreferredLabel: 'Fluent', qualified: true },
          { qualification: 6, clientPreferredLabel: 'At least 90%', qualified: false }
        ]
      }
    }
  }
});
syntheticArr[2] = ['Reactive', payloadIdx];
const syntheticHtml = `<html><head></head><body><script type="application/json" id="__NUXT_DATA__">${JSON.stringify(syntheticArr)}</script></body></html>`;
const synthDetail = extractJobDetailFromHtml(syntheticHtml);
assert.ok(synthDetail);
assert.equal(synthDetail.requiredConnects, 15);
assert.equal(synthDetail.availableConnects, 107);
assert.equal(synthDetail.numberOfPositionsToHire, 2);
assert.equal(synthDetail.isFirstJobPost, false);
assert.deepEqual(synthDetail.questions, ['Have you built Nuxt apps before?', 'What is your availability?']);
assert.equal(synthDetail.client.paymentVerified, true);
assert.equal(synthDetail.client.phoneVerified, true);
assert.equal(synthDetail.client.city, 'Sydney');
assert.equal(synthDetail.client.country, 'AUS');
assert.equal(synthDetail.client.offsetFromUtcMillis, 39_600_000);
assert.equal(synthDetail.client.postedCount, 10);
assert.equal(synthDetail.client.openCount, 2);
assert.equal(synthDetail.client.totalJobsWithHires, 8);
assert.equal(synthDetail.client.hireRatePercent, 80);
assert.equal(synthDetail.client.totalSpent, 12500);
assert.equal(synthDetail.client.avgHourlyRate, 42);
assert.equal(synthDetail.client.feedbackCount, 7);
assert.equal(synthDetail.client.memberSince, '2023-04-15T00:00:00.000Z');
assert.equal(synthDetail.activity.totalApplicants, 12);
assert.equal(synthDetail.activity.interviews, 3);
assert.equal(synthDetail.activity.invitesSent, 4);
assert.equal(synthDetail.activity.unansweredInvites, 1);
assert.equal(synthDetail.activity.hires, 1);
assert.equal(synthDetail.activity.lastViewedAt, '2026-12-25T12:30:00.000Z');
assert.deepEqual(synthDetail.activity.bidRange, { min: 30, avg: 50, max: 75 });
assert.deepEqual(synthDetail.qualifications, {
  total: 2,
  matched: 1,
  unmatchedLabels: ['Job Success Score (At least 90%)']
});

// 3. mergeJobWithDetail upgrades fields safely while keeping My Feed location
const merged = mergeJobWithDetail(
  {
    id: '123',
    title: 'Test',
    clientLocation: 'Australia',
    description: 'Short snippet',
    proposalCount: 5,
    clientRating: null,
    paymentVerified: false
  },
  synthDetail
);
assert.equal(merged.clientLocation, 'Australia');
assert.equal(merged.description, synthDetail.description);
assert.equal(merged.proposalCount, 12);
assert.equal(merged.paymentVerified, true);
assert.equal(merged.clientRating, '5.0');
assert.equal(merged.postedAtExact, true);
assert.equal(merged.postedAt, Date.parse('2026-12-25T10:00:00.000Z'));

// 4. Optional real snapshot test against gitignored upwork-job.html
const realSnapshotPath = path.join(rootDir, 'upwork-job.html');
if (fs.existsSync(realSnapshotPath)) {
  const realHtml = fs.readFileSync(realSnapshotPath, 'utf8');
  const realDetail = extractJobDetailFromHtml(realHtml);
  assert.ok(realDetail, 'Expected real upwork-job.html to parse');
  assert.equal(realDetail.requiredConnects, 9);
  assert.equal(realDetail.availableConnects, 86);
  assert.equal(realDetail.client.paymentVerified, true);
  assert.equal(realDetail.client.phoneVerified, true);
  assert.equal(realDetail.client.city, 'Karachi');
  assert.equal(realDetail.client.country, 'PAK');
  assert.equal(realDetail.activity.totalApplicants, 37);
  assert.equal(realDetail.activity.interviews, 1);
  assert.equal(realDetail.activity.hires, 0);
  assert.equal(realDetail.activity.lastViewedAt, '2026-12-25T13:49:43.131Z');
  assert.equal(realDetail.isFirstJobPost, true);
  assert.equal(realDetail.qualifications.total, 6);
  assert.equal(realDetail.qualifications.matched, 6);
  console.log('ALL job-detail tests passed! (including real upwork-job.html snapshot)');
} else {
  console.log('ALL job-detail tests passed! (synthetic only)');
}
