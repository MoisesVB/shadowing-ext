/*
 * Shadowing Timer — side panel controller and view.
 *
 * The service worker owns the timer; this page reads the persisted state,
 * renders it, and sends actions. Session history and heatmap data are read
 * directly from IndexedDB.
 */
'use strict';

const DEFAULT_TIMER = {
  status: 'idle',
  openEnded: false,
  durationMs: 30 * 60 * 1000,
  sessionStartedAt: null,
  segmentStartedAt: null,
  accumulatedMs: 0,
  endsAt: null,
  startedDateKey: null,
  video: null,
  finishedSessionId: null,
  lastCompleted: null,
  acknowledged: true
};

const RING_RADIUS = 88;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const MIN_SESSION_MS = 60 * 1000;

const AVATAR_COLORS = [
  '#6366f1', '#8b5cf6', '#ec4899', '#f59e0b', '#10b981',
  '#06b6d4', '#ef4444', '#84cc16', '#f97316', '#3b82f6'
];

const els = {
  timerCard: document.getElementById('timerCard'),
  ringProgress: document.getElementById('ringProgress'),
  timerTime: document.getElementById('timerTime'),
  timerLabel: document.getElementById('timerLabel'),
  durationRow: document.getElementById('durationRow'),
  durationChips: Array.from(document.querySelectorAll('.chip[data-minutes]')),
  startBtn: document.getElementById('startBtn'),
  pauseBtn: document.getElementById('pauseBtn'),
  resumeBtn: document.getElementById('resumeBtn'),
  stopBtn: document.getElementById('stopBtn'),
  timerHint: document.getElementById('timerHint'),
  videoCard: document.getElementById('videoCard'),
  videoThumb: document.getElementById('videoThumb'),
  videoThumbFallback: document.getElementById('videoThumbFallback'),
  videoCardLabel: document.getElementById('videoCardLabel'),
  videoTitle: document.getElementById('videoTitle'),
  videoChannel: document.getElementById('videoChannel'),
  videoAvatarWrap: document.getElementById('videoAvatarWrap'),
  videoAvatar: document.getElementById('videoAvatar'),
  videoAvatarFallback: document.getElementById('videoAvatarFallback'),
  refreshPreviewBtn: document.getElementById('refreshPreviewBtn'),
  statTotal: document.getElementById('statTotal'),
  statStreak: document.getElementById('statStreak'),
  statSessions: document.getElementById('statSessions'),
  heatmapScroll: document.getElementById('heatmapScroll'),
  heatmap: document.getElementById('heatmap'),
  heatmapMonths: document.getElementById('heatmapMonths'),
  heatmapGrid: document.getElementById('heatmapGrid'),
  heatmapSummary: document.getElementById('heatmapSummary'),
  rangeButtons: Array.from(document.querySelectorAll('[data-range]')),
  historyList: document.getElementById('historyList'),
  historyCount: document.getElementById('historyCount'),
  loadMoreBtn: document.getElementById('loadMoreBtn'),
  exportBtn: document.getElementById('exportBtn'),
  importBtn: document.getElementById('importBtn'),
  importFile: document.getElementById('importFile'),
  toast: document.getElementById('toast'),
  tooltip: document.getElementById('tooltip'),
  confirmDialog: document.getElementById('confirmDialog')
};

let timer = { ...DEFAULT_TIMER };
let goalMinutes = 30;
let todayPracticedMs = 0;
let todayKey = ShadowingUtil.localDateKey();
let heatmapRange = 6;

let preview = null;
let previewLoading = false;

let allSessions = [];
let videosById = new Map();
let channelsById = new Map();
let historyLimit = 30;

let heatmapData = new Map();
let heatmapToken = 0;
let dashboardToken = 0;

let tickTimer = null;
let reconciling = false;
let ackInFlight = false;
let initializing = true;

let startBusy = false;
let videoCardToken = 0;
let attachedThumbUrl = null;
let attachedAvatarUrl = null;

/** Object URLs currently used by the history list. */
let historyUrls = [];

/* -------------------------------------------------------------------------- */
/* Small helpers                                                              */
/* -------------------------------------------------------------------------- */

async function send(type, payload = {}) {
  try {
    const response = await chrome.runtime.sendMessage({ type, ...payload });
    if (!response) {
      return {
        ok: false,
        error: { code: 'NO_RESPONSE', message: 'The background worker did not respond.' }
      };
    }
    return response;
  } catch (error) {
    return {
      ok: false,
      error: { code: 'MESSAGE_FAILED', message: error.message || 'Could not reach the background worker.' }
    };
  }
}

function debounce(fn, wait) {
  let handle = null;
  return (...args) => {
    clearTimeout(handle);
    handle = setTimeout(() => fn(...args), wait);
  };
}

function initialOf(name) {
  const text = String(name || '').trim();
  return text ? text.charAt(0).toUpperCase() : '?';
}

function colorFor(name) {
  const text = String(name || '');
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length];
}

/**
 * YouTube titles often include the channel name ("Rick Astley - Never Gonna
 * Give You Up"). Showing the title in full above a channel line repeating the
 * same name looks duplicated, so drop that leading prefix for display only.
 * The stored title is never modified.
 */
function displayVideoTitle(title, channelName) {
  const full = String(title || '').trim();
  const channel = String(channelName || '').trim();
  if (!full || !channel) return full;

  const lowerFull = full.toLocaleLowerCase();
  const lowerChannel = channel.toLocaleLowerCase();
  if (!lowerFull.startsWith(lowerChannel)) return full;

  const rest = full.slice(channel.length);
  const separator = rest.match(/^\s*(?:[-–—|:·•])\s*/);
  if (!separator) return full;

  const trimmed = rest.slice(separator[0].length).trim();
  return trimmed || full;
}

