// Live camera frames stay in this page. Opening the camera and reading it are
// separate user actions, so a preview alone never captures a label.
(function (root) {
  "use strict";

  const cancelled = () => new DOMException("Camera closed.", "AbortError");
  const stopTracks = stream => stream.getTracks().forEach(track => track.stop());
  const screenAngle = () => root.screen?.orientation?.angle ?? root.orientation;

  async function open(video, signal) {
    const media = root.navigator?.mediaDevices;
    const doc = root.document;
    if (signal?.aborted || doc.hidden) throw cancelled();
    if (!root.isSecureContext || !media?.getUserMedia) {
      throw new Error("Live camera unavailable. Take a single photo or choose one instead.");
    }

    let stream, closed = false, capturing = false, pending;
    function onVisibility() { if (doc.hidden) close(); }
    function close() {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", close);
      doc.removeEventListener("visibilitychange", onVisibility);
      root.removeEventListener("pagehide", close);
      if (stream) {
        stream.getTracks().forEach(track => track.removeEventListener("ended", close));
        stopTracks(stream);
        if (video.srcObject === stream) {
          video.pause();
          video.srcObject = null;
        }
      }
      pending?.();
    }

    // Only one step is pending at a time. An OS permission prompt can outlive
    // the page's camera dialog, so cancellation must not wait for its answer.
    function wait(operation, ms) {
      return new Promise((resolve, reject) => {
        if (closed) return reject(cancelled());
        function finish(error, value) {
          if (pending !== cancel) return;
          pending = null;
          clearTimeout(timer);
          if (error) reject(error);
          else resolve(value);
        }
        const cancel = pending = () => finish(cancelled());
        const timer = setTimeout(() => finish(operation ? new Error("Camera took too long to start.") : null), ms);
        if (operation) operation.then(value => finish(null, value), error => finish(error || new Error("Camera unavailable.")));
      });
    }

    signal?.addEventListener("abort", close, { once: true });
    doc.addEventListener("visibilitychange", onVisibility);
    root.addEventListener("pagehide", close);
    try {
      await wait(media.getUserMedia({
        video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false
      }).then(result => {
        if (closed) stopTracks(result);
        else stream = result;
      }), 30000);
      if (closed) throw cancelled();
      stream.getTracks().forEach(track => track.addEventListener("ended", close));
      video.muted = true;
      video.playsInline = true;
      video.srcObject = stream;
      await wait(Promise.resolve(video.play()), 10000);
      for (let i = 0; !video.videoWidth || !video.videoHeight || video.readyState < 2; i++) {
        if (i >= 40) throw new Error("No camera preview. Try a single photo.");
        await wait(null, 50);
      }
      if (closed) throw cancelled();
    } catch (error) {
      close();
      throw error;
    }

    async function capture(cancelSignal) {
      if (capturing) throw new Error("A camera check is already in progress.");
      if (closed) throw cancelled();
      capturing = true;
      cancelSignal?.addEventListener("abort", close, { once: true });
      let canvas;
      try {
        if (cancelSignal?.aborted || doc.hidden) throw cancelled();
        const width = video.videoWidth, height = video.videoHeight, angle = screenAngle();
        canvas = doc.createElement("canvas");
        const scale = Math.min(1, 1600 / Math.max(width, height));
        canvas.width = Math.round(width * scale);
        canvas.height = Math.round(height * scale);
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx) throw new Error("Camera frames unavailable. Try a single photo.");
        const frames = new Set();
        let lastTime = -1;
        for (let i = 0; i < 6 && frames.size < 3; i++) {
          if (i) await wait(null, 200);
          if (closed || doc.hidden || video.srcObject !== stream) throw cancelled();
          if (video.videoWidth !== width || video.videoHeight !== height || screenAngle() !== angle) {
            throw new Error("Camera orientation changed. Hold the phone steady and try again.");
          }
          const time = video.currentTime;
          if (video.readyState < 2 || !(time > lastTime)) continue;
          lastTime = time;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const frame = canvas.toDataURL("image/jpeg", 0.93);
          if (!frame.startsWith("data:image/jpeg;base64,") || frame.length <= 23) {
            throw new Error("Camera image unavailable. Try a single photo.");
          }
          frames.add(frame);
        }
        if (frames.size < 2) throw new Error("Camera image did not change. Retake the photo or use a single image.");
        return [...frames];
      } catch (error) {
        close();
        throw error;
      } finally {
        capturing = false;
        cancelSignal?.removeEventListener("abort", close);
        if (canvas) canvas.width = canvas.height = 0;
      }
    }
    return { close, capture };
  }

  root.InventoryBurst = { open };
})(typeof window === "object" ? window : globalThis);
