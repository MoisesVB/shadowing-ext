/*
 * Shadowing Timer — side panel controller and view.
 *
 * The service worker owns the timer; this page reads the persisted state,
 * renders it, and sends actions. Session history, heatmap data and voice takes
 * are read directly from IndexedDB. Microphone recording runs in this page.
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

const MIN_RECORDING_MS = 400;
const MAX_RECORDING_MS = 30 * 1000;
const AUDIO_MIME_CANDIDATES = [
  'audio/webm;codecs=opus',
  'audio/webm',
  'audio/mp4',
  'audio/ogg;codecs=opus'
];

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
  recordRow: document.getElementById('recordRow'),
  recordBtn: document.getElementById('recordBtn'),
  recordBtnLabel: document.getElementById('recordBtnLabel'),
  recordTime: document.getElementById('recordTime'),
  recordNote: document.getElementById('recordNote'),
  lastTakeCard: document.getElementById('lastTakeCard'),
  lastTakeLabel: document.getElementById('lastTakeLabel'),
  lastTakeDetail: document.getElementById('lastTakeDetail'),
  lastTakePlayBtn: document.getElementById('lastTakePlayBtn'),
  lastTakeAudio: document.getElementById('lastTakeAudio'),
  deleteTakeBtn: document.getElementById('deleteTakeBtn'),
  statTotal: document.getElementById('statTotal'),
  statStreak: document.getElementById('statStreak'),
  statSessions: document.getElementById('statSessions'),
  heatmapScroll: document.getElementById('heatmapScroll'),
  heatmap: document.getElementById('heatmap'),
  heatmapMonths: document.getElementById('heatmapMonths'),
  heatmapGrid: document.getElementById('heatmapGrid'),
  heatmapSummary: document.getElementById('heatmapSummary'),
  rangeButtons: Array.from(document.querySelectorAll('[data-range]')),
  historyAudio: document.getElementById('historyAudio'),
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

/* Voice recording state. */
let recordState = 'idle'; // idle | starting | recording | saving
let recorder = null;
let recorderStream = null;
let recorderChunks = [];
let recorderStartedAt = 0;
let recorderEndedAt = 0;
let recorderMimeType = '';
let recorderContext = null;
let recorderTickTimer = null;
let recorderStopPromise = null;
let recorderStopResolve = null;
let recorderStopHandling = false;
let recordStartToken = 0;
let lastTake = null;
let lastTakeUrl = null;
let lastTakeLoadedFor = null;

/** Recordings history. */
let allRecordings = [];
let recordingsBySession = new Map(); // session startedAt ISO -> recording[]
let expandedSessions = new Set();
let takePlayerId = null;
let takePlayerUrl = null;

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

  const sessionEnded = (previousStatus === 'running' || previousStatus === 'paused')
    && (timer.status === 'idle' || timer.status === 'completed');

  // A fresh session replaces the previous take shown in the timer card.
  if (previousStatus === 'idle' && timer.status === 'running') {
    clearLastTake();
  }

  // Never leave the microphone on after the session has ended.
  if (sessionEnded) {
    cancelPendingRecordStart();
    if (recordState === 'recording') stopRecording({ reason: 'timer' });
  }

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
  renderRecordUi();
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
/* Voice recording                                                            */
/* -------------------------------------------------------------------------- */

function micErrorMessage(error) {
  const name = error && error.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone access is blocked. Allow it for this extension in Chrome settings.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The microphone is already in use by another application.';
  }
  return (error && error.message) || 'Could not access the microphone.';
}

function isMicPermissionError(error) {
  if (!error) return false;
  if (error.name === 'NotAllowedError' || error.name === 'SecurityError') return true;
  const message = String(error.message || '');
  return /permission|dismissed|denied/i.test(message);
}

async function micPermissionState() {
  try {
    const result = await navigator.permissions.query({ name: 'microphone' });
    return result.state;
  } catch (error) {
    return 'unknown';
  }
}

async function openMicPermissionPage() {
  const url = chrome.runtime.getURL('mic-permission.html');
  try {
    if (chrome.tabs && typeof chrome.tabs.create === 'function') {
      await chrome.tabs.create({ url, active: true });
      return;
    }
  } catch (error) {
    // Fall through to a normal window.
  }
  try {
    window.open(url, '_blank', 'noopener');
  } catch (error) {
    // The toast already tells the user what to do.
  }
}

async function acquireMicStream() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    const error = new Error('Recording is not supported in this browser.');
    error.code = 'MIC_UNSUPPORTED';
    throw error;
  }

  const state = await micPermissionState();
  if (state === 'denied') {
    const error = new Error('Microphone access is blocked. Open chrome://settings/content/microphone and allow Shadowing Timer.');
    error.code = 'MIC_BLOCKED';
    throw error;
  }

  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });
  } catch (error) {
    // Chrome often suppresses the permission prompt in a side panel. Send the
    // user to the dedicated permission page once, then they can press Record
    // again and the panel will have access.
    if (state !== 'granted' && isMicPermissionError(error)) {
      await openMicPermissionPage();
      const permissionError = new Error('Microphone permission needed.');
      permissionError.code = 'MIC_PERMISSION';
      throw permissionError;
    }
    throw error;
  }
}

