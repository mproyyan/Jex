import assert from 'node:assert/strict';
import { formatTimeHMS } from '../extension/lib/logic.js';
import {
  MAX_TELEGRAM_MESSAGE_LEN,
  dispatchAlerts,
  formatDetailFailureNotice,
  formatTelegramJobMessage,
  formatTelegramSystemNotice,
  getTelegramRenderedLength,
  partitionJobsBySemanticMatch
} from '../extension/lib/notifier.js';

const longDesc = 'Build a resilient API & UI <system> for our team. '.repeat(20);
const postedTs = new Date(2026, 11, 22, 21, 41, 17).getTime();
const detectedTs = new Date(2026, 11, 22, 21, 48, 32).getTime();
const job = {
  id: '2135385190639732035',
  title: 'Node.js & <React> Engineer',
  url: 'https://www.upwork.com/jobs/~022135385190639732035?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed',
  budget: 'Hourly: $45-$70',
  experienceLevel: 'Expert',
  estTime: 'Est. Time: More than 6 months',
  hoursPerWeek: '30+ hrs/week',
  proposalsTier: 'Fewer than 5',
  proposalCount: 1,
  postedText: 'Posted 7 minutes ago',
  postedAt: postedTs,
  postedAtExact: true,
  detectedAt: detectedTs,
  paymentVerified: true,
  clientRating: '4.9',
  clientLocation: 'Philippines',
  skills: ['Node.js', 'API', 'MongoDB', 'React', 'PostgreSQL', 'MySQL', 'Docker', 'Redis', 'AWS', 'GraphQL'],
  description: longDesc,
  isHiringNow: true
};

const { text, reply_markup } = formatTelegramJobMessage(job);

// Header & title escaping
assert.ok(text.includes('🔥 <b>HIRING NOW</b> • 🆕 <b>Job Baru Upwork</b>'));
assert.ok(text.includes('<b>Node.js &amp; &lt;React&gt; Engineer</b>'));

// Details
assert.ok(text.includes('💰 <b>Budget:</b> Hourly: $45-$70'));
assert.ok(text.includes('🎯 <b>Level:</b> Expert'));
assert.ok(text.includes('⏱ <b>Durasi:</b> More than 6 months • 30+ hrs/week'));
assert.ok(text.includes('📨 <b>Proposals:</b> Fewer than 5 (<i>1 pelamar</i>)'));
assert.ok(text.includes(`🕒 <b>Diposting:</b> ${formatTimeHMS(postedTs)} (<i>Posted 7 minutes ago</i>)`));
assert.ok(text.includes(`📡 <b>Terdeteksi:</b> ${formatTimeHMS(detectedTs)}`));

// Client & skills cap at 8 with (+2)
assert.ok(text.includes('👤 <b>Client:</b> ✅ Payment verified • ⭐ 4.9 • 📍 Philippines'));
assert.ok(text.includes('<code>Node.js</code>'));
assert.ok(text.includes('<code>Redis</code>'));
assert.ok(!text.includes('<code>AWS</code>'));
assert.ok(text.includes('<i>(+2)</i>'));

// Expandable blockquote + HTML escaping + full description when within Telegram limit
assert.ok(text.includes('<blockquote expandable>'));
assert.ok(text.includes('&lt;system&gt;'));
assert.ok(!text.includes('…</blockquote>'));
const escapedLongDesc = longDesc
  .trim()
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');
assert.ok(text.includes(`<blockquote expandable>${escapedLongDesc}</blockquote>`));
assert.ok(getTelegramRenderedLength(text) <= MAX_TELEGRAM_MESSAGE_LEN);

// Inline button URL
assert.deepEqual(reply_markup, {
  inline_keyboard: [[
    {
      text: '🚀 Buka Job di Upwork',
      url: 'https://www.upwork.com/jobs/~022135385190639732035?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed'
    }
  ]]
});

// Non-hiring, unverified, no description, no URL
const minimal = formatTelegramJobMessage({
  title: 'Simple Task',
  paymentVerified: false,
  isHiringNow: false
});
assert.ok(minimal.text.startsWith('🆕 <b>Job Baru Upwork</b>'));
assert.ok(minimal.text.includes('⚠️ Payment unverified'));
assert.ok(!minimal.text.includes('<blockquote'));
assert.equal(minimal.reply_markup, undefined);

