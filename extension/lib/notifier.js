import { UPWORK_FEED_URL, formatTimeHMS } from './logic.js';

const NOTIF_URL_MAP_KEY = 'notificationUrlMap';
const OFFSCREEN_DOCUMENT_PATH = 'offscreen/offscreen.html';
const MAX_DESKTOP_NOTIFS_PER_BATCH = 3;

let creatingOffscreenPromise = null;

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function summarizeJobMeta(job) {
  const parts = [];
  if (job.budget) parts.push(job.budget);
  if (job.proposalsTier) parts.push(`Proposals: ${job.proposalsTier}`);
  else if (job.proposalCount != null) parts.push(`Proposals: ${job.proposalCount}`);
  if (job.paymentVerified === true) parts.push('Verified');
  else if (job.paymentVerified === false) parts.push('Unverified');
  if (job.clientRating) parts.push(`★ ${job.clientRating}`);
  if (job.clientLocation) parts.push(job.clientLocation);
  return parts.join(' • ');
}

function isDiscordWebhook(url) {
  return /https?:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\//i.test(String(url || ''));
}

async function storeNotificationUrls(entries) {
  if (!entries.length) return;
  const data = await chrome.storage.local.get(NOTIF_URL_MAP_KEY);
  const map = { ...(data[NOTIF_URL_MAP_KEY] || {}) };
  for (const [id, url] of entries) {
    map[id] = url;
  }
  const keys = Object.keys(map);
  if (keys.length > 60) {
    for (const oldKey of keys.slice(0, keys.length - 60)) {
      delete map[oldKey];
    }
  }
  await chrome.storage.local.set({ [NOTIF_URL_MAP_KEY]: map });
}

export async function consumeNotificationUrl(notificationId) {
  const data = await chrome.storage.local.get(NOTIF_URL_MAP_KEY);
  const map = { ...(data[NOTIF_URL_MAP_KEY] || {}) };
  const url = map[notificationId] || null;
  if (url) {
    delete map[notificationId];
    await chrome.storage.local.set({ [NOTIF_URL_MAP_KEY]: map });
  }
  return url;
}

export async function showDesktopNotifications(jobs) {
  if (!Array.isArray(jobs) || jobs.length === 0) return;

  const iconUrl = chrome.runtime.getURL('icons/icon128.png');
  const urlEntries = [];
  const toShow = jobs.slice(0, MAX_DESKTOP_NOTIFS_PER_BATCH);

  for (const job of toShow) {
    const notifId = `upwork-job-${job.id}-${Date.now()}`;
    const meta = summarizeJobMeta(job);
    const titlePrefix = job.isHiringNow ? '🔥 ' : '🆕 ';
    const postedClock = formatTimeHMS(job.postedAt);
    const postedPrefix = postedClock ? `${job.postedAtExact === false ? '~' : ''}${postedClock}` : '';
    const contextParts = [postedPrefix, job.postedText].filter(Boolean);
    await chrome.notifications.create(notifId, {
      type: 'basic',
      iconUrl,
      title: `${titlePrefix}${job.title}`,
      message: meta || 'Job baru ditemukan di My Feed Upwork.',
      contextMessage: contextParts.length > 0 ? contextParts.join(' • ') : 'Upwork Feed Radar',
      priority: 2
    });
    urlEntries.push([notifId, job.url]);
  }

  if (jobs.length > MAX_DESKTOP_NOTIFS_PER_BATCH) {
    const remaining = jobs.length - MAX_DESKTOP_NOTIFS_PER_BATCH;
    const summaryId = `upwork-summary-${Date.now()}`;
    await chrome.notifications.create(summaryId, {
      type: 'basic',
      iconUrl,
      title: `+${remaining} job baru lainnya di Upwork Feed`,
      message: 'Klik untuk membuka Upwork My Feed.',
      priority: 1
    });
    urlEntries.push([summaryId, UPWORK_FEED_URL]);
  }

  await storeNotificationUrls(urlEntries);
}

