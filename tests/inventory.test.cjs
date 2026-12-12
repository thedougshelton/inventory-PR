// Run with Node 20+ and Playwright available: node --test tests/inventory.test.cjs
// Each test gets an empty browser. All network requests are fulfilled here or blocked.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { chromium } = require("playwright");

const root = path.resolve(__dirname, "..");
const app = "http://127.0.0.1:5188/";
const source = file => fs.readFileSync(path.join(root, file), "utf8");
const worker = source("service-worker.js");
const assets = JSON.parse(worker.match(/const APP_PATHS = (\[[\s\S]*?\]);/)[1]);
const paths = new Map(assets.map(asset => [new URL(asset, app).href, asset.split("?")[0]]));
let browser;

before(async () => {
  browser = await chromium.launch({ executablePath: process.env.INVENTORY_BROWSER || undefined });
});
after(async () => browser?.close());

test("the offline manifest has every browser script and no missing files", () => {
  const html = source("index.html").replace(/<!--[\s\S]*?-->/g, "");
  for (const file of paths.values()) assert.ok(fs.existsSync(path.join(root, file)), file);
  for (const [, attrs, js] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const src = attrs.match(/\bsrc="([^"]+)"/)?.[1];
    if (src) assert.ok(assets.includes(src), src);
    else new vm.Script(js);
  }
  new vm.Script(worker);
});

async function setup(t, device = {}, init) {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 320, height: 820 }, ...device });
  if (init) await context.addInitScript(init);
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  const cloud = { row: null, calls: [] };
  await context.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const file = paths.get(url.href);
    if (file) return route.fulfill({ path: path.join(root, file === "./" ? "index.html" : file) });
    if (!url.pathname.endsWith("/functions/v1/inventory-cloud")) return route.abort();
    if (cloud.handler) {
      const response = await cloud.handler(new Request("https://example.invalid", {
        method: request.method(), headers: { origin: new URL(app).origin }, body: request.postData() ?? undefined
      }));
      return route.fulfill({
        status: response.status, headers: Object.fromEntries(response.headers), body: await response.text()
      });
    }
    const headers = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST,OPTIONS",
      "Access-Control-Allow-Headers": "*"
    };
    if (request.method() === "OPTIONS") return route.fulfill({ status: 204, headers });
    const data = request.postDataJSON();
    cloud.calls.push(data.action);
    if (cloud.reply) return route.fulfill({ headers, json: await cloud.reply(data) });
    if (data.action === "save") {
      if (cloud.checkRevision && cloud.row && data.expectedUpdatedAt !== cloud.row.updated_at) {
        return route.fulfill({ status: 409, headers, json: { current: { updated_at: cloud.row.updated_at, sync_key: cloud.row.sync_key } } });
      }
      cloud.row = { ...data.record, updated_at: new Date().toISOString() };
      return route.fulfill({ headers, json: { row: { updated_at: cloud.row.updated_at } } });
    }
    if (data.action === "load") {
      await cloud.delay;
      return route.fulfill({ headers, json: { rows: cloud.row ? [cloud.row] : [] } });
    }
    return route.abort();
  });
  async function open() {
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("dialog", dialog => {
      if (dialog.type() === "prompt") {
        if (dialog.message().includes("OVERWRITE")) {
          cloud.overwritePrompt = dialog.message();
          return cloud.allowOverwrite ? dialog.accept("OVERWRITE") : dialog.dismiss();
        }
        return dialog.accept(dialog.message().includes("UNLOCK") ? "UNLOCK" : "0000");
      }
      cloud.lastConfirmation = dialog.message();
      return cloud.cancel ? dialog.dismiss() : dialog.accept();
    });
    await page.goto(app);
    await page.waitForFunction(() => !document.getElementById("inventoryApp").inert);
    return page;
  }
  const page = await open();
  const id = key => page.locator("#" + key);
  async function expand(key) {
    if (!await id(key).evaluate(node => node.open)) await id(key).locator(":scope > summary").click();
  }
  const idle = () => page.waitForFunction(() => !auditWritePending && !cloudActionInProgress && !localRecoveryWorking);
  async function click(key) {
    await id(key).click();
    await idle();
  }
  async function add(code) {
    await expand("containerEntryDetails");
    await id("containerInput").fill(code);
    await click("addBtn");
    await page.waitForFunction(value => entries.some(row => row.code === value), code);
  }
  const codes = () => page.evaluate(() => entries.map(item => item.code));
  const download = async key => {
    const [file] = await Promise.all([page.waitForEvent("download"), click(key)]);
    return fs.readFileSync(await file.path());
  };
  await expand("auditDocumentDetails");
  return { page, open, id, expand, click, add, idle, codes, cloud, download };
}

test("controls, labels and accessibility references point to existing elements", async t => {
  const { page, add, expand, click } = await setup(t, {}, () => {
    const listen = EventTarget.prototype.addEventListener;
    const clicks = new WeakSet();
    EventTarget.prototype.addEventListener = function (name, fn, options) {
      if (name === "click" && fn) clicks.add(this);
      return listen.call(this, name, fn, options);
    };
    window.hasClickHandler = el => clicks.has(el) || Boolean(el.onclick);
  });
  async function check() {
    const failures = await page.evaluate(() => {
      const errors = [];
      const ids = new Set();
      for (const el of document.querySelectorAll("[id]")) {
        if (ids.has(el.id)) errors.push("Duplicate " + el.id);
        ids.add(el.id);
      }
      for (const attr of ["for", "aria-controls", "aria-labelledby", "aria-describedby"]) {
        for (const el of document.querySelectorAll("[" + attr + "]")) {
          for (const id of el.getAttribute(attr).trim().split(/\s+/)) {
            if (!ids.has(id)) errors.push(attr + " points to " + id);
          }
        }
      }
      for (const button of document.querySelectorAll("button")) {
        // The disabled clear placeholder is replaced after locking. The column picker
        // binds its apply/cancel callbacks only during an active file preview.
        if (button.matches("#finishClearLocked:disabled, #inventoryColumnPicker[hidden] button")) continue;
        if (!window.hasClickHandler(button)) errors.push("Unwired " + (button.id || button.textContent));
        if (!button.textContent.trim() && !button.getAttribute("aria-label")) errors.push("Unlabeled " + button.id);
      }
      return [...new Set(errors)];
    });
    assert.deepEqual(failures, []);
  }
  await check();
  const openPicker = async () => {
    await page.locator("#occupiedFileInput").setInputFiles({
      name: "columns.csv", mimeType: "text/csv", buffer: Buffer.from("My numbers,Length\nD12041,12\n")
    });
    await page.locator("#inventoryColumnPicker").waitFor();
  };
  await openPicker();
  await check();
  await click("inventoryColumnsCancel");
  assert.equal(await page.evaluate(() => occupiedMaster.codes.length), 0);
  await openPicker();
  await page.locator("#inventoryNumberColumn").selectOption("0");
  await page.locator("#inventorySizeColumn").selectOption("1");
  await click("inventoryColumnsApply");
  await page.waitForFunction(() => occupiedMaster.codes[0] === "D12041" && !auditWritePending);
  await add("D12041");
  await expand("activeEntriesDetails");
  await expand("deletedEntriesDetails");
  await check();
  await page.getByRole("button", { name: "Delete D12041", exact: true }).click();
  await click("confirmDeleteBtn");
  assert.match(await page.locator("#workNotice").innerText(), /deleted entries/i);
  await check();
  await page.getByRole("button", { name: "Restore D12041", exact: true }).click();
  await page.waitForFunction(() => entries.length === 1 && !auditWritePending);
  assert.match(await page.locator("#workNotice").innerText(), /back to active entries/i);
  await click("entryModeBtn");
  await click("toggleContainerKeyboardBtn");
  await check();
});