// Estimated timestamp prefix (~) when postedAtExact is false
const estTs = new Date(2026, 11, 22, 22, 0, 0).getTime();
const estimated = formatTelegramJobMessage({
  title: 'Drafted Earlier Job',
  postedText: 'Posted 32 minutes ago',
  postedAt: estTs,
  postedAtExact: false
});
assert.ok(estimated.text.includes(`🕒 <b>Diposting:</b> ~${formatTimeHMS(estTs)} (<i>Posted 32 minutes ago</i>)`));

// System notice formatting & HTML escaping
const notice = formatTelegramSystemNotice(
  '🛑 Upwork <Radar> Dihentikan',
  ['Gagal 10/10 kali', 'URL: https://www.upwork.com/a?x=1&y=2'],
  'https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1'
);
assert.ok(notice.text.includes('<b>🛑 Upwork &lt;Radar&gt; Dihentikan</b>'));
assert.ok(notice.text.includes('Gagal 10/10 kali'));
assert.ok(notice.text.includes('x=1&amp;y=2'));
assert.deepEqual(notice.reply_markup, {
  inline_keyboard: [[{ text: '🔗 Buka Upwork My Feed', url: 'https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1' }]]
});

const noticeNoBtn = formatTelegramSystemNotice('Info', ['Line 1']);
assert.equal(noticeNoBtn.reply_markup, undefined);

const noticeCustomLabel = formatTelegramSystemNotice(
  'Detail',
  ['Body'],
  'https://www.upwork.com/jobs/~02123',
  '🔗 Buka Detail Job'
);
assert.deepEqual(noticeCustomLabel.reply_markup, {
  inline_keyboard: [[{ text: '🔗 Buka Detail Job', url: 'https://www.upwork.com/jobs/~02123' }]]
});

// formatDetailFailureNotice
assert.equal(formatDetailFailureNotice([]), null);
assert.equal(formatDetailFailureNotice(null), null);

const singleFailTs = new Date(2026, 11, 28, 20, 30, 45).getTime();
const singleFail = formatDetailFailureNotice(
  [{
    jobId: '2136788530034767806',
    jobTitle: 'Golang REST API Engineer',
    jobUrl: 'https://www.upwork.com/jobs/~022136788530034767806?referrer_url_path=%2Fmy-feed%2Fdetails%2F~022136788530034767806',
    reason: 'Halaman detail ter-redirect ke www.upwork.com/ab/account-security/login.',
    redirectUrl: 'https://www.upwork.com/ab/account-security/login',
    attempts: 4
  }],
  { mode: 'normal', targetCount: 2, timestampMs: singleFailTs }
);
assert.equal(singleFail.title, '⚠️ Gagal Scrape Detail Job (1/2)');
assert.equal(singleFail.actionUrl, 'https://www.upwork.com/jobs/~022136788530034767806?referrer_url_path=%2Fmy-feed%2Fdetails%2F~022136788530034767806');
assert.equal(singleFail.actionLabel, '🔗 Buka Detail Job');
assert.ok(singleFail.lines.includes('Mode: Browser Normal'));
assert.ok(singleFail.lines.includes(`Waktu: ${formatTimeHMS(singleFailTs)}`));
assert.ok(singleFail.lines.some((l) => l.includes('Golang REST API Engineer (2136788530034767806)') && l.includes('[4x coba]')));
assert.ok(singleFail.lines.some((l) => l.includes('Redirect: https://www.upwork.com/ab/account-security/login')));

const multiFail = formatDetailFailureNotice(
  [
    { jobId: '1', jobTitle: 'Job A', jobUrl: 'https://www.upwork.com/jobs/~021', reason: 'timeout', attempts: 4 },
    { jobId: '2', jobTitle: 'Job B', jobUrl: 'https://www.upwork.com/jobs/~022', reason: 'cloudflare', attempts: 0 }
  ],
  { mode: 'incognito', targetCount: 3, timestampMs: singleFailTs }
);
assert.equal(multiFail.title, '⚠️ Gagal Scrape Detail Job (2/3)');
assert.equal(multiFail.actionUrl, 'https://www.upwork.com/nx/find-work/my-feed?fromAppshell=1');
assert.equal(multiFail.actionLabel, '🔗 Buka Upwork My Feed');
assert.ok(multiFail.lines.includes('Mode: Incognito'));
assert.ok(multiFail.lines.some((l) => l.includes('Job B (2) — cloudflare') && !l.includes('x coba]')));

