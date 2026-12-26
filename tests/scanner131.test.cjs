// node --test tests/scanner131.test.cjs (Node 20+ and Playwright)
// Exercise the actual offline scan, review and save flow in a fresh browser per test.
// Camera, OCR and shape verdicts are deterministic. No user photos or live services.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, firefox, webkit } = require("playwright");

const engine = process.env.INVENTORY_FIREFOX === "1" ? firefox :
  process.env.INVENTORY_WEBKIT === "1" ? webkit : chromium;
const root = path.resolve(__dirname, "..");
const app = "http://127.0.0.1:5188/";
const worker = fs.readFileSync(path.join(root, "service-worker.js"), "utf8");
const assets = JSON.parse(worker.match(/const APP_PATHS = (\[[\s\S]*?\]);/)[1]);
const paths = new Map(assets.map(asset =>
  [new URL(asset, app).href, path.join(root, asset === "./" ? "index.html" : asset.split("?")[0])]));

let browser;
before(async () => {
  browser = await engine.launch(engine === chromium ? { executablePath: process.env.INVENTORY_BROWSER || undefined } : {});
});
after(async () => browser?.close());

async function setup(t, scenario = "clear") {
  const context = await browser.newContext({
    serviceWorkers: "block", hasTouch: true, viewport: { width: 390, height: 844 },
    ...(engine === firefox ? {} : { isMobile: true })
  });
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await context.route(/^https?:/, route => {
    const url = route.request().url();
    if (paths.has(url)) return route.fulfill({ path: paths.get(url) });
    if (!url.startsWith(app)) errors.push("Unexpected network request to " + new URL(url).origin);
    return route.abort();
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "onLine", { value: false });
    Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia() { throw new Error("No real camera"); } } });
    window.WebSocket = class { constructor() { throw new Error("No sockets"); } };
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  const ready = () => page.waitForFunction(() => auditStorageReady && !document.getElementById("inventoryApp").inert);
  await page.goto(app);
  await ready();
  await page.evaluate(mode => {
    const mock = window.mockScan = { framesChecked: 0, closed: false };
    // Ignore abort deliberately. Even an uncooperative device or worker can
    // finish after Stop Camera or Cancel Scan and must not resurrect its result.
    function pause(stage) {
      if (mode === stage) return new Promise(resolve => { mock.release = resolve; });
    }
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 480;
    const ctx = canvas.getContext("2d");
    const frames = [-3, 0, 3].map(offset => {
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, 960, 480);
      ctx.font = "bold 118px Arial";
      ctx.fillStyle = "black";
      ctx.textAlign = "center";
      ctx.fillText("D12345", 480 + offset, 282);
      return canvas.toDataURL("image/jpeg", 0.94);
    });
    // Use real, valid descriptors for the learning path. Force only the
    // verdicts, since browser font rasterization differs between engines.
    const shapes = window.InventoryGlyphs.analyze(canvas, { code: "D12345" });
    if (shapes.features?.length !== 6) throw new Error("Synthetic label did not yield six glyphs");
    window.InventoryGlyphs.analyze = () => {
      // Each frame finishes with a shape check, regardless of the number of
      // OCR passes. Let the final frame alone challenge two agreeing frames.
      mock.framesChecked++;
      return { ...shapes, uncertain: mode === "uncertain" && mock.framesChecked === 3 ? [2] : [], conflict: [] };
    };
    window.InventoryBurst.open = async (video, signal) => {
      if (video.id !== "burstVideo") throw new Error("Wrong camera preview");
      mock.signal = signal;
      await pause("open");
      return {
        close() { mock.closed = true; },
        async capture() {
          await pause("capture");
          return frames;
        }
      };
    };
    window.Tesseract.createWorker = async () => ({
      setParameters: async () => {},
      terminate: async () => {},
      async recognize() {
        await pause("ocr");
        const text = mode === "unreadable" ? "" : mode === "disagree" && mock.framesChecked === 2 ? "D12346" : "D12345";
        return { data: { text, confidence: text ? 96 : 0 } };
      }
    });
  }, scenario);
  await page.fill("#employeeInitials", "QA");
  await page.click("#entryModeBtn");
  const id = key => page.locator("#" + key);
  const click = key => id(key).click();
  const idle = () => page.waitForFunction(() => !ocrSavingEntry && !auditWritePending);
  async function start() {
    await click("openBurstBtn");
    await click("captureBurstBtn");
    await id("ocrCropPanel").waitFor();
    assert.ok(await page.evaluate(() => mockScan.closed), "Release camera when frames are ready");
    await click("ocrScanCropBtn");
  }
  async function review() {
    await start();
    await id("scanConfidence").waitFor();
    await page.waitForFunction(() => !ocrScanRunning);
    assert.equal(await id("ocrReviewInput").inputValue(), "");
    assert.ok(await id("ocrUseVerifiedBtn").isDisabled());
    await unchanged();
  }
  async function unchanged(expected = []) {
    await idle();
    const state = await page.evaluate(async () => ({
      entries: entries.map(row => row.code),
      draft: await readOcrDraft(activeCloudPresetKey),
      inMemoryDraft: storedOcrDraft,
      learned: localStorage.getItem("inventory-pr-glyphs-v1-" + activeCloudPresetKey)
    }));
    assert.deepEqual(state, { entries: expected, draft: null, inMemoryDraft: null, learned: null });
  }
  return { page, id, click, start, review, idle, ready, unchanged };
}