async function ensureOffscreenDocument() {
  const offscreenUrl = chrome.runtime.getURL(OFFSCREEN_DOCUMENT_PATH);

  if (chrome.runtime.getContexts) {
    const existing = await chrome.runtime.getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT'],
      documentUrls: [offscreenUrl]
    });
    if (existing.length > 0) return;
  }

  if (creatingOffscreenPromise) {
    await creatingOffscreenPromise;
    return;
  }

  creatingOffscreenPromise = chrome.offscreen
    .createDocument({
      url: OFFSCREEN_DOCUMENT_PATH,
      reasons: ['AUDIO_PLAYBACK'],
      justification: 'Memainkan suara notifikasi saat ada job baru di Upwork Feed.'
    })
    .catch((err) => {
      if (!String(err?.message || '').includes('single offscreen document')) {
        throw err;
      }
    })
    .finally(() => {
      creatingOffscreenPromise = null;
    });

  await creatingOffscreenPromise;
}

export async function playAlertSound() {
  try {
    await ensureOffscreenDocument();
    await chrome.runtime.sendMessage({ type: 'PLAY_SOUND' });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

const MAX_TELEGRAM_SINGLE_MSGS = 5;
const MAX_TELEGRAM_DESC_LEN = 500;
const MAX_TELEGRAM_SKILLS = 8;

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncateText(text, maxLen) {
  const clean = String(text || '').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen).trimEnd()}…`;
}

function formatUsdCompact(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return '';
  if (amount >= 1_000_000) {
    const val = (amount / 1_000_000).toFixed(amount >= 10_000_000 ? 0 : 1).replace(/\.0$/, '');
    return `$${val}M`;
  }
  if (amount >= 1_000) {
    const val = (amount / 1_000).toFixed(amount >= 10_000 ? 1 : 1).replace(/\.0$/, '');
    return `$${val}K`;
  }
  return `$${Number.isInteger(amount) ? amount : amount.toFixed(2).replace(/\.00$/, '')}`;
}

function formatClientLocalTime(offsetFromUtcMillis, nowMs = Date.now()) {
  if (typeof offsetFromUtcMillis !== 'number' || !Number.isFinite(offsetFromUtcMillis)) return '';
  const local = new Date(nowMs + offsetFromUtcMillis);
  if (Number.isNaN(local.getTime())) return '';
  const hour24 = local.getUTCHours();
  const minute = String(local.getUTCMinutes()).padStart(2, '0');
  const ampm = hour24 >= 12 ? 'PM' : 'AM';
  const hour12 = hour24 % 12 || 12;
  return `${hour12}:${minute} ${ampm}`;
}

function formatRelativePast(isoOrMs, nowMs = Date.now()) {
  if (isoOrMs == null || isoOrMs === '') return '';
  const ts = typeof isoOrMs === 'number' ? isoOrMs : Date.parse(String(isoOrMs));
  if (!Number.isFinite(ts)) return '';
  const diffSec = Math.max(0, Math.round((nowMs - ts) / 1000));
  if (diffSec < 60) return 'baru saja';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} menit lalu`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} jam lalu`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} hari lalu`;
}