test("device save feedback waits for commit, survives denied persistence and never starts a cloud save", async t => {
  const { page, id, click, add, cloud, codes, idle } = await setup(t, { isMobile: true, hasTouch: true }, () => {
    window.persistenceCalls = 0;
    Object.defineProperty(navigator.storage, "persist", { value: async () => {
      window.persistenceCalls++;
      throw new Error("Persistent storage unavailable");
    } });
  });
  await click("entryModeBtn");
  await add("D31000");
  assert.equal(await page.evaluate(() => window.persistenceCalls), 1);
  await id("containerInput").fill("D31001");
  await page.evaluate(() => {
    const write = inventoryStorage.writeAudit;
    inventoryStorage.writeAudit = () => new Promise((resolve, reject) => {
      window.failWrite = () => {
        inventoryStorage.writeAudit = write;
        reject(new Error("No free space"));
      };
    });
  });
  await id("addBtn").click();
  await page.waitForFunction(() => auditWritePending);
  assert.match(await id("status").textContent(), /saving D31001.*keep the app open/i);
  assert.match(await id("entryModeCloudSaveBadge").textContent(), /saving on device/i);
  assert.equal(await id("count").textContent(), "1");
  await page.evaluate(() => window.failWrite());
  await idle();
  assert.match(await id("status").textContent(), /could not save/i);
  assert.equal(await id("containerInput").inputValue(), "D31001");
  assert.deepEqual(await codes(), ["D31000"]);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D31000"]);
  assert.equal(await id("containerInput").inputValue(), "D31001");
  await click("addBtn");
  assert.match(await id("status").textContent(), /Saved #2 D31001 on this device/i);
  await page.context().setOffline(true);
  await page.waitForFunction(() => /offline.*saved on device/i.test(entryModeCloudSaveBadge.textContent));
  await page.context().setOffline(false);
  await page.waitForFunction(() => /cloud save needed/i.test(entryModeCloudSaveBadge.textContent));
  await id("reconnectNotice").waitFor();
  await click("findCloudSaveBtn");
  assert.equal(await page.evaluate(() => document.activeElement.id), "saveCloudEntryModeBtn");
  assert.deepEqual(cloud.calls, []);
  assert.deepEqual(await codes(), ["D31000", "D31001"]);
});

test("reconnect reminders survive reopening, respect the audit and only navigate until a manual save", async t => {
  const { page, id, click, add, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await add("D31111");
  assert.ok(await id("reconnectNotice").isHidden());
  await page.context().setOffline(false);
  await id("reconnectNotice").waitFor();
  await page.reload();
  await id("reconnectNotice").waitFor();
  await id("cloudPreset").selectOption("tampa_vacant");
  assert.ok(await id("reconnectNotice").isHidden());
  await id("cloudPreset").selectOption("tampa");
  await id("reconnectNotice").waitFor();
  await click("dismissReconnectBtn");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  assert.ok(await id("reconnectNotice").isHidden());
  await page.context().setOffline(true);
  await page.waitForFunction(() => /offline/i.test(cloudSaveBadge.textContent));
  await page.context().setOffline(false);
  await click("findCloudSaveBtn");
  assert.ok(await id("saveCloudBtn").isVisible());
  assert.deepEqual(cloud.calls, []);
  await click("saveCloudBtn");
  assert.deepEqual(cloud.calls, ["save"]);
  assert.ok(await id("reconnectNotice").isHidden());
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
  await page.context().setOffline(true);
  await page.context().setOffline(false);
  assert.ok(await id("reconnectNotice").isHidden());
  assert.deepEqual(cloud.calls, ["save"]);
});

test("Big Entry shows independent device and upload limits with a working backup shortcut", async t => {
  const { page, id, click, add, cloud, codes } = await setup(t, { isMobile: true, hasTouch: true });
  await click("entryModeBtn");
  await add("D32222");
  await page.waitForFunction(() => !cloudCapacity.hidden);
  await page.evaluate(async () => {
    Object.defineProperty(navigator.storage, "estimate", { value: async () => ({ usage: 85, quota: 100 }), configurable: true });
    await renderStorageHealth();
    showCloudCapacity(CLOUD_MAX_PAYLOAD_BYTES * 0.8);
  });
  assert.ok(await id("entryDeviceWarning").isVisible());
  assert.match(await id("entryCapacityWarning").innerText(), /80%/);
  await page.evaluate(() => showCloudCapacity(CLOUD_MAX_PAYLOAD_BYTES + 1));
  assert.match(await id("entryCapacityWarning").innerText(), /too large/i);
  await page.evaluate(() => showCloudCapacity(1024));
  assert.ok(await id("entryCapacityWarning").isHidden());
  assert.ok(await id("entryDeviceWarning").isVisible());
  await click("entryBackupShortcut");
  assert.ok(await id("downloadFullAuditBackupBtn").isVisible());
  assert.equal(await page.evaluate(() => document.activeElement.id), "downloadFullAuditBackupBtn");
  await click("entryModeBtn");
  await page.evaluate(async () => {
    Object.defineProperty(navigator.storage, "estimate", { value: async () => ({ usage: 10, quota: 100 }) });
    await renderStorageHealth();
  });
  assert.ok(await id("entryStorageWarnings").isHidden());
  assert.deepEqual(await codes(), ["D32222"]);
  assert.deepEqual(cloud.calls, []);
});

test("Big Entry scan replacement preserves the reviewed photo on cancellation, bad input or a storage conflict", async t => {
  const { page, id, click, cloud, codes } = await setup(t, { isMobile: true, hasTouch: true });
  await click("entryModeBtn");
  const image = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
  async function choose(buffer = Buffer.from(image, "base64")) {
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), click("chooseContainerOcrPhotoBtn")]);
    await chooser.setFiles({ name: "label.png", mimeType: "image/png", buffer });
    await page.waitForFunction(() => !ocrPhotoRequest && !pendingOcrPicker);
  }
  await choose();
  await page.evaluate(() => showOcrReview("D12345", "Check the number.", "warning"));
  await page.waitForFunction(() => ocrCropState.stored && !ocrCropState.draftPending);
  const original = await page.evaluate(() => ocrCropState.id);
  async function checkReview() {
    assert.equal(await page.evaluate(() => ocrCropState?.id), original);
    assert.equal(await id("ocrReviewInput").inputValue(), "D12345");
    assert.ok(await id("ocrUseVerifiedBtn").isEnabled());
    assert.deepEqual(await codes(), []);
  }
  cloud.cancel = true;
  await choose();
  assert.match(cloud.lastConfirmation, /replace the unfinished scan/i);
  await checkReview();
  cloud.cancel = false;
  await choose(Buffer.from("not an image"));
  await checkReview();
  assert.match(await id("status").textContent(), /previous scan was kept/i);
  await page.evaluate(() => {
    window.originalDraftWriter = changeOcrDraft;
    changeOcrDraft = async () => { throw new Error("No storage space"); };
  });
  await choose();
  await checkReview();
  assert.match(await id("ocrStatus").textContent(), /previous scan was kept/i);
  await page.evaluate(async () => {
    changeOcrDraft = window.originalDraftWriter;
    const draft = await readOcrDraft(activeCloudPresetKey);
    await changeOcrDraft(activeCloudPresetKey, ocrDraftReference(draft), { ...draft, revision: draft.revision + 1, reviewCode: "D54321" });
  });
  await choose();
  await checkReview();
  assert.equal(await page.evaluate(async () => (await readOcrDraft(activeCloudPresetKey)).reviewCode), "D54321");
  await click("entryModeBtn");
  await id("cloudPreset").selectOption("tampa_vacant");
  assert.equal(await id("cloudPreset").inputValue(), "tampa");
  assert.match(await id("workNotice").textContent(), /before switching audits/i);
  await checkReview();
  await click("entryModeBtn");
  await click("chooseContainerOcrPhotoBtn");
  assert.match(await id("ocrStatus").textContent(), /finish it or tap cancel scan/i);
  await checkReview();

  await click("ocrCancelCropBtn");
  await id("ocrResumeDraftBtn").waitFor();
  await click("ocrResumeDraftBtn");
  await page.waitForFunction(() => ocrCropState?.stored && !ocrPhotoRequest);
  assert.equal(await id("ocrReviewInput").inputValue(), "D54321");
  await choose();
  assert.notEqual(await page.evaluate(() => ocrCropState?.id), original);
  assert.ok(await id("ocrReviewInput").isHidden());
  assert.ok(await page.evaluate(() => ocrCropState.stored));
  await click("ocrCancelCropBtn");
  await page.waitForFunction(async () => !storedOcrDraft && !await readOcrDraft(activeCloudPresetKey));
  await page.evaluate(() => { changeOcrDraft = async () => { throw new Error("No storage space"); }; });
  await choose();
  assert.equal(await page.evaluate(() => ocrCropState.stored), false);
  await click("chooseContainerOcrPhotoBtn");
  assert.match(await id("ocrStatus").textContent(), /finish it or tap cancel scan/i);
  assert.ok(await id("ocrCropPanel").isVisible());
});

