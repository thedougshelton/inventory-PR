// A second, on-device check of individual glyphs. Never produces a container
// number. The caller decides whether the independent OCR result is usable.
(function (root) {
  "use strict";

  const LABELS = "BCD0123456789";
  const CODE = /^[BCD378][0-9]{5}$/;
  const COLS = 10, ROWS = 14, CELLS = COLS * ROWS;
  const LIMIT = 32;
  let fontBank;

  function inkMask(canvas) {
    const w = canvas.width, h = canvas.height;
    if (w < 4 || h < 10 || w * h > 4000000) return null;
    const pixels = canvas.getContext("2d", { willReadFrequently: true }).getImageData(0, 0, w, h).data;
    const values = new Uint8Array(w * h), histogram = new Uint32Array(256);
    let total = 0;
    for (let i = 0; i < values.length; i++) {
      const j = 4 * i;
      const gray = Math.round((3 * pixels[j] + 6 * pixels[j + 1] + pixels[j + 2]) / 10);
      values[i] = gray;
      histogram[gray]++;
      total += gray;
    }
    // Otsu threshold, with equality in the dark class, including pure black.
    let threshold = 0, max = 0, count = 0, sum = 0, contrast = 0;
    for (let i = 0; i < 255; i++) {
      count += histogram[i];
      sum += histogram[i] * i;
      const rest = values.length - count;
      if (!rest) break;
      if (!count) continue;
      const distance = (total - sum) / rest - sum / count;
      const variance = count * rest * distance * distance;
      if (variance > max) {
        max = variance;
        contrast = distance;
        threshold = i;
      }
    }
    if (contrast < 18) return null;
    let darkBorder = 0;
    for (let x = 0; x < w; x++) {
      darkBorder += (values[x] <= threshold) + (values[(h - 1) * w + x] <= threshold);
    }
    for (let y = 1; y < h - 1; y++) {
      darkBorder += (values[y * w] <= threshold) + (values[(y + 1) * w - 1] <= threshold);
    }
    const darkInk = darkBorder < w + h - 2;
    for (let i = 0; i < values.length; i++) values[i] = (values[i] <= threshold) === darkInk ? 1 : 0;
    return { w, h, values };
  }

  // Require six separated runs, rather than splitting a partial or merged label
  // into six equal sections. Vertical stacks are read from top to bottom.
  function locate(mask, vertical, expected) {
    const { w, h, values } = mask;
    const projection = new Uint32Array(vertical ? h : w);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) projection[vertical ? y : x] += values[y * w + x];
    }
    const minimum = Math.max(2, Math.floor((vertical ? w : h) * 0.015));
    const boxes = [];
    for (let start = 0; start < projection.length; start++) {
      if (projection[start] < minimum) continue;
      let end = start;
      while (projection[end + 1] >= minimum) end++;
      if (end - start < 2 || !start || end === projection.length - 1 || boxes.length >= expected) return null;
      const across = vertical ? w : h;
      let low = across, high = -1;
      for (let j = 0; j < across; j++) {
        let ink = 0;
        for (let i = start; i <= end; i++) ink += values[vertical ? i * w + j : j * w + i];
        if (ink >= 2) {
          low = Math.min(low, j);
          high = j;
        }
      }
      if (low <= 0 || high >= across - 1 || high - low < 2) return null;
      const span = end - start + 1, depth = high - low + 1;
      boxes.push(vertical ? { x: low, y: start, width: depth, height: span }
        : { x: start, y: low, width: span, height: depth });
      start = end;
    }
    if (boxes.length !== expected) return null;
    const heights = boxes.map(b => b.height);
    const tall = Math.max(...heights);
    if (Math.min(...heights) < Math.max(10, tall * 0.60)) return null;
    if (boxes.some(b => b.width / b.height > 1.38 || b.width / b.height < 0.10)) return null;
    const centers = boxes.map(b => vertical ? b.x + b.width / 2 : b.y + b.height / 2);
    if (Math.max(...centers) - Math.min(...centers) > tall * 0.72) return null;
    return boxes;
  }

  // One aspect ratio and a coarse grid of ink densities. No source pixels,
  // coordinates, timestamps, audit metadata or original scan are stored.
  function descriptor(mask, box) {
    const { x, y, width, height } = box;
    const v = new Uint8Array(CELLS + 1);
    v[0] = Math.round(100 * width / height);
    for (let row = 0; row < ROWS; row++) {
      const top = y + Math.floor(row * height / ROWS);
      const bottom = y + Math.ceil((row + 1) * height / ROWS);
      for (let col = 0; col < COLS; col++) {
        const left = x + Math.floor(col * width / COLS);
        const right = x + Math.ceil((col + 1) * width / COLS);
        let count = 0;
        for (let j = top; j < bottom; j++) {
          for (let i = left; i < right; i++) count += mask.values[j * mask.w + i];
        }
        v[1 + row * COLS + col] = Math.round(15 * count / ((right - left) * (bottom - top)));
      }
    }
    return v;
  }

  function encode(v) {
    let data = String.fromCharCode(v[0]);
    for (let i = 1; i < v.length; i += 2) data += String.fromCharCode((v[i] << 4) | v[i + 1]);
    return btoa(data);
  }

  function decode(feature) {
    if (typeof feature !== "string" || feature.length !== Math.ceil((CELLS / 2 + 1) / 3) * 4) return null;
    let data;
    try { data = atob(feature); } catch { return null; }
    if (data.length !== 1 + CELLS / 2 || btoa(data) !== feature) return null;
    const v = new Uint8Array(CELLS + 1);
    v[0] = data.charCodeAt(0);
    if (v[0] < 10 || v[0] > 138) return null;
    let total = 0;
    for (let i = 1; i < data.length; i++) {
      const byte = data.charCodeAt(i);
      v[2 * i - 1] = byte >> 4;
      v[2 * i] = byte & 15;
      total += (byte >> 4) + (byte & 15);
    }
    return total > CELLS && total < 14 * CELLS ? v : null;
  }

  function validSamples(samples) {
    if (!Array.isArray(samples) || samples.length > LIMIT * LABELS.length) return false;
    const counts = new Map();
    for (const item of samples) {
      if (!item || typeof item.label !== "string" || item.label.length !== 1 ||
          !LABELS.includes(item.label) || Object.keys(item).length !== 2 || !decode(item.feature)) return false;
      counts.set(item.label, (counts.get(item.label) || 0) + 1);
      if (counts.get(item.label) > LIMIT) return false;
    }
    return true;
  }

  function learn(samples, features, code) {
    if (!validSamples(samples) || typeof code !== "string" || !CODE.test(code) ||
        !Array.isArray(features) || features.length !== 6 || !Array.from(features).every(decode)) return samples;
    const next = samples.slice();
    for (let i = 0; i < code.length; i++) {
      const feature = features[i], label = code[i];
      if (next.some(sample => sample.feature === feature) || next.filter(sample => sample.label === label).length >= LIMIT) continue;
      next.push({ label, feature });
    }
    if (next.length === samples.length) return samples;
    // Group by character, without encoding which six appeared together in order.
    return next.sort((a, b) => a.label.localeCompare(b.label) || a.feature.localeCompare(b.feature));
  }

  function referenceFonts() {
    if (fontBank) return fontBank;
    const bank = [];
    if (!root.document) return bank;
    const canvas = root.document.createElement("canvas");
    canvas.width = canvas.height = 112;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    for (const font of ["bold 88px Arial", "88px Arial", "bold 88px monospace", "bold 88px serif",
      'bold 88px "Courier New"', 'bold 88px "Times New Roman"']) {
      ctx.font = font;
      ctx.textAlign = "center";
      // O and I are negative examples only. Whole-label OCR often reports
      // those as digits even when all preprocessing passes agree.
      for (const label of LABELS + "OI") {
        ctx.fillStyle = "white";
        ctx.fillRect(0, 0, 112, 112);
        ctx.fillStyle = "black";
        ctx.fillText(label, 56, 88);
        const mask = inkMask(canvas);
        const box = mask && locate(mask, false, 1)?.[0];
        if (box) bank.push({ label, vector: descriptor(mask, box) });
      }
    }
    fontBank = bank;
    return bank;
  }

  function classify(vector, references, position, proposed) {
    const scores = new Map();
    for (const { label, vector: sample } of references) {
      let difference = 0;
      for (let i = 1; i <= CELLS; i++) difference += Math.abs(vector[i] - sample[i]);
      const score = difference / (15 * CELLS) + Math.abs(vector[0] - sample[0]) / 500;
      scores.set(label, Math.min(score, scores.get(label) ?? Infinity));
    }
    // A common D gets a tiny tie preference only. Never substitute a character.
    if (!position && scores.has("D")) scores.set("D", scores.get("D") - 0.002);
    const ranking = [...scores].sort((a, b) => a[1] - b[1]);
    if (ranking.length < 2) return "uncertain";
    const [label, best] = ranking[0];
    const separation = ranking[1][1] - best;
    const margin = /^(?:B8|8B|D0|0D|C3|3C|17|71|56|65|38|83|0O|O0|I1|1I)$/.test(label + ranking[1][0]) ? 0.036 : 0.022;
    if (best > 0.19 || separation < margin) return "uncertain";
    if (proposed && proposed !== label) {
      return best < 0.105 && separation > 0.05 && scores.get(proposed) - best > 0.075 ? "conflict" : "uncertain";
    }
    if (!(position ? "0123456789" : "BCD378").includes(label)) return "uncertain";
    return "";
  }

  function analyze(canvas, { orientation = "horizontal", code = "", samples = [] } = {}) {
    const empty = { features: null, boxes: [], uncertain: [], conflict: [] };
    try {
      const mask = inkMask(canvas);
      const boxes = mask && locate(mask, orientation === "vertical", 6);
      if (!boxes) return empty;
      const vectors = boxes.map(box => descriptor(mask, box));
      const features = vectors.map(encode);
      if (!features.every(decode)) return empty;
      const references = referenceFonts().slice();
      if (validSamples(samples)) {
        for (const sample of samples) references.push({ label: sample.label, vector: decode(sample.feature) });
      }
      const result = { features, boxes, uncertain: [], conflict: [] };
      const candidate = typeof code === "string" && CODE.test(code) ? code : "";
      vectors.forEach((vector, i) => {
        const issue = classify(vector, references, i, candidate[i]);
        if (issue) result[issue].push(i);
      });
      return result;
    } catch {
      // An unavailable or unreadable canvas cannot support a shape judgement.
      return empty;
    }
  }

  const api = { analyze, learn, validSamples };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.InventoryGlyphs = api;
})(typeof window === "object" ? window : globalThis);
