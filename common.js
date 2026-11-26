/*
 * Shared helpers for the Shadowing Timer extension.
 * Loaded by the service worker through importScripts() and by the side panel
 * through a <script> tag. Exposes a single global: ShadowingUtil.
 */
(function () {
  'use strict';

  const MONTHS_SHORT = [
    'Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
    'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'
  ];
  const MONTHS_LONG = [
    'January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'
  ];

  function pad2(value) {
    return String(value).padStart(2, '0');
  }

  function asDate(value) {
    if (value instanceof Date) return value;
    if (typeof value === 'number') return new Date(value);
    if (typeof value === 'string' && value) {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return new Date();
  }

  /** Local calendar day, e.g. "2026-11-25". Never uses UTC. */
  function localDateKey(value) {
    const date = asDate(value);
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function dateKeyToDate(key) {
    const parts = String(key || '').split('-').map(Number);
    return new Date(parts[0] || 1970, (parts[1] || 1) - 1, parts[2] || 1);
  }

  function startOfDay(value) {
    const date = asDate(value);
    return new Date(date.getFullYear(), date.getMonth(), date.getDate());
  }

  function addDays(value, amount) {
    const date = startOfDay(value);
    date.setDate(date.getDate() + amount);
    return date;
  }

  /** "mm:ss" or "h:mm:ss", rounded up so a running timer starts at its full value. */
  function formatClock(ms) {
    const totalSeconds = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    return hours > 0
      ? `${hours}:${pad2(minutes)}:${pad2(seconds)}`
      : `${pad2(minutes)}:${pad2(seconds)}`;
  }

  /** "0m", "45m", "1h", "1h 5m" */
  function formatDuration(ms) {
    const totalMinutes = Math.round((Number(ms) || 0) / 60000);
    if (totalMinutes <= 0) return '0m';
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    if (hours === 0) return `${minutes}m`;
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }

  function formatDateLong(key) {
    const date = dateKeyToDate(key);
    return `${MONTHS_LONG[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}`;
  }

  function formatDateShort(key, includeYear) {
    const date = dateKeyToDate(key);
    const base = `${MONTHS_SHORT[date.getMonth()]} ${date.getDate()}`;
    return includeYear ? `${base}, ${date.getFullYear()}` : base;
  }

  function formatTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function isYouTubeVideoId(id) {
    return !!id && /^[\w-]{5,}$/.test(id);
  }

  /** Extracts a video id from watch, shorts, live, embed and youtu.be URLs. */
  function youtubeVideoIdFromUrl(url) {
    if (!url) return null;
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      return null;
    }
    const host = parsed.hostname.replace(/^www\./, '').replace(/^m\./, '');
    if (host === 'youtu.be') {
      const id = parsed.pathname.split('/').filter(Boolean)[0];
      return isYouTubeVideoId(id) ? id : null;
    }
    if (host !== 'youtube.com' && !host.endsWith('.youtube.com')) return null;
    const fromQuery = parsed.searchParams.get('v');
    if (isYouTubeVideoId(fromQuery)) return fromQuery;
    const match = parsed.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]+)/);
    return match && isYouTubeVideoId(match[1]) ? match[1] : null;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  /**
   * YouTube sometimes puts a hidden second copy of the channel name inside
   * #channel-name, so textContent can be "Name Name". Collapse an exact
   * repetition and normalize whitespace.
   */
  function cleanChannelName(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    const words = text.split(' ');
    if (words.length >= 2 && words.length % 2 === 0) {
      const half = words.length / 2;
      const first = words.slice(0, half).join(' ');
      const second = words.slice(half).join(' ');
      if (first && first.toLocaleLowerCase() === second.toLocaleLowerCase()) {
        return first;
      }
    }
    return text;
  }

  self.ShadowingUtil = {
    MONTHS_SHORT,
    MONTHS_LONG,
    pad2,
    localDateKey,
    dateKeyToDate,
    startOfDay,
    addDays,
    formatClock,
    formatDuration,
    formatDateLong,
    formatDateShort,
    formatTime,
    youtubeVideoIdFromUrl,
    isYouTubeVideoId,
    clamp,
    cleanChannelName
  };
})();
