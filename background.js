/*
 * Shadowing Timer — service worker.
 *
 * Owns the timer state machine, alarms, notifications, toolbar icon/badge and
 * YouTube metadata capture. The side panel is only a view/controller and talks
 * to this worker through runtime messages.
 */
importScripts('common.js', 'db.js');

const TIMER_KEY = 'timer';
const TIMER_ALARM = 'shadowing:timer-end';
const TICK_ALARM = 'shadowing:tick';
const NOTIFICATION_ID = 'shadowing:complete';

const MIN_SESSION_MS = 60 * 1000;          // sessions under 1 minute are not saved
const MIN_DURATION_MS = 60 * 1000;
const MAX_DURATION_MS = 6 * 60 * 60 * 1000;
const DEFAULT_DURATION_MS = 30 * 60 * 1000;

const ICON_IDLE = {
  16: 'icons/icon-16.png',
  32: 'icons/icon-32.png',
  48: 'icons/icon-48.png',
  128: 'icons/icon-128.png'
};

const ICON_DONE = {
  16: 'icons/icon-done-16.png',
  32: 'icons/icon-done-32.png',
  48: 'icons/icon-done-48.png',
  128: 'icons/icon-done-128.png'
};

const ACCENT = '#4f46e5';
const AMBER = '#f59e0b';
const GREEN = '#16a34a';

/* -------------------------------------------------------------------------- */
/* Timer state                                                                 */
/* -------------------------------------------------------------------------- */

