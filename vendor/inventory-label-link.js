// Shared by the inventory page and the local label reader. No socket opens until connect().
(function (root) {
  "use strict";

  const project = "https://yxrqclpcggymogksaksx.supabase.co";
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const maxPlain = 164 * 1024; // A 120 KiB JPEG in base64, plus up to 4 KiB of JSON.
  const maxWire = 256000;
  const joinRef = "1";

  function newCode() {
    const bytes = root.crypto.getRandomValues(new Uint8Array(24));
    return Array.from(bytes, byte => alphabet[byte & 31]).join("").match(/.{4}/g).join("-");
  }

  function normalizeCode(code) {
    if (typeof code !== "string" || /[^a-zA-Z0-9\s-]/.test(code)) return "";
    const raw = code.replace(/[\s-]/g, "").toUpperCase();
    return raw.length === 24 && [...raw].every(c => alphabet.includes(c)) ? raw : "";
  }

  function base64(bytes) {
    let raw = "";
    for (let i = 0; i < bytes.length; i += 8192) {
      raw += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
    }
    return btoa(raw);
  }

  function fromBase64(raw) {
    return Uint8Array.from(atob(raw), c => c.charCodeAt(0));
  }

  async function connect({ url, anonKey, code, signal, onMessage, onClose }) {
    const raw = normalizeCode(code);
    if (!raw) throw new Error("Enter all 24 characters of the link code.");
    if (url !== project || typeof anonKey !== "string" || !anonKey) throw new Error("Invalid label link settings.");
    if (!root.crypto || !root.crypto.subtle) throw new Error("Open Inventory on a secure connection to link labels.");
    const cancelled = () => new DOMException("Label link cancelled.", "AbortError");
    if (signal && signal.aborted) throw cancelled();

    // Derive the public channel and private, non-exportable key separately from the random code.
    const encoder = new TextEncoder();
    const subtle = root.crypto.subtle;
    const derive = purpose => subtle.digest("SHA-256", encoder.encode("inventory-pr/label/v1/" + purpose + "/" + raw));
    const topicHash = new Uint8Array(await derive("topic"));
    const topic = "realtime:label-" + Array.from(topicHash, n => n.toString(16).padStart(2, "0")).join("");
    const key = await subtle.importKey("raw", await derive("key"), "AES-GCM", false, ["encrypt", "decrypt"]);
    if (signal && signal.aborted) throw cancelled();

    return new Promise((resolve, reject) => {
      let socket;
      let joined = false, closed = false, ref = 1;
      let heartbeat, awaitingHeartbeat = "";
      const timeout = setTimeout(() => finish(new Error("Label link timed out.")), 15000);
      const abort = () => finish(cancelled(), true);

      function finish(error, intentional = false) {
        if (closed) return;
        closed = true;
        clearTimeout(timeout);
        clearInterval(heartbeat);
        if (signal) signal.removeEventListener("abort", abort);
        if (socket) {
          socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
          try { socket.close(); } catch { /* Already disconnected. */ }
        }
        if (!joined) reject(error);
        else if (!intentional && onClose) onClose(error);
      }

      function disconnected() {
        finish(new Error("Label link disconnected."));
      }

      function transmit(frame) {
        if (closed) throw new Error("Label link is closed.");
        const text = JSON.stringify(frame);
        if (text.length > maxWire) throw new Error("Label message too large.");
        socket.send(text);
      }

      async function send(obj) {
        if (closed) throw new Error("Label link is closed.");
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw new Error("Expected a label message.");
        const data = encoder.encode(JSON.stringify(obj));
        if (data.length > maxPlain) throw new Error("Label message too large.");
        const iv = root.crypto.getRandomValues(new Uint8Array(12));
        const encrypted = await subtle.encrypt({ name: "AES-GCM", iv }, key, data);
        const payload = { iv: base64(iv), data: base64(new Uint8Array(encrypted)) };
        try {
          transmit({ topic, event: "broadcast", ref: String(++ref), join_ref: joinRef,
            payload: { type: "broadcast", event: "label", payload } });
        } catch {
          disconnected();
          throw new Error("Could not send the label message.");
        }
      }

      async function receive(payload) {
        let message;
        try {
          if (!payload || typeof payload.iv !== "string" || payload.iv.length !== 16 ||
              typeof payload.data !== "string" || payload.data.length > 4 * Math.ceil((maxPlain + 16) / 3)) return;
          const iv = fromBase64(payload.iv);
          const cipher = fromBase64(payload.data);
          if (iv.length !== 12 || cipher.length > maxPlain + 16) return;
          const bytes = await subtle.decrypt({ name: "AES-GCM", iv }, key, cipher);
          message = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
          // Public broadcast channels can carry unrelated or unauthenticated frames.
          return;
        }
        if (!closed && message && typeof message === "object" && !Array.isArray(message)) await onMessage(message);
      }

      function beat() {
        if (awaitingHeartbeat) return disconnected();
        awaitingHeartbeat = String(++ref);
        try {
          transmit({ topic: "phoenix", event: "heartbeat", payload: {}, ref: awaitingHeartbeat });
        } catch { disconnected(); }
      }

      function handleFrame({ data }) {
        if (closed || typeof data !== "string" || data.length > maxWire) return;
        let frame;
        try { frame = JSON.parse(data); } catch { return; }
        if (!frame || ![topic, "phoenix"].includes(frame.topic)) return;
        const { event, payload } = frame;
        if (event === "phx_error" || event === "phx_close" ||
            (event === "system" && payload && payload.status === "error")) return disconnected();
        if (!payload) return;
        if (event === "phx_reply") {
          if (payload.status !== "ok") return disconnected();
          if (frame.topic === "phoenix" && frame.ref === awaitingHeartbeat) awaitingHeartbeat = "";
          if (frame.topic === topic && frame.ref === joinRef && !joined) {
            joined = true;
            clearTimeout(timeout);
            heartbeat = setInterval(beat, 20000);
            resolve({ send, close: () => finish(null, true) });
          }
        } else if (joined && frame.topic === topic && event === "broadcast" &&
                   payload.type === "broadcast" && payload.event === "label") {
          receive(payload.payload).catch(disconnected);
        }
      }

      try {
        socket = new root.WebSocket("wss://" + project.slice(8) +
          "/realtime/v1/websocket?apikey=" + encodeURIComponent(anonKey) + "&vsn=1.0.0");
        if (signal) signal.addEventListener("abort", abort);
        socket.onerror = socket.onclose = disconnected;
        socket.onmessage = handleFrame;
        socket.onopen = () => {
          try {
            transmit({ topic, event: "phx_join", ref: joinRef, join_ref: joinRef,
              payload: { config: { broadcast: { ack: false, self: false }, presence: { enabled: false } } } });
          } catch { disconnected(); }
        };
      } catch { disconnected(); }
    });
  }

  const api = { newCode, normalizeCode, connect };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.InventoryLabelLink = api;
})(typeof window === "object" ? window : globalThis);
