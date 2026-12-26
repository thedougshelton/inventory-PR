"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readLabel, checkModel } = require("../tools/label-vision.cjs");
const { startReader } = require("../tools/label-pc.cjs");

// Tiny grayscale JPEG. Inference is always simulated.
const bytes = Buffer.from([
  255,216, 255,219,0,67,0, ...Array(64).fill(1),
  255,192,0,11,8,0,1,0,1,1,1,17,0,
  255,196,0,38, 0,1,...Array(16).fill(0), 16,1,...Array(16).fill(0),
  255,218,0,8,1,1,0,0,63,0, 63, 255,217
]);
const crop = { jpeg: bytes.toString("base64"), orientation: "horizontal" };
const installed = { name: "gemma4:12b", size: 500 };
const vision = { capabilities: ["completion", "vision"] };

function mock({ tags = { models: [installed] }, show = vision, reading = "clear", code = "B01234", chat } = {}) {
  const calls = [];
  const fetcher = async (address, options) => {
    calls.push({ address, options });
    if (address.endsWith("/api/tags")) return Response.json(tags);
    if (address.endsWith("/api/show")) return Response.json(show);
    if (address.endsWith("/api/chat")) return Response.json(chat ?? {
      done: true, done_reason: "stop", message: { content: JSON.stringify({ reading, code }) }
    });
    throw new Error("Unexpected route");
  };
  return { fetcher, calls };
}

test("label vision uses the installed local model and sends just the requested crop to chat", async () => {
  const startup = mock();
  assert.equal(await checkModel(startup), "gemma4:12b");
  assert.equal(startup.calls.length, 2);
  const service = mock();
  const input = { ...crop, orientation: "vertical", list: ["private-record"], prompt: "private-question" };
  assert.equal(await readLabel(input, service), "B01234");
  assert.deepEqual(service.calls.map(c => c.address), [
    "http://127.0.0.1:11434/api/tags", "http://127.0.0.1:11434/api/show", "http://127.0.0.1:11434/api/chat"
  ]);
  for (const { options } of service.calls) {
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    assert.doesNotMatch(options.body || "", /private-/);
  }
  assert.equal(service.calls[0].options.body, undefined);
  assert.deepEqual(JSON.parse(service.calls[1].options.body), { model: "gemma4:12b" });
  const body = JSON.parse(service.calls[2].options.body);
  assert.equal(body.model, "gemma4:12b");
  assert.equal(body.stream, false);
  assert.equal(body.think, false);
  assert.equal(body.options.temperature, 0);
  assert.deepEqual(body.format.required, ["code", "reading"]);
  assert.equal(body.format.additionalProperties, false);
  assert.deepEqual(body.messages.map(m => m.role), ["user"]);
  assert.deepEqual(body.messages[0].images, [crop.jpeg]);
  assert.match(body.messages[0].content, /vertical/);
});

test("label vision preserves all standard code families and zeros, without correcting lookalikes", async () => {
  for (const code of ["B01234", "c00000", "D67890", "300000", "712345", "800008"]) {
    assert.equal(await readLabel(crop, mock({ code })), code.toUpperCase());
  }
  for (const code of ["", "zM0001", "TR9999", "PS4321", "000008", "000012", "000016", "A12345", "B1234", "123456", "Z00001",
    "D123456", "D12O56", "D12 34", "D12345\n", "D12345 B12345", "Ｄ12345", "Pſ0001"]) {
    assert.equal(await readLabel(crop, mock({ code })), null, code);
  }
  for (const reading of ["ambiguous", "multiple", "partial", "none"]) {
    assert.equal(await readLabel(crop, mock({ reading, code: "D12345" })), null);
  }
});

test("label vision rejects invalid crop data before contacting Ollama", async () => {
  const wide = Buffer.from(bytes);
  wide.writeUInt16BE(4097, wide.indexOf(Buffer.from([255, 192])) + 7);
  const service = mock();
  for (const input of [null, {}, { ...crop, orientation: "diagonal" }, ...[
    null, "", "data:image/jpeg;base64," + crop.jpeg, crop.jpeg + "!", "YWJj", wide.toString("base64"),
    bytes.subarray(0, -2).toString("base64"), Buffer.alloc(240 * 1024 + 1).toString("base64")
  ].map(jpeg => ({ ...crop, jpeg }))]) {
    await assert.rejects(readLabel(input, service), { status: 400 });
  }
  assert.equal(service.calls.length, 0);
});

test("label vision withholds images if the model is absent, remote, replaced or text-only", async () => {
  for (const config of [
    { tags: { models: [] } },
    ...[{ size: 0 }, { remote_host: "remote" }, { remote_model: "other" }, { model: "other" }]
      .map(change => ({ tags: { models: [{ ...installed, ...change }] } })),
    { show: { ...vision, remote_host: "remote" } }, { show: { ...vision, remote_model: "other" } },
    { show: { capabilities: ["completion"] } }, { show: { capabilities: ["vision"] } }
  ]) {
    const service = mock(config);
    await assert.rejects(readLabel(crop, service), { status: 503 });
    assert.ok(service.calls.every(c => !c.address.endsWith("/api/chat") && !c.options.body?.includes(crop.jpeg)));
  }
});

