"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const link = require("../vendor/inventory-label-link.js");
const source = readFileSync(path.join(__dirname, "../vendor/inventory-label-link.js"), "utf8");
const settings = { url: "https://yxrqclpcggymogksaksx.supabase.co", anonKey: "mock-key" };

// The script runs in a browser-like global with real Web Crypto and no network access.
function harness() {
  const sockets = [], timers = new Set();
  const timer = fn => { timers.add(fn); return fn; };
  const cancel = fn => timers.delete(fn);
  class Socket {
    constructor(url) {
      this.url = url;
      this.frames = [];
      sockets.push(this);
    }
    send(data) { this.frames.push(JSON.parse(data)); }
    receive(frame) { this.onmessage({ data: JSON.stringify(frame) }); }
    reply(to, status = "ok") {
      this.receive({ event: "phx_reply", topic: to.topic, ref: to.ref, payload: { status } });
    }
    close() { this.closed = true; }
  }
  const window = { WebSocket: Socket, crypto };
  vm.runInNewContext(source, { window, TextEncoder, TextDecoder, DOMException, atob, btoa,
    setTimeout: timer, clearTimeout: cancel, setInterval: timer, clearInterval: cancel });
  const api = window.InventoryLabelLink;
  async function start(code, options = {}) {
    const n = sockets.length;
    const ready = api.connect({ ...settings, code, ...options });
    while (!sockets[n]) await new Promise(resolve => setImmediate(resolve));
    const ws = sockets[n];
    ws.onopen();
    return { ws, ready, join: ws.frames[0] };
  }
  async function join(code, options) {
    const peer = await start(code, options);
    peer.ws.reply(peer.join);
    return { ...peer, ...(await peer.ready) };
  }
  return { sockets, timers, api, start, join };
}

test("link codes and settings are checked before opening a socket", async () => {
  const { api, sockets } = harness();
  const code = link.newCode();
  assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$/);
  assert.notEqual(code, api.newCode());
  assert.equal(api.normalizeCode(code.toLowerCase().replaceAll("-", " ")), code.replaceAll("-", ""));
  for (const bad of [null, "", code.slice(1), "O" + code.slice(1), "!" + code.slice(1), code + "Z"]) {
    assert.equal(link.normalizeCode(bad), "");
    await assert.rejects(api.connect({ ...settings, code: bad }), /24 characters/);
  }
  await assert.rejects(api.connect({ ...settings, code, url: settings.url + ".example.org" }), /settings/);
  await assert.rejects(api.connect({ ...settings, code, signal: AbortSignal.abort() }), { name: "AbortError" });
  assert.equal(sockets.length, 0);
});

test("one encrypted frame carries a full-sized crop and an encrypted answer", { timeout: 5000 }, async () => {
  const { api, join, timers } = harness();
  const code = api.newCode();
  const crop = { id: "example-request", data: Buffer.alloc(120 * 1024, 42).toString("base64") };
  const answer = { id: crop.id, result: "B20202" };
  const pcMessage = Promise.withResolvers(), phoneMessage = Promise.withResolvers();
  const phone = await join(code, { onMessage: phoneMessage.resolve });
  const pc = await join(link.normalizeCode(code), { onMessage: pcMessage.resolve });
  const url = new URL(phone.ws.url);
  assert.equal(url.origin, settings.url.replace("https:", "wss:"));
  assert.equal(url.pathname, "/realtime/v1/websocket");
  assert.equal(url.searchParams.get("vsn"), "1.0.0");
  assert.equal(url.searchParams.get("apikey"), settings.anonKey);
  assert.equal(phone.join.event, "phx_join");
  assert.equal(phone.join.ref, phone.join.join_ref);
  assert.deepEqual(phone.join.payload.config, { broadcast: { self: false, ack: false }, presence: { enabled: false } });
  assert.equal(phone.join.topic, pc.join.topic);
  assert.match(phone.join.topic, /^realtime:label-[a-f0-9]{64}$/);
  await phone.send(crop);
  assert.equal(phone.ws.frames.length, 2);
  const frame = phone.ws.frames[1];
  assert.equal(frame.event, "broadcast");
  assert.equal(frame.join_ref, phone.join.ref);
  assert.equal(frame.topic, pc.join.topic);
  assert.ok(Buffer.byteLength(JSON.stringify(frame)) < 256000);
  const wire = JSON.stringify(phone.ws.frames);
  for (const secret of [code, link.normalizeCode(code), crop.id, crop.data.slice(0, 30), settings.anonKey]) {
    assert.ok(!wire.includes(secret));
  }
  pc.ws.receive(frame);
  assert.equal(JSON.stringify(await pcMessage.promise), JSON.stringify(crop));
  await pc.send(answer);
  const reply = pc.ws.frames[1];
  assert.ok(!JSON.stringify(reply).includes(answer.result));
  phone.ws.receive(reply);
  assert.equal(JSON.stringify(await phoneMessage.promise), JSON.stringify(answer));
  await pc.send(answer);
  assert.notEqual(reply.payload.payload.iv, pc.ws.frames[2].payload.payload.iv);
  await assert.rejects(phone.send({ data: "x".repeat(165 * 1024) }), /too large/);
  assert.equal(phone.ws.frames.length, 2);
  phone.close();
  pc.close();
  assert.equal(timers.size, 0);
  await assert.rejects(phone.send(crop), /closed/);
});