function defaultTimer() {
  return {
    status: 'idle',
    openEnded: false,
    durationMs: DEFAULT_DURATION_MS,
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
}

function normalizeTimer(state) {
  const next = { ...defaultTimer(), ...(state || {}) };
  if (!['idle', 'running', 'paused', 'completed'].includes(next.status)) {
    next.status = 'idle';
  }
  if (typeof next.openEnded !== 'boolean') next.openEnded = false;
  if (next.openEnded) {
    // Open-ended extra practice has no target duration.
    next.durationMs = 0;
  } else if (!Number.isFinite(next.durationMs) || next.durationMs <= 0) {
    next.durationMs = DEFAULT_DURATION_MS;
  }
  if (!Number.isFinite(next.accumulatedMs) || next.accumulatedMs < 0) {
    next.accumulatedMs = 0;
  }
  if (next.status === 'running' && !Number.isFinite(next.segmentStartedAt)) {
    // Corrupted running state: freeze it instead of wildly jumping.
    next.status = 'paused';
    next.segmentStartedAt = null;
    next.endsAt = null;
  }
  return next;
}

async function getTimer() {
  const stored = (await chrome.storage.local.get(TIMER_KEY))[TIMER_KEY];
  return normalizeTimer(stored);
}

async function setTimer(state) {
  await chrome.storage.local.set({ [TIMER_KEY]: state });
  return state;
}

function elapsedMs(state, now = Date.now()) {
  const segment = state.status === 'running' && Number.isFinite(state.segmentStartedAt)
    ? Math.max(0, now - state.segmentStartedAt)
    : 0;
  const total = state.accumulatedMs + segment;
  return state.openEnded ? total : Math.min(state.durationMs, total);
}

function remainingMs(state, now = Date.now()) {
  if (state.openEnded) return Infinity;
  return Math.max(0, state.durationMs - elapsedMs(state, now));
}

/* -------------------------------------------------------------------------- */
/* Toolbar icon / badge                                                       */
/* -------------------------------------------------------------------------- */

function safeAction(method, ...args) {
  try {
    if (typeof chrome.action[method] !== 'function') return;
    const result = chrome.action[method](...args);
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (error) {
    // Icon updates are cosmetic; never let them break the timer.
  }
}

let actionQueue = Promise.resolve();

function syncAction(state) {
  actionQueue = actionQueue.then(async () => {
    const isDone = state.status === 'completed'
      && !state.acknowledged
      && state.lastCompleted
      && state.lastCompleted.saved;

    safeAction('setIcon', { path: isDone ? ICON_DONE : ICON_IDLE });

    if (state.status === 'running') {
      if (state.openEnded) {
        const minutes = Math.max(1, Math.ceil(elapsedMs(state) / 60000));
        safeAction('setBadgeText', { text: String(minutes) });
        safeAction('setBadgeBackgroundColor', { color: ACCENT });
        safeAction('setBadgeTextColor', { color: '#ffffff' });
        safeAction('setTitle', { title: `Shadowing — ${minutes} min of extra practice` });
      } else {
        const minutes = Math.max(1, Math.ceil(remainingMs(state) / 60000));
        safeAction('setBadgeText', { text: String(minutes) });
        safeAction('setBadgeBackgroundColor', { color: ACCENT });
        safeAction('setBadgeTextColor', { color: '#ffffff' });
        safeAction('setTitle', { title: `Shadowing — ${minutes} min left` });
      }
    } else if (state.status === 'paused') {
      safeAction('setBadgeText', { text: 'II' });
      safeAction('setBadgeBackgroundColor', { color: AMBER });
      safeAction('setBadgeTextColor', { color: '#ffffff' });
      safeAction('setTitle', {
        title: state.openEnded ? 'Shadowing — paused (extra practice)' : 'Shadowing — paused'
      });
    } else if (isDone) {
      safeAction('setBadgeText', { text: '✓' });
      safeAction('setBadgeBackgroundColor', { color: GREEN });
      safeAction('setBadgeTextColor', { color: '#ffffff' });
      safeAction('setTitle', { title: 'Shadowing session complete' });
    } else {
      safeAction('setBadgeText', { text: '' });
      safeAction('setTitle', { title: 'Shadowing Timer' });
    }
  }).catch(() => {});
  return actionQueue;
}

/* -------------------------------------------------------------------------- */
/* YouTube metadata                                                           */
/* -------------------------------------------------------------------------- */

/**
 * Runs in the page's MAIN world (via chrome.scripting). It must be completely
 * self-contained: Chrome serializes the function and has no access to the
 * extension's outer scope. Returns a plain object.
 */
function readYouTubeMetadata() {
  const result = {
    videoId: null,
    title: null,
    channelId: null,
    channelName: null,
    channelHandle: null,
    channelAvatarUrl: null,
    thumbnailUrl: null
  };

  function absoluteUrl(url) {
    if (!url) return null;
    try {
      const parsed = new URL(url, location.origin);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      parsed.protocol = 'https:';
      return parsed.href;
    } catch (error) {
      return null;
    }
  }

  function bestThumbnail(thumbnails) {
    if (!Array.isArray(thumbnails) || thumbnails.length === 0) return null;
    let bestUrl = null;
    let bestArea = -1;
    for (const thumbnail of thumbnails) {
      if (!thumbnail || !thumbnail.url) continue;
      const width = Number(thumbnail.width) || 0;
      const height = Number(thumbnail.height) || 0;
      const area = width * height || width;
      if (area > bestArea) {
        bestArea = area;
        bestUrl = thumbnail.url;
      }
    }
    return absoluteUrl(bestUrl);
  }

  function upgradeAvatar(url) {
    const absolute = absoluteUrl(url);
    if (!absolute) return null;
    return absolute.replace(/=s\d+/, '=s176');
  }

  // YouTube can render a visible and a hidden copy of the name inside
  // #channel-name, which makes textContent look like "Name Name".
  function cleanName(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const words = text.split(' ');
    if (words.length >= 2 && words.length % 2 === 0) {
      const half = words.length / 2;
      const first = words.slice(0, half).join(' ');
      const second = words.slice(half).join(' ');
      if (first.toLocaleLowerCase() === second.toLocaleLowerCase()) return first;
    }
    return text;
  }

  function findKeyDeep(root, key, maxDepth) {
    if (!root || typeof root !== 'object') return null;
    const stack = [{ value: root, depth: 0 }];
    const seen = new WeakSet();
    let visited = 0;
    while (stack.length && visited < 20000) {
      const current = stack.pop();
      visited++;
      const value = current.value;
      if (!value || typeof value !== 'object' || current.depth > maxDepth) continue;
      if (seen.has(value)) continue;
      seen.add(value);
      if (!Array.isArray(value) && Object.prototype.hasOwnProperty.call(value, key)) {
        return value[key];
      }
      const children = Array.isArray(value) ? value : Object.values(value);
      for (const child of children) {
        if (child && typeof child === 'object') {
          stack.push({ value: child, depth: current.depth + 1 });
        }
      }
    }
    return null;
  }

  try {
    const url = new URL(location.href);
    result.videoId = url.searchParams.get('v')
      || (url.pathname.match(/^\/(?:shorts|live|embed)\/([\w-]+)/) || [])[1]
      || null;

    const player = window.ytInitialPlayerResponse;
    const details = player && player.videoDetails;
    if (details) {
      result.videoId = details.videoId || result.videoId;
      result.title = details.title || null;
      result.channelId = details.channelId || null;
      result.channelName = details.author || null;
      result.thumbnailUrl = bestThumbnail(details.thumbnail && details.thumbnail.thumbnails);
    }

    const microformat = player
      && player.microformat
      && player.microformat.playerMicroformatRenderer;
    if (microformat) {
      if (!result.channelName && microformat.ownerChannelName) {
        result.channelName = microformat.ownerChannelName;
      }
      if (microformat.ownerProfileUrl) {
        const handle = String(microformat.ownerProfileUrl).match(/@[\w.-]+/);
        if (handle) result.channelHandle = handle[0];
      }
    }

    const initialData = window.ytInitialData;
    let owner = null;
    if (initialData) {
      const contents = initialData.contents
        && initialData.contents.twoColumnWatchNextResults
        && initialData.contents.twoColumnWatchNextResults.results
        && initialData.contents.twoColumnWatchNextResults.results.results
        && initialData.contents.twoColumnWatchNextResults.results.results.contents;
      if (Array.isArray(contents)) {
        for (const item of contents) {
          const candidate = item
            && item.videoSecondaryInfoRenderer
            && item.videoSecondaryInfoRenderer.owner
            && item.videoSecondaryInfoRenderer.owner.videoOwnerRenderer;
          if (candidate) {
            owner = candidate;
            break;
          }
        }
      }
      if (!owner) {
        const found = findKeyDeep(initialData, 'videoOwnerRenderer', 12);
        if (found && typeof found === 'object') owner = found;
      }
    }

    if (owner) {
      if (!result.channelAvatarUrl) {
        result.channelAvatarUrl = upgradeAvatar(
          bestThumbnail(owner.thumbnail && owner.thumbnail.thumbnails)
        );
      }
      const run = owner.title && owner.title.runs && owner.title.runs[0];
      if (!result.channelName && run && run.text) result.channelName = run.text;
      const browseId = run
        && run.navigationEndpoint
        && run.navigationEndpoint.browseEndpoint
        && run.navigationEndpoint.browseEndpoint.browseId;
      if (!result.channelId && browseId && /^UC[\w-]+$/.test(browseId)) {
        result.channelId = browseId;
      }
    }
  } catch (error) {
    // Fall through to the DOM fallbacks.
  }

  try {
    if (!result.title) {
      const titleEl = document.querySelector(
        'ytd-watch-metadata h1 yt-formatted-string, #title h1 yt-formatted-string, h1.ytd-watch-metadata, meta[name="title"]'
      );
      const text = titleEl ? (titleEl.content || titleEl.textContent || '').trim() : '';
      if (text) result.title = text;
    }

    if (!result.channelName) {
      const nameLink = document.querySelector(
        '#owner #channel-name a, #owner ytd-channel-name a, ytd-video-owner-renderer #channel-name a'
      );
      let text = nameLink ? nameLink.textContent : '';

      if (!text.trim()) {
        const nameContainer = document.querySelector(
          '#owner #channel-name, ytd-video-owner-renderer #channel-name'
        );
        if (nameContainer) {
          // Use the first rendered line; the container may hold a hidden copy.
          text = nameContainer.textContent
            .split('\n')
            .map((part) => part.trim())
            .find(Boolean) || '';
        }
      }

      if (text.trim()) result.channelName = text;
    }

    if (!result.channelAvatarUrl) {
      const avatarEl = document.querySelector(
        '#owner #avatar img, #owner ytd-video-owner-renderer #avatar img, ytd-video-owner-renderer #avatar img'
      );
      const src = avatarEl && (avatarEl.currentSrc || avatarEl.src);
      if (src) result.channelAvatarUrl = upgradeAvatar(src);
    }

    if (!result.channelId) {
      const links = document.querySelectorAll(
        '#owner a[href*="/channel/"], ytd-video-owner-renderer a[href*="/channel/"]'
      );
      for (const link of links) {
        const match = (link.getAttribute('href') || '').match(/\/channel\/(UC[\w-]+)/);
        if (match) {
          result.channelId = match[1];
          break;
        }
      }
    }

    if (!result.channelHandle) {
      const handleLink = document.querySelector(
        '#owner a[href^="/@"], ytd-video-owner-renderer a[href^="/@"]'
      );
      if (handleLink) {
        const match = (handleLink.getAttribute('href') || '').match(/^\/@([\w.-]+)/);
        if (match) result.channelHandle = `@${match[1]}`;
      }
    }
  } catch (error) {
    // Ignore DOM failures; the caller has sensible fallbacks.
  }

  if (!result.title) {
    const docTitle = (document.title || '').replace(/\s*-\s*YouTube\s*$/, '').trim();
    if (docTitle) result.title = docTitle;
  }

  result.channelName = cleanName(result.channelName) || null;

  return result;
}

async function readMetadataFromTab(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: readYouTubeMetadata
  });
  return (results && results[0] && results[0].result) || null;
}