function toast(message) {
  els.toast.textContent = message;
  els.toast.hidden = false;
  // Force a reflow so the transition runs on repeated toasts.
  void els.toast.offsetWidth;
  els.toast.classList.add('show');
  clearTimeout(toast.handle);
  toast.handle = setTimeout(() => {
    els.toast.classList.remove('show');
    setTimeout(() => {
      if (!els.toast.classList.contains('show')) els.toast.hidden = true;
    }, 200);
  }, 3200);
}

function askConfirm(title, message, confirmLabel = 'Confirm') {
  return new Promise((resolve) => {
    const dialog = els.confirmDialog;
    if (!dialog) {
      resolve(false);
      return;
    }
    dialog.querySelector('.dialog-title').textContent = title;
    dialog.querySelector('.dialog-message').textContent = message;
    dialog.querySelector('.dialog-ok').textContent = confirmLabel;
    dialog.returnValue = '';

    let settled = false;
    const onClose = () => {
      if (settled) return;
      settled = true;
      dialog.removeEventListener('close', onClose);
      resolve(dialog.returnValue === 'ok');
    };
    dialog.addEventListener('close', onClose);

    try {
      if (dialog.open) dialog.close('cancel');
      dialog.showModal();
    } catch (error) {
      dialog.removeEventListener('close', onClose);
      resolve(false);
    }
  });
}

/* -------------------------------------------------------------------------- */
/* Timer state                                                                */
/* -------------------------------------------------------------------------- */

function elapsedMs(state, now = Date.now()) {
  const segment = state.status === 'running' && Number.isFinite(state.segmentStartedAt)
    ? Math.max(0, now - state.segmentStartedAt)
    : 0;
  return state.accumulatedMs + segment;
}

function remainingMs(state, now = Date.now()) {
  if (state.openEnded) return Infinity;
  return Math.max(0, state.durationMs - elapsedMs(state, now));
}

function goalMs() {
  return goalMinutes * 60000;
}

function remainingGoalMs() {
  return Math.max(0, goalMs() - todayPracticedMs);
}

/** Sums today's saved sessions so the timer can start from what's left of the goal. */
async function loadTodayPracticedMs() {
  const key = ShadowingUtil.localDateKey();
  try {
    const sessions = await ShadowingDB.getSessionsByDateRange(key, key);
    todayPracticedMs = sessions.reduce(
      (sum, session) => sum + (session.durationMs || 0),
      0
    );
  } catch (error) {
    // Keep the previous value if IndexedDB is unavailable.
  }
  todayKey = key;
  return todayPracticedMs;
}

async function readTimer() {
  try {
    const stored = (await chrome.storage.local.get('timer')).timer;
    return { ...DEFAULT_TIMER, ...(stored || {}) };
  } catch (error) {
    return { ...DEFAULT_TIMER };
  }
}

function applyTimerState(next) {
  const previousStatus = timer.status;
  const previousFinished = timer.finishedSessionId;

  timer = { ...DEFAULT_TIMER, ...(next || {}) };

  renderTimer();

  if (initializing) return;

  if (timer.finishedSessionId && timer.finishedSessionId !== previousFinished) {
    refreshDashboard({ pinRight: false });
  }

  if (previousStatus !== 'idle' && timer.status === 'idle') {
    refreshPreview();
    // A session saved from another panel changes what is left of today's goal.
    loadTodayPracticedMs().then(renderTimer).catch(() => {});
  }

  if (timer.status === 'completed' && !timer.acknowledged) {
    acknowledgeCompletion();
  }
}

function onStorageChanged(changes, area) {
  if (area !== 'local' || !changes.timer) return;
  applyTimerState(changes.timer.newValue);
}

async function acknowledgeCompletion() {
  if (ackInFlight) return;
  ackInFlight = true;
  try {
    const response = await send('timer:ack');
    if (response.ok) applyTimerState(response.data);
  } finally {
    ackInFlight = false;
  }
}

function startTicking() {
  if (timer.status !== 'running') {
    stopTicking();
    return;
  }
  if (tickTimer) return;
  tickTimer = setInterval(onTick, 250);
}