test("Big Entry Mode preserves notes with their original container and supports keypad corrections", async t => {
  const { page, id, click, codes, expand, idle } = await setup(t, { isMobile: true, hasTouch: true });
  const key = label => id("containerKeyboard").getByRole("button", { name: label, exact: true }).tap();
  await expand("containerEntryDetails");
  await id("employeeInitials").fill("QA");
  await id("containerInput").fill("D12345");
  await id("notesInput").fill("Bent door");
  await click("entryModeBtn");
  assert.ok(await id("notesInput").isVisible());
  assert.notEqual(await page.evaluate(() => document.activeElement.id), "containerInput");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await id("entryModeBtn").getAttribute("aria-pressed"), "true");
  assert.equal(await id("notesInput").inputValue(), "BENT DOOR");
  assert.ok(await id("notesInput").isVisible());
  await click("addBtn");
  assert.equal(await id("notesInput").inputValue(), "");
  await click("toggleContainerKeyboardBtn");
  for (const c of "D12345") await key(c);
  await key("Enter");
  await idle();
  assert.match(await id("status").textContent(), /duplicate blocked/i);
  assert.deepEqual(await codes(), ["D12345"]);
  await key("D");
  assert.equal(await id("containerInput").inputValue(), "D");
  for (const c of "02346") await key(c);
  await id("containerInput").evaluate(el => el.setSelectionRange(1, 2));
  await key("1");
  assert.equal(await id("containerInput").inputValue(), "D12346");
  await key("Enter");
  await idle();
  await click("entryModeBtn");
  assert.deepEqual(await page.evaluate(() => entries.map(e => [e.code, e.initials, e.notes])),
    [["D12345", "QA", "BENT DOOR"], ["D12346", "QA", ""]]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
});

test("Big Entry keeps the photo for manual review if the OCR worker fails without an error message", async t => {
  const { page, id, click, add, codes, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  await click("entryModeBtn");
  await add("D43210");
  const photo = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 480;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = "black";
    ctx.font = "bold 118px Arial";
    ctx.textAlign = "center";
    ctx.fillText("D12345", 480, 282);
    return canvas.toDataURL().split(",")[1];
  });
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), click("chooseContainerOcrPhotoBtn")]);
  await chooser.setFiles({ name: "scan.png", mimeType: "image/png", buffer: Buffer.from(photo, "base64") });
  await page.waitForFunction(() => ocrCropState?.stored && !ocrPhotoRequest);
  await page.reload();
  await id("ocrResumeDraftBtn").waitFor();
  await page.evaluate(async () => {
    const read = readOcrDraft;
    readOcrDraft = async () => { throw new Error("Storage temporarily unavailable"); };
    try { await refreshStoredOcrDraft(); } finally { readOcrDraft = read; }
  });
  assert.match(await id("ocrDraftWarning").textContent(), /could not check for an unfinished scan/i);
  assert.ok(await id("ocrResumeDraftBtn").isVisible());
  await page.evaluate(() => refreshStoredOcrDraft());
  assert.ok(await id("ocrDraftWarning").isHidden());
  await page.evaluate(() => loadAllFromCloud());
  assert.deepEqual(cloud.calls, []);
  assert.match(await id("entryModeCloudStatus").textContent(), /finish or cancel/i);
  await click("ocrResumeDraftBtn");
  await page.waitForFunction(() => ocrCropState?.stored && !ocrPhotoRequest);
  await id("containerInput").fill("D12346");
  await page.evaluate(() => { window.Tesseract.createWorker = () => Promise.reject(); });
  await click("ocrScanCropBtn");
  await id("ocrReviewInput").waitFor();
  assert.match(await id("ocrStatus").textContent(), /automatic reading failed/i);
  assert.ok(await id("ocrCropPanel").isVisible());
  assert.equal(await id("ocrReviewInput").inputValue(), "");
  assert.ok(await id("ocrUseVerifiedBtn").isDisabled());
  assert.deepEqual(await codes(), ["D43210"]);
  await id("ocrReviewInput").fill("D12345");
  await click("ocrUseVerifiedBtn");
  await page.waitForFunction(() => !ocrSavingEntry && !ocrCropState);
  assert.deepEqual(await codes(), ["D43210", "D12345"]);
  assert.equal(await id("containerInput").inputValue(), "D12346");
});

test("Big Entry cloud controls report failures even when the entry panel is closed and keep unfinished drafts local", async t => {
  const { page, id, click, add, cloud, codes } = await setup(t, { isMobile: true, hasTouch: true });
  await click("entryModeBtn");
  assert.ok(await id("saveCloudEntryModeBtn").isDisabled());
  await add("D55555");
  await id("containerInput").fill("D66666");
  await click("entryModeBtn");
  await id("notesInput").fill("CHECK SEAL");
  await click("entryModeBtn");
  await page.locator("#containerEntryDetails > summary").click();
  cloud.cancel = true;
  await click("saveCloudEntryModeBtn");
  assert.match(cloud.lastConfirmation, /unfinished entry/i);
  assert.deepEqual(cloud.calls, []);
  cloud.cancel = false;
  cloud.reply = async () => ({ error: "No valid cloud receipt" });
  await click("saveCloudEntryModeBtn");
  assert.ok(await id("entryModeCloudStatus").isVisible());
  assert.match(await id("entryModeCloudStatus").textContent(), /could not be confirmed/i);
  assert.match(await id("entryModeCloudSaveBadge").textContent(), /cloud save needed/i);
  delete cloud.reply;
  await click("saveCloudEntryModeBtn");
  assert.equal(cloud.row.payload.entries.length, 1);
  assert.match(await id("entryModeCloudStatus").textContent(), /only on this device/i);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await id("containerInput").inputValue(), "D66666");
  assert.equal(await id("notesInput").inputValue(), "CHECK SEAL");
  assert.match(await id("entryModeCloudSaveBadge").textContent(), /draft excluded/i);
  assert.deepEqual(await codes(), ["D55555"]);
});

test("an uploaded list or a cleared audit cannot overwrite cloud scans in Big Entry Mode", async t => {
  const { page, id, click, add, cloud, download, expand } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "expected.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await click("entryModeBtn");
  assert.ok(await id("saveCloudEntryModeBtn").isDisabled());
  await page.evaluate(() => saveAllToCloud());
  assert.deepEqual(cloud.calls, []);
  await add("D12345");
  await click("entryModeBtn");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  await click("saveCloudBtn");
  assert.equal(cloud.row.payload.editLocked, true);
  await expand("finishClearDetails");
  await id("finishConfirm").fill("FINISHED");
  await click("finishClearBtn");
  await page.waitForFunction(() => !editLocked && !auditWritePending);
  await click("entryModeBtn");
  assert.ok(await id("saveCloudEntryModeBtn").isDisabled());
  await page.evaluate(() => saveAllToCloud());
  assert.deepEqual(cloud.calls, ["save"]);
  assert.equal(cloud.row.payload.entries[0].code, "D12345");
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["D12345"]);
  assert.equal(await page.evaluate(() => lastCloudRemoteUpdatedAt), "");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await page.evaluate(() => lastCloudRemoteUpdatedAt), "");
  cloud.checkRevision = true;
  await add("D12346");
  await click("saveCloudEntryModeBtn");
  assert.match(cloud.overwritePrompt, /OVERWRITE/);
  assert.equal(cloud.row.payload.entries[0].code, "D12345");
  assert.deepEqual(await page.evaluate(() => entries.map(e => e.code)), ["D12346"]);
  cloud.allowOverwrite = true;
  await click("saveCloudEntryModeBtn");
  assert.equal(cloud.row.payload.entries[0].code, "D12346");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await page.evaluate(() => lastCloudRemoteUpdatedAt), cloud.row.updated_at);
});