function cleanYouTubeTitle(title) {
  return String(title || '').replace(/\s*-\s*YouTube\s*$/, '').trim();
}

function slug(value) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^\w]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'unknown';
}

function thumbnailCandidates(videoId, preferred) {
  const urls = [];
  if (preferred) urls.push(preferred);
  for (const name of ['maxresdefault.jpg', 'sddefault.jpg', 'hqdefault.jpg', 'mqdefault.jpg']) {
    urls.push(`https://i.ytimg.com/vi/${videoId}/${name}`);
  }
  return [...new Set(urls.map((url) => url.replace(/^http:/, 'https:')))];
}

function avatarCandidates(url) {
  if (!url) return [];
  const absolute = String(url).replace(/^http:/, 'https:');
  const upgraded = absolute.replace(/=s\d+/, '=s176');
  return [...new Set([upgraded, absolute])];
}

async function fetchImageBlob(urls) {
  for (const url of urls) {
    if (!url) continue;
    try {
      const response = await fetch(url, {
        credentials: 'omit',
        cache: 'force-cache',
        referrerPolicy: 'no-referrer'
      });
      if (!response.ok) continue;
      const blob = await response.blob();
      if (!blob || blob.size === 0) continue;
      if (blob.type && !blob.type.startsWith('image/')) continue;
      return blob;
    } catch (error) {
      // Try the next candidate.
    }
  }
  return null;
}

