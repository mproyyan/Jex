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
  if (typeof job.connectsRequired === 'number' && !Number.isNaN(job.connectsRequired)) {
    parts.push(`${job.connectsRequired} Connects`);
  }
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
export const MAX_TELEGRAM_MESSAGE_LEN = 4096;
const MAX_TELEGRAM_SKILLS = 8;

function waitMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function getTelegramRenderedLength(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, '')
    .replace(/&(lt|gt|quot|amp);/g, (_match, entity) => {
      if (entity === 'lt') return '<';
      if (entity === 'gt') return '>';
      if (entity === 'quot') return '"';
      return '&';
    })
    .length;
}

function truncateText(text, maxLen) {
  const clean = String(text || '').trim();
  const limit = Math.floor(Number(maxLen) || 0);
  if (limit <= 0) return '';
  if (clean.length <= limit) return clean;
  if (limit === 1) return '…';
  let cut = limit - 1;
  const lastCode = clean.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    cut -= 1;
  }
  return `${clean.slice(0, cut).trimEnd()}…`;
}

export function partitionJobsBySemanticMatch(jobs, settings) {
  const safeJobs = Array.isArray(jobs) ? jobs : [];
  const canRouteMatched = Boolean(
    settings?.semanticEnabled &&
    settings?.telegramMatchedBotToken &&
    settings?.telegramMatchedChatId
  );
  if (!canRouteMatched) {
    return { matchedJobs: [], regularJobs: safeJobs };
  }

  const matchedJobs = [];
  const regularJobs = [];
  for (const job of safeJobs) {
    if (job?.semanticMatch?.matched === true) {
      matchedJobs.push(job);
    } else {
      regularJobs.push(job);
    }
  }
  return { matchedJobs, regularJobs };
}

