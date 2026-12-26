import { UPWORK_FEED_URL } from '../lib/logic.js';

const STATUS_LABELS = {
  idle: 'Standby',
  monitoring: 'Aktif',
  checking: 'Mengecek...',
  outside_prime_time: 'Di Luar Prime Time',
  retrying: 'Gagal (Retry)',
  retry_limit: 'Dihentikan (10x Gagal)',
  redirected: 'Redirect (Retry)',
  redirect_limit: 'Dihentikan (10x Redirect)',
  auth_required: 'Perlu Login',
  challenge_detected: 'Verifikasi Keamanan',
  paste_confirmation_required: 'Perlu Allow Pasting',
  error: 'Error'
};

let currentState = null;
let currentSettings = null;
let currentFeedFilter = 'all';

const els = {
  statusPill: document.getElementById('statusPill'),
  checkNowBtn: document.getElementById('checkNowBtn'),
  toggleMonitorBtn: document.getElementById('toggleMonitorBtn'),
  lastCheckText: document.getElementById('lastCheckText'),
  nextCheckText: document.getElementById('nextCheckText'),
  seenCountText: document.getElementById('seenCountText'),
  statusBanner: document.getElementById('statusBanner'),
  automationActionBar: document.getElementById('automationActionBar'),
  automationActionText: document.getElementById('automationActionText'),
  resumeAutomationBtn: document.getElementById('resumeAutomationBtn'),

  tabFeed: document.getElementById('tabFeed'),
  tabSettings: document.getElementById('tabSettings'),
  tabNewBadge: document.getElementById('tabNewBadge'),
  panelFeed: document.getElementById('panelFeed'),
  panelSettings: document.getElementById('panelSettings'),

  filterAllBtn: document.getElementById('filterAllBtn'),
  filterNewBtn: document.getElementById('filterNewBtn'),
  openFeedBtn: document.getElementById('openFeedBtn'),
  markReadBtn: document.getElementById('markReadBtn'),
  jobList: document.getElementById('jobList'),

  settingsForm: document.getElementById('settingsForm'),
  intervalMinutes: document.getElementById('intervalMinutes'),
  jitterEnabled: document.getElementById('jitterEnabled'),
  modeReplace: document.getElementById('modeReplace'),
  modeAutoClose: document.getElementById('modeAutoClose'),
  modeReuseTab: document.getElementById('modeReuseTab'),
  primeTimeEnabled: document.getElementById('primeTimeEnabled'),
  primeTimeFields: document.getElementById('primeTimeFields'),
  primeTimeStart: document.getElementById('primeTimeStart'),
  primeTimeEnd: document.getElementById('primeTimeEnd'),
  includeKeywords: document.getElementById('includeKeywords'),
  excludeKeywords: document.getElementById('excludeKeywords'),
  paymentVerifiedOnly: document.getElementById('paymentVerifiedOnly'),
  skipApplied: document.getElementById('skipApplied'),
  notifyDesktop: document.getElementById('notifyDesktop'),
  notifySound: document.getElementById('notifySound'),
  telegramBotToken: document.getElementById('telegramBotToken'),
  telegramChatId: document.getElementById('telegramChatId'),
  telegramLogBotToken: document.getElementById('telegramLogBotToken'),
  telegramLogChatId: document.getElementById('telegramLogChatId'),
  webhookUrl: document.getElementById('webhookUrl'),
  automationServiceUrl: document.getElementById('automationServiceUrl'),
  automationServiceToken: document.getElementById('automationServiceToken'),
  testSoundBtn: document.getElementById('testSoundBtn'),
  testTelegramBtn: document.getElementById('testTelegramBtn'),
  testTelegramLogBtn: document.getElementById('testTelegramLogBtn'),
  testWebhookBtn: document.getElementById('testWebhookBtn'),
  testAutomationBtn: document.getElementById('testAutomationBtn'),
  resetSeenBtn: document.getElementById('resetSeenBtn'),
  saveSettingsBtn: document.getElementById('saveSettingsBtn'),
  settingsFeedback: document.getElementById('settingsFeedback')
};

function sendMessage(payload) {
  return chrome.runtime.sendMessage(payload);
}

