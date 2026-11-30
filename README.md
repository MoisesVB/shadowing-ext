# Shadowing Timer

A light-theme Chrome extension for shadowing practice: a circular timer, voice
recordings you can listen back to, a GitHub-style activity heatmap and a local
history of the YouTube videos you practiced with. Everything stays on your
machine — no account, no backend.

## Features

- **Daily goal timer** with 30-minute and 1-hour goals, pause/resume and a
  "Stop & save" action. Each new session starts from what is left of today's
  goal; once it is reached, extra practice runs as an open-ended stopwatch.
  The timer keeps running when the panel is closed or the browser restarts.
- **Voice takes** recorded while the timer runs: press **Record** / **Stop**,
  play the take back immediately, and keep the takes inside their session in
  History. Takes auto-stop at 30 seconds and are saved as audio blobs; any
  active take is also saved when the session ends.
- **Automatic video capture** from the active YouTube tab: title, channel,
  channel avatar, thumbnail and a stable channel ID. Images are downloaded and
  stored locally.
- **Activity heatmap** (6 months or 1 year) built from your recorded sessions,
  with a hover/focus tooltip showing the total time and session count per day.
- **Session history** grouped by date: clickable thumbnail and title, channel
  avatar and name, start time and duration. Delete individual sessions. Sessions
  with voice takes show a compact recordings badge that expands the takes inline;
  the current session appears as a live entry while it has takes.
- Titles that start with the channel name ("Artist - Song") are displayed
  without that redundant prefix; hover the title for the full original text.
- **Stats**: total practice time, current day streak, session count.
- **Export / import** of all data as a single JSON file (images and audio
  included as base64).
- **Completion feedback**: a notification, a green completed icon, a `✓` badge
  and a summary in the panel.

## Install

1. Open `chrome://extensions` in Chrome (or Chromium 114+).
2. Turn on **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Pin the extension, then click its icon. The side panel opens.

No build step is needed; the extension runs directly from these files.

## Usage

1. Open a YouTube video (watch, Shorts or live).
2. Open the side panel, pick a **30 min** or **1 hour daily goal**, and press
   **Start session**. The timer starts from what is left of today's goal (for
   example, 40 minutes after 20 minutes of practice). The video currently in the
   active tab is shown under the timer and attached automatically. Press `↻` if
   you opened the video after the panel.
3. Pause/resume as needed; paused time does not count toward the session.
4. While the timer runs, press **Record** (the red dot) and speak. Press
   **Stop** when the take is done, or let it stop automatically at 30 seconds;
   it is saved and appears in the **Last take** player under the timer and under
   that session in **History** (the recordings badge expands or collapses the
   takes). The timer keeps running the whole time.
5. The first time you record, Chrome often does not show a microphone prompt
   inside the side panel. The extension opens a small **Allow microphone** tab;
   allow access there once. After that, recording starts directly from the
   panel.
6. When the goal countdown ends you get a notification and the session is saved.
   Pressing **Stop & save** early also saves the elapsed time, as long as the
   session lasted at least one minute. An active take is stopped and saved when
   the session ends. Once the goal is reached, **Start extra session** runs an
   open-ended stopwatch for any bonus practice.
7. Review the heatmap and history below the timer; click a session's recordings
   badge to expand its takes.

Sessions started without a YouTube video are allowed; they will be listed
without video details, and their takes appear inside the session. If the session
is too short to save, the take appears as a “Session not saved” entry.

## Where the data lives

- **IndexedDB** database `ShadowingDB` (version 2):
  - `channels` — one record per channel (`channelId`, name, handle, avatar blob).
  - `videos` — one record per video (title, URL, thumbnail blob, channel).
  - `sessions` — one record per timer run (start/end, duration, local date key).
  - `recordings` — one record per voice take (audio blob, duration, start/end,
    video and session metadata).
- **`chrome.storage.local`**:
  - `timer` — the current timer state (timestamp based, survives restarts).
  - `prefs` — the daily goal and heatmap range.

Images are stored as blobs, not URLs. Thumbnails are saved at the highest
resolution YouTube offers (usually 1280×720, around 30 KB) with a 480×360
fallback, and channel avatars at 176×176. The extension requests
`unlimitedStorage` so history is not capped by the normal extension quota.

Audio takes are also blobs, recorded as Opus in WebM at about 32 kbps
(roughly 0.12 MB per 30-second take). Each take auto-stops at 30 seconds and can
be deleted individually.