test("Start Here remembers its open state and keeps the current step visible while closed", async t => {
  const { page, id, add, codes, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  const heading = page.locator("#auditGuide > summary");
  assert.ok(await id("guideSteps").isVisible());
  await heading.click();
  assert.ok(await id("guideNextBtn").isHidden());
  assert.ok(await id("guideSteps").isHidden());
  assert.ok(await id("guideTitle").isVisible());
  assert.ok(await id("guideStep").isVisible());
  assert.equal(await id("guideStep").textContent(), "Step 2 of 4");
  await add("D43210");
  assert.equal(await id("guideStep").textContent(), "Step 3 of 4");
  assert.ok(await id("guideSteps").isHidden());
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.ok(await heading.isVisible());
  assert.ok(await id("guideSteps").isHidden());
  assert.equal(await id("guideStep").textContent(), "Step 3 of 4");
  await heading.press("Enter");
  await id("guideSteps").waitFor();
  assert.ok(await id("guideReviewBtn").isVisible());
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.ok(await id("guideSteps").isVisible());
  assert.deepEqual(await codes(), ["D43210"]);
  assert.deepEqual(cloud.calls, []);
});

test("the view picker collapses with Start Here and stays in sync with Audit Setup without losing work", async t => {
  const { page, id, click, expand, add, codes, cloud } = await setup(t);
  async function checkView(phone) {
    assert.equal(await id("phoneViewBtn").getAttribute("aria-pressed"), String(phone));
    assert.equal(await id("computerViewBtn").getAttribute("aria-pressed"), String(!phone));
    assert.equal(await id("switchDeviceLabel").textContent(), phone ? "Use computer view" : "Use phone view");
    assert.equal(await id("deviceViewLabel").textContent(), phone ? "Phone / tablet" : "Computer");
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  await checkView(false);
  assert.match(await id("guidePhoneList").textContent(), /Use phone view/);
  await id("cloudPreset").selectOption("tampa_vacant");
  await id("employeeInitials").fill("QA");
  await add("D12345");
  await id("containerInput").fill("D65432");
  await id("notesInput").fill("Check seal");
  await page.locator("#auditDocumentDetails > summary").click();
  assert.ok(await page.locator("#auditGuide .view-picker").isVisible());
  for (const key of ["computerViewBtn", "phoneViewBtn"]) {
    const rect = await id(key).boundingBox();
    assert.ok(rect && rect.height >= 44 && rect.width >= 44);
  }
  await click("phoneViewBtn");
  await click("phoneViewBtn");
  await checkView(true);
  await page.locator("#auditGuide > summary").click();
  assert.ok(await id("viewPickerLabel").isHidden());
  assert.ok(await id("computerViewBtn").isHidden());
  assert.ok(await id("phoneViewBtn").isHidden());
  assert.ok(await id("guideSteps").isHidden());
  assert.ok(await id("switchDeviceBtn").isHidden());
  await expand("auditDocumentDetails");
  assert.ok(await id("loadListBtn").isVisible());
  await click("switchDeviceBtn");
  await checkView(false);
  assert.ok(await id("chooseOccupiedFileBtn").isVisible());
  assert.ok(await id("phoneViewBtn").isHidden());
  await expand("auditGuide");
  await id("phoneViewBtn").press("Enter");
  await checkView(true);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await checkView(true);
  await click("computerViewBtn");
  await checkView(false);
  assert.equal(await id("cloudPreset").inputValue(), "tampa_vacant");
  assert.equal(await id("employeeInitials").inputValue(), "QA");
  assert.equal(await id("containerInput").inputValue(), "D65432");
  assert.equal(await id("notesInput").inputValue(), "CHECK SEAL");
  assert.deepEqual(await codes(), ["D12345"]);
  assert.deepEqual(cloud.calls, []);
});

test("choose an audit before entering initials and keep each audit's initials separate", async t => {
  const { page, id, click, cloud } = await setup(t);
  await page.locator("#auditDocumentDetails > summary").click();
  assert.ok(await id("cloudPreset").isVisible());
  assert.deepEqual(await page.locator(".setup-card :is(#cloudPreset, #employeeInitials)").evaluateAll(
    nodes => nodes.map(node => node.id)), ["cloudPreset", "employeeInitials"]);
  await id("employeeInitials").fill("AB");
  await id("cloudPreset").selectOption("tampa_vacant");
  await id("employeeInitials").fill("CD");
  await id("cloudPreset").selectOption("tampa");
  assert.equal(await id("employeeInitials").inputValue(), "AB");
  await id("cloudPreset").selectOption("tampa_vacant");
  assert.equal(await id("employeeInitials").inputValue(), "CD");
  await click("guideNextBtn");
  assert.equal(await id("activeAuditLabel").textContent(), "Tampa Vacant Unit Audit");
  assert.equal(await page.evaluate(() => document.activeElement.id), "chooseOccupiedFileBtn");
  assert.ok(await id("sendListBtn").isHidden());
  await click("finalExportBtn");
  assert.match(await id("auditExportStatus").textContent(), /Get Scans from Phone/i);
  assert.deepEqual(cloud.calls, []);
});

test("Container Entry comes immediately before Inventory Audit and both can stay open", async t => {
  const { page, id, click, expand } = await setup(t);
  await expand("containerEntryDetails");
  await expand("inventoryAuditDetails");
  assert.ok(await id("containerInput").isVisible());
  assert.ok(await id("occupiedStatus").isVisible());
  assert.ok(await page.evaluate(() => {
    const entry = document.querySelector("#containerEntryDetails").closest("section");
    const audit = document.querySelector("#inventoryAuditDetails").closest("section");
    return entry.nextElementSibling === audit && entry.getBoundingClientRect().bottom <= audit.getBoundingClientRect().top;
  }));
});

test("a first-time user can scan without a list, review a saved entry, and safely revisit completion", async t => {
  const { page, id, click, expand, codes, download } = await setup(t);
  await page.locator("#auditDocumentDetails > summary").click();
  assert.equal(await id("guideTitle").textContent(), "Start here");
  await id("employeeInitials").fill("QA");
  await click("guideNextBtn");
  assert.ok(await id("cloudPreset").isVisible());
  const lockedClear = page.getByRole("button", { name: "Clear Completed Audit (If Needed)", exact: true });
  assert.ok(await lockedClear.isVisible());
  assert.ok(await lockedClear.isDisabled());
  assert.equal(await id("finishClearHint").innerText(), "Available after Final Export + Lock.");
  assert.ok(await id("finishClearDetails").isHidden());
  assert.ok(await id("finishClearBtn").isDisabled());
  await expand("containerEntryDetails");
  await id("containerInput").fill("D54321");
  assert.equal(await id("guideTitle").textContent(), "Unfinished entry");
  await click("addBtn");
  assert.equal(await id("guideTitle").textContent(), "Review your scans");
  await click("entryReviewBtn");
  await click("reviewEntriesBtn");
  await id("list").getByText("D54321", { exact: true }).waitFor();
  await page.locator("#activeEntriesDetails .back-to-review").click();
  assert.equal(await page.evaluate(() => document.activeElement.closest("details")?.id), "inventoryAuditDetails");
  await click("reviewReportBtn");
  await id("finalReport").waitFor();
  await click("reportExportBtn");
  assert.ok(await lockedClear.isVisible());
  assert.ok(await lockedClear.isDisabled());
  assert.ok(await id("finishClearDetails").isHidden());
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  assert.ok(await id("finishClearLocked").isHidden());
  assert.ok(await page.locator(".audit-final-export #finishClearDetails").isVisible());
  assert.ok(await id("finishClearBtn").isHidden());
  await click("guideNextBtn");
  assert.equal(await page.evaluate(() => document.activeElement.id), "completionTitle");
  await expand("finishClearDetails");
  assert.ok(await id("finishClearBtn").isEnabled());
  await id("finishConfirm").fill("FINISHED");
  await click("unlockBtn");
  assert.ok(await lockedClear.isVisible());
  assert.ok(await lockedClear.isDisabled());
  assert.ok(await id("finishClearDetails").isHidden());
  assert.equal(await id("finishConfirm").inputValue(), "");
  assert.deepEqual(await codes(), ["D54321"]);
});

test("a locked final export invalidates the cloud badge and refuses an older copy", async t => {
  const { page, add, click, id, cloud, download, codes } = await setup(t);
  await add("D12345");
  await click("saveCloudBtn");
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
  assert.ok((await download("finalExportBtn")).length);
  await page.waitForFunction(() => editLocked);
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved on device · Cloud save needed");
  assert.ok(await id("loadCloudCombinedBtn").isHidden());
  await page.evaluate(() => loadAllFromCloud());
  assert.deepEqual(cloud.calls, ["save"]);
  await click("saveCloudBtn");
  assert.equal(cloud.row.payload.editLocked, true);
  await click("unlockBtn");
  await click("loadCloudCombinedBtn");
  assert.deepEqual(await codes(), ["D12345"]);
  assert.ok(await page.evaluate(() => editLocked && hasFreshFinalExport()));
});

test("two browsers exchange scans, locked reports and prior versions through the local cloud handler", {
  skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
}, async t => {
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  const pc = await setup(t, { viewport: { width: 1200, height: 850 } });
  const phone = await setup(t, { isMobile: true, hasTouch: true });
  pc.cloud.handler = phone.cloud.handler = db.handle;
  await pc.id("employeeInitials").fill("PC");
  await phone.id("employeeInitials").fill("PH");
  await pc.id("occupiedFileInput").setInputFiles({
    name: "SiteLink.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\nD12346,12\n")
  });
  await pc.page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  await pc.click("sendListBtn");
  await phone.click("loadListBtn");
  assert.deepEqual(await phone.page.evaluate(() => occupiedMaster.codes), ["D12345", "D12346"]);
  assert.equal(await phone.id("employeeInitials").inputValue(), "PH");
  await phone.click("startScanningBtn");
  await phone.id("notesInput").fill("Check door");
  await phone.click("entryModeBtn");
  await phone.add("D12345");
  await phone.click("saveCloudEntryModeBtn");
  assert.match(await phone.id("entryModeCloudStatus").textContent(), /cloud save complete/i);
  await phone.add("D12346");
  await phone.click("saveCloudEntryModeBtn");
  await pc.click("loadCloudCombinedBtn");
  assert.deepEqual(await pc.codes(), ["D12345", "D12346"]);
  assert.deepEqual(await pc.page.evaluate(() => entries.map(e => [e.notes, e.initials])), [["CHECK DOOR", "PH"], ["", "PH"]]);
  const excel = await pc.download("finalExportBtn");
  assert.ok(excel.length > 1000);
  await pc.page.waitForFunction(() => editLocked && !exportInProgress);
  await pc.click("saveCloudBtn");
  const full = "TAMPA_MONTHLY_AUDIT_FULL_AUDIT";
  assert.equal(db.secure.get(full).payload.editLocked, true);
  // This phone still has the pre-lock revision. A stale save must never silently undo the lock.
  await phone.click("saveCloudEntryModeBtn");
  assert.match(phone.cloud.overwritePrompt, /OVERWRITE/);
  assert.equal(db.secure.get(full).payload.editLocked, true);
  await pc.click("unlockBtn");
  await pc.expand("auditBackupDetails");
  await pc.expand("cloudHistoryDetails");
  await pc.click("refreshCloudHistoryBtn");
  assert.equal(await pc.id("cloudHistorySelect").locator("option").count(), 3);
  await pc.id("cloudHistorySelect").selectOption({ index: 2 });
  await pc.click("loadCloudHistoryBtn");
  assert.deepEqual(await pc.codes(), ["D12345"]);
  assert.equal(db.secure.get(full).payload.entries.length, 2);
  assert.equal(db.secure.get(full).payload.editLocked, true);
  assert.deepEqual(await phone.codes(), ["D12345", "D12346"]);
  assert.equal(await pc.id("cloudSaveBadge").textContent(), "Saved on device · Cloud save needed");
});

test("Get Scans from Phone refuses to replace saved records with a legacy list-only cloud copy", async t => {
  const { page, id, add, click, cloud, codes } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "list.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await add("D12345");
  await click("saveCloudBtn");
  cloud.row.payload.entries = [];
  cloud.row.payload.nextSequence = 1;
  await click("loadCloudCombinedBtn");
  assert.match(await id("cloudSyncStatus").textContent(), /no scans.*kept/i);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved on device · Cloud save needed");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12345"]);
});

