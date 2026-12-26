"use strict";

const fs = require("node:fs");
const path = require("node:path");
const transport = require("../vendor/inventory-label-link.js");
const { checkModel, readLabel } = require("./label-vision.cjs");

const LIFETIME = 8 * 60 * 60 * 1000;
const MAX_JPEG = 120 * 1024;

function publicSettings() {
  // Read only the two public settings. Never execute the inventory page here.
  const html = fs.readFileSync(path.resolve(__dirname, "../index.html"), "utf8");
  const url = html.match(/^\s*const DEFAULT_CLOUD_URL = "(https:\/\/[a-z0-9]+\.supabase\.co)";/m)?.[1];
  const anonKey = html.match(/^\s*const DEFAULT_CLOUD_PUBLISHABLE_KEY = "(sb_publishable_[\w-]+)";/m)?.[1];
  if (!url || !anonKey) throw new Error("Inventory PR public settings are unavailable.");
  return { url, anonKey };
}

async function startReader({ code = transport.newCode(), signal, fetcher = fetch, connect = transport.connect } = {}) {
  signal?.throwIfAborted();
  if (!transport.normalizeCode(code)) throw new Error("Invalid link code.");
  const settings = publicSettings();
  await checkModel({ signal, fetcher });
  signal?.throwIfAborted();

  const session = new AbortController();
  const { promise: closed, resolve } = Promise.withResolvers();
  const expires = Date.now() + LIFETIME;
  const timer = setTimeout(() => stop("expired"), LIFETIME);
  const abort = () => stop("aborted");
  const seen = new Set();
  let link, busy = false;

  function stop(reason) {
    if (session.signal.aborted) return;
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    session.abort();
    link?.close();
    seen.clear();
    resolve(reason);
  }

  function active() {
    // Windows can sleep through an expiry timer.
    if (Date.now() >= expires) stop("expired");
    return link && !session.signal.aborted;
  }

  async function reply(message) {
    if (!active()) return;
    try { await link.send(message); } catch { stop("disconnected"); }
  }

  async function onMessage(message) {
    if (!active() || !message || typeof message !== "object" || Array.isArray(message)) return;
    const { type, id } = message;
    if ((type !== "ping" && type !== "read") || typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || seen.has(id)) return;
    // Record requests before awaiting inference, including requests refused as busy.
    seen.add(id);
    if (type === "ping") return reply({ type: "ready", id });
    if (busy) return reply({ type: "error", id, reason: "busy" });
    const { jpeg, orientation } = message;
    if (Object.keys(message).length !== 4 || typeof jpeg !== "string" || jpeg.length > 4 * Math.ceil(MAX_JPEG / 3)) {
      return reply({ type: "error", id, reason: "unavailable" });
    }
    busy = true;
    try {
      const result = await readLabel({ jpeg, orientation }, { signal: session.signal, fetcher });
      await reply({ type: "result", id, code: result });
    } catch {
      await reply({ type: "error", id, reason: "unavailable" });
    } finally {
      busy = false;
    }
  }

  signal?.addEventListener("abort", abort, { once: true });
  try {
    link = await connect({ ...settings, code, signal: session.signal, onMessage, onClose: () => stop("disconnected") });
    if (!active()) {
      link.close();
      session.signal.throwIfAborted();
    }
    return { code, close: () => stop("closed"), closed };
  } catch (error) {
    stop("disconnected");
    throw error;
  }
}

async function main() {
  if (!process.stdout.isTTY) {
    console.error("Open Start Inventory Camera AI in a console to view a private link code.");
    process.exitCode = 1;
    return;
  }
  const session = new AbortController();
  process.once("SIGINT", () => session.abort());
  console.log("Inventory PR Camera AI\nChecking Ollama and connecting to the label link...");
  try {
    const reader = await startReader({ signal: session.signal });
    console.log("\nPrivate link code     " + reader.code);
    console.log("\nEnter this code only in Inventory PR. Keep it private.");
    console.log("Leave this PC awake, online and running Ollama. Press Ctrl+C to stop.");
    console.log("This link expires after 8 hours. No photos or readings are logged.");
    const reason = await reader.closed;
    console.clear();
    if (reason === "disconnected") {
      console.error("Connection lost. Restart Camera AI to link again. No requests will be retried.");
      process.exitCode = 1;
    } else if (reason === "expired") {
      console.log("Camera AI link expired. Restart it for a new code.");
    } else {
      console.log("Camera AI stopped.");
    }
  } catch (error) {
    if (session.signal.aborted) return;
    console.error(error?.status === 503
      ? "Start Ollama with the local gemma4:12b vision model and try again."
      : "Could not link Camera AI. Check your internet connection and the Inventory PR files, then try again.");
    process.exitCode = 1;
  }
}

module.exports = { startReader };
if (require.main === module) void main();