function stopTicking() {
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

function onTick() {
  if (timer.status !== 'running') return;

  if (timer.openEnded) {
    updateOpenClock(elapsedMs(timer));
    return;
  }

  const remaining = remainingMs(timer);
  updateClock(remaining, timer.durationMs);

  if (remaining <= 0 && !reconciling) {
    reconciling = true;
    send('timer:reconcile').finally(() => {
      setTimeout(() => {
        reconciling = false;
      }, 1500);
    });
  }
}

function updateClock(remaining, duration) {
  els.timerTime.textContent = ShadowingUtil.formatClock(remaining);
  const fraction = duration > 0 ? Math.max(0, Math.min(1, remaining / duration)) : 0;
  els.ringProgress.style.strokeDashoffset = String(RING_CIRCUMFERENCE * (1 - fraction));
}

function updateOpenClock(elapsed) {
  els.timerTime.textContent = ShadowingUtil.formatClock(elapsed);
  // No target to count down to: keep the ring full during extra practice.
  els.ringProgress.style.strokeDashoffset = '0';
}

function renderTimer() {
  const status = timer.status;
  const locked = status === 'running' || status === 'paused';
  const unsaved = status === 'completed'
    && timer.lastCompleted
    && !timer.lastCompleted.saved;
  const goalReached = remainingGoalMs() < MIN_SESSION_MS;

  els.timerCard.dataset.status = status;
  els.timerCard.classList.toggle('unsaved', !!unsaved);

  els.durationRow.classList.toggle('hidden', locked);
  for (const chip of els.durationChips) {
    const active = Number(chip.dataset.minutes) === goalMinutes;
    chip.classList.toggle('active', active);
    chip.setAttribute('aria-pressed', active ? 'true' : 'false');
    chip.disabled = locked;
  }

  els.startBtn.classList.toggle('hidden', locked);
  els.pauseBtn.classList.toggle('hidden', status !== 'running');
  els.resumeBtn.classList.toggle('hidden', status !== 'paused');
  els.stopBtn.classList.toggle('hidden', !locked);
  if (status === 'completed') {
    els.startBtn.textContent = goalReached ? 'Start extra session' : 'Start another session';
  } else if (goalReached) {
    els.startBtn.textContent = 'Start extra session';
  } else {
    els.startBtn.textContent = 'Start session';
  }

  if (status === 'running' || status === 'paused') {
    if (timer.openEnded) {
      updateOpenClock(elapsedMs(timer));
      els.timerLabel.textContent = status === 'paused' ? 'Paused' : 'Extra practice';
    } else {
      updateClock(remainingMs(timer), timer.durationMs);
      els.timerLabel.textContent = status === 'paused' ? 'Paused' : 'Shadowing';
    }
  } else if (status === 'completed') {
    const duration = (timer.lastCompleted && timer.lastCompleted.durationMs) || 0;
    updateClock(duration, timer.durationMs);
    els.timerLabel.textContent = unsaved || !timer.lastCompleted
      ? 'Not saved'
      : 'Session complete';
  } else if (goalReached) {
    updateClock(0, goalMs());
    els.timerLabel.textContent = 'Daily goal reached';
  } else {
    updateClock(remainingGoalMs(), goalMs());
    els.timerLabel.textContent = todayPracticedMs > 0 ? 'Goal remaining' : 'Ready to shadow';
  }

  renderVideoCard();
  renderHint();
  startTicking();
}

function renderHint() {
  let text = '';

  if (timer.status === 'running') {
    text = timer.openEnded
      ? 'Extra practice beyond today’s goal. Pauses are not counted.'
      : 'Pauses are not counted toward the session.';
  } else if (timer.status === 'paused') {
    text = 'Paused. Resume when you are ready.';
  } else if (timer.status === 'completed') {
    text = timer.lastCompleted && timer.lastCompleted.saved
      ? 'Saved to your history.'
      : 'Sessions shorter than 1 minute are not saved.';
  } else if (remainingGoalMs() < MIN_SESSION_MS) {
    text = 'Daily goal reached. Start runs an open-ended extra session.';
  } else if (previewLoading) {
    text = 'Looking for a YouTube video…';
  } else if (preview && preview.video) {
    text = 'This video will be attached when you start.';
  } else if (preview && preview.reason === 'error') {
    text = 'Could not read this tab. Open a YouTube video, then press ↻.';
  } else {
    text = 'Open a YouTube video to attach it. You can still start without one.';
  }

  els.timerHint.textContent = text;
}

/* -------------------------------------------------------------------------- */
/* Video card                                                                 */
/* -------------------------------------------------------------------------- */

function setVideoThumbnail(blob, fallbackUrl) {
  if (attachedThumbUrl) {
    els.videoThumb.removeAttribute('src');
    URL.revokeObjectURL(attachedThumbUrl);
    attachedThumbUrl = null;
  }

  let src = fallbackUrl || '';
  if (blob) {
    attachedThumbUrl = URL.createObjectURL(blob);
    src = attachedThumbUrl;
  }

  if (src) {
    els.videoThumb.src = src;
    els.videoThumb.hidden = false;
    els.videoThumbFallback.hidden = true;
  } else {
    els.videoThumb.removeAttribute('src');
    els.videoThumb.hidden = true;
    els.videoThumbFallback.hidden = false;
  }
}

function setVideoAvatar(blob, fallbackUrl, name) {
  if (attachedAvatarUrl) {
    els.videoAvatar.removeAttribute('src');
    URL.revokeObjectURL(attachedAvatarUrl);
    attachedAvatarUrl = null;
  }

  let src = fallbackUrl || '';
  if (blob) {
    attachedAvatarUrl = URL.createObjectURL(blob);
    src = attachedAvatarUrl;
  }

  if (src) {
    els.videoAvatar.src = src;
    els.videoAvatar.hidden = false;
    els.videoAvatarFallback.hidden = true;
  } else {
    els.videoAvatar.removeAttribute('src');
    els.videoAvatar.hidden = true;
    els.videoAvatarFallback.hidden = false;
    els.videoAvatarFallback.textContent = initialOf(name);
    els.videoAvatarFallback.style.background = colorFor(name);
  }
}

async function renderVideoCard() {
  const token = ++videoCardToken;
  const status = timer.status;
  const sessionView = status === 'running' || status === 'paused' || status === 'completed';
  const video = sessionView ? timer.video : (preview && preview.video);

  els.refreshPreviewBtn.classList.toggle('hidden', status !== 'idle');
  els.videoCard.classList.toggle('empty', !video);

  if (!video) {
    els.videoCardLabel.textContent = 'Video';
    els.videoTitle.textContent = status === 'idle'
      ? 'No YouTube video detected'
      : 'No video attached';
    els.videoTitle.classList.add('muted');
    els.videoTitle.removeAttribute('title');
    els.videoChannel.textContent = status === 'idle'
      ? 'Open a YouTube video in this tab'
      : 'This session is not linked to a video';
    els.videoAvatarWrap.hidden = true;
    setVideoThumbnail(null, null);
    return;
  }

  els.videoCardLabel.textContent = sessionView
    ? (status === 'completed' ? 'Practiced with' : 'Attached video')
    : 'Will attach on start';
  const channelName = ShadowingUtil.cleanChannelName(video.channelName);
  els.videoTitle.classList.remove('muted');
  els.videoTitle.textContent = displayVideoTitle(video.title, channelName) || 'Untitled video';
  els.videoTitle.title = video.title || '';
  els.videoChannel.textContent = channelName || 'Unknown channel';
  els.videoAvatarWrap.hidden = false;

  let videoRecord = null;
  let channelRecord = null;

  if (sessionView && video.videoId) {
    try {
      videoRecord = await ShadowingDB.getVideo(video.videoId);
    } catch (error) {
      videoRecord = null;
    }
    if (videoRecord && videoRecord.channelId) {
      try {
        channelRecord = await ShadowingDB.getChannel(videoRecord.channelId);
      } catch (error) {
        channelRecord = null;
      }
    }
    if (token !== videoCardToken) return;
  }

  const thumbFallback = sessionView
    ? (videoRecord && videoRecord.thumbnailUrl)
      || (video.videoId ? `https://i.ytimg.com/vi/${video.videoId}/hqdefault.jpg` : null)
    : (video.thumbnailUrl || null);

  setVideoThumbnail(videoRecord ? videoRecord.thumbnailBlob : null, thumbFallback);

  const avatarFallback = sessionView
    ? (channelRecord && channelRecord.avatarUrl) || null
    : (video.channelAvatarUrl || null);

  setVideoAvatar(
    channelRecord ? channelRecord.avatarBlob : null,
    avatarFallback,
    channelName
  );
}

async function refreshPreview() {
  if (timer.status !== 'idle' || previewLoading) return;
  previewLoading = true;
  els.refreshPreviewBtn.classList.add('spin');
  renderHint();

  try {
    const response = await send('meta:preview');
    preview = response.ok ? response.data : { video: null, reason: 'error' };
  } catch (error) {
    preview = { video: null, reason: 'error' };
  } finally {
    previewLoading = false;
    els.refreshPreviewBtn.classList.remove('spin');
  }

  renderVideoCard();
  renderHint();
}

/* -------------------------------------------------------------------------- */
/* Timer actions                                                              */
/* -------------------------------------------------------------------------- */

async function onStart() {
  if (startBusy) return;
  startBusy = true;

  const originalLabel = els.startBtn.textContent;
  els.startBtn.disabled = true;
  els.startBtn.textContent = 'Starting…';

  try {
    await loadTodayPracticedMs();
    const remaining = remainingGoalMs();
    const openEnded = remaining < MIN_SESSION_MS;
    const payload = openEnded ? { openEnded: true } : { durationMs: remaining };

    let response = await send('timer:start', payload);
    let forced = false;

    if (!response.ok && response.error && response.error.code === 'SESSION_ACTIVE') {
      const confirmed = await askConfirm(
        'Start a new session?',
        'A session is already in progress. Save the current one and start a new session?',
        'Save & start'
      );
      if (!confirmed) return;
      forced = true;
      response = await send('timer:start', { ...payload, force: true });
    }

    if (!response.ok) {
      toast((response.error && response.error.message) || 'Could not start the session.');
      return;
    }

    applyTimerState(response.data);
    if (forced) await refreshDashboard({ pinRight: false });
    if (!response.data.video) toast('Started without a video.');
  } finally {
    startBusy = false;
    els.startBtn.disabled = false;
    if (els.startBtn.textContent === 'Starting…') els.startBtn.textContent = originalLabel;
    renderTimer();
  }
}

async function onPause() {
  const response = await send('timer:pause');
  if (response.ok) applyTimerState(response.data);
  else toast((response.error && response.error.message) || 'Could not pause the timer.');
}

async function onResume() {
  const response = await send('timer:resume');
  if (response.ok) applyTimerState(response.data);
  else toast((response.error && response.error.message) || 'Could not resume the timer.');
}

async function onStop() {
  const response = await send('timer:stop');
  if (!response.ok) {
    toast((response.error && response.error.message) || 'Could not stop the timer.');
    return;
  }

  const { state, durationMs, saved } = response.data;
  applyTimerState(state);

  if (saved) toast(`Session saved · ${ShadowingUtil.formatDuration(durationMs)}`);
  else toast('Session ended — under 1 minute, not saved.');

  await refreshDashboard({ pinRight: false });
}

/* -------------------------------------------------------------------------- */
/* Stats and heatmap                                                          */
/* -------------------------------------------------------------------------- */

function computeStreak(dateKeys) {
  if (!dateKeys.size) return 0;
  let cursor = ShadowingUtil.startOfDay(new Date());
  if (!dateKeys.has(ShadowingUtil.localDateKey(cursor))) {
    cursor = ShadowingUtil.addDays(cursor, -1);
  }
  let streak = 0;
  while (dateKeys.has(ShadowingUtil.localDateKey(cursor))) {
    streak++;
    cursor = ShadowingUtil.addDays(cursor, -1);
  }
  return streak;
}

function renderStats() {
  const totalMs = allSessions.reduce((sum, session) => sum + (session.durationMs || 0), 0);
  const dateKeys = new Set(
    allSessions.map((session) =>
      session.dateKey || ShadowingUtil.localDateKey(session.startedAt)
    )
  );

  els.statTotal.textContent = ShadowingUtil.formatDuration(totalMs);
  els.statStreak.textContent = String(computeStreak(dateKeys));
  els.statSessions.textContent = String(allSessions.length);
}

function heatmapBounds() {
  const today = ShadowingUtil.startOfDay(new Date());
  const weeks = heatmapRange === 12 ? 53 : 27;
  const dayOfWeek = (today.getDay() + 6) % 7; // 0 = Monday
  const mondayThisWeek = ShadowingUtil.addDays(today, -dayOfWeek);
  const start = ShadowingUtil.addDays(mondayThisWeek, -(weeks - 1) * 7);
  const end = ShadowingUtil.addDays(mondayThisWeek, 6);
  return { start, end, weeks };
}

async function refreshHeatmapData({ pinRight = false } = {}) {
  const token = ++heatmapToken;
  const { start, end } = heatmapBounds();

  try {
    const sessions = await ShadowingDB.getSessionsByDateRange(
      ShadowingUtil.localDateKey(start),
      ShadowingUtil.localDateKey(end)
    );
    if (token !== heatmapToken) return;

    const data = new Map();
    for (const session of sessions) {
      const key = session.dateKey || ShadowingUtil.localDateKey(session.startedAt);
      const entry = data.get(key) || { ms: 0, count: 0 };
      entry.ms += session.durationMs || 0;
      entry.count++;
      data.set(key, entry);
    }
    heatmapData = data;
    renderHeatmap({ pinRight });
  } catch (error) {
    console.error(error);
    heatmapData = new Map();
    renderHeatmap({ pinRight });
  }
}

function levelFor(ms) {
  const minutes = (Number(ms) || 0) / 60000;
  if (minutes <= 0) return 0;
  if (minutes < 10) return 1;
  if (minutes < 20) return 2;
  if (minutes < 40) return 3;
  if (minutes < 60) return 4;
  return 5;
}

function renderHeatmap({ pinRight = false } = {}) {
  const { start, weeks } = heatmapBounds();
  const gap = 2;
  const weekdayWidth = 26;
  const rawWidth = Math.max(160, els.heatmapScroll.clientWidth || 360);

  const withLabels = Math.floor((rawWidth - weekdayWidth - gap * (weeks - 1)) / weeks);
  const showWeekdays = withLabels >= 9;
  const usable = showWeekdays ? rawWidth - weekdayWidth : rawWidth;
  const cell = ShadowingUtil.clamp(
    Math.floor((usable - gap * (weeks - 1)) / weeks),
    6,
    12
  );

  els.heatmap.classList.toggle('no-weekdays', !showWeekdays);
  els.heatmap.style.setProperty('--hm-cell', `${cell}px`);
  els.heatmap.style.setProperty('--hm-gap', `${gap}px`);

  const monthFragment = document.createDocumentFragment();
  const gridFragment = document.createDocumentFragment();
  const todayKey = ShadowingUtil.localDateKey();
  let lastMonth = -1;

  for (let week = 0; week < weeks; week++) {
    const weekStart = ShadowingUtil.addDays(start, week * 7);

    const month = document.createElement('div');
    month.className = 'hm-month';
    const monthIndex = weekStart.getMonth();
    if (monthIndex !== lastMonth) {
      month.textContent = ShadowingUtil.MONTHS_SHORT[monthIndex];
      lastMonth = monthIndex;
    }
    monthFragment.appendChild(month);

    for (let day = 0; day < 7; day++) {
      const date = ShadowingUtil.addDays(weekStart, day);
      const key = ShadowingUtil.localDateKey(date);
      const cellEl = document.createElement('div');
      cellEl.className = 'hm-cell';

      if (key > todayKey) {
        cellEl.classList.add('is-future');
        cellEl.setAttribute('aria-hidden', 'true');
      } else {
        const entry = heatmapData.get(key);
        const ms = entry ? entry.ms : 0;
        const count = entry ? entry.count : 0;
        cellEl.classList.add(`l${levelFor(ms)}`);
        cellEl.dataset.date = key;
        cellEl.dataset.ms = String(ms);
        cellEl.dataset.count = String(count);
        cellEl.tabIndex = ms > 0 ? 0 : -1;
        cellEl.setAttribute('role', 'gridcell');
        cellEl.setAttribute(
          'aria-label',
          `${ShadowingUtil.formatDateLong(key)} — ${ms > 0 ? ShadowingUtil.formatDuration(ms) : 'No practice'}`
        );
      }

      gridFragment.appendChild(cellEl);
    }
  }

  els.heatmapMonths.replaceChildren(monthFragment);
  els.heatmapGrid.replaceChildren(gridFragment);

  const totalMs = Array.from(heatmapData.values()).reduce((sum, entry) => sum + entry.ms, 0);
  const rangeLabel = heatmapRange === 12 ? 'Last 12 months' : 'Last 6 months';
  els.heatmapSummary.textContent = `${rangeLabel} · ${ShadowingUtil.formatDuration(totalMs)} practiced`;

  if (pinRight) {
    requestAnimationFrame(() => {
      els.heatmapScroll.scrollLeft = els.heatmapScroll.scrollWidth;
    });
  }
}

function formatTooltipDate(key) {
  return ShadowingUtil.formatDateLong(key);
}

function showTooltip(cell) {
  const dateKey = cell.dataset.date;
  const ms = Number(cell.dataset.ms) || 0;
  const count = Number(cell.dataset.count) || 0;

  let detail = 'No practice';
  if (ms > 0) {
    detail = ShadowingUtil.formatDuration(ms);
    if (count > 1) detail += ` · ${count} sessions`;
  }

  els.tooltip.textContent = `${formatTooltipDate(dateKey)} — ${detail}`;
  els.tooltip.hidden = false;

  const rect = cell.getBoundingClientRect();
  const tooltipRect = els.tooltip.getBoundingClientRect();
  const half = tooltipRect.width / 2;
  const left = ShadowingUtil.clamp(
    rect.left + rect.width / 2,
    8 + half,
    Math.max(8 + half, window.innerWidth - 8 - half)
  );

  let top = rect.top - 6;
  let transform = 'translate(-50%, -100%)';
  if (top - tooltipRect.height < 8) {
    top = rect.bottom + 6;
    transform = 'translate(-50%, 0)';
  }

  els.tooltip.style.left = `${left}px`;
  els.tooltip.style.top = `${top}px`;
  els.tooltip.style.transform = transform;
}

function hideTooltip() {
  els.tooltip.hidden = true;
}

/* -------------------------------------------------------------------------- */
/* History                                                                    */
/* -------------------------------------------------------------------------- */

function trackHistoryUrl(url) {
  if (url) historyUrls.push(url);
  return url;
}

function revokeHistoryUrls() {
  for (const url of historyUrls) URL.revokeObjectURL(url);
  historyUrls = [];
}

function formatHistoryDate(key) {
  const date = ShadowingUtil.dateKeyToDate(key);
  const today = ShadowingUtil.localDateKey();
  const yesterday = ShadowingUtil.localDateKey(ShadowingUtil.addDays(new Date(), -1));
  const sameYear = date.getFullYear() === new Date().getFullYear();
  const label = date.toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
    ...(sameYear ? {} : { year: 'numeric' })
  });
  if (key === today) return `Today · ${label}`;
  if (key === yesterday) return `Yesterday · ${label}`;
  return label;
}

