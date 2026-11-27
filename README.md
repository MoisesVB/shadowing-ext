# Shadowing Timer

A light-theme Chrome extension for shadowing practice: a circular timer, a
GitHub-style activity heatmap and a local history of the YouTube videos you
practiced with. Everything stays on your machine — no account, no backend.

## Features

- **Daily goal timer** with 30-minute and 1-hour goals, pause/resume and a
  "Stop & save" action. Each new session starts from what is left of today's
  goal; once it is reached, extra practice runs as an open-ended stopwatch.
  The timer keeps running when the panel is closed or the browser restarts.
- **Automatic video capture** from the active YouTube tab: title, channel,
  channel avatar, thumbnail and a stable channel ID. Images are downloaded and
  stored locally.
- **Activity heatmap** (6 months or 1 year) built from your recorded sessions,
  with a hover/focus tooltip showing the total time and session count per day.
- **Session history** grouped by date: clickable thumbnail and title, channel
  avatar and name, start time and duration. Delete individual sessions.
- Titles that start with the channel name ("Artist - Song") are displayed
  without that redundant prefix; hover the title for the full original text.
- **Stats**: total practice time, current day streak, session count.
- **Export / import** of all data as a single JSON file (images included as
  base64).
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
4. When the goal countdown ends you get a notification and the session is saved.
   Pressing **Stop & save** early also saves the elapsed time, as long as the
   session lasted at least one minute. Once the goal is reached, **Start extra
   session** runs an open-ended stopwatch for any bonus practice.
5. Review the heatmap and history below the timer.

Sessions started without a YouTube video are allowed; they will be listed
without video details.

## Where the data lives

- **IndexedDB** database `ShadowingDB`:
  - `channels` — one record per channel (`channelId`, name, handle, avatar blob).
  - `videos` — one record per video (title, URL, thumbnail blob, channel).
  - `sessions` — one record per timer run (start/end, duration, local date key).
- **`chrome.storage.local`**:
  - `timer` — the current timer state (timestamp based, survives restarts).
  - `prefs` — the daily goal and heatmap range.

Images are stored as blobs, not URLs. Thumbnails are saved at the highest
resolution YouTube offers (usually 1280×720, around 30 KB) with a 480×360
fallback, and channel avatars at 176×176. The extension requests
`unlimitedStorage` so history is not capped by the normal extension quota.

Use **Export** in the panel footer to download a backup. **Import** merges the
file back in; channels, videos and sessions with the same IDs are overwritten.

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
| `unlimitedStorage` | Local thumbnails and avatars |
| `scripting` | Reads video/channel metadata from the YouTube page |
| `notifications` | Alerts you when the session ends |
| `alarms` | Finishes the timer even when the service worker sleeps |

Host permissions are limited to YouTube pages and the image hosts used for
thumbnails/avatars (`ytimg.com`, `ggpht.com`, `googleusercontent.com`).

## Notes and limitations

- Chrome/Chromium **114 or newer** is required for the side panel API.
- A session is attributed to the local date on which it **started**; a session
  crossing midnight counts on the start day.
- The daily goal is the total of the current local day's saved sessions and
  resets at midnight. Sessions under one minute are not saved and do not reduce
  the remaining goal.
- If Chrome is closed when a timer ends, the session is finalised the next time
  Chrome starts (or when the panel is opened) and the notification appears then.
- YouTube redesigns its DOM regularly. The page-data route is the primary
  source, and the DOM fallbacks are kept up to date in `background.js`.
- Deleting a session does not delete the associated video or channel records;
  they are reused if you practice with them again.
- The timer is tied to one video per session (the video captured at start).

## Development

- No bundler, framework or external library. Plain scripts:
  `common.js` (date/format helpers), `db.js` (IndexedDB), `background.js`
  (service worker), `panel.html/css/js` (side panel).
- After editing files, click the reload button on `chrome://extensions` and
  reopen the side panel.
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
icons/            idle and completed 16/32/48/128 PNGs
PLAN.md           architecture and build plan
```
