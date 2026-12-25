import assert from 'node:assert/strict';
import { formatTimeHMS } from '../extension/lib/logic.js';
import { formatTelegramJobMessage, formatTelegramSystemNotice } from '../extension/lib/notifier.js';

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

// Expandable blockquote + HTML escaping + truncation
assert.ok(text.includes('<blockquote expandable>'));
assert.ok(text.includes('&lt;system&gt;'));
assert.ok(text.includes('…</blockquote>'));
assert.ok(text.includes('📎 <b>Data:</b> ⚠️ Fallback (My Feed)'));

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

// Enriched job with SSR detail payload
const nowRefMs = Date.parse('2026-12-25T15:30:00.000Z');
const enriched = formatTelegramJobMessage(
  {
    ...job,
    clientLocation: 'Australia',
    detail: {
      requiredConnects: 15,
      availableConnects: 107,
      numberOfPositionsToHire: 2,
      questions: ['Q1 & <detail>', 'Q2'],
      isFirstJobPost: false,
      client: {
        paymentVerified: true,
        phoneVerified: true,
        city: 'Sydney',
        country: 'AUS',
        offsetFromUtcMillis: 39_600_000,
        postedCount: 10,
        openCount: 1,
        totalJobsWithHires: 8,
        hireRatePercent: 80,
        totalSpent: 12500,
        avgHourlyRate: 42,
        feedbackCount: 7,
        memberSince: '2023-04-15T00:00:00.000Z'
      },
      activity: {
        totalApplicants: 12,
        interviews: 3,
        invitesSent: 4,
        unansweredInvites: 1,
        hires: 1,
        lastViewedAt: '2026-12-25T12:30:00.000Z',
        bidRange: { min: 30, avg: 50, max: 75 }
      },
      qualifications: {
        total: 6,
        matched: 5,
        unmatchedLabels: ['Job Success Score (At least 90%)']
      }
    }
  },
  nowRefMs
);
assert.ok(enriched.text.includes('🪙 <b>Connects:</b> 15 Connects (<i>tersedia: 107</i>)'));
assert.ok(enriched.text.includes('👥 <b>Dibutuhkan:</b> 2 freelancer'));
assert.ok(enriched.text.includes('📱 Phone verified'));
assert.ok(enriched.text.includes('⭐ 4.9 (7 ulasan)'));
assert.ok(enriched.text.includes('📍 Sydney, Australia (2:30 AM)'));
assert.ok(enriched.text.includes('💼 <b>Info Client:</b> $12.5K spent • 10 job posted • 80% hire rate • 1 open • Avg $42/hr • Member since Apr 15, 2023'));
assert.ok(enriched.text.includes('📊 <b>Aktivitas Job:</b> Pelamar: 12 • Interview: 3 • Invites: 4 (pending 1) • Hires: 1'));
assert.ok(enriched.text.includes('💵 <b>Bid Range:</b> $30 – $75 • avg $50'));
assert.ok(enriched.text.includes('👁 <b>Terakhir dilihat client:</b> 3 jam lalu'));
assert.ok(enriched.text.includes('❓ <b>Pertanyaan screening (2):</b>\n<blockquote expandable>1. Q1 &amp; &lt;detail&gt;\n2. Q2</blockquote>'));
assert.ok(enriched.text.includes('📎 <b>Data:</b> ✅ Job Detail'));

const fallbackWithReason = formatTelegramJobMessage({
  title: 'Fallback Reason Job',
  detailStatus: 'fallback',
  detailError: 'HTTP 403'
});
assert.ok(fallbackWithReason.text.includes('📎 <b>Data:</b> ⚠️ Fallback (My Feed — HTTP 403)'));
assert.ok(enriched.text.includes('⚠️ <b>Kualifikasi belum cocok:</b> Job Success Score (At least 90%)'));

console.log('ALL notifier tests passed!');
