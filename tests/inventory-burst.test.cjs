"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = readFileSync(path.resolve(__dirname, "../vendor/inventory-burst.js"), "utf8");

// Simulated media clock and JPEG encoder. No physical camera, network or storage.
function harness() {
  const root = new EventTarget();
  const doc = new EventTarget();
  const video = new EventTarget();
  const track = new EventTarget();
  const stream = { getTracks: () => [track] };
  const timers = new Set(), draws = [], requests = [];
  track.stopped = 0;
  track.stop = () => track.stopped++;
  root.document = doc;
  root.isSecureContext = true;
  root.navigator = { mediaDevices: { getUserMedia: async options => {
    requests.push(options);
    return stream;
  } } };
  Object.assign(video, {
    videoWidth: 1920, videoHeight: 1080, currentTime: 0, readyState: 4,
    play() { this.paused = false; return Promise.resolve(); },
    pause() { this.paused = true; }
  });
  const canvas = {
    getContext: () => ({ drawImage: (src, ...args) => {
      assert.equal(src, video);
      draws.push(args);
    } }),
    toDataURL: type => "data:" + type + ";base64," + btoa(String(video.image ?? video.currentTime))
  };
  doc.createElement = name => { assert.equal(name, "canvas"); return canvas; };
  vm.runInNewContext(source, {
    window: root, DOMException,
    setTimeout(fn, delay) { const timer = { fn, delay }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); }
  });
  const tick = async (ms = 200, advance = true) => {
    assert.equal(timers.size, 1);
    const [timer] = timers;
    assert.equal(timer.delay, ms);
    if (advance) video.currentTime += ms / 1000;
    timer.fn();
    await Promise.resolve();
  };
  const open = signal => root.InventoryBurst.open(video, signal);
  return { root, doc, video, stream, track, timers, canvas, draws, requests, tick, open };
}

test("burst requests only rear-facing video, waits for capture, and caps the long edge", async () => {
  const { video, stream, track, open, canvas, draws, requests, tick, timers } = harness();
  const camera = await open();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].video.facingMode.ideal, "environment");
  assert.equal(requests[0].audio, false);
  assert.equal(video.srcObject, stream);
  assert.ok(video.playsInline && video.muted && !video.paused);
  assert.equal(draws.length, 0);
  const capturing = camera.capture();
  await assert.rejects(camera.capture(), /already/);
  await tick();
  await tick();
  const results = await capturing;
  assert.equal(new Set(results).size, 3);
  assert.ok(results.every(frame => frame.startsWith("data:image/jpeg;base64,")));
  assert.deepEqual(draws, Array(3).fill([0, 0, 1600, 900]));
  assert.equal(canvas.width, 0);
  assert.equal(timers.size, 0);
  camera.close();
  camera.close();
  assert.equal(track.stopped, 1);
  assert.equal(video.srcObject, null);
  assert.ok(video.paused);
  await assert.rejects(camera.capture(), { name: "AbortError" });
});

test("burst counts distinct frames only and accepts two when a third is unavailable", async () => {
  const { video, open, tick, draws } = harness();
  video.videoWidth = 720;
  video.videoHeight = 1280;
  const reader = await open();
  const result = reader.capture();
  video.image = "same";
  for (let i = 0; i < 5; i++) await tick();
  assert.equal((await result).length, 2);
  assert.equal(draws.length, 6);
  assert.deepEqual(draws[0], [0, 0, 720, 1280]);
  reader.close();
});

test("a frozen media clock, repeated image, orientation change or failed encoding releases video", async () => {
  for (const mode of ["stalled", "same", "rotate", "flip", "encoding"]) {
    const { root, video, track, open, tick, canvas, draws, timers } = harness();
    root.screen = { orientation: { angle: 0 } };
    if (mode === "same") video.image = 1;
    if (mode === "encoding") canvas.toDataURL = () => "data:,";
    const reader = await open();
    const stopped = assert.rejects(reader.capture(), /did not change|orientation|unavailable/i);
    if (mode === "rotate") video.videoWidth = 1080;
    if (mode === "flip") root.screen.orientation.angle = 180;
    for (let i = 0; timers.size && i < 5; i++) await tick(200, mode !== "stalled");
    await stopped;
    if (mode === "stalled") assert.equal(draws.length, 1);
    assert.equal(track.stopped, 1);
    assert.equal(timers.size, 0);
  }
});

test("cancel, hide, navigation and camera shutdown interrupt an in-flight capture", async () => {
  for (const mode of ["capture", "preview", "hidden", "pagehide", "ended", "close"]) {
    const { root, doc, open, track, timers } = harness();
    const preview = new AbortController(), burst = new AbortController();
    const reader = await open(preview.signal);
    const stopped = assert.rejects(reader.capture(burst.signal), { name: "AbortError" });
    if (mode === "capture") burst.abort();
    if (mode === "preview") preview.abort();
    if (mode === "hidden") { doc.hidden = true; doc.dispatchEvent(new Event("visibilitychange")); }
    if (mode === "pagehide") root.dispatchEvent(new Event("pagehide"));
    if (mode === "ended") track.dispatchEvent(new Event("ended"));
    if (mode === "close") reader.close();
    await stopped;
    assert.equal(track.stopped, 1);
    assert.equal(timers.size, 0);
  }
});

test("cancelling or timing out while permission is pending also stops a late stream", async () => {
  for (const mode of ["cancel", "timeout"]) {
    const { root, track, stream, open, tick, video, timers } = harness();
    let grant;
    root.navigator.mediaDevices.getUserMedia = () => new Promise(resolve => { grant = resolve; });
    const abort = new AbortController();
    const stopped = assert.rejects(open(abort.signal), mode === "cancel" ? { name: "AbortError" } : /too long/);
    if (mode === "cancel") abort.abort();
    else await tick(30000);
    await stopped;
    grant(stream);
    await Promise.resolve();
    assert.equal(track.stopped, 1);
    assert.equal(video.srcObject, undefined);
    assert.equal(timers.size, 0);
  }
});

test("insecure pages and pre-aborted requests never start the camera, and a failed preview releases it", async () => {
  const { root, open, requests, track, video, timers } = harness();
  root.isSecureContext = false;
  await assert.rejects(open(), /single photo/);
  root.isSecureContext = true;
  await assert.rejects(open(AbortSignal.abort()), { name: "AbortError" });
  assert.equal(requests.length, 0);
  video.play = async () => { throw new Error("Playback denied"); };
  await assert.rejects(open(), /Playback denied/);
  assert.equal(track.stopped, 1);
  assert.equal(timers.size, 0);
});