test("delayed and incomplete cloud loads preserve local scans", async t => {
  const { page, cloud, add, id, click, codes, idle } = await setup(t);
  await add("D12345");
  await click("saveCloudBtn");
  let release;
  cloud.delay = new Promise(resolve => { release = resolve; });
  await id("loadCloudCombinedBtn").click();
  await page.waitForFunction(() => cloudActionInProgress);
  await id("containerInput").fill("D12346");
  await id("addBtn").click();
  await page.waitForFunction(() => entries.length === 2 && !auditWritePending);
  release();
  await idle();
  assert.deepEqual(await codes(), ["D12345", "D12346"]);
  cloud.row.payload = { deletedEntries: [] };
  await click("loadCloudCombinedBtn");
  assert.deepEqual(cloud.calls, ["save", "load", "load"]);
  assert.deepEqual(await codes(), ["D12345", "D12346"]);
});

test("the standard computer, phone and computer workflow guides the user without choosing a mode", async t => {
  const pc = await setup(t, { viewport: { width: 1100, height: 950 } });
  const phone = await setup(t, { isMobile: true, hasTouch: true });
  async function checkStep(app, step) {
    assert.equal(await app.id("guideStep").textContent(), "Step " + step + " of 4");
    assert.deepEqual(await app.page.locator('#guideSteps [aria-current="step"] .step-index').allTextContents(), [String(step)]);
    assert.ok(await app.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  }
  for (const device of [pc, phone]) {
    assert.deepEqual(await device.page.locator("#guideSteps strong").allTextContents(), ["Computer", "Phone", "Phone", "Computer"]);
    assert.deepEqual(await device.page.locator(".audit-management .audit-step-number:visible").allTextContents(),
      ["1", "2", "3", "4"]);
    assert.match(await device.id("guideSteps").textContent(), /Review Scans.*View Final Report.*Final Export \+ Lock/);
    assert.deepEqual(await device.page.locator("#listStepNumber, #progressStepNumber").allTextContents(),
      device === pc ? ["1", "4"] : ["2", "3"]);
  }
  assert.ok(await pc.id("phoneSteps").isVisible());
  assert.ok(await phone.id("phoneSteps").isHidden());
  assert.ok(await phone.id("computerStep").isVisible());
  assert.ok(await phone.id("computerFinish").isVisible());
  assert.ok(await phone.id("computerFinish").evaluate(el =>
    el.getBoundingClientRect().bottom <= document.getElementById("auditBackupDetails").getBoundingClientRect().top));
  await phone.click("guideNextBtn");
  assert.equal(await phone.page.evaluate(() => document.activeElement.id), "loadListBtn");
  await checkStep(pc, 1);
  await checkStep(phone, 2);
  assert.equal(await pc.id("deviceViewLabel").textContent(), "Computer");
  assert.ok(await pc.id("startScanningBtn").isHidden());
  assert.ok(await phone.id("loadListBtn").isVisible());
  assert.ok(await phone.id("startScanningBtn").isHidden());
  assert.ok(await phone.id("finalExportBtn").isHidden());
  await pc.id("occupiedFileInput").setInputFiles({
    name: "SiteLink.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD21234,12\n")
  });
  await pc.page.waitForFunction(() => occupiedMaster.codes.length && !auditWritePending);
  assert.equal(await pc.id("guideTitle").textContent(), "Send the list to your phone");
  await checkStep(pc, 1);
  await pc.click("sendListBtn");
  assert.equal(await pc.id("guideTitle").textContent(), "List sent to the cloud");
  await checkStep(pc, 2);
  assert.equal(await pc.page.locator("#auditGuide button.primary:visible").count(), 0);
  const callsAfterSend = [...pc.cloud.calls];
  await pc.click("guideNextBtn");
  assert.deepEqual(pc.cloud.calls, callsAfterSend);
  assert.ok(await pc.id("sendListBtn").isHidden());
  phone.cloud.row = structuredClone(pc.cloud.row);
  await phone.click("loadListBtn");
  assert.equal(await phone.id("guideTitle").textContent(), "Ready to scan");
  assert.match(await phone.id("guidePhoneList").textContent(), /Start Scanning.*Update List from Computer/);
  await checkStep(phone, 2);
  await phone.click("startScanningBtn");
  await phone.id("containerInput").fill("D21234");
  await phone.click("addBtn");
  await checkStep(phone, 3);
  assert.match(await phone.id("guidePhoneList").textContent(), /Continue Scanning/);
  assert.equal(await phone.id("guideReviewBtn").textContent(), "Save Scans to Cloud");
  assert.ok(await phone.id("guideReviewBtn").evaluate(btn => btn.classList.contains("primary")));
  await phone.click("guideReviewBtn");
  assert.equal(await phone.id("guideTitle").textContent(), "Scans saved to cloud");
  await checkStep(phone, 4);
  assert.equal(await phone.page.locator("#auditGuide button.primary:visible").count(), 0);
  assert.equal(phone.cloud.row.payload.entries.length, 1);
  pc.cloud.row = { ...phone.cloud.row, updated_at: "2020-01-02T00:00:00.000Z" };
  pc.cloud.cancel = true;
  await pc.click("loadCloudCombinedBtn");
  assert.match(pc.cloud.lastConfirmation, /older than your SiteLink list/);
  assert.deepEqual(await pc.codes(), []);
  pc.cloud.row = structuredClone(phone.cloud.row);
  pc.cloud.cancel = false;
  await pc.click("loadCloudCombinedBtn");
  assert.doesNotMatch(pc.cloud.lastConfirmation, /unsaved changes/i);
  assert.deepEqual(await pc.codes(), ["D21234"]);
  assert.equal(await pc.id("guideTitle").textContent(), "Review your scans");
  await checkStep(pc, 4);
  await pc.click("reviewSavedBtn");
  assert.ok(await pc.id("occupiedStatus").isVisible());
  await phone.click("switchDeviceBtn");
  await phone.page.reload();
  await phone.page.waitForFunction(() => auditStorageReady);
  await phone.expand("auditDocumentDetails");
  assert.equal(await phone.id("deviceViewLabel").textContent(), "Computer");
  assert.deepEqual(await phone.page.locator("#listStepNumber, #progressStepNumber").allTextContents(), ["1", "4"]);
  await checkStep(phone, 4);
  assert.deepEqual(await phone.codes(), ["D21234"]);
  assert.deepEqual(phone.cloud.calls, ["load", "save"]);
});

