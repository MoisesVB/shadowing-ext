/*
 * Local IndexedDB storage for the Shadowing Timer extension.
 *
 * Stores:
 *   channels    keyPath channelId
 *   videos      keyPath videoId, indexes channelId / lastPracticedAt
 *   sessions    keyPath id (autoIncrement), indexes dateKey / videoId / startedAt
 *   recordings  keyPath id (autoIncrement), indexes videoId / dateKey / startedAt /
 *               sessionStartedAt
 *
 * Loaded by the service worker (importScripts) and by the side panel.
 * Exposes a single global: ShadowingDB.
 */
(function () {
  'use strict';

  const DB_NAME = 'ShadowingDB';
  const DB_VERSION = 2;
  const STORE_NAMES = ['channels', 'videos', 'sessions', 'recordings'];

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      let request;
      try {
        request = indexedDB.open(DB_NAME, DB_VERSION);
      } catch (error) {
        reject(error);
        return;
      }

      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('channels')) {
          db.createObjectStore('channels', { keyPath: 'channelId' });
        }
        if (!db.objectStoreNames.contains('videos')) {
          const videos = db.createObjectStore('videos', { keyPath: 'videoId' });
          videos.createIndex('channelId', 'channelId', { unique: false });
          videos.createIndex('lastPracticedAt', 'lastPracticedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('sessions')) {
          const sessions = db.createObjectStore('sessions', {
            keyPath: 'id',
            autoIncrement: true
          });
          sessions.createIndex('dateKey', 'dateKey', { unique: false });
          sessions.createIndex('videoId', 'videoId', { unique: false });
          sessions.createIndex('startedAt', 'startedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('recordings')) {
          const recordings = db.createObjectStore('recordings', {
            keyPath: 'id',
            autoIncrement: true
          });
          recordings.createIndex('videoId', 'videoId', { unique: false });
          recordings.createIndex('dateKey', 'dateKey', { unique: false });
          recordings.createIndex('startedAt', 'startedAt', { unique: false });
          recordings.createIndex('sessionStartedAt', 'sessionStartedAt', { unique: false });
        }
      };

      request.onerror = () => reject(request.error || new Error('Could not open IndexedDB'));
      request.onblocked = () => {};
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };
    }).catch((error) => {
      dbPromise = null;
      throw error;
    });

    return dbPromise;
  }

  /**
   * Runs a single request inside its own transaction. Keeping one request per
   * transaction avoids TransactionInactiveError on long async chains and is
   * plenty for this data set.
   */
  async function withStore(storeName, mode, operation) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      let transaction;
      try {
        transaction = db.transaction(storeName, mode);
      } catch (error) {
        reject(error);
        return;
      }

      let request;
      try {
        request = operation(transaction.objectStore(storeName));
      } catch (error) {
        reject(error);
        return;
      }

      let result;
      request.onsuccess = () => {
        result = request.result;
      };
      request.onerror = () => reject(request.error || new Error('IndexedDB request failed'));
      transaction.oncomplete = () => resolve(result);
      transaction.onerror = () => reject(transaction.error || new Error('IndexedDB transaction failed'));
      transaction.onabort = () => reject(transaction.error || new Error('IndexedDB transaction aborted'));
    });
  }

  async function blobToDataUrl(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const chunkSize = 0x8000;
    let binary = '';
    for (let i = 0; i < bytes.length; i += chunkSize) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
    }
    return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
  }

  function dataUrlToBlob(dataUrl) {
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) {
      throw new Error('Invalid data URL');
    }
    const comma = dataUrl.indexOf(',');
    const header = dataUrl.slice(0, comma);
    const body = dataUrl.slice(comma + 1);
    const mimeMatch = header.match(/data:([^;]+)/);
    const mime = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
    const binary = atob(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }

  const api = {
    openDB,

    /* ---------------------------------------------------------------- channels */

    async getChannel(channelId) {
      if (!channelId) return null;
      return withStore('channels', 'readonly', (store) => store.get(channelId));
    },

    async putChannel(channel) {
      return withStore('channels', 'readwrite', (store) => store.put(channel));
    },

    async getAllChannels() {
      return withStore('channels', 'readonly', (store) => store.getAll());
    },

    /* ------------------------------------------------------------------ videos */

    async getVideo(videoId) {
      if (!videoId) return null;
      return withStore('videos', 'readonly', (store) => store.get(videoId));
    },

    async putVideo(video) {
      return withStore('videos', 'readwrite', (store) => store.put(video));
    },

    async getAllVideos() {
      return withStore('videos', 'readonly', (store) => store.getAll());
    },

    async getVideosByChannel(channelId) {
      if (!channelId) return [];
      return withStore('videos', 'readonly', (store) => store.index('channelId').getAll(channelId));
    },

    async touchVideo(videoId) {
      const video = await api.getVideo(videoId);
      if (!video) return null;
      video.lastPracticedAt = new Date().toISOString();
      video.practiceCount = (Number(video.practiceCount) || 0) + 1;
      await api.putVideo(video);
      return video;
    },

    /* ---------------------------------------------------------------- sessions */

    async addSession(session) {
      return withStore('sessions', 'readwrite', (store) => store.add(session));
    },

    async putSession(session) {
      return withStore('sessions', 'readwrite', (store) => store.put(session));
    },

    async getSession(id) {
      return withStore('sessions', 'readonly', (store) => store.get(id));
    },

    async getAllSessions() {
      const sessions = await withStore('sessions', 'readonly', (store) => store.getAll());
      return sessions.sort((a, b) => {
        const left = a.startedAt || '';
        const right = b.startedAt || '';
        if (left !== right) return right.localeCompare(left);
        return (b.id || 0) - (a.id || 0);
      });
    },

    async getSessionsByDateRange(startKey, endKey) {
      if (!startKey || !endKey) return [];
      return withStore('sessions', 'readonly', (store) =>
        store.index('dateKey').getAll(IDBKeyRange.bound(startKey, endKey))
      );
    },

    async getSessionsForVideo(videoId) {
      return withStore('sessions', 'readonly', (store) =>
        store.index('videoId').getAll(videoId)
      );
    },

    async getSessionsByStartedAt(startedAt) {
      if (!startedAt) return [];
      return withStore('sessions', 'readonly', (store) =>
        store.index('startedAt').getAll(startedAt)
      );
    },

    async deleteSession(id) {
      return withStore('sessions', 'readwrite', (store) => store.delete(id));
    },

    /* -------------------------------------------------------------- recordings */

    async addRecording(recording) {
      return withStore('recordings', 'readwrite', (store) => store.add(recording));
    },

    async putRecording(recording) {
      return withStore('recordings', 'readwrite', (store) => store.put(recording));
    },

    async getRecording(id) {
      return withStore('recordings', 'readonly', (store) => store.get(id));
    },

    async getAllRecordings() {
      const recordings = await withStore('recordings', 'readonly', (store) => store.getAll());
      return recordings.sort((a, b) => {
        const left = a.startedAt || '';
        const right = b.startedAt || '';
        if (left !== right) return right.localeCompare(left);
        return (b.id || 0) - (a.id || 0);
      });
    },

    async getRecordingsForVideo(videoId) {
      if (!videoId) return [];
      return withStore('recordings', 'readonly', (store) =>
        store.index('videoId').getAll(videoId)
      );
    },

    async getRecordingsForSession(sessionStartedAt) {
      if (!sessionStartedAt) return [];
      return withStore('recordings', 'readonly', (store) =>
        store.index('sessionStartedAt').getAll(sessionStartedAt)
      );
    },

    async getRecordingsByDateRange(startKey, endKey) {
      if (!startKey || !endKey) return [];
      return withStore('recordings', 'readonly', (store) =>
        store.index('dateKey').getAll(IDBKeyRange.bound(startKey, endKey))
      );
    },

    async deleteRecording(id) {
      return withStore('recordings', 'readwrite', (store) => store.delete(id));
    },

    async clearAll() {
      for (const name of STORE_NAMES) {
        await withStore(name, 'readwrite', (store) => store.clear());
      }
    },

    /* ---------------------------------------------------------- export / import */

    async exportAll() {
      const [channels, videos, sessions, recordings] = await Promise.all([
        api.getAllChannels(),
        api.getAllVideos(),
        api.getAllSessions(),
        api.getAllRecordings()
      ]);

      const exportedChannels = [];
      for (const channel of channels) {
        exportedChannels.push({
          ...channel,
          avatarBlob: channel.avatarBlob ? await blobToDataUrl(channel.avatarBlob) : null
        });
      }

      const exportedVideos = [];
      for (const video of videos) {
        exportedVideos.push({
          ...video,
          thumbnailBlob: video.thumbnailBlob ? await blobToDataUrl(video.thumbnailBlob) : null
        });
      }

      const exportedRecordings = [];
      for (const recording of recordings) {
        exportedRecordings.push({
          ...recording,
          audioBlob: recording.audioBlob ? await blobToDataUrl(recording.audioBlob) : null
        });
      }

      return {
        app: 'shadowing-ext',
        version: 2,
        exportedAt: new Date().toISOString(),
        channels: exportedChannels,
        videos: exportedVideos,
        sessions,
        recordings: exportedRecordings
      };
    },

    async importAll(input) {
      const data = typeof input === 'string' ? JSON.parse(input) : input;
      if (!data || !Array.isArray(data.sessions)) {
        throw new Error('Invalid backup file');
      }

      let channels = 0;
      let videos = 0;
      let sessions = 0;
      let recordings = 0;

      for (const raw of data.channels || []) {
        const channel = { ...raw };
        if (!channel.channelId) continue;
        if (typeof channel.avatarBlob === 'string' && channel.avatarBlob.startsWith('data:')) {
          channel.avatarBlob = dataUrlToBlob(channel.avatarBlob);
        } else if (typeof channel.avatarBlob === 'string') {
          channel.avatarBlob = null;
        }
        await api.putChannel(channel);
        channels++;
      }

      for (const raw of data.videos || []) {
        const video = { ...raw };
        if (!video.videoId) continue;
        if (typeof video.thumbnailBlob === 'string' && video.thumbnailBlob.startsWith('data:')) {
          video.thumbnailBlob = dataUrlToBlob(video.thumbnailBlob);
        } else if (typeof video.thumbnailBlob === 'string') {
          video.thumbnailBlob = null;
        }
        await api.putVideo(video);
        videos++;
      }

      for (const raw of data.sessions) {
        const session = { ...raw };
        if (session.id === undefined || session.id === null) {
          await api.addSession(session);
        } else {
          await api.putSession(session);
        }
        sessions++;
      }

      for (const raw of data.recordings || []) {
        const recording = { ...raw };
        if (typeof recording.audioBlob === 'string' && recording.audioBlob.startsWith('data:')) {
          recording.audioBlob = dataUrlToBlob(recording.audioBlob);
        } else if (typeof recording.audioBlob === 'string') {
          recording.audioBlob = null;
        }
        if (!recording.audioBlob) continue;
        if (recording.id === undefined || recording.id === null) {
          await api.addRecording(recording);
        } else {
          await api.putRecording(recording);
        }
        recordings++;
      }

      return { channels, videos, sessions, recordings };
    },

    blobToDataUrl,
    dataUrlToBlob
  };

  self.ShadowingDB = api;
})();