function sessionVideoUrl(session) {
  return session.videoUrl
    || (session.videoId ? `https://www.youtube.com/watch?v=${session.videoId}` : null);
}

function openVideo(url) {
  if (!url) return;
  try {
    chrome.tabs.create({ url }).catch(() => {
      window.open(url, '_blank', 'noopener');
    });
  } catch (error) {
    window.open(url, '_blank', 'noopener');
  }
}

function buildAvatar(channel, name) {
  const wrap = document.createElement('span');
  wrap.className = 'avatar';

  let src = null;
  if (channel && channel.avatarBlob) {
    src = trackHistoryUrl(URL.createObjectURL(channel.avatarBlob));
  } else if (channel && channel.avatarUrl) {
    src = channel.avatarUrl;
  }

  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      img.remove();
      const fallback = makeAvatarFallback(name);
      wrap.appendChild(fallback);
    });
    wrap.appendChild(img);
  } else {
    wrap.appendChild(makeAvatarFallback(name));
  }

  return wrap;
}

function makeAvatarFallback(name) {
  const fallback = document.createElement('span');
  fallback.className = 'avatar-fallback';
  fallback.textContent = initialOf(name);
  fallback.style.background = colorFor(name);
  return fallback;
}

function buildThumb(session, url) {
  const video = session.videoId ? videosById.get(session.videoId) : null;
  const wrap = document.createElement(url ? 'a' : 'div');
  wrap.className = 'session-thumb';

  if (url) {
    wrap.href = url;
    wrap.title = 'Open video';
    wrap.setAttribute('aria-label', `Open video: ${session.videoTitle || 'Untitled video'}`);
    wrap.addEventListener('click', (event) => {
      event.preventDefault();
      openVideo(url);
    });
  }

  let src = null;
  if (video && video.thumbnailBlob) {
    src = trackHistoryUrl(URL.createObjectURL(video.thumbnailBlob));
  } else if (video && video.thumbnailUrl) {
    src = video.thumbnailUrl;
  } else if (session.videoId) {
    src = `https://i.ytimg.com/vi/${session.videoId}/hqdefault.jpg`;
  }

  const fallback = document.createElement('div');
  fallback.className = 'thumb-fallback';
  fallback.textContent = '▶';
  wrap.appendChild(fallback);

  if (src) {
    const img = document.createElement('img');
    img.src = src;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => img.remove());
    wrap.appendChild(img);
  }

  return wrap;
}