test("SiteLink handoff stays separate from progress, checks only metadata on reopen and accepts updates explicitly", async t => {
  const computer = await setup(t);
  const phone = await setup(t, { isMobile: true, hasTouch: true, userAgent: "Test iPhone" });
  assert.equal(await phone.id("deviceViewLabel").textContent(), "Phone / tablet");
  assert.ok(await phone.id("chooseOccupiedFileBtn").isHidden());
  assert.ok(await phone.id("loadCloudCombinedBtn").isHidden());
  assert.ok(await phone.id("loadListBtn").isVisible());
  assert.ok(await computer.id("loadListBtn").isHidden());
  assert.ok(await computer.id("chooseOccupiedFileBtn").isVisible());
  const rows = new Map();
  const requests = [];
  const listWatch = "v1." + (Date.now() + 3600000) + "." + "a".repeat(64);
  const key = "TAMPA_MONTHLY_AUDIT";
  computer.cloud.reply = phone.cloud.reply = data => {
    requests.push(data);
    if (data.action === "list_status") {
      const row = rows.get(data.syncKey);
      return { list: row ? { sync_key: data.syncKey, updated_at: row.updated_at, count: row.payload.occupiedMaster.codes.length } : null };
    }
    if (data.action === "load") return { listWatch, rows: data.syncKeys.map(name => rows.get(name)).filter(Boolean) };
    const row = { ...data.record, updated_at: new Date().toISOString() };
    rows.set(row.sync_key, row);
    return { listWatch, row: { sync_key: row.sync_key, updated_at: row.updated_at } };
  };
  async function send(csv, count) {
    await computer.id("occupiedFileInput").setInputFiles({
      name: "SiteLink.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\n" + csv)
    });
    await computer.page.waitForFunction(n => occupiedMaster.codes.length === n && !auditWritePending, count);
    await computer.click("sendListBtn");
    assert.equal(rows.get(key).payload.occupiedMaster.codes.length, count);
  }
  await computer.add("D11111");
  await send("D12345,12\n", 1);
  assert.deepEqual([...rows.keys()], [key]);
  assert.deepEqual(Object.keys(rows.get(key).payload).sort(), ["auditPreset", "listVersion", "occupiedMaster", "syncType"]);
  assert.doesNotMatch(JSON.stringify(rows.get(key)), /D11111/);
  await phone.expand("containerEntryDetails");
  await phone.id("notesInput").fill("Check seal");
  await phone.add("D12345");
  await phone.click("loadListBtn");
  assert.deepEqual(await phone.codes(), ["D12345"]);
  assert.ok(await phone.id("startScanningBtn").isVisible());
  assert.equal(await phone.page.evaluate(() => occupiedMaster.items.length), 1);
  await phone.click("saveCloudBtn");
  const progress = rows.get(key + "_FULL_AUDIT");
  assert.equal(progress.payload.entries.length, 1);
  const firstRevision = rows.get(key).updated_at;
  await send("D12345,12\nD12346,16\n", 2);
  assert.equal(requests.at(-1).expectedUpdatedAt, firstRevision);
  assert.strictEqual(rows.get(key + "_FULL_AUDIT"), progress);
  const start = requests.length;
  await phone.page.reload();
  await phone.id("listUpdate").waitFor();
  assert.ok(requests.slice(start).every(r => r.action === "list_status" && r.listWatch === listWatch && !("pin" in r)));
  assert.match(await phone.id("listUpdateSummary").innerText(), /2 expected/);
  assert.equal(await phone.page.evaluate(() => occupiedMaster.codes.length), 1);
  await phone.click("remindListBtn");
  assert.ok(await phone.id("listUpdate").isHidden());
  await phone.expand("auditDocumentDetails");
  phone.cloud.cancel = true;
  await phone.click("loadListBtn");
  assert.equal(await phone.page.evaluate(() => occupiedMaster.codes.length), 1);
  phone.cloud.cancel = false;
  await phone.click("loadListBtn");
  assert.deepEqual(await phone.page.evaluate(() => occupiedMaster.codes), ["D12345", "D12346"]);
  assert.deepEqual(await phone.page.evaluate(() => entries), progress.payload.entries);
  assert.equal(await phone.id("cloudSaveBadge").innerText(), "SAVED ON DEVICE · CLOUD SAVE NEEDED");
  await phone.id("cloudPreset").selectOption("tampa_vacant");
  await phone.click("loadListBtn");
  assert.deepEqual(requests.at(-1).syncKeys, ["TAMPA_VACANT_UNIT_AUDIT"]);
  assert.equal(await phone.page.evaluate(() => occupiedMaster.codes.length), 0);
  assert.ok(await phone.id("listUpdate").isHidden());
});

test("mismatched or delayed SiteLink loads cannot replace local work", async t => {
  const { page, cloud, add, id, click, codes, idle } = await setup(t);
  await add("D12456");
  const list = { fileName: "NEW.CSV", importedAt: new Date().toISOString(), codes: ["D12345"],
    items: [{ code: "D12345", type: "12 FT", rawType: "12" }], rawRows: [] };
  cloud.row = { sync_key: "TAMPA_MONTHLY_AUDIT", updated_at: new Date().toISOString(),
    payload: { auditPreset: "tampa", syncType: "monthlyOccupiedList", listVersion: 1, occupiedMaster: list } };
  await click("loadCloudCombinedBtn");
  assert.match(await id("cloudSyncStatus").textContent(), /LOAD FAILED/);
  await click("switchDeviceBtn");
  list.rawRows = [[{ invalid: true }]];
  await click("loadListBtn");
  assert.match(await id("listTransferStatus").textContent(), /TRANSFER FAILED/);
  list.rawRows = [];
  let release;
  cloud.delay = new Promise(resolve => { release = resolve; });
  await id("loadListBtn").click();
  await page.waitForFunction(() => cloudActionInProgress);
  for (const key of ["computerViewBtn", "phoneViewBtn", "switchDeviceBtn"]) {
    assert.ok(await id(key).isDisabled());
  }
  await id("notesInput").fill("New draft");
  release();
  await idle();
  assert.match(await id("listTransferStatus").textContent(), /LOAD STOPPED/);
  assert.deepEqual(await codes(), ["D12456"]);
  assert.equal(await page.evaluate(() => occupiedMaster.codes.length), 0);
  assert.equal(await id("notesInput").inputValue(), "NEW DRAFT");
});

test("incomplete portable files and cloud rows cannot replace scans with invented audit values", async t => {
  const { page, id, add, click, expand, cloud } = await setup(t);
  await add("D12345");
  const saved = await page.evaluate(() => entries);
  await click("saveCloudBtn");
  const source = structuredClone(cloud.row);
  source.payload.entries[0].code = "D12346";
  cloud.lastConfirmation = "";
  for (const field of ["size", "condition", "status", "timestamp", "deletedAt"]) {
    cloud.row = structuredClone(source);
    const data = cloud.row.payload;
    if (field === "deletedAt") data.deletedEntries.push(data.entries.pop());
    else delete data.entries[0][field];
    await click("loadCloudCombinedBtn");
    assert.match(await id("cloudSyncStatus").textContent(), /load failed.*missing/i, field);
    assert.equal(cloud.lastConfirmation, "");
    assert.deepEqual(await page.evaluate(() => entries), saved);
  }

  await expand("auditBackupDetails");
  await click("toggleImportPanelBtn");
  const backup = structuredClone(source.payload);
  backup.entries[0].condition = " ";
  await id("backupFileInput").setInputFiles({
    name: "incomplete.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backup))
  });
  await page.waitForFunction(() => /import preview failed.*missing/i.test(selectedFileInfo.textContent));
  assert.ok(await id("applyImportBtn").isDisabled());
  assert.deepEqual(await page.evaluate(() => entries), saved);
});

test("unmarked legacy backups still read older entry fields, but partial format markers fail", async t => {
  const { page, add } = await setup(t);
  await add("D12345");
  const result = await page.evaluate(async () => {
    const data = buildFullAuditBackup();
    const row = data.entries[0];
    row["Container Condition"] = "Bad";
    delete row.condition;
    const read = () => readImportFile(new File([JSON.stringify(data)], "older.json"));
    const file = await read();
    const settings = cloudSettings();
    const syncKey = fullAuditCloudSyncName(settings);
    const cloud = validatedCloudData({ sync_key: syncKey, updated_at: data.exportedAt, payload: data }, settings, syncKey);
    data.backupFormatVersion = PORTABLE_BACKUP_VERSION;
    const partial = await read().then(() => "accepted", () => "rejected");
    return [file.entries[0].condition, cloud.entries[0].condition, partial];
  });
  assert.deepEqual(result, ["Bad", "Bad", "rejected"]);
});