function pickAudioMimeType() {
  if (typeof MediaRecorder === 'undefined'
      || typeof MediaRecorder.isTypeSupported !== 'function') {
    return '';
  }
  for (const type of AUDIO_MIME_CANDIDATES) {
    if (MediaRecorder.isTypeSupported(type)) return type;
  }
  return '';
}

function recordingContext() {
  const video = timer.video || null;
  return {
    videoId: video ? video.videoId : null,
    videoTitle: video ? video.title : null,
    videoUrl: video ? video.url : null,
    channelId: video ? video.channelId : null,
    channelName: video ? video.channelName : null,
    sessionStartedAt: Number.isFinite(timer.sessionStartedAt)
      ? new Date(timer.sessionStartedAt).toISOString()
      : null
  };
}

function cancelPendingRecordStart() {
  recordStartToken++;
  if (recordState === 'starting') {
    recordState = 'idle';
    renderRecordUi();
  }
}

function startRecordTicker() {
  stopRecordTicker();
  const update = () => {
    if (recordState !== 'recording') return;
    const elapsed = Date.now() - recorderStartedAt;
    els.recordTime.textContent = ShadowingUtil.formatClock(
      Math.min(elapsed, MAX_RECORDING_MS)
    );
    if (elapsed >= MAX_RECORDING_MS) {
      toast('Recording stopped automatically at 30 seconds.');
      stopRecording({ reason: 'limit' });
    }
  };
  update();
  recorderTickTimer = setInterval(update, 250);
}

function stopRecordTicker() {
  if (recorderTickTimer) {
    clearInterval(recorderTickTimer);
    recorderTickTimer = null;
  }
}

function cleanupRecorder() {
  stopRecordTicker();
  if (recorderStream) {
    for (const track of recorderStream.getTracks()) {
      try {
        track.stop();
      } catch (error) {
        // Ignore.
      }
    }
  }
  recorderStream = null;
  recorder = null;
  recorderChunks = [];
  recorderContext = null;
  recorderStartedAt = 0;
  recorderEndedAt = 0;
  recorderMimeType = '';
}

async function startRecording() {
  if (recordState !== 'idle') return;
  if (timer.status !== 'running' && timer.status !== 'paused') {
    toast('Start a session first.');
    return;
  }
  if (typeof MediaRecorder === 'undefined') {
    toast('Recording is not supported in this browser.');
    return;
  }

  const token = ++recordStartToken;
  recordState = 'starting';
  renderRecordUi();

  let stream = null;
  try {
    stream = await acquireMicStream();
  } catch (error) {
    if (token !== recordStartToken) return;
    recordState = 'idle';
    renderRecordUi();
    if (error.code === 'MIC_PERMISSION') {
      toast('Allow microphone access in the new tab, then press Record again.');
    } else {
      toast(micErrorMessage(error));
    }
    return;
  }

  if (token !== recordStartToken) {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch (error) {
        // Ignore.
      }
    }
    return;
  }

  if (timer.status !== 'running' && timer.status !== 'paused') {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch (error) {
        // Ignore.
      }
    }
    recordState = 'idle';
    renderRecordUi();
    toast('The session ended before recording started.');
    return;
  }

  const mimeType = pickAudioMimeType();
  let mediaRecorder = null;
  try {
    mediaRecorder = mimeType
      ? new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 32000 })
      : new MediaRecorder(stream, { audioBitsPerSecond: 32000 });
  } catch (error) {
    console.error('Could not create the recorder.', error);
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch (stopError) {
        // Ignore.
      }
    }
    recordState = 'idle';
    renderRecordUi();
    toast('Could not start the recorder.');
    return;
  }

  recorder = mediaRecorder;
  recorderStream = stream;
  recorderChunks = [];
  recorderStartedAt = Date.now();
  recorderEndedAt = 0;
  recorderMimeType = mediaRecorder.mimeType || mimeType || 'audio/webm';
  recorderContext = recordingContext();
  recorderStopPromise = null;
  recorderStopResolve = null;
  recorderStopHandling = false;

  mediaRecorder.addEventListener('dataavailable', (event) => {
    if (recorder !== mediaRecorder) return;
    if (event.data && event.data.size > 0) recorderChunks.push(event.data);
    // Backup for throttled UI timers: the media pipeline still emits a chunk
    // every second, so enforce the take cap here too.
    if (recordState === 'recording' && Date.now() - recorderStartedAt >= MAX_RECORDING_MS) {
      stopRecording({ reason: 'limit' });
    }
  });
  mediaRecorder.addEventListener('error', (event) => {
    if (recorder !== mediaRecorder) return;
    console.error('Recording error.', event.error || event);
    toast('The recording stopped because of a microphone error.');
    if (recordState === 'recording') stopRecording({ reason: 'error' });
  });
  mediaRecorder.addEventListener('stop', () => {
    if (recorder !== mediaRecorder) return;
    handleRecorderStop();
  });

  // Do not capture the take players through the microphone.
  if (!els.lastTakeAudio.paused) els.lastTakeAudio.pause();
  if (!els.historyAudio.paused) els.historyAudio.pause();

  try {
    mediaRecorder.start(1000);
  } catch (error) {
    console.error('Could not start the recorder.', error);
    cleanupRecorder();
    recordState = 'idle';
    renderRecordUi();
    toast('Could not start the recorder.');
    return;
  }

  recordState = 'recording';
  startRecordTicker();
  renderRecordUi();
}