function formatMemberSince(dateStr) {
  if (!dateStr) return '';
  const d = new Date(String(dateStr));
  if (Number.isNaN(d.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
}

export function formatTelegramJobMessage(job, nowMs = Date.now()) {
  const safeJob = job || {};
  const detail = safeJob.detail || null;
  const clientDetail = detail?.client || null;
  const activity = detail?.activity || null;
  const lines = [];

  lines.push(
    safeJob.isHiringNow
      ? '🔥 <b>HIRING NOW</b> • 🆕 <b>Job Baru Upwork</b>'
      : '🆕 <b>Job Baru Upwork</b>'
  );
  lines.push('');
  lines.push(`<b>${escapeHtml(safeJob.title || 'Untitled Job')}</b>`);

  const details = [];
  if (safeJob.budget) {
    details.push(`💰 <b>Budget:</b> ${escapeHtml(safeJob.budget)}`);
  }
  if (safeJob.experienceLevel) {
    details.push(`🎯 <b>Level:</b> ${escapeHtml(safeJob.experienceLevel)}`);
  }

  const durationParts = [];
  if (safeJob.estTime) {
    durationParts.push(escapeHtml(String(safeJob.estTime).replace(/^Est\.\s*Time:\s*/i, '').trim()));
  }
  if (safeJob.hoursPerWeek) {
    durationParts.push(escapeHtml(safeJob.hoursPerWeek));
  }
  if (durationParts.length > 0) {
    details.push(`⏱ <b>Durasi:</b> ${durationParts.join(' • ')}`);
  }

  if (detail && detail.requiredConnects != null) {
    const availPart = detail.availableConnects != null
      ? ` (<i>tersedia: ${detail.availableConnects}</i>)`
      : '';
    details.push(`🪙 <b>Connects:</b> ${detail.requiredConnects} Connects${availPart}`);
  }

  if (detail && typeof detail.numberOfPositionsToHire === 'number' && detail.numberOfPositionsToHire > 1) {
    details.push(`👥 <b>Dibutuhkan:</b> ${detail.numberOfPositionsToHire} freelancer`);
  }

  const hasCount = typeof safeJob.proposalCount === 'number' && !Number.isNaN(safeJob.proposalCount);
  if (safeJob.proposalsTier || hasCount) {
    const tierPart = safeJob.proposalsTier ? escapeHtml(safeJob.proposalsTier) : '';
    const countPart = hasCount ? `(<i>${safeJob.proposalCount} pelamar</i>)` : '';
    const proposalText = [tierPart, countPart].filter(Boolean).join(' ');
    details.push(`📨 <b>Proposals:</b> ${proposalText}`);
  }

  const postedClock = formatTimeHMS(safeJob.postedAt);
  if (postedClock || safeJob.postedText) {
    const prefix = safeJob.postedAtExact === false ? '~' : '';
    if (postedClock && safeJob.postedText) {
      details.push(`🕒 <b>Diposting:</b> ${prefix}${postedClock} (<i>${escapeHtml(safeJob.postedText)}</i>)`);
    } else if (postedClock) {
      details.push(`🕒 <b>Diposting:</b> ${prefix}${postedClock}`);
    } else {
      details.push(`🕒 <b>Diposting:</b> ${escapeHtml(safeJob.postedText)}`);
    }
  }

  const detectedClock = formatTimeHMS(safeJob.detectedAt);
  if (detectedClock) {
    details.push(`📡 <b>Terdeteksi:</b> ${detectedClock}`);
  }

  if (details.length > 0) {
    lines.push('');
    lines.push(...details);
  }

  const clientAndSkills = [];
  const clientParts = [];
  if (safeJob.paymentVerified === true) clientParts.push('✅ Payment verified');
  else if (safeJob.paymentVerified === false) clientParts.push('⚠️ Payment unverified');
  if (clientDetail?.phoneVerified === true) clientParts.push('📱 Phone verified');
  if (safeJob.clientRating) {
    const feedbackPart = clientDetail?.feedbackCount > 0 ? ` (${clientDetail.feedbackCount} ulasan)` : '';
    clientParts.push(`⭐ ${escapeHtml(safeJob.clientRating)}${feedbackPart}`);
  }

  const locationCountry = safeJob.clientLocation || clientDetail?.country || '';
  const locationCity = clientDetail?.city || '';
  if (locationCity || locationCountry) {
    const place = [locationCity, locationCountry]
      .filter(Boolean)
      .filter((part, idx, arr) => arr.findIndex((p) => p.toLowerCase() === part.toLowerCase()) === idx)
      .join(', ');
    const localTime = formatClientLocalTime(clientDetail?.offsetFromUtcMillis, nowMs);
    clientParts.push(`📍 ${escapeHtml(place)}${localTime ? ` (${localTime})` : ''}`);
  }

  if (clientParts.length > 0) {
    clientAndSkills.push(`👤 <b>Client:</b> ${clientParts.join(' • ')}`);
  }

  if (clientDetail) {
    const infoParts = [];
    if (typeof clientDetail.totalSpent === 'number' && clientDetail.totalSpent > 0) {
      infoParts.push(`${formatUsdCompact(clientDetail.totalSpent)} spent`);
    }
    if (typeof clientDetail.postedCount === 'number' && clientDetail.postedCount > 0) {
      infoParts.push(`${clientDetail.postedCount} job posted`);
    }
    if (typeof clientDetail.hireRatePercent === 'number') {
      infoParts.push(`${clientDetail.hireRatePercent}% hire rate`);
    }
    if (typeof clientDetail.openCount === 'number' && clientDetail.openCount > 0) {
      infoParts.push(`${clientDetail.openCount} open`);
    }
    if (typeof clientDetail.avgHourlyRate === 'number' && clientDetail.avgHourlyRate > 0) {
      infoParts.push(`Avg $${Number.isInteger(clientDetail.avgHourlyRate) ? clientDetail.avgHourlyRate : clientDetail.avgHourlyRate.toFixed(2)}/hr`);
    }
    const memberSince = formatMemberSince(clientDetail.memberSince);
    if (memberSince) {
      infoParts.push(`Member since ${memberSince}`);
    }
    if (infoParts.length === 0 && detail.isFirstJobPost) {
      infoParts.push('Client baru (job pertama)');
    } else if (detail.isFirstJobPost && clientDetail.postedCount == null) {
      infoParts.unshift('Client baru (job pertama)');
    }
    if (infoParts.length > 0) {
      clientAndSkills.push(`💼 <b>Info Client:</b> ${escapeHtml(infoParts.join(' • '))}`);
    }
  }

  if (activity) {
    const actParts = [];
    if (typeof activity.totalApplicants === 'number') {
      actParts.push(`Pelamar: ${activity.totalApplicants}`);
    }
    if (typeof activity.interviews === 'number') {
      actParts.push(`Interview: ${activity.interviews}`);
    }
    if (typeof activity.invitesSent === 'number') {
      const pendingPart = typeof activity.unansweredInvites === 'number' && activity.unansweredInvites > 0
        ? ` (pending ${activity.unansweredInvites})`
        : '';
      actParts.push(`Invites: ${activity.invitesSent}${pendingPart}`);
    }
    if (typeof activity.hires === 'number') {
      actParts.push(`Hires: ${activity.hires}`);
    }
    if (actParts.length > 0) {
      clientAndSkills.push(`📊 <b>Aktivitas Job:</b> ${escapeHtml(actParts.join(' • '))}`);
    }

    if (activity.bidRange) {
      const br = activity.bidRange;
      const rangeParts = [];
      if (br.min != null && br.max != null) {
        rangeParts.push(`$${br.min} – $${br.max}`);
      }
      if (br.avg != null) {
        rangeParts.push(`avg $${br.avg}`);
      }
      if (rangeParts.length > 0) {
        clientAndSkills.push(`💵 <b>Bid Range:</b> ${escapeHtml(rangeParts.join(' • '))}`);
      }
    }

    if (activity.lastViewedAt) {
      const rel = formatRelativePast(activity.lastViewedAt, nowMs);
      const clock = formatTimeHMS(Date.parse(activity.lastViewedAt));
      if (rel || clock) {
        const text = rel && clock ? `${rel} (${clock})` : (rel || clock);
        clientAndSkills.push(`👁 <b>Terakhir dilihat client:</b> ${escapeHtml(text)}`);
      }
    }
  }

  if (detail && Array.isArray(detail.qualifications?.unmatchedLabels) && detail.qualifications.unmatchedLabels.length > 0) {
    clientAndSkills.push(
      `⚠️ <b>Kualifikasi belum cocok:</b> ${escapeHtml(detail.qualifications.unmatchedLabels.join(', '))}`
    );
  }

  if (Array.isArray(safeJob.skills) && safeJob.skills.length > 0) {
    const shown = safeJob.skills.slice(0, MAX_TELEGRAM_SKILLS).map((s) => `<code>${escapeHtml(s)}</code>`);
    const extra = safeJob.skills.length > MAX_TELEGRAM_SKILLS
      ? ` <i>(+${safeJob.skills.length - MAX_TELEGRAM_SKILLS})</i>`
      : '';
    clientAndSkills.push(`🏷 <b>Skills:</b> ${shown.join(' ')}${extra}`);
  }

  if (clientAndSkills.length > 0) {
    lines.push('');
    lines.push(...clientAndSkills);
  }

  const desc = String(safeJob.description || '').trim();
  if (desc) {
    const snippet = truncateText(desc, MAX_TELEGRAM_DESC_LEN);
    lines.push('');
    lines.push(`📝 <b>Deskripsi:</b>\n<blockquote expandable>${escapeHtml(snippet)}</blockquote>`);
  }

  if (detail && Array.isArray(detail.questions) && detail.questions.length > 0) {
    const shownQuestions = detail.questions
      .slice(0, 8)
      .map((q, idx) => `${idx + 1}. ${escapeHtml(truncateText(q, 200))}`);
    if (detail.questions.length > 8) {
      shownQuestions.push(`<i>...dan ${detail.questions.length - 8} pertanyaan lainnya.</i>`);
    }
    lines.push('');
    lines.push(
      `❓ <b>Pertanyaan screening (${detail.questions.length}):</b>\n<blockquote expandable>${shownQuestions.join('\n')}</blockquote>`
    );
  }

  if (safeJob.detail || safeJob.detailStatus === 'detail') {
    lines.push('');
    lines.push('📎 <b>Data:</b> ✅ Job Detail');
  } else {
    const reason = String(safeJob.detailError || '').trim();
    lines.push('');
    lines.push(
      `📎 <b>Data:</b> ⚠️ Fallback (My Feed${reason ? ` — ${escapeHtml(truncateText(reason, 80))}` : ''})`
    );
  }

  const url = String(safeJob.url || '').trim();
  const reply_markup = /^https?:\/\//i.test(url)
    ? {
        inline_keyboard: [[{ text: '🚀 Buka Job di Upwork', url }]]
      }
    : undefined;

  return {
    text: lines.join('\n'),
    reply_markup
  };
}

async function postTelegramMessage(endpoint, body) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`Telegram HTTP ${response.status}: ${errText.slice(0, 200)}`);
  }
}