const incognitoBlocked = formatDetailFailureNotice(
  [{
    jobId: '9',
    jobTitle: '3 job baru',
    isIncognitoNotAllowed: true,
    reason: 'Izin "Allow in Incognito" belum diaktifkan untuk ekstensi.',
    attempts: 0
  }],
  { mode: 'incognito', targetCount: 3, timestampMs: singleFailTs }
);
assert.equal(incognitoBlocked.title, '⚠️ Gagal Scrape Detail Job (Izin Incognito Nonaktif)');

// Enriched drawer job formatting & HTML escaping
const enrichedJob = {
  id: '2136770371155617955',
  title: 'Next.js & Supabase Academy App',
  url: 'https://www.upwork.com/jobs/~022136770371155617955?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed',
  budget: 'Fixed-price: $280.00',
  experienceLevel: 'Intermediate',
  projectType: 'Ongoing project',
  locationScope: 'Worldwide',
  connectsRequired: 9,
  availableConnects: 86,
  proposalsTier: '15 to 20',
  proposalCount: 11,
  interviewsCount: 1,
  invitesSent: 2,
  unansweredInvites: 1,
  hiresCount: 0,
  lastViewedByClient: '21 min ago',
  postedText: 'Posted 20 minutes ago',
  paymentVerified: true,
  phoneVerified: true,
  clientLocation: 'Vietnam',
  clientLocalTime: '5:46 PM',
  clientTotalSpent: '$10K <total>',
  clientHires: '5 hires, 1 active',
  clientHireRate: '0% hire rate, 1 open job',
  clientMemberSince: 'Member since Dec 22, 2026',
  clientHistoryCount: 3,
  clientHistory: [
    {
      title: 'Showcase <Website>',
      rating: '5.0',
      feedback: 'Great client & clear brief.',
      freelancerName: 'Gabriel C.',
      dateRange: 'May 2026 - Jul 2026',
      stats: 'Fixed-price $183.39'
    },
    {
      title: 'Branding Task',
      rating: '4.8',
      feedback: '',
      freelancerName: 'Isha J.',
      feedbackToFreelancer: 'Strong technical competence.',
      dateRange: 'Nov 2025 - Jan 2026',
      stats: 'Fixed-price'
    }
  ],
  skills: ['Next.js', 'Supabase'],
  preferredQualifications: [
    { label: 'Location', value: 'India', met: false }
  ],
  screeningQuestions: [
    'Share links to 2 <live> apps.',
    'How do you secure user data & privacy?'
  ],
  isHiringNow: false
};
const enrichedMsg = formatTelegramJobMessage(enrichedJob);
assert.ok(enrichedMsg.text.includes('📂 <b>Tipe:</b> Ongoing project • 🌍 Worldwide'));
assert.ok(enrichedMsg.text.includes('🪙 <b>Connects:</b> 9 Connects (<i>tersedia: 86</i>)'));
assert.ok(enrichedMsg.text.includes('📊 <b>Aktivitas:</b> Interview: 1 • Invites: 2 (Pending: 1) • Hired: 0 • Last viewed: 21 min ago'));
assert.ok(enrichedMsg.text.includes('👤 <b>Client:</b> ✅ Payment verified • 📱 Phone verified • 📍 Vietnam (5:46 PM)'));
assert.ok(enrichedMsg.text.includes('🏢 <b>Info Client:</b> $10K &lt;total&gt; • 5 hires, 1 active • 0% hire rate, 1 open job • Member since Dec 22, 2026'));
assert.ok(enrichedMsg.text.includes('⚠️ <b>Kualifikasi:</b> ❌ Location: India'));
assert.ok(enrichedMsg.text.includes('❓ <b>Pertanyaan (2):</b>\n<blockquote expandable>1. Share links to 2 &lt;live&gt; apps.\n2. How do you secure user data &amp; privacy?</blockquote>'));
assert.ok(enrichedMsg.text.includes('📜 <b>Riwayat Client (3):</b>\n<blockquote expandable>• Showcase &lt;Website&gt;\n  ★ 5.0 • Fixed-price $183.39 • May 2026 - Jul 2026\n  &quot;Great client &amp; clear brief.&quot;\n• Branding Task\n  ★ 4.8 • Fixed-price • Nov 2025 - Jan 2026\n  To Isha J.: &quot;Strong technical competence.&quot;</blockquote>'));