async function captureActiveVideo() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (error) {
    return null;
  }
  const tab = tabs && tabs[0];
  if (!tab || !tab.id || !tab.url) return null;

  const videoId = ShadowingUtil.youtubeVideoIdFromUrl(tab.url);
  if (!videoId) return null;

  let meta = null;
  try {
    meta = await readMetadataFromTab(tab.id);
  } catch (error) {
    console.warn('Could not read YouTube metadata, using fallbacks.', error);
  }

  const channelName = ShadowingUtil.cleanChannelName((meta && meta.channelName) || '');
  const handle = meta && meta.channelHandle ? String(meta.channelHandle).replace(/^@/, '') : '';
  let channelId = (meta && meta.channelId) || '';
  if (!channelId) channelId = handle ? `handle:${handle}` : '';
  if (!channelId && channelName) channelId = `name:${slug(channelName)}`;
  if (!channelId) channelId = `video:${videoId}`;

  const thumbnails = thumbnailCandidates(videoId, meta && meta.thumbnailUrl);

  return {
    videoId,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    title: ((meta && meta.title) || '').trim()
      || cleanYouTubeTitle(tab.title)
      || 'Untitled video',
    channelId,
    channelName: channelName || 'Unknown channel',
    channelHandle: meta && meta.channelHandle ? meta.channelHandle : null,
    channelAvatarUrl: (meta && meta.channelAvatarUrl) || null,
    thumbnailUrl: thumbnails[0],
    thumbnailCandidates: thumbnails
  };
}