function formatClock(timestamp) {
  if (!timestamp) return '—';
  const d = new Date(timestamp);
  if (Number.isNaN(d.getTime())) return '—';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function showFeedback(text, isError = false) {
  els.settingsFeedback.textContent = text;
  els.settingsFeedback.className = `feedback ${isError ? 'err' : 'ok'}`;
  els.settingsFeedback.classList.remove('hidden');
}

function clearFeedback() {
  els.settingsFeedback.classList.add('hidden');
  els.settingsFeedback.textContent = '';
}

function isLowProposals(job) {
  if (typeof job.proposalCount === 'number' && job.proposalCount < 5) return true;
  return /fewer than 5/i.test(String(job.proposalsTier || ''));
}

function renderStatus(state) {
  const status = state?.status || 'idle';
  els.statusPill.textContent = STATUS_LABELS[status] || status;
  els.statusPill.className = `status-pill status-${status}`;

  const isRunning = Boolean(state?.isMonitoring);
  els.toggleMonitorBtn.textContent = isRunning ? 'Stop' : 'Mulai';
  els.toggleMonitorBtn.className = `btn btn-sm ${isRunning ? 'btn-stop' : 'btn-primary'}`;

  const busy = Boolean(state?.isChecking);
  els.checkNowBtn.disabled = busy;
  els.checkNowBtn.textContent = busy ? '...' : 'Cek';

  els.lastCheckText.textContent = formatClock(state?.lastCheckAt);
  els.nextCheckText.textContent = isRunning ? formatClock(state?.nextCheckAt) : '—';
  els.seenCountText.textContent = `${state?.seenCount ?? 0} job`;

  const bannerMsg = state?.statusMessage || 'Siap memantau Upwork My Feed.';
  els.statusBanner.textContent = bannerMsg;
  if (
    status === 'auth_required' ||
    status === 'challenge_detected' ||
    status === 'paste_confirmation_required' ||
    status === 'retrying' ||
    status === 'redirected'
  ) {
    els.statusBanner.className = 'banner banner-warning';
  } else if (status === 'error' || status === 'retry_limit' || status === 'redirect_limit') {
    els.statusBanner.className = 'banner banner-error';
  } else if ((state?.lastNewCount || 0) > 0 && status !== 'checking') {
    els.statusBanner.className = 'banner banner-success';
  } else {
    els.statusBanner.className = 'banner banner-info';
  }

  const pendingCount = Array.isArray(state?.pendingAutomationJobs) ? state.pendingAutomationJobs.length : 0;
  const hasPause = pendingCount > 0 || Boolean(state?.automationPauseReason);
  els.automationActionBar.classList.toggle('hidden', !hasPause);
  if (hasPause) {
    els.automationActionText.textContent = pendingCount > 0
      ? `${pendingCount} job tertunda menunggu konfirmasi manual.`
      : 'Automation dijeda menunggu konfirmasi manual.';
  }

  const unread = state?.unreadCount || 0;
  const newIdsCount = Array.isArray(state?.newJobIds) ? state.newJobIds.length : 0;
  els.filterNewBtn.textContent = `Baru (${newIdsCount})`;
  if (unread > 0) {
    els.tabNewBadge.textContent = unread > 99 ? '99+' : String(unread);
    els.tabNewBadge.classList.remove('hidden');
  } else {
    els.tabNewBadge.classList.add('hidden');
  }
}

function createEl(tag, className, text) {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text != null) el.textContent = text;
  return el;
}

