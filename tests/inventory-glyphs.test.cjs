"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const glyphs = require("../vendor/inventory-glyphs.js");

// Deterministic masks exercise training with no fonts or real images.
function canvasFor(count, inverse = false, stacked = false) {
  const width = stacked ? 42 : count * 24 + 8;
  const height = stacked ? count * 32 + 8 : 48;
  const data = new Uint8ClampedArray(width * height * 4).fill(inverse ? 0 : 255);
  for (let i = 0; i < count; i++) {
    const left = stacked ? 14 : i * 24 + 8;
    const top = stacked ? i * 32 + 8 : 12;
    for (let x = 0; x < 16; x++) for (let y = 0; y < 24; y++) {
      if (x < 3 || x > 12 || (y >= 3 * i && y < 3 * i + 6)) {
        const j = 4 * ((top + y) * width + left + x);
        data.fill(inverse ? 255 : 0, j, j + 3);
      }
    }
  }
  return { width, height, getContext: () => ({ getImageData: () => ({ data }) }) };
}

test("glyphs require six clearly separated marks and handle inverted stacks", () => {
  const result = glyphs.analyze(canvasFor(6));
  assert.equal(result.features.length, 6);
  assert.ok(result.features.every(item => item.length === 96));
  const stack = glyphs.analyze(canvasFor(6, true, true), { orientation: "vertical" });
  assert.deepEqual(stack.features, result.features);
  assert.ok(stack.boxes.every((box, i) => box.y === i * 32 + 8));
  assert.ok(result.boxes.every((box, i) => box.x === i * 24 + 8));
  for (const sample of [canvasFor(0), canvasFor(5), canvasFor(7), null, { getContext() { throw Error(); } }]) {
    assert.deepEqual(glyphs.analyze(sample), { features: null, boxes: [], uncertain: [], conflict: [] });
  }
});

test("confirmed samples add local comparisons without changing source data or returning a code", () => {
  const canvas = canvasFor(6);
  const first = glyphs.analyze(canvas, { code: "D12345" });
  assert.equal(first.uncertain.length, 6); // No document or font templates under Node.
  const previous = [];
  const samples = glyphs.learn(previous, first.features, "D12345");
  assert.deepEqual(previous, []);
  assert.equal(samples.length, 6);
  assert.equal(glyphs.validSamples(samples), true);
  assert.equal(samples.map(s => s.label).join(""), "12345D");
  assert.ok(samples.every(s => Object.keys(s).sort().join() === "feature,label"));
  assert.equal(glyphs.learn(samples, first.features, "D12345"), samples);
  const checked = glyphs.analyze(canvas, { code: "D12345", samples });
  assert.deepEqual(checked.uncertain, []);
  assert.deepEqual(checked.conflict, []);
  assert.equal("code" in checked, false);
  const mismatch = glyphs.analyze(canvas, { code: "D52341", samples });
  assert.deepEqual(mismatch.conflict, [1, 5]);
});

test("learning rejects malformed samples, invalid codes and invalid features without erasing examples", () => {
  const { features } = glyphs.analyze(canvasFor(6));
  const prior = glyphs.learn([], features, "812345");
  for (const raw of ["012345", "123456", "A12345", "ZM1234", "D1234", "D1234B", "D123456", "D12345\n", null]) {
    assert.equal(glyphs.learn(prior, features, raw), prior);
  }
  for (const invalid of [null, [], Array(6), [null, ...features.slice(1)], Array(6).fill("A".repeat(96))]) {
    assert.equal(glyphs.learn(prior, invalid, "D12345"), prior);
  }
  for (const invalid of [[{ ...prior[0], label: "X" }], [null], [{ ...prior[0], photo: "unwanted" }],
    [{ ...prior[1], feature: "!" }], Array(33).fill(prior[0])]) {
    assert.equal(glyphs.validSamples(invalid), false);
    assert.equal(glyphs.learn(invalid, features, "B12345"), invalid);
  }
  const full = Array(32).fill({ label: "8", feature: features[0] });
  assert.equal(glyphs.learn(full, features, "888888"), full);
});

test("offline font checks flag lookalikes without forcing the common D prefix", async t => {
  const { chromium, webkit } = require("playwright");
  const apple = process.env.INVENTORY_WEBKIT === "1";
  const browser = await (apple ? webkit : chromium).launch(apple ? {} : { executablePath: process.env.INVENTORY_BROWSER });
  t.after(() => browser.close());
  const context = await browser.newContext({ offline: true });
  const page = await context.newPage();
  await page.addScriptTag({ path: path.resolve(__dirname, "../vendor/inventory-glyphs.js") });
  const results = await page.evaluate(() => {
    function inspect(print, code, stacked = false) {
      const canvas = document.createElement("canvas");
      canvas.width = stacked ? 480 : 960;
      canvas.height = stacked ? 960 : 480;
      const g = canvas.getContext("2d");
      g.fillStyle = "white";
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.font = "bold 118px Arial";
      g.textAlign = "center";
      g.fillStyle = "black";
      if (stacked) [...print].forEach((ch, i) => g.fillText(ch, 240, 205 + i * 127));
      else g.fillText(print, 480, 282);
      const result = InventoryGlyphs.analyze(canvas, { orientation: stacked ? "vertical" : "horizontal", code });
      return { count: result.boxes.length, flagged: [...result.uncertain, ...result.conflict].sort() };
    }
    return {
      valid: [..."BCD378"].map(c => inspect(c + "12345", c + "12345")).concat(inspect("D12347", "D12347", true)),
      lookalikes: [["B", "8"], ["8", "B"], ["0", "D"], ["C", "3"], ["3", "C"]]
        .map(([print, code]) => inspect(print + "12345", code + "12345")),
      digits: inspect("D12345", "D72846"),
      letterO: inspect("D12O45", "D12045")
    };
  });
  for (const read of results.valid) assert.deepEqual(read, { count: 6, flagged: [] });
  for (const read of results.lookalikes) assert.deepEqual(read, { count: 6, flagged: [0] });
  assert.deepEqual(results.digits, { count: 6, flagged: [1, 3, 5] });
  assert.ok(results.letterO.flagged.includes(3));
});