test("unrelated, malformed and unauthenticated broadcasts never reach the app", { timeout: 5000 }, async () => {
  const { api, join } = harness();
  const seen = [], done = Promise.withResolvers();
  const code = api.newCode();
  const pc = await join(code, { onMessage(obj) { seen.push(obj.id); if (obj.id === "valid") done.resolve(); } });
  const other = await join(api.newCode()), phone = await join(code);
  assert.notEqual(other.join.topic, pc.join.topic);
  await other.send({ id: "other" });
  pc.ws.receive({ ...other.ws.frames[1], topic: pc.join.topic });
  await phone.send({ id: "changed" });
  const frame = phone.ws.frames[1];
  pc.ws.receive({ ...frame, topic: other.join.topic });
  const encrypted = frame.payload.payload;
  encrypted.data = (encrypted.data[0] === "A" ? "B" : "A") + encrypted.data.slice(1);
  pc.ws.receive(frame);
  pc.ws.receive({ ...frame, payload: { ...frame.payload, payload: { id: "forged" } } });
  pc.ws.onmessage({ data: "{" });
  pc.ws.onmessage({ data: "x".repeat(260000) });
  await phone.send({ id: "valid" });
  pc.ws.receive(phone.ws.frames[2]);
  await done.promise;
  assert.deepEqual(seen, ["valid"]);
  other.close();
  pc.close();
  phone.close();
});

test("join rejection, timeout, cancellation and disconnect release the socket and timers", { timeout: 5000 }, async () => {
  const { api, start, join, timers, sockets } = harness();
  const code = api.newCode(), errors = [];
  const onClose = err => errors.push(err.message);
  const denied = await start(code, { onClose });
  denied.ws.reply(denied.join, "error");
  await assert.rejects(denied.ready, /disconnected/);
  const late = await start(code, { onClose });
  late.ws.reply({ ...late.join, ref: "wrong" });
  [...timers][0]();
  await assert.rejects(late.ready, /timed out/);
  const pendingAbort = new AbortController();
  const pending = await start(code, { signal: pendingAbort.signal, onClose });
  pendingAbort.abort();
  await assert.rejects(pending.ready, { name: "AbortError" });
  const activeAbort = new AbortController();
  const active = await join(code, { signal: activeAbort.signal, onClose });
  activeAbort.abort();
  active.close();
  assert.deepEqual(errors, []);
  const lost = await join(code, { onClose });
  const heartbeat = [...timers][0];
  heartbeat();
  const beat = lost.ws.frames[1];
  assert.equal(beat.event, "heartbeat");
  assert.equal(beat.topic, "phoenix");
  lost.ws.reply(beat);
  heartbeat();
  assert.equal(lost.ws.frames.length, 3);
  heartbeat();
  lost.close();
  const stopped = await join(code, { onClose });
  stopped.ws.receive({ topic: stopped.join.topic, event: "phx_error" });
  const dropped = await join(code, { onClose });
  dropped.ws.onclose();
  assert.equal(errors.length, 3);
  assert.equal(timers.size, 0);
  assert.ok(sockets.every(ws => ws.closed && !ws.onmessage));
});