function buildSessionRow(session) {
  const row = document.createElement('article');
  row.className = 'session';

  const url = sessionVideoUrl(session);
  const video = session.videoId ? videosById.get(session.videoId) : null;
  const hasVideo = !!(session.videoId || video);
  const title = session.videoTitle
    || (video && video.title)
    || (hasVideo ? 'Untitled video' : 'Session without a video');
  const channelId = session.channelId || (video && video.channelId) || null;
  const channel = channelId ? channelsById.get(channelId) : null;
  const channelName = ShadowingUtil.cleanChannelName(
    (channel && channel.name) || session.channelName || ''
  ) || 'Unknown channel';
  const hasChannel = !!(session.channelId || session.channelName || channelId);
  const shownTitle = displayVideoTitle(title, channelName) || title;

  // Thumbnail (clickable when the video URL is known)
  row.appendChild(buildThumb(session, url));

  // Title + metadata
  const body = document.createElement('div');
  body.className = 'session-body';

  if (url) {
    const titleLink = document.createElement('a');
    titleLink.className = 'session-title';
    titleLink.href = url;
    titleLink.textContent = shownTitle;
    titleLink.title = title;
    titleLink.addEventListener('click', (event) => {
      event.preventDefault();
      openVideo(url);
    });
    body.appendChild(titleLink);
  } else {
    const titleText = document.createElement('div');
    titleText.className = 'session-title';
    titleText.textContent = shownTitle;
    body.appendChild(titleText);
  }

  const meta = document.createElement('div');
  meta.className = 'session-meta';

  if (hasChannel) {
    const channelChip = document.createElement('span');
    channelChip.className = 'session-channel';
    channelChip.appendChild(buildAvatar(channel, channelName));
    const channelText = document.createElement('span');
    channelText.textContent = channelName;
    channelChip.appendChild(channelText);
    meta.appendChild(channelChip);
  }

  if (session.startedAt) {
    if (hasChannel) {
      const dot = document.createElement('span');
      dot.className = 'dot';
      dot.textContent = '·';
      meta.appendChild(dot);
    }

    const time = document.createElement('span');
    time.textContent = ShadowingUtil.formatTime(session.startedAt);
    meta.appendChild(time);
  }

  body.appendChild(meta);
  row.appendChild(body);

  // Duration + delete
  const side = document.createElement('div');
  side.className = 'session-side';

  const pill = document.createElement('span');
  pill.className = 'duration-pill';
  pill.textContent = ShadowingUtil.formatDuration(session.durationMs);
  side.appendChild(pill);

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'icon-btn danger';
  remove.textContent = '✕';
  remove.title = 'Delete session';
  remove.setAttribute('aria-label', `Delete session: ${title}`);
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    deleteSession(session);
  });
  side.appendChild(remove);

  row.appendChild(side);
  return row;
}