for (const stage of ["open", "capture", "ocr"]) {
  test("late " + stage + " after cancel cannot restore the scan or overwrite existing work", async t => {
    const { page, id, click, start, idle, unchanged } = await setup(t, stage);
    await id("containerInput").fill("C54321");
    await click("addBtn");
    await idle();
    await id("containerInput").fill("B123");
    if (stage === "ocr") await start();
    else {
      await click("openBurstBtn");
      if (stage === "capture") await click("captureBurstBtn");
    }
    await page.waitForFunction(() => mockScan.release);
    if (stage === "open") assert.ok(await id("captureBurstBtn").isDisabled());
    await click(stage === "ocr" ? "ocrCancelCropBtn" : "stopBurstBtn");
    await page.evaluate(() => mockScan.release());
    await page.waitForFunction(() => mockScan.closed && !ocrScanRunning && !ocrPhotoRequest);
    assert.ok(await page.evaluate(() => mockScan.signal.aborted));
    assert.ok(await id("burstPanel").isHidden());
    assert.ok(await id("ocrCropPanel").isHidden());
    assert.ok(await id("ocrReviewPanel").isHidden());
    assert.equal(await id("containerInput").inputValue(), "B123");
    await unchanged(["C54321"]);
  });
}

test("a dissenting third frame blocks a two-frame majority and flags the differing digit", async t => {
  const { page, id, review, unchanged } = await setup(t, "disagree");
  await review();
  assert.equal(await page.evaluate(() => mockScan.framesChecked), 3);
  assert.match(await id("scanConfidence").textContent(), /needs review/i);
  assert.ok(await id("scanSuggestion").isHidden());
  assert.equal(await id("scanPositions").textContent(), "D1234?");
  assert.equal(await page.locator("#scanPositions .uncertain").count(), 1);
  assert.ok(await page.locator("#scanPositions .uncertain:nth-child(6)").isVisible());
  await page.evaluate(() => {
    document.getElementById("scanSuggestion").click();
    document.getElementById("ocrUseVerifiedBtn").click();
  });
  await unchanged();
});

test("an uncertain character needs review and an unreadable label offers no suggestion", async t => {
  const uncertain = await setup(t, "uncertain");
  await uncertain.review();
  assert.match(await uncertain.id("scanConfidence").textContent(), /needs review/i);
  assert.ok(await uncertain.page.locator("#scanPositions .uncertain:nth-child(3)").isVisible());
  assert.equal(await uncertain.id("scanPositions").textContent(), "D1?345");
  assert.ok(await uncertain.id("scanSuggestion").isHidden());
  await uncertain.click("retryScanBtn");
  await uncertain.click("stopBurstBtn");
  assert.equal(await uncertain.id("scanPositions").textContent(), "D1?345");
  await uncertain.id("ocrReviewInput").fill("D12345");
  await uncertain.unchanged();
  await uncertain.click("ocrUseVerifiedBtn");
  await uncertain.unchanged(["D12345"]);
  const unreadable = await setup(t, "unreadable");
  await unreadable.review();
  assert.match(await unreadable.id("scanConfidence").textContent(), /unable to verify/i);
  assert.ok(await unreadable.id("scanSuggestion").isHidden());
});

test("a learning write failure cannot undo or misreport a confirmed offline save", async t => {
  const { page, id, click, review, idle, unchanged, ready } = await setup(t);
  await review();
  await click("scanSuggestion");
  await id("learnScan").check();
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("inventory-pr-glyphs-v1-")) throw new DOMException("Full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  await click("ocrUseVerifiedBtn");
  await idle();
  assert.match(await id("ocrStatus").textContent(), /verified and saved D12345.*could not store new shapes/i);
  await page.reload();
  await ready();
  await unchanged(["D12345"]);
});

for (const optIn of [false, true]) {
  test("offline agreement needs explicit confirmation, learning " + (optIn ? "enabled" : "off by default"), async t => {
    const { page, id, click, review, unchanged, idle, ready } = await setup(t);
    await review();
    assert.match(await id("scanConfidence").textContent(), /high confidence/i);
    assert.equal(await id("scanSuggestion").textContent(), "Use D12345");
    assert.ok(await id("learnScan").isVisible());
    assert.ok(!await id("learnScan").isChecked());
    await click("scanSuggestion");
    assert.equal(await id("ocrReviewInput").inputValue(), "D12345");
    if (optIn) await id("learnScan").check();
    await unchanged();
    await click("ocrUseVerifiedBtn");
    await idle();
    assert.ok(await id("ocrCropPanel").isHidden());
    await page.reload();
    await ready();
    const saved = await page.evaluate(() => {
      const samples = JSON.parse(localStorage.getItem("inventory-pr-glyphs-v1-" + activeCloudPresetKey) || "[]");
      return {
        codes: entries.map(entry => entry.code),
        hasPhoto: entries.some(entry => entry.photoDataUrl || entry.photoThumbDataUrl),
        valid: window.InventoryGlyphs.validSamples(samples),
        labels: samples.map(sample => sample.label).sort()
      };
    });
    assert.deepEqual(saved, { codes: ["D12345"], hasPhoto: false, valid: true, labels: optIn ? [..."12345D"] : [] });
  });
}

test("opting in cannot train on a canceled review or a duplicate that failed to save", async t => {
  const { page, id, click, start, review, unchanged, idle } = await setup(t);
  await review();
  await click("scanSuggestion");
  await id("learnScan").check();
  await click("ocrCancelCropBtn");
  await unchanged();
  await id("containerInput").fill("D12345");
  await click("addBtn");
  await idle();
  await start();
  await id("scanSuggestion").waitFor();
  assert.ok(!await id("learnScan").isChecked());
  await click("scanSuggestion");
  await id("learnScan").check();
  await click("ocrUseVerifiedBtn");
  await unchanged(["D12345"]);
  assert.match(await id("ocrStatus").textContent(), /duplicate/i);
});