test("label vision declines incomplete, malformed or unexpected model output", async () => {
  const message = { content: JSON.stringify({ reading: "clear", code: "C12345" }) };
  for (const chat of [
    { done: false, message }, { done: true, done_reason: "length", message }, { done: true },
    ...["C12345", "{}", "null", "x".repeat(513), '{"reading":"clear","code":312345}',
      '{"reading":"likely","code":"C12345"}', '{"reading":"clear","code":"C12345","also":"D00000"}']
      .map(content => ({ done: true, message: { content } }))
  ]) {
    await assert.rejects(readLabel(crop, mock({ chat })), { status: 502 });
  }
});

test("label vision handles service errors and aborts without exposing request details", async () => {
  for (const fetcher of [
    async () => { throw new Error("private-request"); },
    async () => new Response("private-request", { status: 503 }),
    async () => new Response("private-request")
  ]) {
    await assert.rejects(readLabel(crop, { fetcher }), e => e.status === 503 && !e.message.includes("private-request"));
  }
  const controller = new AbortController();
  const service = mock();
  await assert.rejects(readLabel(crop, { signal: controller.signal, fetcher: (...args) => {
    controller.abort();
    return service.fetcher(...args);
  } }), { name: "AbortError" });
  assert.equal(service.calls.length, 1);
  await assert.rejects(readLabel(crop, { ...service, signal: controller.signal }), { name: "AbortError" });
  assert.equal(service.calls.length, 1);
});

// Exercise the manual PC reader without opening a socket or contacting a model.
async function pc(t, options = {}) {
  const replies = [];
  let channel;
  const reader = await startReader({
    fetcher: mock().fetcher, ...options,
    connect: async settings => {
      channel = settings;
      return { send: async message => replies.push(message), close() {} };
    }
  });
  t.after(reader.close);
  return { reader, replies, channel, receive: channel.onMessage };
}

test("PC reader checks model before connecting and uses a fresh ephemeral link per launch", async t => {
  let linked = false;
  await assert.rejects(startReader({
    fetcher: mock({ tags: { models: [] } }).fetcher,
    connect: () => { linked = true; }
  }), { status: 503 });
  assert.equal(linked, false);
  const first = await pc(t);
  const next = await pc(t);
  assert.ok(first.channel.code === first.reader.code && first.channel.code !== next.channel.code);
  assert.ok(/^([A-Z0-9]{4}-){5}[A-Z0-9]{4}$/.test(first.reader.code));
  first.reader.close();
  assert.equal(await first.reader.closed, "closed");
  assert.equal(first.channel.signal.aborted, true);
  next.channel.onClose();
  assert.equal(await next.reader.closed, "disconnected");
});

test("PC reader answers only valid request IDs once, declines excess bytes and returns no image or other fields", async t => {
  const service = mock();
  const { receive, replies } = await pc(t, service);
  const id = "a".repeat(32);
  await receive({ type: "ping", id: id.toUpperCase() });
  await receive({ type: "ping", id: "1234" });
  await receive({ type: "result", id });
  await receive({ type: "ping", id });
  await receive({ type: "ping", id });
  const req = { ...crop, type: "read", id: "b".repeat(32) };
  await receive(req);
  await receive(req);
  const large = Buffer.concat([bytes.subarray(0, -2), Buffer.alloc(120 * 1024), bytes.subarray(-2)]);
  await receive({ ...req, id: "c".repeat(32), jpeg: large.toString("base64") });
  await receive({ ...req, id: "d".repeat(32), privateNote: "ignore this" });
  assert.deepEqual(replies, [
    { type: "ready", id },
    { type: "result", id: req.id, code: "B01234" },
    { type: "error", id: "c".repeat(32), reason: "unavailable" },
    { type: "error", id: "d".repeat(32), reason: "unavailable" }
  ]);
  assert.equal(service.calls.filter(c => c.address.endsWith("/api/chat")).length, 1);
});

test("PC reader never queues busy reads, retries refused IDs or guesses incomplete labels", async t => {
  const service = mock({ reading: "ambiguous" });
  const { receive, replies } = await pc(t, service);
  const first = { ...crop, type: "read", id: "a".repeat(32) };
  const second = { ...first, id: "b".repeat(32) };
  const pending = receive(first);
  await receive(second);
  await pending;
  await receive(second);
  assert.deepEqual(replies, [
    { type: "error", id: second.id, reason: "busy" },
    { type: "result", id: first.id, code: null }
  ]);
  assert.equal(service.calls.filter(c => c.address.endsWith("/api/chat")).length, 1);
});

test("PC reader closes after eight hours or cancellation and suppresses late replies", async t => {
  const session = new AbortController();
  const { reader, replies, receive } = await pc(t, { signal: session.signal });
  const id = "a".repeat(32);
  const pending = receive({ ...crop, type: "read", id });
  session.abort();
  await pending;
  assert.equal(await reader.closed, "aborted");
  assert.deepEqual(replies, []);
  const expiring = await pc(t);
  const future = Date.now() + 8 * 60 * 60 * 1000 + 1;
  t.mock.method(Date, "now", () => future);
  await expiring.receive({ type: "ping", id });
  assert.equal(expiring.channel.signal.aborted, true);
  assert.equal(await expiring.reader.closed, "expired");
  assert.deepEqual(expiring.replies, []);
});