function renderJobs(state) {
  const allJobs = Array.isArray(state?.latestJobs) ? state.latestJobs : [];
  const newSet = new Set(Array.isArray(state?.newJobIds) ? state.newJobIds : []);
  const jobs = currentFeedFilter === 'new' ? allJobs.filter((j) => newSet.has(j.id)) : allJobs;

  els.jobList.replaceChildren();

  if (jobs.length === 0) {
    const empty = createEl(
      'div',
      'empty-state',
      currentFeedFilter === 'new'
        ? 'Belum ada job baru yang belum dibaca.'
        : 'Belum ada data job. Klik "Mulai" atau "Cek" untuk mengambil daftar terbaru dari Upwork My Feed.'
    );
    els.jobList.appendChild(empty);
    return;
  }

  for (const job of jobs) {
    const card = createEl('article', `job-card${newSet.has(job.id) ? ' is-new' : ''}`);

    // Badges row
    const badges = createEl('div', 'job-badges');
    if (newSet.has(job.id)) badges.appendChild(createEl('span', 'badge badge-new', 'BARU'));
    if (job.isHiringNow) badges.appendChild(createEl('span', 'badge badge-hiring', 'Hiring Now'));
    if (job.isApplied) badges.appendChild(createEl('span', 'badge badge-applied', 'Applied'));
    const postedClock = job.postedAt ? `${job.postedAtExact === false ? '~' : ''}${formatClock(job.postedAt)}` : '';
    const postedLabel = [postedClock, job.postedText].filter(Boolean).join(' • ');
    if (postedLabel) badges.appendChild(createEl('span', 'badge badge-posted', postedLabel));
    card.appendChild(badges);

    // Title link
    const titleLink = createEl('a', 'job-title', job.title);
    titleLink.href = job.url || UPWORK_FEED_URL;
    titleLink.target = '_blank';
    titleLink.rel = 'noopener noreferrer';
    titleLink.addEventListener('click', (e) => {
      e.preventDefault();
      chrome.tabs.create({ url: job.url || UPWORK_FEED_URL, active: true });
    });
    card.appendChild(titleLink);

    // Meta row
    const meta = createEl('div', 'job-meta');
    if (job.budget) meta.appendChild(createEl('span', '', job.budget));
    if (job.experienceLevel) meta.appendChild(createEl('span', '', job.experienceLevel));
    if (job.proposalsTier) {
      meta.appendChild(
        createEl('span', isLowProposals(job) ? 'proposal-low' : '', `Proposals: ${job.proposalsTier}`)
      );
    }
    if (meta.childNodes.length > 0) card.appendChild(meta);

    // Client row
    const client = createEl('div', 'job-client');
    if (job.paymentVerified === true) {
      client.appendChild(createEl('span', 'verified-yes', '✓ Verified'));
    } else if (job.paymentVerified === false) {
      client.appendChild(createEl('span', 'verified-no', 'Unverified'));
    }
    if (job.clientRating) client.appendChild(createEl('span', '', `★ ${job.clientRating}`));
    if (job.clientLocation) client.appendChild(createEl('span', '', job.clientLocation));
    if (client.childNodes.length > 0) card.appendChild(client);

    // Skills (up to 5)
    if (Array.isArray(job.skills) && job.skills.length > 0) {
      const skillsWrap = createEl('div', 'skill-list');
      for (const skill of job.skills.slice(0, 5)) {
        skillsWrap.appendChild(createEl('span', 'skill-tag', skill));
      }
      if (job.skills.length > 5) {
        skillsWrap.appendChild(createEl('span', 'skill-tag', `+${job.skills.length - 5}`));
      }
      card.appendChild(skillsWrap);
    }

    els.jobList.appendChild(card);
  }
}

function populateSettingsForm(settings) {
  if (!settings) return;
  els.intervalMinutes.value = settings.intervalMinutes ?? 3;
  els.jitterEnabled.checked = Boolean(settings.jitterEnabled);
  const tabMode = settings.tabMode || (settings.reuseTab ? 'reuse' : settings.autoCloseTab ? 'autoClose' : 'replace');
  if (tabMode === 'reuse') {
    els.modeReuseTab.checked = true;
  } else if (tabMode === 'autoClose') {
    els.modeAutoClose.checked = true;
  } else {
    els.modeReplace.checked = true;
  }
  els.primeTimeEnabled.checked = Boolean(settings.primeTimeEnabled);
  els.primeTimeFields.classList.toggle('hidden', !settings.primeTimeEnabled);
  els.primeTimeStart.value = settings.primeTimeStart || '19:00';
  els.primeTimeEnd.value = settings.primeTimeEnd || '02:00';
  els.includeKeywords.value = settings.includeKeywords || '';
  els.excludeKeywords.value = settings.excludeKeywords || '';
  els.paymentVerifiedOnly.checked = Boolean(settings.paymentVerifiedOnly);
  els.skipApplied.checked = Boolean(settings.skipApplied);
  els.notifyDesktop.checked = Boolean(settings.notifyDesktop);
  els.notifySound.checked = Boolean(settings.notifySound);
  els.telegramBotToken.value = settings.telegramBotToken || '';
  els.telegramChatId.value = settings.telegramChatId || '';
  els.telegramLogBotToken.value = settings.telegramLogBotToken || '';
  els.telegramLogChatId.value = settings.telegramLogChatId || '';
  els.webhookUrl.value = settings.webhookUrl || '';
  els.automationServiceUrl.value = settings.automationServiceUrl || 'http://127.0.0.1:3210';
  els.automationServiceToken.value = settings.automationServiceToken || '';
}