function stopRecording() {
  if (recordState === 'saving' && recorderStopPromise) return recorderStopPromise;
  if (recordState !== 'recording' || !recorder) return Promise.resolve(null);

  recordState = 'saving';
  recorderEndedAt = Date.now();
  stopRecordTicker();
  renderRecordUi();

  if (!recorderStopPromise) {
    recorderStopPromise = new Promise((resolve) => {
      recorderStopResolve = resolve;
    });
  }

  if (recorder.state === 'inactive') {
    handleRecorderStop();
  } else {
    try {
      recorder.stop();
    } catch (error) {
      console.error('Could not stop the recorder.', error);
      handleRecorderStop();
    }
  }

  return recorderStopPromise;
}

async function handleRecorderStop() {
  if (recorderStopHandling) return;
  if (!recorder && recordState !== 'saving' && recordState !== 'recording') return;
  recorderStopHandling = true;

  const resolveStop = recorderStopResolve;
  recorderStopResolve = null;
  recorderStopPromise = null;

  const chunks = recorderChunks.slice();
  const mimeType = recorderMimeType || 'audio/webm';
  const startedAt = recorderStartedAt || Date.now();
  const endedAt = recorderEndedAt || Date.now();
  const context = recorderContext || {};

  cleanupRecorder();

  const durationMs = Math.max(0, endedAt - startedAt);
  const blob = new Blob(chunks, { type: mimeType });
  let saved = null;

  try {
    if (blob.size === 0) {
      toast('The recording was empty, so it was not saved.');
    } else if (durationMs < MIN_RECORDING_MS) {
      toast('The recording was too short, so it was not saved.');
    } else {
      const recording = {
        videoId: context.videoId || null,
        videoTitle: context.videoTitle || null,
        videoUrl: context.videoUrl || null,
        channelId: context.channelId || null,
        channelName: context.channelName || null,
        sessionStartedAt: context.sessionStartedAt || null,
        startedAt: new Date(startedAt).toISOString(),
        endedAt: new Date(endedAt).toISOString(),
        durationMs,
        dateKey: ShadowingUtil.localDateKey(new Date(startedAt)),
        mimeType,
        sizeBytes: blob.size,
        audioBlob: blob
      };
      try {
        recording.id = await ShadowingDB.addRecording(recording);
        saved = recording;
      } catch (error) {
        console.error('Could not save the recording.', error);
        toast('Could not save the recording.');
      }
    }
  } catch (error) {
    console.error('Could not finish the recording.', error);
    toast('Could not save the recording.');
  } finally {
    recorderStopHandling = false;
    recordState = 'idle';
    renderRecordUi();
  }

  if (resolveStop) resolveStop(saved);

  if (saved) {
    try {
      setLastTake(saved);
      toast(`Take saved · ${formatRecordingClock(durationMs)}`);
    } catch (error) {
      console.error('Could not show the last take.', error);
    }

    try {
      await refreshDashboard({ pinRight: false });
    } catch (error) {
      console.error(error);
    }
  }
}

function renderRecordUi() {
  if (!els.recordBtn) return;

  const sessionActive = timer.status === 'running' || timer.status === 'paused';
  const isRecording = recordState === 'recording';
  const isBusy = recordState === 'starting' || recordState === 'saving';

  els.recordRow.classList.toggle('hidden', !sessionActive);
  els.recordBtn.disabled = isBusy || !sessionActive;
  els.recordBtn.classList.toggle('recording', isRecording);
  els.recordBtn.setAttribute('aria-pressed', isRecording ? 'true' : 'false');
  els.recordBtn.setAttribute('aria-label', isRecording ? 'Stop recording' : 'Record your voice');
  els.recordRow.classList.toggle('is-recording', isRecording);

  if (isRecording) {
    els.recordBtnLabel.textContent = 'Stop';
  } else if (recordState === 'starting') {
    els.recordBtnLabel.textContent = 'Starting…';
  } else if (recordState === 'saving') {
    els.recordBtnLabel.textContent = 'Saving…';
  } else {
    els.recordBtnLabel.textContent = 'Record';
  }

  els.recordTime.hidden = !isRecording;
  if (isRecording) {
    els.recordTime.textContent = ShadowingUtil.formatClock(
      Math.min(Date.now() - recorderStartedAt, MAX_RECORDING_MS)
    );
  }

  if (isRecording) {
    els.recordNote.textContent = 'Recording — auto-stops at 30s · keep panel open';
  } else if (recordState === 'starting') {
    els.recordNote.textContent = 'Requesting microphone…';
  } else if (recordState === 'saving') {
    els.recordNote.textContent = 'Saving recording…';
  } else {
    els.recordNote.textContent = 'Record your voice while the timer runs';
  }

  els.lastTakeCard.classList.toggle('hidden', !lastTake);
}

