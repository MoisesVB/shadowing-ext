# Shadowing Timer — Build Plan

A Chrome (MV3) extension to track YouTube shadowing sessions with a circular timer,
a GitHub-style activity heatmap, and a local video history.

## Decisions

| Area | Choice |
|---|---|
| Surface | Chrome **side panel**, opened by the toolbar icon |
| Video link | **Auto-capture** the active YouTube tab when Start is pressed |
| Early stop | Save a **partial session** if active time ≥ 60 s |
| Daily goal | **30 m / 1 h** of saved practice per local day; each session starts from the remainder |
| Heatmap | **6M / 1Y toggle**, default 6 months, 1 year scrolls horizontally |
| Voice takes | **Record / Stop** in the timer card, auto-stop at **30 s**; Opus WebM blobs linked to the session video and shown inside History |
| Microphone permission | One-time normal tab (`mic-permission.html`) because side panels suppress getUserMedia prompts |
| Theme | Light only |
| Stack | Vanilla HTML/CSS/JS, MV3, IndexedDB — no build step, no libraries |

## Manifest

```json
{
  "manifest_version": 3,
  "permissions": ["sidePanel", "storage", "unlimitedStorage", "scripting",
                  "notifications", "alarms"],
  "host_permissions": [
    "*://*.youtube.com/*", "*://*.ytimg.com/*",
    "*://*.ggpht.com/*", "*://*.googleusercontent.com/*"
  ],
  "side_panel": { "default_path": "panel.html" },
  "background": { "service_worker": "background.js" }
}
```

`action` has `default_title` and icons but no popup. On install/startup:
`chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`.

## YouTube metadata capture (at Start)

1. Panel asks the service worker to start; the SW finds the active tab and
   checks it is a YouTube watch/shorts/live page.
2. `chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: readYouTubeMetadata })`:
   - Primary: `ytInitialPlayerResponse.videoDetails` → `videoId`, `title`,
     `author`, `channelId`, thumbnails;
     `microformat.playerMicroformatRenderer.ownerProfileUrl` → handle.
   - Avatar + channel ID: `ytInitialData` → `videoOwnerRenderer`
     (`thumbnail.thumbnails`, `title.runs[0].navigationEndpoint.browseEndpoint.browseId`).
   - Fallbacks: DOM selectors (`#owner #channel-name a`,
     `#owner #avatar img`, `#title h1 yt-formatted-string`,
     `/channel/UC…` links), then `og:title` / `document.title`.
   - Avatar URL upscaled (`=s88-` → `=s176-`).
3. SW downloads images and stores:
   - `channels`: upsert by `channelId`, avatar fetched only if missing.
   - `videos`: upsert by `videoId`, thumbnail fetched only if missing.
4. No YouTube tab → Start still works, the panel warns that the session will be
   saved without a video.

The user's selectors (`#owner #channel-name`, `#owner img`) still exist, but are
only used as fallbacks because the page data gives a stable channel ID and a
higher-resolution avatar.

## Timer engine

State in `chrome.storage.local.timer`:

```js
{
  status, openEnded, durationMs, sessionStartedAt, segmentStartedAt,
  accumulatedMs, endsAt, startedDateKey,
  video: { videoId, url, title, channelId, channelName } | null,
  finishedSessionId, lastCompleted, acknowledged
}
```

- Remaining = `durationMs - accumulatedMs - (running ? now - segmentStartedAt : 0)`.
- **Start** → capture metadata, upsert channel/video/images, create a one-off
  alarm at `endsAt`, badge shows minutes left. The panel asks the worker to run
  only what is left of today's goal (`goal − today's saved sessions`).
- **Open-ended extra practice** (`openEnded: true`, `durationMs: 0`) → after the
  goal is reached, Start runs a count-up stopwatch with no end alarm; it is
  saved when the user presses Stop & save.
- **Pause** → fold elapsed into `accumulatedMs`, clear alarms.
  **Resume** → new segment timestamps and alarm (or a tick alarm only when open).
- **Stop** → save partial session if ≥ 60 s, reset to idle, panel shows a toast.
- **Alarm** → save session, notify, swap to the completed icon, badge `✓`.
- **Missed alarm** (Chrome closed) → reconciled on SW startup and panel open;
  completion is idempotent.
- A 1-minute tick alarm refreshes the badge; paused shows `II`.
- Starting while a session runs prompts "Save & start over".

## Panel UI (top → bottom)

1. **Timer** — SVG ring, remaining goal in the center, 30m / 1h goal chips,
   Start; Pause / Resume + Stop while active; attached-video card with thumbnail,
   title, channel avatar/name and a refresh button; completed banner. Once the
   goal is reached the timer shows `00:00` and Start runs open-ended extra
   practice.
2. **Voice recorder** — a Record / Stop toggle under the ring with a live
   elapsed time and a pulsing indicator. It only appears while the timer is
   running or paused. Recording auto-stops at 30 seconds. The timer keeps
   running. After Stop, the take is saved and a **Last take** mini-player
   appears with play/pause and delete. Starting a new session, stopping the
   session or the timer completing automatically stops and saves an active take.
3. **Stats strip** — total practiced, current streak, sessions count.
4. **Heatmap** — 27 or 53 weeks (Monday-first), 5 intensity levels
   (1–9, 10–19, 20–39, 40–59, 60+ min), month labels, Mon/Wed/Fri labels,
   custom hover/focus tooltip with date, duration and session count,
   6M/1Y toggle.
5. **History** — grouped by date, newest first: clickable thumbnail, title,
   channel avatar + name, time, duration. A compact recordings badge on sessions
   with takes expands them inline (play, time, duration, delete), hidden by
   default. The active session appears as a live
   entry while it has takes; takes from unsaved short sessions appear as a
   “Session not saved” block. 30 entries per page with "Load more"; delete
   action; empty state.

Rendering is XSS-safe (`textContent` / DOM construction). Blob URLs are
revoked when the list re-renders. Images are lazy-loaded.

## Data model (IndexedDB `ShadowingDB`, v2)

```
channels  (keyPath: channelId)
  { channelId, name, handle, avatarBlob, avatarUrl, updatedAt }

