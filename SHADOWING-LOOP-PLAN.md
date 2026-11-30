# Shadowing Loop — Simple Plan

## The goal

Speak English with a native-like flow, rhythm and accent.

Consistency is already handled. This plan is not about streaks, scores or more
tracking. It is about making the practice loop better: hear it, say it, hear
yourself, compare, adjust.

## The idea in one sentence

While the timer runs, the extension keeps the last 30 seconds of the video's
sound in memory, like a dashcam. When you pause to repeat a sentence, it records
you, plays your voice back, then plays the same piece of the original. You hear
the difference and try again. One small clip per day is kept.

## What happens, step by step

1. **You start the session.** The timer runs and the video plays. The extension
   keeps the last 30 seconds of the video's audio in memory. Nothing is written
   to disk.
2. **You hear a sentence and pause.** The phrase is frozen at that moment.
3. **You repeat the sentence out loud.** The microphone turns on only now, and
   stops when you are done. The recording is capped at 30 seconds.
4. **You press play (or stop).** Your take plays automatically. Then the same
   number of seconds of the original plays, cut from just before you paused.
   The video stays paused while this happens.
5. **You press play and continue.** Nothing else is stored for that repeat.
6. **Today's clip is updated.** Each pause replaces the day's clip with the
   latest pair: your voice + the original. So there is always exactly one clip
   per day, and closing the panel cannot lose it.

## What gets saved

- Exactly **one clip per day**, containing your voice and the original.
- About **120 KB per day**, so roughly **44 MB per year**.
- The **last completed pause of the day** wins.
- No hour-long recordings, ever.

## What the panel shows

- Two waveforms, lined up: yours on top, the original below.
- Three plain facts:
  - **Speed** — syllables per second.
  - **Pauses** — how many, and how long.
  - **Pitch** — how high and low your voice goes.
- Play buttons: **mine**, **original**, **both**.
- No grades, no scores, no "you are 73% native". You decide.

**Honest limit:** "linking" (words running together) can only be shown as a
rough measure of how often your speech runs without pauses. Telling you that
you did not blend two specific words would need speech recognition, which we
are not using.

## What we will not build

- No cloud, no external APIs, no uploads.
- No hour-long files, no saving every repeat.
- No accent scores or phoneme-level feedback.
- No shortcut for talking along with the video in the first version. You chose
  pause-and-repeat, so that is what we build first.
- No overlay on the video. The side panel is the only place.
- No auto-pausing of the timer. A paused video while you repeat is still
  practice.

## Decisions already made

- **Mode:** pause and repeat. Speaking along with the video is optional later.
- **Microphone:** live only while you repeat, not for the whole session.
- **Playback:** your take first, then the original, automatically.
- **Original length:** the same length as your take.
- **Storage:** one clip per day, your voice + the original.
- **Analysis:** local only. Rhythm, pace and pitch are real; linking is a proxy.
- **Headphones:** used, so the video's sound does not bleed into your take.

## Things that could go wrong

These are the risks to test before building the rest:

1. **Can the extension listen to the tab from the side panel?** Chrome shows a
   capture indicator, and capture stops if the side panel closes or the tab
   navigates. This is the make-or-break question.
2. **Can we still hear the original after you pause?** It has to come from the
   30-second memory buffer, not from restarting the video.
3. **Can we detect pause and play reliably?** We need a small helper inside the
   YouTube page that tells the panel when the video pauses or resumes.
4. **Microphone startup.** It takes about 0.2 seconds to start. If you speak
   instantly, the first sound could be clipped. We trim the silence anyway, and
   the panel shows a recording dot.
5. **Switching tabs or videos.** The buffer must reset when the video changes so
   clips never mix two videos.

## Build order

Do these in order, and stop if step 1 fails.

1. **Proof of concept:** capture the tab's audio and your microphone in the side
   panel. Pause the video and prove the audio from just before the pause is
   still there and can be played back.
2. **Pause detection:** notice pause and play from the YouTube page.
3. **The loop:** start the mic on pause, stop it on resume, trim the silence,
   cut the matching piece of the original.
4. **Playback and saving:** play your take, then the original; save one clip per
   day.
5. **The comparison view:** two waveforms, speed, pauses and pitch.
6. **Edge cases:** no speech, tab switch, video change, panel closed, mic
   permission missing.

## A plain example

You are watching a video. The speaker says: *"I've been meaning to call you."*

You pause. The extension keeps those three seconds. You say the sentence. You
press play. You hear yourself say it, then you hear the speaker say it. You
notice you rushed the last words. You try again on the next sentence. At the end
of the day, one clip remains: you and the speaker, side by side. Next month, you
can still hear today.