async function saveVideoRecords(meta) {
  const nowIso = new Date().toISOString();

  const existingChannel = await ShadowingDB.getChannel(meta.channelId);
  const channelNameChanged = !existingChannel || existingChannel.name !== meta.channelName;
  const handleChanged = meta.channelHandle
    && (!existingChannel || existingChannel.handle !== meta.channelHandle);
  const needsAvatar = !existingChannel || !existingChannel.avatarBlob;

  let avatarBlob = existingChannel ? existingChannel.avatarBlob : null;
  if (needsAvatar && meta.channelAvatarUrl) {
    avatarBlob = await fetchImageBlob(avatarCandidates(meta.channelAvatarUrl));
  }

  if (!existingChannel) {
    await ShadowingDB.putChannel({
      channelId: meta.channelId,
      name: meta.channelName,
      handle: meta.channelHandle || null,
      avatarBlob: avatarBlob || null,
      avatarUrl: meta.channelAvatarUrl || null,
      updatedAt: nowIso
    });
  } else if (channelNameChanged || handleChanged || (avatarBlob && !existingChannel.avatarBlob)) {
    await ShadowingDB.putChannel({
      ...existingChannel,
      name: meta.channelName || existingChannel.name,
      handle: meta.channelHandle || existingChannel.handle || null,
      avatarBlob: avatarBlob || null,
      avatarUrl: existingChannel.avatarUrl || meta.channelAvatarUrl || null,
      updatedAt: nowIso
    });
  }

  const existingVideo = await ShadowingDB.getVideo(meta.videoId);
  let thumbnailBlob = existingVideo ? existingVideo.thumbnailBlob : null;
  if (!thumbnailBlob && meta.thumbnailCandidates && meta.thumbnailCandidates.length) {
    thumbnailBlob = await fetchImageBlob(meta.thumbnailCandidates);
  }

  const video = {
    videoId: meta.videoId,
    url: meta.url,
    title: meta.title,
    channelId: meta.channelId,
    thumbnailBlob: thumbnailBlob || null,
    thumbnailUrl: meta.thumbnailUrl || null,
    firstPracticedAt: (existingVideo && existingVideo.firstPracticedAt) || nowIso,
    lastPracticedAt: (existingVideo && existingVideo.lastPracticedAt) || nowIso,
    practiceCount: (existingVideo && Number(existingVideo.practiceCount)) || 0
  };

  const videoChanged = !existingVideo
    || existingVideo.title !== video.title
    || existingVideo.url !== video.url
    || existingVideo.channelId !== video.channelId
    || (video.thumbnailBlob && !existingVideo.thumbnailBlob);

  if (videoChanged) await ShadowingDB.putVideo(video);
}

async function previewActiveVideo() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  } catch (error) {
    return { video: null, reason: 'error' };
  }
  const tab = tabs && tabs[0];
  if (!tab || !tab.url) return { video: null, reason: 'no-tab' };

  const videoId = ShadowingUtil.youtubeVideoIdFromUrl(tab.url);
  if (!videoId) return { video: null, reason: 'not-youtube' };

  let meta = null;
  try {
    meta = await readMetadataFromTab(tab.id);
  } catch (error) {
    // Preview is best effort.
  }

  return {
    video: {
      videoId,
      url: `https://www.youtube.com/watch?v=${videoId}`,
      title: ((meta && meta.title) || '').trim()
        || cleanYouTubeTitle(tab.title)
        || 'Untitled video',
      channelId: (meta && meta.channelId) || null,
      channelName: ShadowingUtil.cleanChannelName((meta && meta.channelName) || '') || null,
      thumbnailUrl: (meta && meta.thumbnailUrl)
        || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      channelAvatarUrl: (meta && meta.channelAvatarUrl) || null
    },
    reason: 'ok'
  };
}

/* -------------------------------------------------------------------------- */
/* Session persistence and completion                                          */
/* -------------------------------------------------------------------------- */

