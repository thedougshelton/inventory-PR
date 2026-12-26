// Node 24.4+ and Playwright. The only server is an ephemeral loopback copy of this app.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { chromium, firefox, webkit, devices } = require("playwright");
const browser = process.env.INVENTORY_FIREFOX === "1" ? firefox :
  process.env.INVENTORY_WEBKIT === "1" ? webkit : chromium;
// Firefox's offline switch blocks cached service-worker requests. On Windows
// WebKit the same switch also blocks FileReader reading local, in-memory files.
// In these engines stop the server, block external requests and set the indicator.
const simulateIndicator = browser === firefox || (browser === webkit && process.platform === "win32");

test(browser.name() + " offline entries and a photo survive three restarts including an interrupted save", async t => {
  const root = path.resolve(__dirname, "..");
  const worker = fs.readFileSync(path.join(root, "service-worker.js"), "utf8");
  const manifest = JSON.parse(worker.match(/const APP_PATHS = (\[[\s\S]*?\]);/)[1]);
  const files = new Map([...manifest, "./service-worker.js"].map(asset => [
    "/inventory/" + asset.slice(2), asset === "./" ? "index.html" : asset.split("?")[0]
  ]));
  const server = http.createServer((req, res) => {
    const file = files.get(req.url);
    if (!file) return res.writeHead(404).end();
    const mime = file.endsWith(".html") ? "text/html" : file.endsWith(".js") ? "text/javascript" : "application/gzip";
    res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
    fs.createReadStream(path.join(root, file)).pipe(res);
  });
  // WebKit's nested Cache Storage directories can hit the Windows path limit.
  const profile = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "pr-"));
  let context;
  t.after(async () => {
    if (server.listening) server.close();
    await context?.close();
    profile.remove();
  });
  await new Promise((resolve, reject) => server.on("error", reject).listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + server.address().port + "/inventory/";
  const errors = [];
  async function launch(offline) {
    await context?.close();
    context = await browser.launchPersistentContext(profile.path, {
      ...(browser === webkit ? devices["iPhone 15"] : {}),
      ...(browser === chromium ? { executablePath: process.env.INVENTORY_BROWSER || undefined } : {}),
      ...(browser === firefox ? {} : { isMobile: true }),
      offline: offline && !simulateIndicator,
      hasTouch: true, deviceScaleFactor: 1, viewport: { width: 393, height: 852 }
    });
    await context.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => {
      errors.push("Unexpected external request");
      return route.abort();
    });
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(12000);
    page.on("pageerror", err => errors.push(err.message));
    page.on("dialog", dialog => { errors.push(dialog.message()); return dialog.dismiss(); });
    if (offline && simulateIndicator) {
      await page.addInitScript(() => Object.defineProperty(navigator, "onLine", { value: false }));
    }
    const response = await page.goto(url);
    if (offline) {
      assert.ok(!server.listening && response.ok());
      if (browser === chromium) assert.ok(response.fromServiceWorker());
      assert.ok(await page.evaluate(() => !!navigator.serviceWorker.controller));
      assert.equal(await page.evaluate(() => navigator.onLine), false);
    }
    await page.waitForFunction(() => !document.getElementById("inventoryApp").inert);
    return page;
  }

  let page = await launch(false);
  // Production registers automatically on HTTPS. Use the same setup on this trusted loopback origin.
  await page.evaluate(() => registerAppServiceWorker());
  await page.waitForFunction(() => !/checking/i.test(offlineBadge.textContent));
  assert.match(await page.locator("#offlineBadge").textContent(), /ready offline/i);
  assert.ok(await page.locator("#updateBanner").isHidden(), "a fresh install should not prompt for its own update");
  await page.selectOption("#cloudPreset", "tampa_vacant");
  await page.fill("#employeeInitials", "QA");
  await page.click("#entryModeBtn");
  assert.ok(await page.locator("#offlineBadge").isVisible());
  await new Promise(resolve => server.close(resolve));
  if (simulateIndicator) {
    await page.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { value: false });
      window.dispatchEvent(new Event("offline"));
    });
  } else await context.setOffline(true);

  async function reviewPhoto(code) {
    const image = await page.evaluate(value => {
      const c = document.createElement("canvas");
      c.width = 960;
      c.height = 480;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.fillStyle = "black";
      ctx.textAlign = "center";
      ctx.font = "bold 118px Arial";
      ctx.fillText(value, 480, 282);
      return c.toDataURL().split(",")[1];
    }, code);
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#scanContainerOcrBtn")]);
    await chooser.setFiles({ name: "scan.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
    await page.click("#ocrScanCropBtn");
    await page.locator("#ocrReviewInput").waitFor({ timeout: 60000 });
    assert.doesNotMatch(await page.locator("#ocrStatus").textContent(), /automatic reading failed/i);
    await page.fill("#ocrReviewInput", code);
    await page.waitForFunction(() => !ocrScanRunning && !ocrCropState.draftPending && ocrDraftSaveStatus.classList.contains("success"));
  }
  async function confirmScan() {
    await page.click("#ocrUseVerifiedBtn");
    await page.waitForFunction(() => !ocrSavingEntry && !ocrCropState && !auditWritePending);
  }
  await reviewPhoto("D12345");
  await confirmScan();
  assert.match(await page.locator("#ocrStatus").textContent(), /verified and saved D12345 on this device/i);
  await page.click("#saveCloudEntryModeBtn");
  assert.match(await page.locator("#entryModeCloudStatus").textContent(), /offline.*reconnect/i);
  await page.fill("#containerInput", "D12346");
  await page.click("#addBtn");
  await page.waitForFunction(() => entries.length === 2 && !auditWritePending);
  assert.match(await page.locator("#entryModeCloudSaveBadge").textContent(), /saved on device.*cloud not updated/i);
  const saved = await page.evaluate(() => entries);
  assert.deepEqual(saved.map(e => e.code), ["D12345", "D12346"]);
  await reviewPhoto("D12347");
  const photo = await page.evaluate(() => ocrCropState.dataUrl);

  page = await launch(true);
  assert.equal(await page.inputValue("#cloudPreset"), "tampa_vacant");
  assert.equal(await page.getAttribute("#entryModeBtn", "aria-pressed"), "true");
  assert.deepEqual(await page.evaluate(() => entries), saved);
  assert.match(await page.locator("#status").textContent(), /2 entries saved on this device.*D12346/i);
  assert.match(await page.locator("#pendingScanStatus").innerText(), /2 scans on device · 2 scans awaiting cloud save/i);
  await page.click("#ocrResumeDraftBtn");
  await page.locator("#ocrReviewInput").waitFor();
  assert.equal(await page.inputValue("#ocrReviewInput"), "D12347");
  assert.equal(await page.evaluate(() => ocrCropState.dataUrl), photo);
  // Simulate quitting during a stalled save. The reviewable draft must remain until commit.
  await page.evaluate(() => { inventoryStorage.writeAudit = () => new Promise(() => {}); });
  await page.click("#ocrUseVerifiedBtn");
  await page.waitForFunction(() => auditWritePending);
  assert.match(await page.locator("#ocrStatus").textContent(), /saving D12347.*keep the app open/i);
  assert.ok(await page.locator("#ocrDraftSaveStatus").isHidden());
  page = await launch(true);
  assert.deepEqual(await page.evaluate(() => entries), saved);
  assert.match(await page.locator("#pendingScanStatus").innerText(), /2 scans awaiting cloud save/i);
  await page.click("#ocrResumeDraftBtn");
  await page.locator("#ocrReviewInput").waitFor();
  assert.equal(await page.inputValue("#ocrReviewInput"), "D12347");
  assert.equal(await page.evaluate(() => ocrCropState.dataUrl), photo);
  await confirmScan();

  page = await launch(true);
  assert.match(await page.locator("#status").textContent(), /3 entries saved on this device.*D12347/i);
  assert.match(await page.locator("#pendingScanStatus").innerText(), /3 scans awaiting cloud save/i);
  assert.deepEqual(await page.evaluate(() => entries.map(e => [e.code, e.initials])),
    [["D12345", "QA"], ["D12346", "QA"], ["D12347", "QA"]]);
  assert.equal(await page.evaluate(async () => (await readOcrDraft(activeCloudPresetKey)) ?? null), null);
  assert.deepEqual(errors, []);
});