// Met qualifications use check icon header
const metQualMsg = formatTelegramJobMessage({
  title: 'Qualified Job',
  preferredQualifications: [{ label: 'Job Success Score', value: 'At least 90%', met: true }]
});
assert.ok(metQualMsg.text.includes('✅ <b>Kualifikasi:</b> ✅ Job Success Score: At least 90%'));

// Single-pass HTML entity decoding in getTelegramRenderedLength
assert.equal(getTelegramRenderedLength('<b>&amp;lt;tag&amp;gt;</b>'), '&lt;tag&gt;'.length);

// Very long description on a basic job is truncated to fit 4,096 rendered chars (> 3,000 preserved)
const veryLongDesc = 'Detailed project requirement and deliverable specification. '.repeat(90);
const basicLongMsg = formatTelegramJobMessage({
  title: 'Long Description Job',
  description: veryLongDesc
});
assert.ok(basicLongMsg.text.includes('…</blockquote>'));
assert.ok(getTelegramRenderedLength(basicLongMsg.text) <= MAX_TELEGRAM_MESSAGE_LEN);
const basicDescMatch = basicLongMsg.text.match(/<blockquote expandable>([\s\S]*?)<\/blockquote>/);
assert.ok(basicDescMatch && getTelegramRenderedLength(basicDescMatch[1]) > 3000);

// Very long description on a heavily enriched job preserves screening questions & client history
const enrichedLongMsg = formatTelegramJobMessage({
  ...enrichedJob,
  description: veryLongDesc
});
assert.ok(enrichedLongMsg.text.includes('…</blockquote>'));
assert.ok(enrichedLongMsg.text.includes('❓ <b>Pertanyaan (2):</b>'));
assert.ok(enrichedLongMsg.text.includes('📜 <b>Riwayat Client (3):</b>'));
assert.ok(getTelegramRenderedLength(enrichedLongMsg.text) <= MAX_TELEGRAM_MESSAGE_LEN);
assert.ok(
  enrichedLongMsg.text.indexOf('📝 <b>Deskripsi:</b>') <
  enrichedLongMsg.text.indexOf('❓ <b>Pertanyaan (2):</b>')
);
assert.ok(
  enrichedLongMsg.text.indexOf('❓ <b>Pertanyaan (2):</b>') <
  enrichedLongMsg.text.indexOf('📜 <b>Riwayat Client (3):</b>')
);

// HTML special chars & emojis near truncation boundary stay within limit and don't split surrogate pairs
const htmlAndEmojiDesc = `${'<a&b"c>'.repeat(500)}🚀${'x'.repeat(2000)}`;
const basePrefixMsg = formatTelegramJobMessage({ title: 'Boundary Test' });
const emojiAtBoundary = formatTelegramJobMessage({
  title: 'Boundary Test',
  description: htmlAndEmojiDesc
});
assert.ok(getTelegramRenderedLength(emojiAtBoundary.text) <= MAX_TELEGRAM_MESSAGE_LEN);
assert.ok(emojiAtBoundary.text.includes('…</blockquote>'));
assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(emojiAtBoundary.text));

// Put an emoji strictly across the exact cut point to verify surrogate pair protection
const emptyDescMsg = formatTelegramJobMessage({ title: 'Emoji Cut Test', description: 'a' });
const skeletonLen = getTelegramRenderedLength(emptyDescMsg.text) - 1;
const exactBudget = MAX_TELEGRAM_MESSAGE_LEN - skeletonLen;
const exactEmojiDesc = `${'A'.repeat(exactBudget - 2)}🚀${'B'.repeat(50)}`;
const exactEmojiMsg = formatTelegramJobMessage({ title: 'Emoji Cut Test', description: exactEmojiDesc });
assert.ok(getTelegramRenderedLength(exactEmojiMsg.text) <= MAX_TELEGRAM_MESSAGE_LEN);
assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(exactEmojiMsg.text));
assert.ok(exactEmojiMsg.text.includes('…</blockquote>'));