function readSettingsForm() {
  const tabMode = els.modeReuseTab.checked ? 'reuse' : els.modeAutoClose.checked ? 'autoClose' : 'replace';
  return {
    intervalMinutes: Number.parseInt(els.intervalMinutes.value, 10) || 3,
    jitterEnabled: els.jitterEnabled.checked,
    tabMode,
    reuseTab: tabMode === 'reuse',
    autoCloseTab: tabMode === 'autoClose',
    primeTimeEnabled: els.primeTimeEnabled.checked,
    primeTimeStart: els.primeTimeStart.value || '19:00',
    primeTimeEnd: els.primeTimeEnd.value || '02:00',
    includeKeywords: els.includeKeywords.value.trim(),
    excludeKeywords: els.excludeKeywords.value.trim(),
    paymentVerifiedOnly: els.paymentVerifiedOnly.checked,
    skipApplied: els.skipApplied.checked,
    notifyDesktop: els.notifyDesktop.checked,
    notifySound: els.notifySound.checked,
    telegramBotToken: els.telegramBotToken.value.trim(),
    telegramChatId: els.telegramChatId.value.trim(),
    telegramLogBotToken: els.telegramLogBotToken.value.trim(),
    telegramLogChatId: els.telegramLogChatId.value.trim(),
    webhookUrl: els.webhookUrl.value.trim(),
    automationServiceUrl: els.automationServiceUrl.value.trim(),
    automationServiceToken: els.automationServiceToken.value.trim()
  };
}

async function ensureOptionalWebhookPermission(url) {
  if (!url) return true;
  let originPattern;
  try {
    const parsed = new URL(url);
    if (
      parsed.hostname === 'discord.com' ||
      parsed.hostname === 'discordapp.com' ||
      parsed.hostname === 'api.telegram.org'
    ) {
      return true;
    }
    originPattern = `${parsed.origin}/*`;
  } catch {
    throw new Error('Format Webhook URL tidak valid.');
  }

  const hasPerm = await chrome.permissions.contains({ origins: [originPattern] });
  if (hasPerm) return true;
  return await chrome.permissions.request({ origins: [originPattern] });
}

function switchTab(tab) {
  const isFeed = tab === 'feed';
  els.tabFeed.classList.toggle('active', isFeed);
  els.tabSettings.classList.toggle('active', !isFeed);
  els.panelFeed.classList.toggle('active', isFeed);
  els.panelSettings.classList.toggle('active', !isFeed);
}

function renderAll() {
  renderStatus(currentState);
  renderJobs(currentState);
}

async function loadState() {
  const res = await sendMessage({ type: 'GET_STATE' });
  if (res?.ok) {
    currentState = res.state;
    currentSettings = res.settings;
    renderAll();
    populateSettingsForm(currentSettings);
  }
}

// Event listeners
els.tabFeed.addEventListener('click', () => switchTab('feed'));
els.tabSettings.addEventListener('click', () => switchTab('settings'));

els.filterAllBtn.addEventListener('click', () => {
  currentFeedFilter = 'all';
  els.filterAllBtn.classList.add('active');
  els.filterNewBtn.classList.remove('active');
  renderJobs(currentState);
});

els.filterNewBtn.addEventListener('click', () => {
  currentFeedFilter = 'new';
  els.filterNewBtn.classList.add('active');
  els.filterAllBtn.classList.remove('active');
  renderJobs(currentState);
});

els.openFeedBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: UPWORK_FEED_URL, active: true });
});

els.markReadBtn.addEventListener('click', async () => {
  const res = await sendMessage({ type: 'MARK_ALL_READ' });
  if (res?.ok) {
    currentState = res.state;
    renderAll();
  }
});

els.toggleMonitorBtn.addEventListener('click', async () => {
  const isRunning = Boolean(currentState?.isMonitoring);
  els.toggleMonitorBtn.disabled = true;
  try {
    const res = await sendMessage({ type: isRunning ? 'STOP_MONITORING' : 'START_MONITORING' });
    if (res?.state) currentState = res.state;
    if (res?.settings) currentSettings = res.settings;
    renderAll();
  } finally {
    els.toggleMonitorBtn.disabled = false;
  }
});

els.checkNowBtn.addEventListener('click', async () => {
  els.checkNowBtn.disabled = true;
  els.checkNowBtn.textContent = '...';
  try {
    const res = await sendMessage({ type: 'CHECK_NOW' });
    if (res?.state) currentState = res.state;
    renderAll();
  } finally {
    els.checkNowBtn.disabled = false;
    els.checkNowBtn.textContent = 'Cek';
  }
});

els.primeTimeEnabled.addEventListener('change', () => {
  els.primeTimeFields.classList.toggle('hidden', !els.primeTimeEnabled.checked);
});