function updateLastTakePlayButton() {
  if (!els.lastTakePlayBtn) return;
  const playing = !!lastTake && !els.lastTakeAudio.paused;
  els.lastTakePlayBtn.textContent = playing ? '❚❚' : '▶';
  els.lastTakePlayBtn.classList.toggle('playing', playing);
  els.lastTakePlayBtn.setAttribute('aria-pressed', playing ? 'true' : 'false');
  const label = playing ? 'Pause last take' : 'Play last take';
  els.lastTakePlayBtn.title = label;
  els.lastTakePlayBtn.setAttribute('aria-label', label);
}

function lastTakeDetailText(recording) {
  if (!recording) return '';
  const tookAt = recording.startedAt ? ShadowingUtil.formatTime(recording.startedAt) : '';
  const duration = formatRecordingClock(recording.durationMs);
  return tookAt ? `${duration} · ${tookAt}` : duration;
}

function setLastTake(recording) {
  if (lastTakeUrl) {
    els.lastTakeAudio.pause();
    els.lastTakeAudio.removeAttribute('src');
    URL.revokeObjectURL(lastTakeUrl);
    lastTakeUrl = null;
  }

  lastTake = recording || null;
  if (lastTake && lastTake.sessionStartedAt) {
    lastTakeLoadedFor = lastTake.sessionStartedAt;
  }

  if (!lastTake) {
    els.lastTakeLabel.textContent = 'Last take';
    els.lastTakeDetail.textContent = '';
    els.lastTakeCard.classList.add('hidden');
    updateLastTakePlayButton();
    return;
  }

  lastTakeUrl = URL.createObjectURL(lastTake.audioBlob);
  els.lastTakeAudio.src = lastTakeUrl;
  els.lastTakeAudio.load();
  els.lastTakeLabel.textContent = 'Last take';
  els.lastTakeDetail.textContent = lastTakeDetailText(lastTake);
  els.lastTakeCard.classList.remove('hidden');
  updateLastTakePlayButton();
}

function clearLastTake() {
  if (lastTakeUrl) {
    els.lastTakeAudio.pause();
    els.lastTakeAudio.removeAttribute('src');
    URL.revokeObjectURL(lastTakeUrl);
    lastTakeUrl = null;
  }
  lastTake = null;
  lastTakeLoadedFor = null;
  els.lastTakeLabel.textContent = 'Last take';
  els.lastTakeDetail.textContent = '';
  els.lastTakeCard.classList.add('hidden');
  updateLastTakePlayButton();
}

async function loadLastTakeForSession() {
  if (lastTake) return;
  if (timer.status !== 'running' && timer.status !== 'paused' && timer.status !== 'completed') return;
  if (!Number.isFinite(timer.sessionStartedAt)) return;

  const key = new Date(timer.sessionStartedAt).toISOString();
  if (lastTakeLoadedFor === key) return;
  lastTakeLoadedFor = key;

  try {
    const recordings = await ShadowingDB.getRecordingsForSession(key);
    if (!recordings.length || lastTake) return;
    recordings.sort((a, b) => {
      const left = a.startedAt || '';
      const right = b.startedAt || '';
      if (left !== right) return right.localeCompare(left);
      return (b.id || 0) - (a.id || 0);
    });
    setLastTake(recordings[0]);
  } catch (error) {
    console.warn('Could not load the last take.', error);
  }
}

/* -------------------------------------------------------------------------- */
/* Recordings history                                                         */
/* -------------------------------------------------------------------------- */

function byStartedAtDesc(a, b) {
  const left = a.startedAt || '';
  const right = b.startedAt || '';
  if (left !== right) return right.localeCompare(left);
  return (b.id || 0) - (a.id || 0);
}

function formatRecordingWhen(recording) {
  const date = new Date(recording.startedAt || Date.now());
  const includeYear = date.getFullYear() !== new Date().getFullYear();
  const dateLabel = ShadowingUtil.formatDateShort(
    recording.dateKey || ShadowingUtil.localDateKey(date),
    includeYear
  );
  const time = recording.startedAt ? ShadowingUtil.formatTime(recording.startedAt) : '';
  return time ? `${dateLabel} · ${time}` : dateLabel;
}