// Semantic match header formatting (only when matched === true)
const matchedJob = {
  ...job,
  semanticMatch: {
    score: 0.84,
    scorePercent: 84,
    matched: true,
    bestExperience: 'Built <custom> e-commerce & stores with Laravel'
  }
};
const { text: matchedHtml } = formatTelegramJobMessage(matchedJob);
assert.ok(matchedHtml.includes('🎯 <b>Match: 84%</b>'));
assert.ok(matchedHtml.includes('🃏 <b>Card:</b> <i>Built &lt;custom&gt; e-commerce &amp; stores with Laravel</i>'));

const lowScoreJob = {
  ...job,
  semanticMatch: { score: 0.35, scorePercent: 35, matched: false, bestExperience: 'Ignored card' }
};
const { text: lowScoreHtml } = formatTelegramJobMessage(lowScoreJob);
assert.equal(lowScoreHtml.includes('🎯 <b>Match:'), false);
assert.ok(lowScoreHtml.includes('📊 <b>Score: 35%</b>'));

const { text: unscoredHtml } = formatTelegramJobMessage(job);
assert.equal(unscoredHtml.includes('🎯 <b>Match:'), false);
assert.equal(unscoredHtml.includes('📊 <b>Score:'), false);

// Exclusive split routing tests
const routingSettings = {
  notifyDesktop: false,
  notifySound: false,
  webhookUrl: '',
  semanticEnabled: true,
  telegramBotToken: 'REG_TOKEN',
  telegramChatId: 'REG_CHAT',
  telegramMatchedBotToken: 'MATCH_TOKEN',
  telegramMatchedChatId: 'MATCH_CHAT'
};
const split = partitionJobsBySemanticMatch([matchedJob, lowScoreJob], routingSettings);
assert.equal(split.matchedJobs.length, 1);
assert.equal(split.regularJobs.length, 1);

const fallbackSplit = partitionJobsBySemanticMatch([matchedJob, lowScoreJob], {
  ...routingSettings,
  telegramMatchedBotToken: ''
});
assert.equal(fallbackSplit.matchedJobs.length, 0);
assert.equal(fallbackSplit.regularJobs.length, 2);

const origFetch = globalThis.fetch;
try {
  // 1) Mixed batch routes exclusively to respective bots
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const mixedRes = await dispatchAlerts([matchedJob, lowScoreJob], routingSettings);
  assert.equal(mixedRes.telegramMatched.ok, true);
  assert.equal(mixedRes.telegram.ok, true);
  const matchCalls = calls.filter((c) => c.url.includes('botMATCH_TOKEN'));
  const regCalls = calls.filter((c) => c.url.includes('botREG_TOKEN'));
  assert.equal(matchCalls.length, 1);
  assert.equal(regCalls.length, 1);
  assert.ok(matchCalls[0].body.text.includes('Match: 84%'));
  assert.equal(regCalls[0].body.text.includes('Match:'), false);
  assert.ok(regCalls[0].body.text.includes('Score: 35%'));

  // 2) Matched-only batch does NOT call Regular Bot
  calls.length = 0;
  const matchedOnlyRes = await dispatchAlerts([matchedJob], routingSettings);
  assert.equal(matchedOnlyRes.telegramMatched.ok, true);
  assert.equal(matchedOnlyRes.telegram, undefined);
  assert.equal(calls.every((c) => c.url.includes('botMATCH_TOKEN')), true);

  // 3) Regular-only / fail-open batch does NOT call Matched Bot
  calls.length = 0;
  const regOnlyRes = await dispatchAlerts([lowScoreJob, job], routingSettings);
  assert.equal(regOnlyRes.telegramMatched, undefined);
  assert.equal(regOnlyRes.telegram.ok, true);
  assert.equal(calls.every((c) => c.url.includes('botREG_TOKEN')), true);

  // 4) Unconfigured Matched Bot falls back to Regular Bot
  calls.length = 0;
  const fbRes = await dispatchAlerts([matchedJob], { ...routingSettings, telegramMatchedChatId: '' });
  assert.equal(fbRes.telegramMatched, undefined);
  assert.equal(fbRes.telegram.ok, true);
  assert.equal(calls.every((c) => c.url.includes('botREG_TOKEN')), true);
} finally {
  globalThis.fetch = origFetch;
}

console.log('ALL notifier tests passed!');
