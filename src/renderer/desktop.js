'use strict';

const video = document.querySelector('video');
window.ready = new Promise((resolve) => {
  const timeout = setTimeout(() => resolve(false), 15000);
  video.onerror = () => resolve(false);
  video.onloadeddata = async () => {
    if (!Number.isFinite(video.duration) || video.duration <= 0 || video.duration > 61
        || !video.videoWidth || video.videoWidth > 3840 || video.videoHeight > 2160) {
      resolve(false);
      return;
    }
    try {
      await video.play();
      resolve(true);
    } catch {
      resolve(false);
    } finally {
      clearTimeout(timeout);
    }
  };
  video.src = new URLSearchParams(location.search).get('file');
});
