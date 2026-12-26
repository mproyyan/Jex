import assert from 'node:assert/strict';
import { formatTimeHMS } from '../extension/lib/logic.js';
import {
  MAX_TELEGRAM_MESSAGE_LEN,
  formatTelegramJobMessage,
  formatTelegramSystemNotice,
  getTelegramRenderedLength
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

console.log('ALL notifier tests passed!');