/** Rounds to the nearest second so a 30-second take displays as 00:30. */
function formatRecordingClock(ms) {
  const totalSeconds = Math.max(1, Math.round((Number(ms) || 0) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const pad = ShadowingUtil.pad2;
  return hours > 0
    ? `${hours}:${pad(minutes)}:${pad(seconds)}`
    : `${pad(minutes)}:${pad(seconds)}`;
}

function recordingsBySessionMap(recordings) {
  const map = new Map();
  for (const recording of recordings) {
    if (!recording.sessionStartedAt) continue;
    if (!map.has(recording.sessionStartedAt)) {
      map.set(recording.sessionStartedAt, []);
    }
    map.get(recording.sessionStartedAt).push(recording);
  }
  for (const takes of map.values()) {
    takes.sort(byStartedAtDesc);
  }
  return map;
}

function activeSessionLike() {
  if (timer.status !== 'running' && timer.status !== 'paused') return null;
  if (!Number.isFinite(timer.sessionStartedAt)) return null;

  const startedAt = new Date(timer.sessionStartedAt).toISOString();
  return {
    id: null,
    isActive: true,
    startedAt,
    endedAt: null,
    durationMs: elapsedMs(timer),
    dateKey: timer.startedDateKey || ShadowingUtil.localDateKey(timer.sessionStartedAt),
    videoId: timer.video ? timer.video.videoId : null,
    videoTitle: timer.video ? timer.video.title : null,
    videoUrl: timer.video ? timer.video.url : null,
    channelId: timer.video ? timer.video.channelId : null,
    channelName: timer.video ? timer.video.channelName : null
  };
}

/**
 * Merges saved sessions and their takes into one dated history. Takes made
 * during a session that was too short to save become their own "not saved"
 * block instead of disappearing.
 */
function buildHistoryEntries() {
  const sessionStarts = new Set();
  const entries = [];

  for (const session of allSessions) {
    if (session.startedAt) sessionStarts.add(session.startedAt);
    entries.push({
      type: 'session',
      startedAt: session.startedAt || '',
      dateKey: session.dateKey || ShadowingUtil.localDateKey(session.startedAt),
      session,
      takes: recordingsBySession.get(session.startedAt) || []
    });
  }

  // While the timer is running, its session is not in the database yet. Show a
  // live entry so takes made during the current session are still accessible.
  const active = activeSessionLike();
  if (active && !sessionStarts.has(active.startedAt)) {
    const takes = recordingsBySession.get(active.startedAt) || [];
    if (takes.length) {
      entries.push({
        type: 'session',
        startedAt: active.startedAt,
        dateKey: active.dateKey,
        session: active,
        takes
      });
      sessionStarts.add(active.startedAt);
    }
  }

  const orphanGroups = new Map();
  for (const recording of allRecordings) {
    if (recording.sessionStartedAt && sessionStarts.has(recording.sessionStartedAt)) continue;
    const key = recording.sessionStartedAt
      || `${recording.dateKey || ShadowingUtil.localDateKey(recording.startedAt)}|${recording.videoId || ''}`;
    if (!orphanGroups.has(key)) orphanGroups.set(key, []);
    orphanGroups.get(key).push(recording);
  }

  for (const recordings of orphanGroups.values()) {
    recordings.sort(byStartedAtDesc);
    const first = recordings[0];
    entries.push({
      type: 'recording',
      startedAt: first.sessionStartedAt || first.startedAt || '',
      dateKey: first.dateKey || ShadowingUtil.localDateKey(first.startedAt),
      recordings
    });
  }

  entries.sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
  return entries;
}

function buildSessionTakes(takes) {
  const wrap = document.createElement('div');
  wrap.className = 'session-takes hidden';
  for (const recording of takes) {
    wrap.appendChild(buildSessionTake(recording));
  }
  return wrap;
}

function takeCountLabel(count) {
  return `${count} recording${count === 1 ? '' : 's'}`;
}

/** Compact recordings-count pill used to expand a session's takes. */
function buildTakeBadge(count) {
  const badge = document.createElement('button');
  badge.type = 'button';
  badge.className = 'take-badge';
  badge.setAttribute('aria-expanded', 'false');

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', 'take-badge-icon');
  icon.setAttribute('viewBox', '0 0 12 12');
  icon.setAttribute('aria-hidden', 'true');
  for (const [x, y, height] of [[0.6, 4.5, 3], [3.6, 2.5, 7], [6.6, 3.5, 5], [9.6, 5, 2]]) {
    const bar = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bar.setAttribute('x', String(x));
    bar.setAttribute('y', String(y));
    bar.setAttribute('width', '1.6');
    bar.setAttribute('height', String(height));
    bar.setAttribute('rx', '0.8');
    icon.appendChild(bar);
  }
  badge.appendChild(icon);

  const countEl = document.createElement('span');
  countEl.className = 'take-badge-count';
  countEl.textContent = String(count);
  badge.appendChild(countEl);

  const chevron = document.createElement('span');
  chevron.className = 'take-badge-chevron';
  chevron.setAttribute('aria-hidden', 'true');
  badge.appendChild(chevron);

  setTakeBadgeState(badge, count, false);
  return badge;
}

function setTakeBadgeState(badge, count, expanded) {
  const label = takeCountLabel(count);
  badge.classList.toggle('expanded', expanded);
  badge.setAttribute('aria-expanded', expanded ? 'true' : 'false');
  badge.title = `${expanded ? 'Hide' : 'Show'} ${label}`;
  badge.setAttribute(
    'aria-label',
    `${expanded ? 'Hide' : 'Show'} ${label} for this session`
  );
}

function buildSessionTake(recording) {
  const row = document.createElement('div');
  row.className = 'session-take';
  row.dataset.id = String(recording.id);

  const play = document.createElement('button');
  play.type = 'button';
  play.className = 'take-play';
  play.dataset.id = String(recording.id);
  play.dataset.label = formatRecordingWhen(recording);
  play.textContent = '▶';
  play.title = 'Play recording';
  play.setAttribute('aria-label', `Play recording from ${play.dataset.label}`);
  play.addEventListener('click', (event) => {
    event.stopPropagation();
    toggleTakePlayback(recording);
  });
  row.appendChild(play);

  const when = document.createElement('span');
  when.className = 'session-take-when';
  when.textContent = recording.startedAt
    ? ShadowingUtil.formatTime(recording.startedAt)
    : formatRecordingWhen(recording);
  row.appendChild(when);

  const duration = document.createElement('span');
  duration.className = 'take-duration';
  duration.textContent = formatRecordingClock(recording.durationMs);
  row.appendChild(duration);

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'icon-btn danger';
  remove.textContent = '✕';
  remove.title = 'Delete recording';
  remove.setAttribute('aria-label', `Delete recording from ${formatRecordingWhen(recording)}`);
  remove.addEventListener('click', (event) => {
    event.stopPropagation();
    deleteRecording(recording);
  });
  row.appendChild(remove);

  row.addEventListener('click', (event) => {
    if (event.target.closest && event.target.closest('button')) return;
    toggleTakePlayback(recording);
  });

  return row;
}

function buildOrphanRecordingsBlock(entry) {
  const block = document.createElement('div');
  block.className = 'session-block';

  const sample = entry.recordings[0];
  const url = sessionVideoUrl(sample);
  const video = sample.videoId ? videosById.get(sample.videoId) : null;
  const channelId = sample.channelId || (video && video.channelId) || null;
  const channel = channelId ? channelsById.get(channelId) : null;
  const channelName = ShadowingUtil.cleanChannelName(
    (channel && channel.name) || sample.channelName || ''
  );
  const title = sample.videoTitle || (video && video.title) || (sample.videoId ? 'Untitled video' : 'Recording');
  const shownTitle = displayVideoTitle(title, channelName) || title;

  const row = document.createElement('article');
  row.className = 'session';
  row.appendChild(buildThumb(sample, url));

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
  if (channelName) {
    const channelChip = document.createElement('span');
    channelChip.className = 'session-channel';
    channelChip.appendChild(buildAvatar(channel, channelName));
    const channelText = document.createElement('span');
    channelText.textContent = channelName;
    channelChip.appendChild(channelText);
    meta.appendChild(channelChip);

    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.textContent = '·';
    meta.appendChild(dot);
  }

  const notSaved = document.createElement('span');
  notSaved.textContent = 'Session not saved';
  notSaved.title = 'This take was made during a session shorter than one minute.';
  meta.appendChild(notSaved);

  const count = entry.recordings.length;
  const badge = buildTakeBadge(count);
  meta.appendChild(badge);

  body.appendChild(meta);
  row.appendChild(body);

  const takes = buildSessionTakes(entry.recordings);
  const key = `recording:${entry.startedAt || sample.id}`;
  const expanded = expandedSessions.has(key);
  takes.classList.toggle('hidden', !expanded);
  setTakeBadgeState(badge, count, expanded);

  badge.addEventListener('click', (event) => {
    event.stopPropagation();
    const isExpanded = takes.classList.toggle('hidden') === false;
    if (isExpanded) {
      expandedSessions.add(key);
    } else {
      expandedSessions.delete(key);
      if (takePlayerId != null
          && entry.recordings.some((recording) => String(recording.id) === String(takePlayerId))) {
        resetTakePlayer();
      }
    }
    setTakeBadgeState(badge, count, isExpanded);
  });

  block.appendChild(row);
  block.appendChild(takes);

  return block;
}

function updateTakePlayButtons() {
  if (!els.historyList || !els.historyAudio) return;
  const playing = takePlayerId != null && !els.historyAudio.paused;
  for (const button of els.historyList.querySelectorAll('.take-play')) {
    const active = takePlayerId != null
      && button.dataset.id === String(takePlayerId);
    const isPlaying = active && playing;
    button.textContent = isPlaying ? '❚❚' : '▶';
    button.classList.toggle('playing', isPlaying);
    const action = isPlaying ? 'Pause' : 'Play';
    button.title = `${action} recording`;
    button.setAttribute(
      'aria-label',
      button.dataset.label
        ? `${action} recording from ${button.dataset.label}`
        : `${action} recording`
    );
  }
}

function resetTakePlayer() {
  if (els.historyAudio) {
    els.historyAudio.pause();
    els.historyAudio.removeAttribute('src');
    try {
      els.historyAudio.load();
    } catch (error) {
      // Ignore.
    }
  }
  if (takePlayerUrl) {
    URL.revokeObjectURL(takePlayerUrl);
    takePlayerUrl = null;
  }
  takePlayerId = null;
  updateTakePlayButtons();
}

function setTakeSource(recording) {
  resetTakePlayer();
  takePlayerId = recording.id;
  takePlayerUrl = URL.createObjectURL(recording.audioBlob);
  els.historyAudio.src = takePlayerUrl;
  els.historyAudio.load();
  updateTakePlayButtons();
}

function toggleTakePlayback(recording) {
  if (!recording || !recording.audioBlob) return;

  if (String(takePlayerId) === String(recording.id)) {
    if (els.historyAudio.paused) {
      els.historyAudio.play().catch(() => {});
    } else {
      els.historyAudio.pause();
    }
    updateTakePlayButtons();
    return;
  }

  setTakeSource(recording);
  els.historyAudio.play().catch(() => {});
}

async function deleteRecording(recording) {
  if (!recording) return;
  const confirmed = await askConfirm(
    'Delete this recording?',
    `${formatRecordingWhen(recording)} · ${formatRecordingClock(recording.durationMs)} will be removed from your recordings.`,
    'Delete'
  );
  if (!confirmed) return;

  try {
    await ShadowingDB.deleteRecording(recording.id);
    const wasLastTake = lastTake && String(lastTake.id) === String(recording.id);
    if (String(takePlayerId) === String(recording.id)) resetTakePlayer();
    if (wasLastTake) clearLastTake();
    toast('Recording deleted');
    await refreshDashboard({ pinRight: false });
    if (wasLastTake) await loadLastTakeForSession();
  } catch (error) {
    console.error(error);
    toast('Could not delete the recording.');
  }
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
      cancelPendingRecordStart();
      if (recordState === 'recording') await stopRecording({ reason: 'restart' });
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
  cancelPendingRecordStart();
  if (recordState === 'recording') {
    await stopRecording({ reason: 'stop' });
  }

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

function buildAvatar(channel, name, trackUrl = trackHistoryUrl) {
  const wrap = document.createElement('span');
  wrap.className = 'avatar';

  let src = null;
  if (channel && channel.avatarBlob) {
    src = trackUrl(URL.createObjectURL(channel.avatarBlob));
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

function buildSessionRow(session, takes = []) {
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

  if (takes.length) {
    meta.appendChild(buildTakeBadge(takes.length));
  }

  body.appendChild(meta);
  row.appendChild(body);

  // Duration + delete
  const side = document.createElement('div');
  side.className = 'session-side';

  const pill = document.createElement('span');
  pill.className = session.isActive ? 'duration-pill live' : 'duration-pill';
  pill.textContent = session.isActive
    ? 'live'
    : ShadowingUtil.formatDuration(session.durationMs);
  side.appendChild(pill);

  if (!session.isActive) {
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
  }

  row.appendChild(side);
  return row;
}

function buildSessionBlock(entry) {
  const block = document.createElement('div');
  block.className = 'session-block';

  const row = buildSessionRow(entry.session, entry.takes);
  block.appendChild(row);

  if (!entry.takes.length) return block;

  const key = entry.session.startedAt || `session:${entry.session.id}`;
  const takesEl = buildSessionTakes(entry.takes);
  const expanded = expandedSessions.has(key);
  takesEl.classList.toggle('hidden', !expanded);
  block.appendChild(takesEl);

  const badge = row.querySelector('.take-badge');
  if (badge) {
    const count = entry.takes.length;
    setTakeBadgeState(badge, count, expanded);
    badge.addEventListener('click', (event) => {
      event.stopPropagation();
      const isExpanded = takesEl.classList.toggle('hidden') === false;
      if (isExpanded) {
        expandedSessions.add(key);
      } else {
        expandedSessions.delete(key);
        if (takePlayerId != null
            && entry.takes.some((recording) => String(recording.id) === String(takePlayerId))) {
          resetTakePlayer();
        }
      }
      setTakeBadgeState(badge, count, isExpanded);
    });
  }

  return block;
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
    if (session.startedAt) {
      expandedSessions.delete(session.startedAt);
    }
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
  text.textContent = 'Open a YouTube video, start the timer and press Record; sessions and takes will show up here.';
  wrap.appendChild(text);

  return wrap;
}

function renderHistory() {
  revokeHistoryUrls();
  els.historyList.replaceChildren();

  const entries = buildHistoryEntries();
  const sessionCount = allSessions.length;
  const takeCount = allRecordings.length;
  const parts = [];
  if (sessionCount) parts.push(`${sessionCount} session${sessionCount === 1 ? '' : 's'}`);
  if (takeCount) parts.push(`${takeCount} take${takeCount === 1 ? '' : 's'}`);
  els.historyCount.textContent = parts.join(' · ');

  els.loadMoreBtn.classList.toggle('hidden', entries.length <= historyLimit);

  if (!entries.length) {
    resetTakePlayer();
    els.historyList.appendChild(emptyHistoryState());
    return;
  }

  if (takePlayerId != null
      && !allRecordings.some((recording) => String(recording.id) === String(takePlayerId))) {
    resetTakePlayer();
  }

  const fragment = document.createDocumentFragment();
  let currentDate = null;

  for (const entry of entries.slice(0, historyLimit)) {
    if (entry.dateKey !== currentDate) {
      currentDate = entry.dateKey;
      const header = document.createElement('div');
      header.className = 'history-date';
      header.textContent = formatHistoryDate(entry.dateKey);
      fragment.appendChild(header);
    }
    fragment.appendChild(
      entry.type === 'session'
        ? buildSessionBlock(entry)
        : buildOrphanRecordingsBlock(entry)
    );
  }

  els.historyList.appendChild(fragment);
  updateTakePlayButtons();
}

async function refreshDashboard({ pinRight = false } = {}) {
  const token = ++dashboardToken;

  try {
    const [sessions, videos, channels, recordings] = await Promise.all([
      ShadowingDB.getAllSessions(),
      ShadowingDB.getAllVideos(),
      ShadowingDB.getAllChannels(),
      ShadowingDB.getAllRecordings()
    ]);

    if (token !== dashboardToken) return;

    allSessions = sessions;
    videosById = new Map(videos.map((video) => [video.videoId, video]));
    channelsById = new Map(channels.map((channel) => [channel.channelId, channel]));
    allRecordings = recordings;
    recordingsBySession = recordingsBySessionMap(recordings);

    todayKey = ShadowingUtil.localDateKey();
    todayPracticedMs = allSessions.reduce((sum, session) => {
      const key = session.dateKey || ShadowingUtil.localDateKey(session.startedAt);
      return key === todayKey ? sum + (session.durationMs || 0) : sum;
    }, 0);

    renderStats();
    await refreshHeatmapData({ pinRight });
    if (token !== dashboardToken) return;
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
    'Channels, videos, sessions and recordings with the same IDs will be overwritten. Other data is kept.',
    'Import'
  );
  if (!confirmed) return;

  try {
    const text = await file.text();
    const result = await ShadowingDB.importAll(text);
    historyLimit = 30;
    expandedSessions.clear();
    resetTakePlayer();
    toast(
      `Imported ${result.sessions} session${result.sessions === 1 ? '' : 's'}`
      + ` · ${result.recordings || 0} recording${result.recordings === 1 ? '' : 's'}`
    );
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

  els.recordBtn.addEventListener('click', () => {
    if (recordState === 'recording') {
      stopRecording({ reason: 'manual' }).catch((error) => console.error(error));
    } else if (recordState === 'idle') {
      startRecording().catch((error) => console.error(error));
    }
  });

  els.lastTakePlayBtn.addEventListener('click', () => {
    if (!lastTake) return;
    if (els.lastTakeAudio.paused) {
      els.lastTakeAudio.play().catch(() => {});
    } else {
      els.lastTakeAudio.pause();
    }
  });
  els.deleteTakeBtn.addEventListener('click', () => {
    if (lastTake) deleteRecording(lastTake);
  });

  els.lastTakeAudio.addEventListener('play', () => {
    if (!els.historyAudio.paused) els.historyAudio.pause();
    updateLastTakePlayButton();
  });
  els.lastTakeAudio.addEventListener('pause', updateLastTakePlayButton);
  els.lastTakeAudio.addEventListener('ended', updateLastTakePlayButton);

  els.historyAudio.addEventListener('play', () => {
    if (!els.lastTakeAudio.paused) els.lastTakeAudio.pause();
    updateTakePlayButtons();
  });
  els.historyAudio.addEventListener('pause', updateTakePlayButtons);
  els.historyAudio.addEventListener('ended', updateTakePlayButtons);

  window.addEventListener('pagehide', () => {
    cancelPendingRecordStart();
    if (recorder) {
      try {
        recorder.stop();
      } catch (error) {
        // Ignore.
      }
    }
    if (recorderStream) {
      for (const track of recorderStream.getTracks()) {
        try {
          track.stop();
        } catch (error) {
          // Ignore.
        }
      }
    }
  });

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
    refreshDashboard({ pinRight: true }),
    loadLastTakeForSession()
  ]);
}

init().catch((error) => {
  console.error(error);
  toast('Something went wrong while loading the panel.');
});