async function deleteSession(session) {
  const confirmed = await askConfirm(
    'Delete this session?',
    `${session.videoTitle || 'This session'} · ${ShadowingUtil.formatDuration(session.durationMs)} will be removed from your history.`,
    'Delete'
  );
  if (!confirmed) return;

  try {
    await ShadowingDB.deleteSession(session.id);
    toast('Session deleted');
    await refreshDashboard({ pinRight: false });
  } catch (error) {
    console.error(error);
    toast('Could not delete the session.');
  }
}

function emptyHistoryState() {
  const wrap = document.createElement('div');
  wrap.className = 'empty-state';

  const strong = document.createElement('strong');
  strong.textContent = 'No sessions yet';
  wrap.appendChild(strong);

  const text = document.createElement('span');
  text.textContent = 'Open a YouTube video, start the timer and your practice will show up here.';
  wrap.appendChild(text);

  return wrap;
}

function renderHistory() {
  revokeHistoryUrls();
  els.historyList.replaceChildren();

  const total = allSessions.length;
  els.historyCount.textContent = total
    ? `${total} session${total === 1 ? '' : 's'}`
    : '';

  els.loadMoreBtn.classList.toggle('hidden', total <= historyLimit);

  if (!total) {
    els.historyList.appendChild(emptyHistoryState());
    return;
  }

  const fragment = document.createDocumentFragment();
  let currentDate = null;

  for (const session of allSessions.slice(0, historyLimit)) {
    const dateKey = session.dateKey || ShadowingUtil.localDateKey(session.startedAt);
    if (dateKey !== currentDate) {
      currentDate = dateKey;
      const header = document.createElement('div');
      header.className = 'history-date';
      header.textContent = formatHistoryDate(dateKey);
      fragment.appendChild(header);
    }
    fragment.appendChild(buildSessionRow(session));
  }

  els.historyList.appendChild(fragment);
}