Use **Export** in the panel footer to download a backup. **Import** merges the
file back in; channels, videos, sessions and recordings with the same IDs are
overwritten. Backups include the audio takes as base64, so they can be much
larger than before.

## How metadata is captured

When a session starts, the service worker injects a small function into the
active YouTube page's main world (`chrome.scripting.executeScript`,
`world: 'MAIN'`). It reads:

- `window.ytInitialPlayerResponse.videoDetails` → video id, title, channel id,
  author and thumbnail sizes;
- `window.ytInitialPlayerResponse.microformat` → channel handle;
- `window.ytInitialData` → the channel avatar and channel id from
  `videoOwnerRenderer`;
- the DOM as a fallback (`#owner #channel-name a`, `#owner #avatar img`,
  `#title h1 yt-formatted-string`, channel links), then `document.title`.

This avoids brittle "first image in `#owner`" logic and gives a stable
`UC…` channel id, so channels are stored once rather than duplicated per video.
Channel names are normalised as well: YouTube can render a hidden second copy
of the name inside `#channel-name`, so the extension reads the anchor (or the
first rendered line) instead of the container's `textContent`.

## Permissions

| Permission | Why |
|---|---|
| `sidePanel` | Hosts the timer/history UI |
| `storage` | Timer state and small preferences |
| `unlimitedStorage` | Local thumbnails, avatars and audio takes |
| `scripting` | Reads video/channel metadata from the YouTube page |
| `notifications` | Alerts you when the session ends |
| `alarms` | Finishes the timer even when the service worker sleeps |

Host permissions are limited to YouTube pages and the image hosts used for
thumbnails/avatars (`ytimg.com`, `ggpht.com`, `googleusercontent.com`).

Microphone access is not a manifest permission: Chrome asks for it at runtime.
Because the side panel suppresses that prompt, the first **Record** opens
`mic-permission.html` in a normal tab where you can allow access once. The
permission then applies to the extension origin and the side panel records
directly.

## Notes and limitations

- Chrome/Chromium **114 or newer** is required for the side panel API.
- A session is attributed to the local date on which it **started**; a session
  crossing midnight counts on the start day.
- The daily goal is the total of the current local day's saved sessions and
  resets at midnight. Sessions under one minute are not saved and do not reduce
  the remaining goal. A voice take is still kept in History even if its session
  is too short to save, as a “Session not saved” entry.
- A take stops automatically at **30 seconds**. That keeps takes short and makes
  them easy to compare one phrase at a time.
- If Chrome is closed when a timer ends, the session is finalised the next time
  Chrome starts (or when the panel is opened) and the notification appears then.
- YouTube redesigns its DOM regularly. The page-data route is the primary
  source, and the DOM fallbacks are kept up to date in `background.js`.
- Deleting a session does not delete the associated video or channel records;
  they are reused if you practice with them again. Voice takes stay in History;
  if their session is deleted, they appear as a “Session not saved” entry.
- Deleting a recording removes its audio from IndexedDB; it does not affect the
  session or video records.
- The timer is tied to one video per session (the video captured at start).
  Recordings made during that session are associated with the same video.
- Recording runs in the side panel. Keep the panel open while recording; closing
  it stops the microphone and the current take cannot be saved. The panel shows
  a reminder while the microphone is active.
- Audio is recorded from the microphone only, not mixed with the YouTube audio.
  Echo cancellation reduces bleed from speakers; headphones give the cleanest
  take.
- Recordings use the browser's Opus/WebM recorder (`.webm` files). Some desktop
  players may show an unknown duration for these files until they are played;
  the extension stores and displays its own duration.

## Development

- No bundler, framework or external library. Plain scripts:
  `common.js` (date/format helpers), `db.js` (IndexedDB), `background.js`
  (service worker), `panel.html/css/js` (side panel), `mic-permission.html/js`
  (one-time microphone permission page).
- After editing files, click the reload button on `chrome://extensions` and
  reopen the side panel. The database upgrades itself from version 1 to 2 the
  first time the new code runs; existing sessions and images are kept.
- To try a short timer without waiting 30 minutes, open the panel's DevTools
  console and run:

  ```js
  chrome.runtime.sendMessage({ type: 'timer:start', durationMs: 60000 })
  ```

  The service worker accepts durations from 1 minute to 6 hours.

### File layout

```
manifest.json
common.js
db.js
background.js
panel.html
panel.css
panel.js
mic-permission.html  one-time microphone permission page
mic-permission.js
icons/               idle and completed 16/32/48/128 PNGs
PLAN.md              architecture and build plan
```