export function formatTelegramJobMessage(job) {
  const safeJob = job || {};
  const prefixLines = [];

  prefixLines.push(
    safeJob.isHiringNow
      ? '🔥 <b>HIRING NOW</b> • 🆕 <b>Job Baru Upwork</b>'
      : '🆕 <b>Job Baru Upwork</b>'
  );
  if (safeJob.semanticMatch && typeof safeJob.semanticMatch === 'object') {
    const pct = Number.isFinite(Number(safeJob.semanticMatch.scorePercent))
      ? Math.round(Number(safeJob.semanticMatch.scorePercent))
      : Math.round(Number(safeJob.semanticMatch.score || 0) * 100);
    if (safeJob.semanticMatch.matched === true) {
      prefixLines.push(`🎯 <b>Match: ${pct}%</b>`);
      if (safeJob.semanticMatch.bestExperience) {
        prefixLines.push(
          `🃏 <b>Card:</b> <i>${escapeHtml(truncateText(safeJob.semanticMatch.bestExperience, 280))}</i>`
        );
      }
    } else {
      prefixLines.push(`📊 <b>Score: ${pct}%</b>`);
    }
  }
  prefixLines.push('');
  prefixLines.push(`<b>${escapeHtml(safeJob.title || 'Untitled Job')}</b>`);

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

  const typeScopeParts = [];
  if (safeJob.projectType) {
    typeScopeParts.push(escapeHtml(safeJob.projectType));
  }
  if (safeJob.locationScope) {
    typeScopeParts.push(`🌍 ${escapeHtml(safeJob.locationScope)}`);
  }
  if (typeScopeParts.length > 0) {
    details.push(`📂 <b>Tipe:</b> ${typeScopeParts.join(' • ')}`);
  }

  if (typeof safeJob.connectsRequired === 'number' && !Number.isNaN(safeJob.connectsRequired)) {
    const availPart = typeof safeJob.availableConnects === 'number' && !Number.isNaN(safeJob.availableConnects)
      ? ` (<i>tersedia: ${safeJob.availableConnects}</i>)`
      : '';
    details.push(`🪙 <b>Connects:</b> ${safeJob.connectsRequired} Connects${availPart}`);
  }

  const hasCount = typeof safeJob.proposalCount === 'number' && !Number.isNaN(safeJob.proposalCount);
  if (safeJob.proposalsTier || hasCount) {
    const tierPart = safeJob.proposalsTier ? escapeHtml(safeJob.proposalsTier) : '';
    const countPart = hasCount ? `(<i>${safeJob.proposalCount} pelamar</i>)` : '';
    const proposalText = [tierPart, countPart].filter(Boolean).join(' ');
    details.push(`📨 <b>Proposals:</b> ${proposalText}`);
  }

  const activityParts = [];
  if (typeof safeJob.interviewsCount === 'number' && !Number.isNaN(safeJob.interviewsCount)) {
    activityParts.push(`Interview: ${safeJob.interviewsCount}`);
  }
  if (typeof safeJob.invitesSent === 'number' && !Number.isNaN(safeJob.invitesSent)) {
    const pendingPart = typeof safeJob.unansweredInvites === 'number' && !Number.isNaN(safeJob.unansweredInvites)
      ? ` (Pending: ${safeJob.unansweredInvites})`
      : '';
    activityParts.push(`Invites: ${safeJob.invitesSent}${pendingPart}`);
  } else if (typeof safeJob.unansweredInvites === 'number' && !Number.isNaN(safeJob.unansweredInvites)) {
    activityParts.push(`Pending invites: ${safeJob.unansweredInvites}`);
  }
  if (typeof safeJob.hiresCount === 'number' && !Number.isNaN(safeJob.hiresCount)) {
    activityParts.push(`Hired: ${safeJob.hiresCount}`);
  }
  if (safeJob.lastViewedByClient) {
    activityParts.push(`Last viewed: ${escapeHtml(safeJob.lastViewedByClient)}`);
  }
  if (activityParts.length > 0) {
    details.push(`📊 <b>Aktivitas:</b> ${activityParts.join(' • ')}`);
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
    prefixLines.push('');
    prefixLines.push(...details);
  }

  const clientAndSkills = [];
  const clientParts = [];
  if (safeJob.paymentVerified === true) clientParts.push('✅ Payment verified');
  else if (safeJob.paymentVerified === false) clientParts.push('⚠️ Payment unverified');
  if (safeJob.phoneVerified === true) clientParts.push('📱 Phone verified');
  if (safeJob.clientRating) clientParts.push(`⭐ ${escapeHtml(safeJob.clientRating)}`);
  if (safeJob.clientLocation) {
    const timeSuffix = safeJob.clientLocalTime ? ` (${escapeHtml(safeJob.clientLocalTime)})` : '';
    clientParts.push(`📍 ${escapeHtml(safeJob.clientLocation)}${timeSuffix}`);
  }
  if (clientParts.length > 0) {
    clientAndSkills.push(`👤 <b>Client:</b> ${clientParts.join(' • ')}`);
  }

  const clientInfoParts = [
    safeJob.clientTotalSpent,
    safeJob.clientHires,
    safeJob.clientJobsPosted,
    safeJob.clientHireRate,
    safeJob.clientAvgHourlyRate,
    safeJob.clientReviewsText,
    safeJob.clientCompanyProfile,
    safeJob.clientMemberSince
  ]
    .map((v) => String(v || '').trim())
    .filter(Boolean)
    .map((v) => escapeHtml(v));
  if (clientInfoParts.length > 0) {
    clientAndSkills.push(`🏢 <b>Info Client:</b> ${clientInfoParts.join(' • ')}`);
  }

  if (Array.isArray(safeJob.skills) && safeJob.skills.length > 0) {
    const shown = safeJob.skills.slice(0, MAX_TELEGRAM_SKILLS).map((s) => `<code>${escapeHtml(s)}</code>`);
    const extra = safeJob.skills.length > MAX_TELEGRAM_SKILLS
      ? ` <i>(+${safeJob.skills.length - MAX_TELEGRAM_SKILLS})</i>`
      : '';
    clientAndSkills.push(`🏷 <b>Skills:</b> ${shown.join(' ')}${extra}`);
  }

  if (Array.isArray(safeJob.preferredQualifications) && safeJob.preferredQualifications.length > 0) {
    const hasUnmet = safeJob.preferredQualifications.some((q) => q && q.met === false);
    const qualParts = safeJob.preferredQualifications
      .filter((q) => q && (q.label || q.value))
      .map((q) => {
        const icon = q.met === false ? '❌ ' : q.met === true ? '✅ ' : '';
        const label = q.label ? `${escapeHtml(q.label)}: ` : '';
        return `${icon}${label}${escapeHtml(q.value || '')}`;
      });
    if (qualParts.length > 0) {
      clientAndSkills.push(`${hasUnmet ? '⚠️' : '✅'} <b>Kualifikasi:</b> ${qualParts.join(' • ')}`);
    }
  }

  if (clientAndSkills.length > 0) {
    prefixLines.push('');
    prefixLines.push(...clientAndSkills);
  }

  const suffixLines = [];

  if (Array.isArray(safeJob.screeningQuestions) && safeJob.screeningQuestions.length > 0) {
    const maxQuestions = 8;
    const shownQs = safeJob.screeningQuestions
      .slice(0, maxQuestions)
      .map((q, idx) => `${idx + 1}. ${String(q || '').trim()}`);
    if (safeJob.screeningQuestions.length > maxQuestions) {
      shownQs.push(`...(+${safeJob.screeningQuestions.length - maxQuestions} pertanyaan lainnya)`);
    }
    const questionsText = truncateText(shownQs.join('\n'), 900);
    suffixLines.push('');
    suffixLines.push(`❓ <b>Pertanyaan (${safeJob.screeningQuestions.length}):</b>\n<blockquote expandable>${escapeHtml(questionsText)}</blockquote>`);
  }

  if (Array.isArray(safeJob.clientHistory) && safeJob.clientHistory.length > 0) {
    const totalCount =
      typeof safeJob.clientHistoryCount === 'number' && !Number.isNaN(safeJob.clientHistoryCount)
        ? safeJob.clientHistoryCount
        : safeJob.clientHistory.length;
    const histBlocks = safeJob.clientHistory
      .filter((h) => h && h.title)
      .slice(0, 4)
      .map((h) => {
        const entryLines = [`• ${h.title}`];
        const metaLine = [
          h.rating ? `★ ${h.rating}` : '',
          h.stats || '',
          h.dateRange || ''
        ].filter(Boolean).join(' • ');
        if (metaLine) entryLines.push(`  ${metaLine}`);
        if (h.feedback) {
          entryLines.push(`  "${truncateText(h.feedback, 160)}"`);
        } else if (h.feedbackToFreelancer) {
          entryLines.push(`  To ${h.freelancerName || 'freelancer'}: "${truncateText(h.feedbackToFreelancer, 140)}"`);
        }
        return entryLines.join('\n');
      });
    if (histBlocks.length > 0) {
      const historyText = truncateText(histBlocks.join('\n'), 900);
      suffixLines.push('');
      suffixLines.push(`📜 <b>Riwayat Client (${totalCount}):</b>\n<blockquote expandable>${escapeHtml(historyText)}</blockquote>`);
    }
  }

  const desc = String(safeJob.description || '').trim();
  const descLines = [];
  if (desc) {
    const skeletonLines = [
      ...prefixLines,
      '',
      '📝 <b>Deskripsi:</b>\n<blockquote expandable></blockquote>',
      ...suffixLines
    ];
    const availableDescLen =
      MAX_TELEGRAM_MESSAGE_LEN - getTelegramRenderedLength(skeletonLines.join('\n'));
    if (availableDescLen > 0) {
      const snippet = truncateText(desc, availableDescLen);
      if (snippet) {
        descLines.push('');
        descLines.push(`📝 <b>Deskripsi:</b>\n<blockquote expandable>${escapeHtml(snippet)}</blockquote>`);
      }
    }
  }

  const lines = [...prefixLines, ...descLines, ...suffixLines];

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
      if (typeof job.connectsRequired === 'number' && !Number.isNaN(job.connectsRequired)) {
        fields.push({ name: 'Connects', value: `${job.connectsRequired} Connects`, inline: true });
      }
      if (job.projectType || job.locationScope) {
        const projVal = [job.projectType, job.locationScope].filter(Boolean).join(' • ');
        fields.push({ name: 'Project', value: projVal, inline: true });
      }
      if (job.proposalsTier) fields.push({ name: 'Proposals', value: job.proposalsTier, inline: true });
      const actParts = [];
      if (typeof job.interviewsCount === 'number' && !Number.isNaN(job.interviewsCount)) actParts.push(`Interview: ${job.interviewsCount}`);
      if (typeof job.invitesSent === 'number' && !Number.isNaN(job.invitesSent)) actParts.push(`Invites: ${job.invitesSent}`);
      if (typeof job.hiresCount === 'number' && !Number.isNaN(job.hiresCount)) actParts.push(`Hired: ${job.hiresCount}`);
      if (job.lastViewedByClient) actParts.push(`Viewed: ${job.lastViewedByClient}`);
      if (actParts.length > 0) {
        fields.push({ name: 'Activity', value: actParts.join(' • '), inline: false });
      }
      const hasClientInfo =
        job.clientLocation ||
        job.paymentVerified != null ||
        job.phoneVerified === true ||
        job.clientTotalSpent ||
        job.clientHireRate ||
        job.clientMemberSince;
      if (hasClientInfo) {
        const pay = job.paymentVerified === true ? 'Verified' : job.paymentVerified === false ? 'Unverified' : 'Unknown';
        const phone = job.phoneVerified === true ? ' • Phone verified' : '';
        const rating = job.clientRating ? ` • ★ ${job.clientRating}` : '';
        const loc = job.clientLocation
          ? ` • ${job.clientLocation}${job.clientLocalTime ? ` (${job.clientLocalTime})` : ''}`
          : '';
        const extra = [job.clientTotalSpent, job.clientHires, job.clientHireRate, job.clientMemberSince].filter(Boolean).join(' • ');
        const clientValue = `${pay}${phone}${rating}${loc}${extra ? `\n${extra}` : ''}`;
        fields.push({ name: 'Client', value: clientValue.slice(0, 1020), inline: false });
      }
      if (Array.isArray(job.clientHistory) && job.clientHistory.length > 0) {
        const count =
          typeof job.clientHistoryCount === 'number' && !Number.isNaN(job.clientHistoryCount)
            ? job.clientHistoryCount
            : job.clientHistory.length;
        const hLines = job.clientHistory
          .filter((h) => h && h.title)
          .slice(0, 3)
          .map((h) => {
            const meta = [h.rating ? `★ ${h.rating}` : '', h.stats || '', h.dateRange || ''].filter(Boolean).join(' • ');
            return `• ${h.title}${meta ? ` (${meta})` : ''}`;
          });
        if (hLines.length > 0) {
          fields.push({ name: `Client History (${count})`, value: hLines.join('\n').slice(0, 950), inline: false });
        }
      }
      if (Array.isArray(job.skills) && job.skills.length) {
        fields.push({ name: 'Skills', value: job.skills.slice(0, 6).join(', '), inline: false });
      }
      if (Array.isArray(job.preferredQualifications) && job.preferredQualifications.length > 0) {
        const qualLines = job.preferredQualifications
          .filter((q) => q && (q.label || q.value))
          .map((q) => `${q.met === false ? '❌ ' : q.met === true ? '✅ ' : ''}${q.label ? `${q.label}: ` : ''}${q.value || ''}`);
        if (qualLines.length > 0) {
          fields.push({ name: 'Qualifications', value: qualLines.join(' • ').slice(0, 950), inline: false });
        }
      }
      if (Array.isArray(job.screeningQuestions) && job.screeningQuestions.length > 0) {
        const qLines = job.screeningQuestions
          .slice(0, 8)
          .map((q, idx) => `${idx + 1}. ${String(q || '').trim()}`);
        fields.push({ name: `Screening Questions (${job.screeningQuestions.length})`, value: qLines.join('\n').slice(0, 950), inline: false });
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

export function formatTelegramSystemNotice(
  title,
  lines = [],
  actionUrl = '',
  actionLabel = '🔗 Buka Upwork My Feed'
) {
  const header = `<b>${escapeHtml(title || 'Upwork Feed Radar')}</b>`;
  const bodyLines = (Array.isArray(lines) ? lines : [lines])
    .filter((line) => line != null && String(line).trim() !== '')
    .map((line) => escapeHtml(line));

  const text = bodyLines.length > 0 ? `${header}\n\n${bodyLines.join('\n')}` : header;
  const cleanUrl = String(actionUrl || '').trim();
  const label = String(actionLabel || '').trim() || '🔗 Buka Upwork My Feed';
  const reply_markup = /^https?:\/\//i.test(cleanUrl)
    ? {
        inline_keyboard: [[{ text: label, url: cleanUrl }]]
      }
    : undefined;

  return { text, reply_markup };
}

export function formatDetailFailureNotice(
  failures = [],
  { mode = 'incognito', targetCount = 0, timestampMs = Date.now() } = {}
) {
  const list = Array.isArray(failures) ? failures.filter(Boolean) : [];
  if (list.length === 0) return null;

  const modeLabel = mode === 'normal' ? 'Browser Normal' : 'Incognito';
  const isIncognitoBlocked = list.every((f) => f?.isIncognitoNotAllowed === true);
  const title = isIncognitoBlocked
    ? '⚠️ Gagal Scrape Detail Job (Izin Incognito Nonaktif)'
    : (targetCount > 0
      ? `⚠️ Gagal Scrape Detail Job (${list.length}/${targetCount})`
      : `⚠️ Gagal Scrape Detail Job (${list.length})`);

  const lines = [`Mode: ${modeLabel}`];
  const clock = formatTimeHMS(timestampMs);
  if (clock) {
    lines.push(`Waktu: ${clock}`);
  }

  for (const failure of list.slice(0, 5)) {
    const label = failure.jobTitle
      ? `${failure.jobTitle}${failure.jobId ? ` (${failure.jobId})` : ''}`
      : (failure.jobId || 'Job tidak diketahui');
    const attemptTag = Number(failure.attempts) > 0 ? ` [${failure.attempts}x coba]` : '';
    const reason = String(failure.reason || 'Detail job gagal diambil.').trim();
    lines.push(`• ${label} — ${reason}${attemptTag}`);
    if (failure.redirectUrl && failure.redirectUrl !== failure.jobUrl) {
      lines.push(`  Redirect: ${failure.redirectUrl}`);
    }
  }
  if (list.length > 5) {
    lines.push(`...dan ${list.length - 5} job lainnya.`);
  }
  lines.push('Tindakan: Job tetap diproses memakai data fallback dari My Feed.');

  const singleJobUrl = list.length === 1 ? String(list[0].jobUrl || '').trim() : '';
  const hasSingleJobUrl = /^https?:\/\//i.test(singleJobUrl);
  const actionUrl = hasSingleJobUrl ? singleJobUrl : UPWORK_FEED_URL;
  const actionLabel = hasSingleJobUrl ? '🔗 Buka Detail Job' : '🔗 Buka Upwork My Feed';

  return { title, lines, actionUrl, actionLabel };
}

export async function sendTelegramSystemNotice(
  title,
  lines,
  botToken,
  chatId,
  actionUrl = '',
  actionLabel = '🔗 Buka Upwork My Feed'
) {
  const token = String(botToken || '').trim();
  const chat = String(chatId || '').trim();
  if (!token || !chat) {
    return { ok: false, skipped: true, error: 'Bot Token atau Chat ID Telegram belum diisi.' };
  }

  const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
  const { text, reply_markup } = formatTelegramSystemNotice(title, lines, actionUrl, actionLabel);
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

  const { matchedJobs, regularJobs } = partitionJobsBySemanticMatch(newJobs, settings);

  if (matchedJobs.length > 0) {
    try {
      results.telegramMatched = await sendTelegramAlert(
        matchedJobs,
        settings.telegramMatchedBotToken,
        settings.telegramMatchedChatId
      );
    } catch (err) {
      results.telegramMatched = { ok: false, error: String(err?.message || err) };
    }
  }

  if (regularJobs.length > 0 && settings.telegramBotToken && settings.telegramChatId) {
    try {
      results.telegram = await sendTelegramAlert(
        regularJobs,
        settings.telegramBotToken,
        settings.telegramChatId
      );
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