test("device recovery keeps deleted history for an active code but rejects duplicate active codes and entry numbers", async t => {
  const { page, add, expand, click, id, codes } = await setup(t);
  await add("D12345");
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  for (const kind of ["duplicate active", "duplicate number", "deleted history"]) {
    const saved = await page.evaluate(async kind => {
      const copy = structuredClone(buildFullAuditBackup());
      const active = copy.entries[0];
      active.code = "D12346";
      const older = { ...active, sequence: 2, notes: "OLD SCAN", deletedAt: copy.exportedAt };
      if (kind === "duplicate active") copy.entries.push(older);
      else {
        if (kind === "duplicate number") Object.assign(older, { sequence: active.sequence, code: "D12347" });
        copy.deletedEntries.push(older);
      }
      copy.nextSequence = 3;
      copy.recoveryPresetKey = selectedCloudPresetKey();
      const ok = await appendAuditRecoveryCopy(copy.recoveryPresetKey, copy);
      renderRecoveryStatus();
      return ok;
    }, kind);
    assert.ok(saved);
    await click("restoreLastChangeBtn");
    if (kind !== "deleted history") {
      assert.match(await id("localRecoveryStatus").textContent(), /could not be restored/i);
      assert.deepEqual(await codes(), ["D12345"]);
    }
  }
  assert.deepEqual(await codes(), ["D12346"]);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12346"]);
  assert.deepEqual(await page.evaluate(() => deletedEntries.map(item => [item.code, item.sequence, item.notes])),
    [["D12346", 2, "OLD SCAN"]]);
  await expand("deletedEntriesDetails");
  await page.getByRole("button", { name: "Restore D12346", exact: true }).click();
  assert.ok(await id("workNotice").isVisible());
  assert.match(await id("workNotice").textContent(), /already active as entry #1/i);
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Edit D12346", exact: true }).click();
  await id("editNotes").fill("Current scan");
  await click("saveEditBtn");
  assert.ok(await id("editPanel").isHidden());
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await page.evaluate(() => [entries[0].notes, deletedEntries[0].notes]), ["CURRENT SCAN", "OLD SCAN"]);
});

test("a closed second tab cannot reset the draft, and a malformed draft cannot block startup", async t => {
  const { page, open, id, add, codes } = await setup(t);
  await add("D12345");
  const oldTab = await open();
  await id("containerInput").fill("D12346");
  await id("notesInput").fill("CHECK DOOR");
  await oldTab.close({ runBeforeUnload: true });
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await id("containerInput").inputValue(), "D12346");
  assert.equal(await id("notesInput").inputValue(), "CHECK DOOR");
  await page.addInitScript(() => localStorage.setItem("warehouse_inventory_entry_form_state_v1_tampa", "null"));
  await page.reload();
  await page.waitForFunction(() => !document.getElementById("inventoryApp").inert);
  assert.deepEqual(await codes(), ["D12345"]);
});

test("a 1,500-container audit survives repeated save taps, a backup and a fresh tablet restore", async t => {
  const phone = await setup(t, { isMobile: true, hasTouch: true });
  const tablet = await setup(t, { isMobile: true, hasTouch: true, viewport: { width: 820, height: 1180 } });
  const numbers = Array.from({ length: 1500 }, (_, i) => "D" + (10000 + i));
  async function restore(device, file) {
    await device.expand("auditBackupDetails");
    await device.click("toggleImportPanelBtn");
    await device.id("backupFileInput").setInputFiles({ name: "audit.json", mimeType: "application/json", buffer: file });
    await device.click("applyImportBtn");
    await device.page.waitForFunction(() => !pendingImport && !auditWritePending);
  }
  await phone.click("computerViewBtn");
  await phone.id("occupiedFileInput").setInputFiles({
    name: "yard.csv", mimeType: "text/csv",
    buffer: Buffer.from("Unit Number,Unit Size\n" + numbers.map(code => code + ",12").join("\n"))
  });
  await phone.page.waitForFunction(() => occupiedMaster.codes.length === 1500 && !auditWritePending);
  await phone.id("employeeInitials").fill("QA");
  await phone.add(numbers[0]);
  await phone.expand("auditBackupDetails");
  const sample = JSON.parse(await phone.download("downloadFullAuditBackupBtn"));
  sample.entries = numbers.slice(0, -1).map((code, i) => ({
    ...sample.entries[0], sequence: i + 1, code, notes: "CHECK " + code
  }));
  sample.nextSequence = 1500;
  await restore(phone, Buffer.from(JSON.stringify(sample)));
  assert.equal((await phone.codes()).length, 1499);
  await phone.click("phoneViewBtn");
  await phone.click("entryModeBtn");
  await phone.id("containerInput").fill(numbers.at(-1));
  await phone.page.evaluate(() => {
    for (let tap = 0; tap < 5; tap++) addBtn.click();
  });
  await phone.idle();
  assert.deepEqual(await phone.codes(), numbers);
  assert.equal(await phone.page.evaluate(() => nextSequence), 1501);
  await phone.click("entryModeBtn");
  const backup = await phone.download("downloadFullAuditBackupBtn");
  await restore(tablet, backup);
  await tablet.page.reload();
  await tablet.page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await tablet.codes(), numbers);
  assert.deepEqual(await tablet.page.evaluate(() => occupiedMaster.codes), numbers);
  const expected = JSON.parse(backup).entries;
  assert.deepEqual(await tablet.page.evaluate(() => entries), expected);
  assert.equal(expected[1498].notes, "CHECK D11498");
  assert.equal(expected[1499].notes, "");
  assert.deepEqual(phone.cloud.calls, []);
  assert.deepEqual(tablet.cloud.calls, []);
});

test("the newest pre-clear recovery is offered and portable JSON restores the uploaded list", async t => {
  const { page, add, click, id, expand, codes, download } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "expected.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await add("D12345");
  assert.equal(await page.evaluate(() => occupiedComparison().sizeMismatches.length), 0);
  await expand("auditBackupDetails");
  const backup = await download("downloadFullAuditBackupBtn");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked);
  await page.locator(".finish-clear > summary").click();
  await id("finishConfirm").fill("FINISHED");
  await click("finishClearBtn");
  await page.waitForFunction(() => !editLocked && !auditWritePending);
  assert.deepEqual(await codes(), []);
  assert.ok(await id("finishClearLocked").isVisible());
  assert.ok(await id("finishClearLocked").isDisabled());
  assert.ok(await id("finishClearDetails").isHidden());
  assert.match(await id("auditExportStatus").textContent(), /entries cleared/i);
  await expand("deviceRecoveryDetails");
  assert.match(await id("localRecoverySelect").evaluate(el => el.selectedOptions[0].textContent), /BEFORE FINISHED LIST CLEAR/);
  await click("restoreLastChangeBtn");
  assert.deepEqual(await codes(), ["D12345"]);
  await click("unlockBtn");
  await click("clearOccupiedListBtn");
  await click("toggleImportPanelBtn");
  await id("backupFileInput").setInputFiles({ name: "audit.json", mimeType: "application/json", buffer: backup });
  await click("applyImportBtn");
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
});

test("a pending edit save locks its fields until commit and keeps the draft after a failed write", async t => {
  const { page, id, add, click, expand, idle } = await setup(t, { isMobile: true, hasTouch: true });
  await add("D12345");
  await add("D12346");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Delete D12346", exact: true }).click();
  await click("confirmDeleteBtn");
  await page.getByRole("button", { name: "Edit D12345", exact: true }).click();
  await id("editCode").fill("D12346");
  await click("saveEditBtn");
  assert.match(await id("editFeedback").textContent(), /exists in deleted entries/i);
  await id("editCode").fill("D12345");
  await id("editNotes").fill("Inspect seal");
  await page.evaluate(() => {
    const write = inventoryStorage.writeAudit;
    inventoryStorage.writeAudit = () => new Promise((resolve, reject) => {
      window.rejectEditWrite = () => {
        inventoryStorage.writeAudit = write;
        reject(new Error("Out of storage"));
      };
    });
  });
  await id("saveEditBtn").click();
  await page.waitForFunction(() => auditWritePending);
  assert.ok(!await id("employeeInitials").isEditable());
  await page.evaluate(() => render());
  assert.ok(!await id("sessionName").isEditable());
  const controls = id("editPanel").locator("input, select, textarea, button");
  assert.ok(await controls.evaluateAll(nodes => nodes.length > 0 && nodes.every(el => el.matches(":disabled"))));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.evaluate(() => window.rejectEditWrite());
  await idle();
  assert.ok(await id("employeeInitials").isEditable());
  assert.ok(await id("sessionName").isEditable());
  assert.match(await id("editFeedback").textContent(), /edit not saved/i);
  assert.equal(await page.evaluate(() => entries[0].notes), "");
  assert.equal(await id("editNotes").inputValue(), "INSPECT SEAL");
  assert.ok(await controls.evaluateAll(nodes => nodes.every(el => !el.matches(":disabled"))));
  await click("saveEditBtn");
  assert.ok(await id("editPanel").isHidden());
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await page.evaluate(() => entries.map(e => [e.code, e.notes])), [["D12345", "INSPECT SEAL"]]);
});