export async function sendTelegramAlert(jobs, botToken, chatId) {
  const token = String(botToken || '').trim();
  const chat = String(chatId || '').trim();
  if (!token || !chat) {
    return { ok: false, skipped: true, error: 'Bot Token atau Chat ID Telegram belum diisi.' };
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  const list = Array.isArray(jobs) ? jobs : [];
  if (list.length === 0) return { ok: true, skipped: true };

  const singleJobs = list.slice(0, MAX_TELEGRAM_SINGLE_MSGS);
  for (let i = 0; i < singleJobs.length; i += 1) {
    if (i > 0) {
      await waitMs(250);
    }
    const { text, reply_markup } = formatTelegramJobMessage(singleJobs[i]);
    const payload = {
      chat_id: chat,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true
    };
    if (reply_markup) {
      payload.reply_markup = reply_markup;
    }
    await postTelegramMessage(endpoint, payload);
  }

  if (list.length > MAX_TELEGRAM_SINGLE_MSGS) {
    await waitMs(250);
    const remaining = list.slice(MAX_TELEGRAM_SINGLE_MSGS);
    const summaryLines = [
      `📋 <b>+${remaining.length} Job Baru Lainnya di Upwork My Feed</b>`,
      ''
    ];
    for (const job of remaining.slice(0, 15)) {
      const budgetSuffix = job.budget ? ` — ${escapeHtml(job.budget)}` : '';
      summaryLines.push(`• <a href="${escapeHtml(job.url)}">${escapeHtml(job.title)}</a>${budgetSuffix}`);
    }
    if (remaining.length > 15) {
      summaryLines.push(`<i>...dan ${remaining.length - 15} job lainnya.</i>`);
    }

    await postTelegramMessage(endpoint, {
      chat_id: chat,
      text: summaryLines.join('\n'),
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      reply_markup: {
        inline_keyboard: [[{ text: '📋 Buka Upwork My Feed', url: UPWORK_FEED_URL }]]
      }
    });
  }

  return { ok: true };
}

export async function sendWebhookAlert(jobs, webhookUrl) {
  const url = String(webhookUrl || '').trim();
  if (!url) {
    return { ok: false, skipped: true, error: 'Webhook URL belum diisi.' };
  }

  const list = Array.isArray(jobs) ? jobs : [];
  if (list.length === 0) return { ok: true, skipped: true };

  let payload;
  if (isDiscordWebhook(url)) {
    const embeds = list.slice(0, 10).map((job) => {
      const fields = [];
      if (job.budget) fields.push({ name: 'Budget', value: job.budget, inline: true });
      if (job.experienceLevel) fields.push({ name: 'Level', value: job.experienceLevel, inline: true });
      if (job.proposalsTier) fields.push({ name: 'Proposals', value: job.proposalsTier, inline: true });
      if (job.clientLocation || job.paymentVerified != null) {
        const pay = job.paymentVerified === true ? 'Verified' : job.paymentVerified === false ? 'Unverified' : 'Unknown';
        const rating = job.clientRating ? ` • ★ ${job.clientRating}` : '';
        fields.push({ name: 'Client', value: `${pay}${rating}${job.clientLocation ? ` • ${job.clientLocation}` : ''}`, inline: true });
      }
      if (Array.isArray(job.skills) && job.skills.length) {
        fields.push({ name: 'Skills', value: job.skills.slice(0, 6).join(', '), inline: false });
      }
      return {
        title: `${job.isHiringNow ? '🔥 ' : ''}${job.title}`.slice(0, 250),
        url: job.url,
        description: (job.description || '').slice(0, 240),
        color: job.isHiringNow ? 0xff9800 : 0x14a800,
        fields,
        footer: { text: job.postedText || 'Upwork Feed Radar' }
      };
    });

    payload = {
      content: list.length === 1
        ? '🆕 **Job baru ditemukan di Upwork My Feed!**'
        : `🆕 **${list.length} job baru ditemukan di Upwork My Feed!**`,
      embeds
    };
  } else {
    payload = {
      event: 'upwork_new_jobs',
      timestamp: new Date().toISOString(),
      count: list.length,
      jobs: list
    };
  }

  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Webhook HTTP ${response.status}: ${body.slice(0, 200)}`);
  }

  return { ok: true };
}

export async function showSystemDesktopNotification(title, message, url = UPWORK_FEED_URL) {
  const iconUrl = chrome.runtime.getURL('icons/icon128.png');
  const notifId = `upwork-system-${Date.now()}`;
  await chrome.notifications.create(notifId, {
    type: 'basic',
    iconUrl,
    title: String(title || 'Upwork Feed Radar'),
    message: String(message || ''),
    priority: 2
  });
  if (url) {
    await storeNotificationUrls([[notifId, url]]);
  }
}

export function formatTelegramSystemNotice(title, lines = [], actionUrl = '') {
  const header = `<b>${escapeHtml(title || 'Upwork Feed Radar')}</b>`;
  const bodyLines = (Array.isArray(lines) ? lines : [lines])
    .filter((line) => line != null && String(line).trim() !== '')
    .map((line) => escapeHtml(line));

  const text = bodyLines.length > 0 ? `${header}\n\n${bodyLines.join('\n')}` : header;
  const cleanUrl = String(actionUrl || '').trim();
  const reply_markup = /^https?:\/\//i.test(cleanUrl)
    ? {
        inline_keyboard: [[{ text: '🔗 Buka Upwork My Feed', url: cleanUrl }]]
      }
    : undefined;

  return { text, reply_markup };
}

export async function sendTelegramSystemNotice(title, lines, botToken, chatId, actionUrl = '') {
  const token = String(botToken || '').trim();
  const chat = String(chatId || '').trim();
  if (!token || !chat) {
    return { ok: false, skipped: true, error: 'Bot Token atau Chat ID Telegram belum diisi.' };
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  const { text, reply_markup } = formatTelegramSystemNotice(title, lines, actionUrl);
  const payload = {
    chat_id: chat,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true
  };
  if (reply_markup) {
    payload.reply_markup = reply_markup;
  }

  await postTelegramMessage(endpoint, payload);
  return { ok: true };
}

export async function dispatchAlerts(newJobs, settings) {
  const results = {};
  if (!Array.isArray(newJobs) || newJobs.length === 0) return results;

  if (settings.notifyDesktop) {
    try {
      await showDesktopNotifications(newJobs);
      results.desktop = { ok: true };
    } catch (err) {
      results.desktop = { ok: false, error: String(err?.message || err) };
    }
  }

  if (settings.notifySound) {
    results.sound = await playAlertSound();
  }

  if (settings.telegramBotToken && settings.telegramChatId) {
    try {
      results.telegram = await sendTelegramAlert(newJobs, settings.telegramBotToken, settings.telegramChatId);
    } catch (err) {
      results.telegram = { ok: false, error: String(err?.message || err) };
    }
  }

  if (settings.webhookUrl) {
    try {
      results.webhook = await sendWebhookAlert(newJobs, settings.webhookUrl);
    } catch (err) {
      results.webhook = { ok: false, error: String(err?.message || err) };
    }
  }

  return results;
}