videos    (keyPath: videoId, indexes: channelId, lastPracticedAt)
  { videoId, url, title, channelId, thumbnailBlob, thumbnailUrl,
    firstPracticedAt, lastPracticedAt, practiceCount }

sessions  (keyPath: id autoIncrement, indexes: dateKey, videoId, startedAt)
  { id, videoId, videoTitle, videoUrl, channelId, channelName,
    startedAt, endedAt, durationMs, dateKey, completed }

recordings (keyPath: id autoIncrement,
            indexes: videoId, dateKey, startedAt, sessionStartedAt)
  { id, videoId, videoTitle, videoUrl, channelId, channelName,
    sessionStartedAt, startedAt, endedAt, durationMs, dateKey,
    mimeType, sizeBytes, audioBlob }
```

- `dateKey` is a local `YYYY-MM-DD` computed at write time.
- A recording's `sessionStartedAt` matches the saved session's `startedAt`, so
  the session row can show its take count.
- Audio is Opus in WebM (about 32 kbps) with a 30-second auto-stop.
  WebM duration metadata can be missing; the UI displays the stored duration and
  uses a small seek workaround for playback.
- Session day attribution uses the **start date** (a session crossing midnight
  counts on the day it started).
- Blobs are rendered with `URL.createObjectURL` and revoked on re-render.
- `chrome.storage.local` holds only timer state and small UI preferences.

## Extras

- Delete a session from history (with confirmation).
- Delete a voice take from the last-take card or the session's take list.
- Export / import all data as JSON with base64 images and audio.
- Notification click focuses the original YouTube tab (or reopens the video).
- README with install, usage, permissions and limitations.

## Not in v1

Auto-pausing the timer when the YouTube video is paused, dark theme, cloud sync,
multiple videos per session, recording with the panel closed (offscreen
document), mixing the YouTube audio into the take, transcription/scoring.

## Files

```
manifest.json
common.js       shared date/format helpers + YouTube URL parsing
db.js           IndexedDB wrapper (channels, videos, sessions, export/import)
background.js   timer engine, alarms, metadata capture, images, icon/badge/notifications
panel.html      side panel markup
panel.css       light theme styles
panel.js        timer view, recorder, recordings, heatmap, history, settings
mic-permission.html  one-time microphone permission page
mic-permission.js
icons/          idle + completed 16/32/48/128 PNGs
README.md
PLAN.md
```

## Verification checklist

- Load unpacked; start/pause/resume/complete a timer (use the 1-minute dev
  duration by calling `timer:start` with `durationMs: 60000` if needed).
- Chrome restart mid-session → remaining time correct; expired session
  completes on launch.
- Close the YouTube tab mid-session → completion still saves the video.
- SPA navigation between videos → capture follows the current page.
- Non-YouTube tab, Shorts, live/premiere, unavailable video pages.
- Broken avatar/thumbnail fetch → placeholder, no crash.
- Heatmap totals match history; crossing midnight attributes to the start date.
- Export → clear → import restores channels, videos, sessions and recordings.
- First Record press with no mic permission → opens the permission tab; after
  allowing, Record works from the side panel.
- Record multiple takes in one session; the timer keeps running; a take
  auto-stops at 30 seconds; Stop saves a take; playback and delete
  work from the session's expanded take list.
- Stop & save or let the timer complete while recording → the take is saved
  automatically and the session row shows its recordings badge.
- Reopen the panel mid-session → the last take is shown and the live session's
  takes are still accessible in History.
- Delete the playing take → the player closes and the session take count updates.
- A session under one minute with a take → the take appears as “Session not
  saved” instead of disappearing.
- Database v1 → v2 upgrade keeps existing sessions and images.