test("a second row action cannot replace an open edit or redirect a pending deletion", async t => {
  const { page, id, click, add, expand, codes } = await setup(t);
  await add("D12345");
  await add("D12346");
  await expand("activeEntriesDetails");
  const action = name => page.getByRole("button", { name, exact: true }).click();
  await action("Edit D12345");
  await id("editNotes").fill("Inspect seal");
  await action("Edit D12346");
  await action("Edit D12345");
  await action("Delete D12345");
  assert.equal(await id("editCode").inputValue(), "D12345");
  assert.equal(await id("editNotes").inputValue(), "INSPECT SEAL");
  assert.ok(await id("deleteConfirmPanel").isHidden());
  assert.match(await id("editFeedback").textContent(), /save or cancel/i);
  await click("saveEditBtn");
  assert.equal(await page.evaluate(() => entries[0].notes), "INSPECT SEAL");
  await action("Delete D12346");
  assert.equal(await page.evaluate(() => document.activeElement.id), "cancelDeleteBtn");
  await action("Edit D12345");
  await action("Delete D12345");
  assert.ok(await id("editPanel").isHidden());
  assert.match(await id("deleteConfirmTitle").textContent(), /D12346/);
  await click("confirmDeleteBtn");
  assert.deepEqual(await codes(), ["D12345"]);
  assert.deepEqual(await page.evaluate(() => deletedEntries.map(item => item.code)), ["D12346"]);
});

test("the empty comparison points to the list action available in the selected view", async t => {
  const { id, expand, click } = await setup(t, { isMobile: true, hasTouch: true });
  await expand("inventoryAuditDetails");
  assert.match(await id("occupiedStatus").textContent(), /Get List from Computer/);
  assert.ok(await id("loadListBtn").isVisible());
  await click("switchDeviceBtn");
  assert.match(await id("occupiedStatus").textContent(), /Choose SiteLink File/);
  assert.ok(await id("chooseOccupiedFileBtn").isVisible());
});

test("reports identify the audit and session, and old and new deletion columns round-trip", async t => {
  const { page, id, click, add, expand } = await setup(t);
  await id("cloudPreset").selectOption("tampa_vacant");
  await id("sessionName").fill("West lot");
  await add("D12345");
  await add("D12346");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Delete D12346" }).click();
  await click("confirmDeleteBtn");
  await expand("reportDetails");
  await page.waitForFunction(() => document.getElementById("finalReport").textContent.length > 0);
  assert.match(await id("finalReport").textContent(), /Tampa Vacant Unit Audit.*WEST LOT/is);
  const [file] = await Promise.all([page.waitForEvent("download"), click("finalExportBtn")]);
  assert.match(file.suggestedFilename(), /WEST_LOT_tampa_vacant_FINAL_.*\.xlsx/i);
  const exported = await page.evaluate(bytes => {
    const workbook = inventoryXlsxReader.read(new Uint8Array(bytes), { type: "array" });
    const rows = name => inventoryXlsxReader.utils.sheet_to_json(workbook.Sheets[name], { header: 1 });
    const csv = buildMasterCsv();
    const deletion = data => data.deletedEntries[0].deleteType;
    return {
      report: rows("Final Report").flat().join(" "),
      deletedHeader: rows("Deleted Entry")[0].at(-1),
      comparisonHeader: rows("Audit Comparison")[0].at(-1),
      workbookType: deletion(dataFromWorkbook(workbook)),
      csvType: deletion(dataFromCsvRows(parseCsv(csv))),
      legacyType: deletion(dataFromCsvRows(parseCsv(csv.replace("Deletion Type", "Deleted By"))))
    };
  }, [...fs.readFileSync(await file.path())]);
  assert.match(exported.report, /Tampa Vacant Unit Audit.*WEST LOT/i);
  assert.equal(exported.deletedHeader, "Deletion Type");
  assert.equal(exported.comparisonHeader, "Deletion Type");
  for (const key of ["workbookType", "csvType", "legacyType"]) assert.equal(exported[key], "Deleted Individually");
});

test("legacy list transfers reject wrong audits and inconsistent numbers while keeping the local session", async t => {
  const { page, id, click, add, expand, codes } = await setup(t);
  await id("sessionName").fill("West lot");
  await id("employeeInitials").fill("DS");
  await add("D12345");
  await expand("auditBackupDetails");
  await click("toggleImportPanelBtn");
  const file = data => id("backupFileInput").setInputFiles({
    name: "transfer.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify({ transferType: "monthlyOccupiedSetup", employeeInitials: "QA", ...data }))
  });
  const item = { UnitName: "d54321", Type: "16" };
  for (const invalid of [
    { auditPreset: "tampa_vacant", occupiedMaster: { items: [item] } },
    { occupiedMaster: { items: [item], codes: ["D12345", "D54321"] } },
    { occupiedMaster: { items: [item], codes: ["D12345"] } },
    { occupiedMaster: { items: [item, { code: "D54321" }] } },
    { occupiedMaster: { items: [{ code: "broken!" }], codes: ["D54321"] } },
    { occupiedMaster: { codes: ["D54321", "d54321"] } },
    { occupiedMaster: { codes: ["D54321"], items: {} } }
  ]) {
    await file(invalid);
    await page.waitForFunction(() => /import preview failed/i.test(selectedFileInfo.textContent));
    assert.ok(await id("applyImportBtn").isDisabled());
  }
  const legacy = await page.evaluate(() => [
    { items: [{ unitName: "d12345" }] }, { codes: ["D12345"] }
  ].map(occupiedMaster => dataFromJsonBackup({ transferType: "monthlyOccupiedSetup", occupiedMaster }).occupiedMaster.codes));
  assert.deepEqual(legacy, [["D12345"], ["D12345"]]);
  await file({ occupiedMaster: { items: [item], codes: ["D54321"] } });
  await click("applyImportBtn");
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.equal(await id("sessionName").inputValue(), "WEST LOT");
  assert.equal(await id("employeeInitials").inputValue(), "DS");
  assert.deepEqual(await page.evaluate(() => occupiedMaster.items.map(row => [row.code, row.type])), [["D54321", "16 ft"]]);
});

test("full audit imports reject duplicate inventory numbers after normalization", async t => {
  const { page, add, codes } = await setup(t);
  await add("D12345");
  const result = await page.evaluate(async () => {
    const data = makePortableAuditBackup();
    data.occupiedMaster.codes = ["D54321", "d54321"];
    data.occupiedMaster.items = [
      { code: "D54321", type: "12 ft", rawType: "12" }, { code: "d54321", type: "16 ft", rawType: "16" }
    ];
    const settings = cloudSettings();
    const syncKey = fullAuditCloudSyncName(settings);
    const row = { sync_key: syncKey, updated_at: data.exportedAt, payload: data };
    const file = new File([JSON.stringify(data)], "duplicate.json");
    const results = await Promise.allSettled([readImportFile(file), Promise.resolve().then(() => validatedCloudData(row, settings, syncKey))]);
    return results.map(entry => entry.reason?.message);
  });
  for (const error of result) assert.match(error, /inventory list has an invalid item/i);
  assert.deepEqual(await codes(), ["D12345"]);
});

test("standalone deleted sheets stay deleted in CSV and Excel and ambiguous rows are blocked", async t => {
  const { page, id, add, codes, expand, click } = await setup(t);
  await add("D12345");
  await expand("auditBackupDetails");
  await click("toggleImportPanelBtn");
  await click("switchImportBtn");
  const header = "Entry Number,Container Number,Container Size,Container Condition,Container Status,Original Date/Time Entered,Deleted Date/Time,Deletion Type";
  const row = "1,D12346,12 ft,Bad,Built,2026-01-01,2026-01-02,Deleted Individually";
  const csv = text => id("backupFileInput").setInputFiles({ name: "deleted.csv", mimeType: "text/csv", buffer: Buffer.from(text) });
  await csv([header, row, "2,D12347,12 ft,Good,Built,2026-01-03,,"].join("\n"));
  await page.waitForFunction(() => /unclear deletion status/i.test(selectedFileInfo.textContent));
  assert.ok(await id("applyImportBtn").isDisabled());
  await csv([header, row].join("\n"));
  await page.waitForFunction(() => pendingImport?.canApply);
  assert.deepEqual(await page.evaluate(() => [pendingImport.activeCount, pendingImport.deletedCount]), [0, 1]);
  await click("applyImportBtn");
  const workbook = await page.evaluate(({ header, row }) => {
    const wb = XLSX.utils.book_new();
    const rows = [header.replace("Deletion Type", "Deleted By").split(","), row.replace("D12346", "D12347").split(",")];
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Sheet1");
    return XLSX.write(wb, { bookType: "xlsx", type: "base64" });
  }, { header, row });
  await id("backupFileInput").setInputFiles({ name: "renamed.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from(workbook, "base64") });
  await page.waitForFunction(() => pendingImport?.canApply);
  await click("applyImportBtn");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.deepEqual(await page.evaluate(() => deletedEntries.map(r => [r.code, r.timestamp, r.deletedAt, r.deleteType])), [
    ["D12346", "2026-01-01", "2026-01-02", "Deleted Individually"],
    ["D12347", "2026-01-01", "2026-01-02", "Deleted Individually"]
  ]);
});