async function persistSession(state, now, durationMs) {
  if (!(durationMs >= MIN_SESSION_MS)) return null;

  const startedAtIso = new Date(state.sessionStartedAt || now).toISOString();

  // Completion is idempotent: the alarm, startup reconciliation and the panel
  // can all request it. A session is uniquely identified by its start time.
  try {
    const existing = await ShadowingDB.getSessionsByStartedAt(startedAtIso);
    if (existing.length) return existing[0].id;
  } catch (error) {
    console.warn('Could not check for an existing session.', error);
  }

  const session = {
    videoId: state.video ? state.video.videoId : null,
    videoTitle: state.video ? state.video.title : null,
    videoUrl: state.video ? state.video.url : null,
    channelId: state.video ? state.video.channelId : null,
    channelName: state.video ? state.video.channelName : null,
    startedAt: startedAtIso,
    endedAt: new Date(now).toISOString(),
    durationMs,
    dateKey: state.startedDateKey
      || ShadowingUtil.localDateKey(new Date(state.sessionStartedAt || now)),
    completed: true
  };

  const id = await ShadowingDB.addSession(session);
  if (session.videoId) {
    try {
      await ShadowingDB.touchVideo(session.videoId);
    } catch (error) {
      console.warn('Could not update the video record.', error);
    }
  }
  return id;
}

async function notifyCompletion(state) {
  const completed = state.lastCompleted || {};
  const duration = ShadowingUtil.formatDuration(completed.durationMs || 0);
  const title = state.video && state.video.title ? state.video.title : null;
  const message = completed.saved
    ? [`${duration} of shadowing logged.`, title].filter(Boolean).join(' · ')
    : 'The session ended before reaching one minute, so it was not saved.';

  try {
    await chrome.notifications.create(NOTIFICATION_ID, {
      type: 'basic',
      iconUrl: 'icons/icon-128.png',
      title: completed.saved ? 'Shadowing session complete' : 'Shadowing session ended',
      message,
      priority: 2,
      requireInteraction: false
    });
  } catch (error) {
    console.warn('Could not show the completion notification.', error);
  }
}

async function doFinishTimer({ notify = true } = {}) {
  const state = await getTimer();
  if (state.status !== 'running' && state.status !== 'paused') return state;
  // Open-ended extra practice only ends when the user presses Stop & save.
  if (state.openEnded) return state;

  const now = Date.now();
  const remaining = remainingMs(state, now);

  if (remaining > 0) {
    if (state.status === 'running') {
      chrome.alarms.create(TIMER_ALARM, { when: now + remaining });
      chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
    }
    return state;
  }

  const durationMs = elapsedMs(state, now);
  let sessionId = null;
  try {
    sessionId = await persistSession(state, now, durationMs);
  } catch (error) {
    console.error('Could not save the session.', error);
  }

  const completed = {
    ...state,
    status: 'completed',
    segmentStartedAt: null,
    endsAt: null,
    accumulatedMs: durationMs,
    finishedSessionId: sessionId,
    lastCompleted: {
      durationMs,
      endedAt: new Date(now).toISOString(),
      saved: sessionId !== null,
      videoTitle: state.video ? state.video.title : null
    },
    acknowledged: false
  };

  await setTimer(completed);
  chrome.alarms.clear(TIMER_ALARM);
  chrome.alarms.clear(TICK_ALARM);
  await syncAction(completed);
  if (notify) await notifyCompletion(completed);
  return completed;
}

/**
 * Completion can be requested by the alarm, startup reconciliation and the
 * panel at the same time. Serialising it prevents duplicate session rows.
 */
let finishQueue = Promise.resolve();

function finishTimer(options = {}) {
  finishQueue = finishQueue
    .then(() => doFinishTimer(options))
    .catch((error) => {
      console.error('Could not finish the timer.', error);
      return getTimer();
    });
  return finishQueue;
}

/* -------------------------------------------------------------------------- */
/* Timer actions                                                              */
/* -------------------------------------------------------------------------- */

async function stopActiveSession({ save = true } = {}) {
  const state = await getTimer();
  if (state.status !== 'running' && state.status !== 'paused') {
    return { state, durationMs: 0, saved: false };
  }

  const now = Date.now();
  const durationMs = elapsedMs(state, now);
  let saved = false;

  if (save && durationMs >= MIN_SESSION_MS) {
    try {
      await persistSession(state, now, durationMs);
      saved = true;
    } catch (error) {
      console.error('Could not save the partial session.', error);
    }
  }

  const idle = {
    ...defaultTimer(),
    durationMs: state.openEnded ? DEFAULT_DURATION_MS : state.durationMs,
    acknowledged: true
  };

  await setTimer(idle);
  chrome.alarms.clear(TIMER_ALARM);
  chrome.alarms.clear(TICK_ALARM);
  await syncAction(idle);
  return { state: idle, durationMs, saved };
}

