/*
 * One-time microphone permission page.
 *
 * Chrome suppresses getUserMedia prompts inside side panels, so the panel opens
 * this page in a normal tab the first time the user presses Record. Granting
 * access here applies to the whole extension origin, after which the side panel
 * can record directly.
 */
'use strict';

const allowBtn = document.getElementById('allowBtn');
const closeBtn = document.getElementById('closeBtn');
const statusEl = document.getElementById('permissionStatus');

function messageFor(error) {
  const name = error && error.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Microphone access was blocked. Open chrome://settings/content/microphone, find Shadowing Timer, set it to Allow, then try again.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No microphone was found. Connect a microphone and try again.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'The microphone is already in use by another application. Close it and try again.';
  }
  return (error && error.message) || 'Could not access the microphone.';
}

function closeSelf() {
  try {
    if (chrome && chrome.tabs && typeof chrome.tabs.getCurrent === 'function') {
      chrome.tabs.getCurrent((tab) => {
        if (tab && tab.id != null) chrome.tabs.remove(tab.id);
        else window.close();
      });
      return;
    }
  } catch (error) {
    // Fall through to window.close().
  }
  window.close();
}

async function requestAccess() {
  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    statusEl.dataset.state = 'error';
    statusEl.textContent = 'This browser does not support microphone recording.';
    return;
  }

  allowBtn.disabled = true;
  statusEl.dataset.state = 'pending';
  statusEl.textContent = 'Waiting for Chrome…';

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        channelCount: 1
      }
    });
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch (error) {
        // Ignore.
      }
    });

    statusEl.dataset.state = 'ok';
    statusEl.textContent = 'Microphone enabled. Closing this tab…';
    setTimeout(closeSelf, 900);
  } catch (error) {
    console.error('Microphone permission request failed.', error);
    statusEl.dataset.state = 'error';
    statusEl.textContent = messageFor(error);
    allowBtn.disabled = false;
  }
}

allowBtn.addEventListener('click', requestAccess);
closeBtn.addEventListener('click', closeSelf);