els.settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  clearFeedback();
  const nextSettings = readSettingsForm();
  try {
    if (nextSettings.webhookUrl) {
      const granted = await ensureOptionalWebhookPermission(nextSettings.webhookUrl);
      if (!granted) {
        showFeedback('Izin domain webhook ditolak. URL tetap bisa dipakai jika Anda memberi izin.', true);
        return;
      }
    }
    const res = await sendMessage({ type: 'SAVE_SETTINGS', settings: nextSettings });
    if (res?.ok) {
      currentSettings = res.settings;
      if (res.state) currentState = res.state;
      populateSettingsForm(currentSettings);
      renderStatus(currentState);
      showFeedback('Pengaturan berhasil disimpan.');
    } else {
      showFeedback(res?.error || 'Gagal menyimpan pengaturan.', true);
    }
  } catch (err) {
    showFeedback(String(err?.message || err), true);
  }
});

els.testSoundBtn.addEventListener('click', async () => {
  clearFeedback();
  const res = await sendMessage({ type: 'TEST_SOUND' });
  if (res?.ok) showFeedback('Suara notifikasi diputar.');
  else showFeedback(`Gagal memutar suara: ${res?.error || 'unknown'}`, true);
});

els.testTelegramBtn.addEventListener('click', async () => {
  clearFeedback();
  const res = await sendMessage({
    type: 'TEST_TELEGRAM',
    telegramBotToken: els.telegramBotToken.value.trim(),
    telegramChatId: els.telegramChatId.value.trim()
  });
  if (res?.ok && !res.skipped) showFeedback('Pesan test berhasil dikirim ke Telegram Bot Job!');
  else showFeedback(res?.error || 'Gagal mengirim ke Telegram.', true);
});

els.testTelegramLogBtn.addEventListener('click', async () => {
  clearFeedback();
  const res = await sendMessage({
    type: 'TEST_TELEGRAM_LOG',
    telegramLogBotToken: els.telegramLogBotToken.value.trim(),
    telegramLogChatId: els.telegramLogChatId.value.trim()
  });
  if (res?.ok && !res.skipped) showFeedback('Pesan test berhasil dikirim ke Telegram Bot Log!');
  else showFeedback(res?.error || 'Gagal mengirim ke Telegram Bot Log.', true);
});

els.testWebhookBtn.addEventListener('click', async () => {
  clearFeedback();
  const url = els.webhookUrl.value.trim();
  try {
    const granted = await ensureOptionalWebhookPermission(url);
    if (!granted) {
      showFeedback('Izin host webhook diperlukan sebelum mengirim test.', true);
      return;
    }
    const res = await sendMessage({ type: 'TEST_WEBHOOK', webhookUrl: url });
    if (res?.ok && !res.skipped) showFeedback('Pesan test berhasil dikirim ke Webhook!');
    else showFeedback(res?.error || 'Gagal mengirim ke Webhook.', true);
  } catch (err) {
    showFeedback(String(err?.message || err), true);
  }
});

els.testAutomationBtn.addEventListener('click', async () => {
  clearFeedback();
  const res = await sendMessage({
    type: 'TEST_AUTOMATION_SERVICE',
    automationServiceUrl: els.automationServiceUrl.value.trim(),
    automationServiceToken: els.automationServiceToken.value.trim()
  });
  if (res?.ok) {
    const s = res.status || {};
    showFeedback(`Service aktif (state: ${s.state || 'idle'}, pasting: ${s.pastingConfirmed ? 'ya' : 'belum'}).`);
  } else {
    showFeedback(res?.error || 'Gagal terhubung ke automation service.', true);
  }
});

els.resumeAutomationBtn.addEventListener('click', async () => {
  els.resumeAutomationBtn.disabled = true;
  try {
    const res = await sendMessage({ type: 'RESUME_AUTOMATION' });
    if (res?.state) currentState = res.state;
    renderAll();
  } finally {
    els.resumeAutomationBtn.disabled = false;
  }
});

els.resetSeenBtn.addEventListener('click', async () => {
  clearFeedback();
  const res = await sendMessage({ type: 'RESET_SEEN' });
  if (res?.ok) {
    currentState = res.state;
    renderAll();
    showFeedback('Riwayat job telah direset.');
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;
  if (changes.radarState?.newValue) {
    const val = changes.radarState.newValue;
    currentState = {
      ...val,
      seenCount: Object.keys(val.seenJobIds || {}).length
    };
    renderAll();
  }
  if (changes.radarSettings?.newValue) {
    currentSettings = changes.radarSettings.newValue;
  }
});

loadState();