async function refreshDashboard({ pinRight = false } = {}) {
  const token = ++dashboardToken;

  try {
    const [sessions, videos, channels] = await Promise.all([
      ShadowingDB.getAllSessions(),
      ShadowingDB.getAllVideos(),
      ShadowingDB.getAllChannels()
    ]);

    if (token !== dashboardToken) return;

    allSessions = sessions;
    videosById = new Map(videos.map((video) => [video.videoId, video]));
    channelsById = new Map(channels.map((channel) => [channel.channelId, channel]));

    todayKey = ShadowingUtil.localDateKey();
    todayPracticedMs = allSessions.reduce((sum, session) => {
      const key = session.dateKey || ShadowingUtil.localDateKey(session.startedAt);
      return key === todayKey ? sum + (session.durationMs || 0) : sum;
    }, 0);

    renderStats();
    await refreshHeatmapData({ pinRight });
    renderHistory();
    renderTimer();
  } catch (error) {
    console.error(error);
    toast('Could not load your practice data.');
  }
}

/* -------------------------------------------------------------------------- */
/* Export / import                                                            */
/* -------------------------------------------------------------------------- */

async function exportData() {
  try {
    const payload = await ShadowingDB.exportAll();
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `shadowing-backup-${ShadowingUtil.localDateKey()}.json`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
    toast('Backup downloaded');
  } catch (error) {
    console.error(error);
    toast('Could not create the backup.');
  }
}

async function importData(file) {
  const confirmed = await askConfirm(
    'Import data?',
    'Channels, videos and sessions with the same IDs will be overwritten. Other data is kept.',
    'Import'
  );
  if (!confirmed) return;

  try {
    const text = await file.text();
    const result = await ShadowingDB.importAll(text);
    historyLimit = 30;
    toast(`Imported ${result.sessions} session${result.sessions === 1 ? '' : 's'}`);
    await refreshDashboard({ pinRight: true });
  } catch (error) {
    console.error(error);
    toast('Import failed — that file is not a valid backup.');
  }
}

