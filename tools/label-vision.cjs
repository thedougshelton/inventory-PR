"use strict";

// Same local vision model and structured-output approach as Mini Mover.
const OLLAMA = "http://127.0.0.1:11434";
const MODEL = "gemma4:12b";
const MAX_BYTES = 240 * 1024;
const CODE = /^[BCD378]\d{5}$/;
const FORMAT = {
  type: "object",
  additionalProperties: false,
  properties: {
    code: { type: "string" },
    reading: { type: "string", enum: ["clear", "ambiguous", "partial", "multiple", "none"] }
  },
  required: ["code", "reading"]
};

function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

// Bound the decoded dimensions as well as the transfer size. The app makes a
// single JPEG from the scan box, with no need for other image formats.
function validCrop(jpeg) {
  if (typeof jpeg !== "string" || !jpeg || jpeg.length > 4 * Math.ceil(MAX_BYTES / 3)) return false;
  const bytes = Buffer.from(jpeg, "base64");
  if (bytes.length < 12 || bytes.length > MAX_BYTES || bytes.toString("base64") !== jpeg ||
      bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let frame = false;
  for (let i = 2; i + 4 < bytes.length;) {
    if (bytes[i++] !== 0xff) return false;
    while (bytes[i] === 0xff) i++;
    const marker = bytes[i++];
    if (i + 2 > bytes.length) return false;
    const size = bytes.readUInt16BE(i);
    if (size < 2 || i + size >= bytes.length - 2) return false;
    if (marker === 0xda) return frame && size >= 6;
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (frame || size < 8) return false;
      const height = bytes.readUInt16BE(i + 3);
      const width = bytes.readUInt16BE(i + 5);
      if (!height || !width || height > 4096 || width > 4096) return false;
      frame = true;
    }
    i += size;
  }
  return false;
}

function deadline(signal, ms) {
  const timeout = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function request(route, body, fetcher, signal) {
  signal.throwIfAborted();
  try {
    const response = await fetcher(OLLAMA + route, {
      signal, redirect: "error",
      ...(body && { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
    });
    if (response.ok) return await response.json();
  } catch {
    signal.throwIfAborted();
  }
  throw failure(503, "Local AI is unavailable. Check that Ollama is running.");
}

function localModel(info) {
  return info && !info.remote_host && !info.remote_model;
}

// Recheck each time. A model alias can be replaced while the helper is running.
async function checkModel({ signal, fetcher = fetch } = {}) {
  const check = deadline(signal, 5000);
  const tags = await request("/api/tags", null, fetcher, check);
  const model = Array.isArray(tags?.models) && tags.models.find(item => item?.name === MODEL);
  if (!localModel(model) || (model.model && model.model !== MODEL) || !(model.size > 0)) {
    throw failure(503, "Ollama needs the local gemma4:12b model.");
  }
  const info = await request("/api/show", { model: MODEL }, fetcher, check);
  if (!localModel(info) || !Array.isArray(info.capabilities) ||
      !info.capabilities.includes("vision") || !info.capabilities.includes("completion")) {
    throw failure(503, "The local gemma4:12b model needs vision support.");
  }
  return MODEL;
}

async function readLabel(input, { signal, fetcher = fetch } = {}) {
  const { jpeg, orientation } = input || {};
  if (!["horizontal", "vertical"].includes(orientation) || !validCrop(jpeg)) {
    throw failure(400, "Use one horizontal or vertical JPEG crop up to 240 KiB.");
  }
  const limit = deadline(signal, 180000);
  await checkModel({ signal: limit, fetcher });
  const direction = orientation === "vertical" ? "top to bottom on the vertical label" : "left to right";
  const result = await request("/api/chat", {
    model: MODEL,
    messages: [{
      role: "user",
      content: "Read all the large printed characters in this image, in order from " + direction +
        ". Return JSON with code as transcribed and reading as clear, ambiguous, partial, multiple or none.",
      images: [jpeg]
    }],
    stream: false, think: false, format: FORMAT,
    options: { temperature: 0, num_ctx: 8192, num_predict: 96 }, keep_alive: "5m"
  }, fetcher, limit);
  limit.throwIfAborted();
  const raw = result?.message?.content;
  const incomplete = () => failure(502, "Local AI did not return a complete reading.");
  if (result?.done !== true || (result.done_reason && result.done_reason !== "stop") ||
      typeof raw !== "string" || raw.length > 512) throw incomplete();
  let answer;
  try { answer = JSON.parse(raw); } catch { throw incomplete(); }
  if (!FORMAT.properties.reading.enum.includes(answer?.reading) ||
      typeof answer.code !== "string" || Object.keys(answer).length !== 2) throw incomplete();
  if (answer.reading !== "clear" || !/^[A-Za-z0-9]{6}$/.test(answer.code)) return null;
  const code = answer.code.toUpperCase();
  return CODE.test(code) ? code : null;
}

module.exports = { checkModel, readLabel };