async function handleStart({ durationMs, openEnded = false, force = false } = {}) {
  let state = await getTimer();

  if (state.status === 'running' || state.status === 'paused') {
    if (!force) {
      const error = new Error('A session is already in progress.');
      error.code = 'SESSION_ACTIVE';
      throw error;
    }
    await stopActiveSession({ save: true });
    state = await getTimer();
  }

  const open = !!openEnded;
  const requested = Number(durationMs);
  const duration = Number.isFinite(requested) && requested >= MIN_DURATION_MS && requested <= MAX_DURATION_MS
    ? Math.round(requested)
    : DEFAULT_DURATION_MS;

  let video = null;
  try {
    video = await captureActiveVideo();
  } catch (error) {
    console.warn('Could not capture the current video.', error);
  }

  if (video) {
    try {
      await saveVideoRecords(video);
    } catch (error) {
      console.warn('Could not save the video records.', error);
    }
  }

  const now = Date.now();
  const next = {
    status: 'running',
    openEnded: open,
    durationMs: open ? 0 : duration,
    sessionStartedAt: now,
    segmentStartedAt: now,
    accumulatedMs: 0,
    endsAt: open ? null : now + duration,
    startedDateKey: ShadowingUtil.localDateKey(new Date(now)),
    video: video
      ? {
        videoId: video.videoId,
        url: video.url,
        title: video.title,
        channelId: video.channelId,
        channelName: video.channelName
      }
      : null,
    finishedSessionId: null,
    lastCompleted: null,
    acknowledged: true
  };

  await setTimer(next);
  if (open) {
    chrome.alarms.clear(TIMER_ALARM);
  } else {
    chrome.alarms.create(TIMER_ALARM, { when: next.endsAt });
  }
  chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
  await syncAction(next);
  return next;
}

async function handlePause() {
  const state = await getTimer();
  if (state.status !== 'running') return state;

  const now = Date.now();
  if (!state.openEnded && remainingMs(state, now) <= 0) {
    return finishTimer();
  }

  const paused = {
    ...state,
    status: 'paused',
    accumulatedMs: elapsedMs(state, now),
    segmentStartedAt: null,
    endsAt: null
  };

  await setTimer(paused);
  chrome.alarms.clear(TIMER_ALARM);
  chrome.alarms.clear(TICK_ALARM);
  await syncAction(paused);
  return paused;
}

async function handleResume() {
  const state = await getTimer();
  if (state.status !== 'paused') return state;

  const now = Date.now();
  if (state.openEnded) {
    const running = {
      ...state,
      status: 'running',
      segmentStartedAt: now,
      endsAt: null
    };
    await setTimer(running);
    chrome.alarms.clear(TIMER_ALARM);
    chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
    await syncAction(running);
    return running;
  }

  const remaining = remainingMs(state);
  if (remaining <= 0) {
    return finishTimer();
  }

  const running = {
    ...state,
    status: 'running',
    segmentStartedAt: now,
    endsAt: now + remaining
  };

  await setTimer(running);
  chrome.alarms.create(TIMER_ALARM, { when: running.endsAt });
  chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
  await syncAction(running);
  return running;
}

async function handleStop({ discard = false } = {}) {
  return stopActiveSession({ save: !discard });
}

async function handleAck() {
  const state = await getTimer();
  if (state.status === 'completed' && !state.acknowledged) {
    const acknowledged = { ...state, acknowledged: true };
    await setTimer(acknowledged);
    await syncAction(acknowledged);
    return acknowledged;
  }
  return state;
}

async function handleReset() {
  const state = await getTimer();
  const idle = {
    ...defaultTimer(),
    durationMs: state.durationMs || DEFAULT_DURATION_MS,
    acknowledged: true
  };
  await setTimer(idle);
  chrome.alarms.clear(TIMER_ALARM);
  chrome.alarms.clear(TICK_ALARM);
  await syncAction(idle);
  return idle;
}

/* -------------------------------------------------------------------------- */
/* Reconciliation                                                             */
/* -------------------------------------------------------------------------- */