/* -------------------------------------------------------------------------- */
/* Preferences                                                                */
/* -------------------------------------------------------------------------- */

function updateRangeButtons() {
  for (const button of els.rangeButtons) {
    const active = Number(button.dataset.range) === heatmapRange;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  }
}

async function loadPrefs() {
  try {
    const stored = (await chrome.storage.local.get('prefs')).prefs;
    if (stored) {
      const savedGoal = Number(stored.goalMinutes) || Number(stored.selectedMinutes);
      if (savedGoal === 60) goalMinutes = 60;
      if (Number(stored.heatmapRange) === 12) heatmapRange = 12;
    }
  } catch (error) {
    // Use defaults.
  }
  updateRangeButtons();
}

function savePrefs() {
  chrome.storage.local.set({
    prefs: { goalMinutes, heatmapRange }
  }).catch(() => {});
}

/* -------------------------------------------------------------------------- */
/* Events                                                                     */
/* -------------------------------------------------------------------------- */

async function refreshDayBoundary() {
  if (ShadowingUtil.localDateKey() === todayKey) return;
  await loadTodayPracticedMs();
  renderTimer();
  await refreshDashboard({ pinRight: false });
}

const onWindowFocus = debounce(() => {
  refreshDayBoundary().catch(() => {});
  if (timer.status === 'idle') refreshPreview();
}, 250);

function bindEvents() {
  els.startBtn.addEventListener('click', onStart);
  els.pauseBtn.addEventListener('click', onPause);
  els.resumeBtn.addEventListener('click', onResume);
  els.stopBtn.addEventListener('click', onStop);
  els.refreshPreviewBtn.addEventListener('click', refreshPreview);

  for (const chip of els.durationChips) {
    chip.addEventListener('click', () => {
      if (timer.status === 'running' || timer.status === 'paused') return;
      goalMinutes = Number(chip.dataset.minutes) === 60 ? 60 : 30;
      savePrefs();
      renderTimer();
    });
  }

  for (const button of els.rangeButtons) {
    button.addEventListener('click', async () => {
      heatmapRange = Number(button.dataset.range) === 12 ? 12 : 6;
      updateRangeButtons();
      savePrefs();
      await refreshHeatmapData({ pinRight: true });
    });
  }

  els.loadMoreBtn.addEventListener('click', () => {
    historyLimit += 30;
    renderHistory();
  });

  els.exportBtn.addEventListener('click', exportData);
  els.importBtn.addEventListener('click', () => els.importFile.click());
  els.importFile.addEventListener('change', async () => {
    const file = els.importFile.files && els.importFile.files[0];
    els.importFile.value = '';
    if (file) await importData(file);
  });

  els.heatmapGrid.addEventListener('pointerover', (event) => {
    const cell = event.target.closest && event.target.closest('.hm-cell');
    if (cell && cell.dataset.date) showTooltip(cell);
  });
  els.heatmapGrid.addEventListener('pointerleave', hideTooltip);
  els.heatmapGrid.addEventListener('focusin', (event) => {
    const cell = event.target.closest && event.target.closest('.hm-cell');
    if (cell && cell.dataset.date) showTooltip(cell);
  });
  els.heatmapGrid.addEventListener('focusout', hideTooltip);
  els.heatmapScroll.addEventListener('scroll', hideTooltip, { passive: true });
  window.addEventListener('scroll', hideTooltip, { passive: true });
  window.addEventListener('resize', hideTooltip, { passive: true });

  els.videoThumb.addEventListener('error', () => {
    els.videoThumb.hidden = true;
    els.videoThumbFallback.hidden = false;
  });
  els.videoAvatar.addEventListener('error', () => {
    els.videoAvatar.hidden = true;
    els.videoAvatarFallback.hidden = false;
  });

  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) onWindowFocus();
  });

  // Keep the daily goal in sync if the panel stays open across midnight.
  setInterval(() => {
    refreshDayBoundary().catch(() => {});
  }, 60 * 1000);
}

/* -------------------------------------------------------------------------- */
/* Boot                                                                       */
/* -------------------------------------------------------------------------- */

async function init() {
  els.ringProgress.style.strokeDasharray = String(RING_CIRCUMFERENCE);

  await loadPrefs();
  await loadTodayPracticedMs();
  bindEvents();

  const stored = await readTimer();
  applyTimerState(stored);

  // A completed session that was already acknowledged belongs to a previous
  // panel visit; start fresh instead of showing a stale banner.
  if (stored.status === 'completed' && stored.acknowledged) {
    const response = await send('timer:reset');
    if (response.ok) applyTimerState(response.data);
  }

  initializing = false;

  // If a session finished while the panel was closed, acknowledge it now: the
  // banner stays visible, but the toolbar icon returns to its idle state.
  if (timer.status === 'completed' && !timer.acknowledged) {
    acknowledgeCompletion();
  }

  if (timer.status === 'running' && remainingMs(timer) <= 0) {
    send('timer:reconcile');
  }

  chrome.storage.onChanged.addListener(onStorageChanged);

  const onResize = debounce(() => renderHeatmap(), 120);
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(onResize);
    observer.observe(els.heatmapScroll);
  }

  await Promise.allSettled([
    refreshPreview(),
    refreshDashboard({ pinRight: true })
  ]);
}

init().catch((error) => {
  console.error(error);
  toast('Something went wrong while loading the panel.');
});
