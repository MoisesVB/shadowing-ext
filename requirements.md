# English Shadowing Chrome Extension

## My Current Shadowing Workflow

I usually go to YouTube, browse my favorite channels (but it could be any channel), and pick a video to shadow. Once I start, I set a timer or stopwatch on my phone, smartwatch, or computer, and shadow the video until the timer goes off.

## What I Want

I want a Chrome extension that helps me track my shadowing sessions and the videos I practice with.

### 1. Timer

When I click the extension icon, it should open a panel with the timer at the top.

- Display a dynamic circular timer showing the remaining time.
- Show the remaining time clearly in the center.
- Include pause and resume functionality.
- Provide two predefined durations: **30 minutes and 1 hour**.
- Ideally, notify me when the session is finished and change the extension icon to indicate that the timer has completed.

The extension should have a **light theme**.

### 2. Shadowing Activity Heatmap

Below the timer, I want a GitHub-style activity heatmap showing the days I've practiced shadowing.

- Each day should display a visual indicator of how much time I spent shadowing.
- When hovering over a day, it should show the total shadowing time for that day.
- The heatmap should be based on my recorded sessions, not just whether I practiced that day.

### 3. Shadowing Session History

Below the heatmap, I want a log of the videos I've shadowed, organized by date.

Each entry should include:

- YouTube video link
- Video title
- Video thumbnail (stored locally, not just as a URL)
- Channel name
- Channel avatar/photo (stored locally, not just as a URL)
- Date of the session
- Duration of the shadowing session

Basically, I want to be able to look back at my shadowing history and see which videos I practiced with, when I practiced, and how long I spent on each one.

### 4. Storage

All this data should be stored locally in the Chrome extension, so I don't need a backend or account.

I believe IndexedDB would be a good option for storing this data, but I'm open to whatever storage solution makes the most sense for this use case.

### 5. YouTube Metadata and Image Storage

I want the extension to automatically retrieve the video and channel information from the YouTube page I'm currently watching.

For example, I believe these selectors might work for retrieving the channel information:

**Channel name:**
```javascript
document.querySelector('#owner #channel-name').innerText
```

**Channel avatar:**
```javascript
document.querySelector('#owner img').src
```

I'm not sure if these selectors are correct or reliable, so please verify them and suggest a better approach if necessary.

Also, I think it would be a good idea to associate channels with a unique ID and store their information separately, so we don't repeatedly save the same channel name and avatar for every video. Video/session records could reference the channel ID instead.

### 6. Reference Implementation

Please look inside the folder for another repository called **`everything`** and investigate how it handles saving YouTube videos and their associated metadata/images.

I'd like to follow a similar approach where applicable, especially for downloading and storing thumbnails and channel avatars locally rather than relying on external URLs.

## Additional Considerations

Feel free to suggest improvements to the architecture, storage structure, UI, or workflow if you think there are better approaches.

If anything is unclear or you need additional information from me before implementing this, please ask.