async function doReconcileTimer() {
  let state = await getTimer();

  // Drop stale completed states so opening the panel a day later starts fresh.
  if (state.status === 'completed'
      && state.lastCompleted
      && state.acknowledged
      && Date.now() - Date.parse(state.lastCompleted.endedAt || 0) > 12 * 60 * 60 * 1000) {
    state = await handleReset();
  }

  const now = Date.now();

  if (state.status === 'running') {
    if (state.openEnded) {
      chrome.alarms.clear(TIMER_ALARM);
      chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
      await syncAction(state);
    } else {
      if (!Number.isFinite(state.endsAt)) {
        const remaining = remainingMs(state, now);
        state = {
          ...state,
          endsAt: now + remaining
        };
        await setTimer(state);
      }

      if (remainingMs(state, now) <= 0) {
        await finishTimer();
      } else {
        chrome.alarms.create(TIMER_ALARM, { when: state.endsAt });
        chrome.alarms.create(TICK_ALARM, { periodInMinutes: 1 });
        await syncAction(state);
      }
    }
  } else {
    await syncAction(state);
  }

  return getTimer();
}

/** Serialise concurrent reconcile requests (startup fires more than one). */
let reconcileQueue = Promise.resolve();

function reconcileTimer() {
  reconcileQueue = reconcileQueue
    .then(() => doReconcileTimer())
    .catch((error) => {
      console.error('Could not reconcile the timer.', error);
      return getTimer();
    });
  return reconcileQueue;
}

/* -------------------------------------------------------------------------- */
/* Events                                                                     */
/* -------------------------------------------------------------------------- */

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TIMER_ALARM) {
    finishTimer().catch((error) => console.error('Could not finish the timer.', error));
    return;
  }
  if (alarm.name === TICK_ALARM) {
    getTimer().then((state) => {
      if (state.status === 'running') {
        if (remainingMs(state) <= 0) {
          return finishTimer();
        }
        return syncAction(state);
      }
      chrome.alarms.clear(TICK_ALARM);
    }).catch(() => {});
  }
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  if (notificationId !== NOTIFICATION_ID) return;
  try {
    await chrome.notifications.clear(NOTIFICATION_ID);
  } catch (error) {
    // Ignore.
  }

  try {
    const state = await getTimer();
    const video = state.video;
    const tabs = await chrome.tabs.query({ url: '*://*.youtube.com/*' });
    let target = null;
    if (video && video.videoId) {
      target = tabs.find((tab) => tab.url && tab.url.includes(video.videoId)) || null;
    }
    if (target && target.id != null) {
      await chrome.tabs.update(target.id, { active: true });
      if (target.windowId != null) await chrome.windows.update(target.windowId, { focused: true });
    } else if (video && video.url) {
      await chrome.tabs.create({ url: video.url });
    }
  } catch (error) {
    console.warn('Could not focus the video tab.', error);
  }
});

function registerSidePanelBehavior() {
  try {
    if (!chrome.sidePanel || typeof chrome.sidePanel.setPanelBehavior !== 'function') return;
    const result = chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
    if (result && typeof result.catch === 'function') result.catch(() => {});
  } catch (error) {
    // Older Chrome: the action simply has no popup.
  }
}

chrome.runtime.onInstalled.addListener(() => {
  registerSidePanelBehavior();
  reconcileTimer().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  registerSidePanelBehavior();
  reconcileTimer().catch(() => {});
});

const HANDLERS = {
  'timer:get': () => getTimer(),
  'timer:start': (message) => handleStart(message),
  'timer:pause': () => handlePause(),
  'timer:resume': () => handleResume(),
  'timer:stop': (message) => handleStop(message),
  'timer:reconcile': () => reconcileTimer(),
  'timer:ack': () => handleAck(),
  'timer:reset': () => handleReset(),
  'meta:preview': () => previewActiveVideo()
};

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = message && HANDLERS[message.type];
  if (!handler) {
    sendResponse({
      ok: false,
      error: { code: 'UNKNOWN_MESSAGE', message: `Unknown message: ${message && message.type}` }
    });
    return false;
  }

  Promise.resolve()
    .then(() => handler(message, sender))
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => {
      console.error(`[${message.type}]`, error);
      sendResponse({
        ok: false,
        error: {
          code: error && error.code ? error.code : 'ERROR',
          message: (error && error.message) || 'Something went wrong.'
        }
      });
    });

  return true;
});

registerSidePanelBehavior();
reconcileTimer().catch(() => {});
