// Run with Node 20+ and Playwright available: node --test tests/inventory.test.cjs
// Each test gets an empty browser. All network requests are fulfilled here or blocked.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { chromium, firefox, webkit } = require("playwright");
const engine = process.env.INVENTORY_FIREFOX === "1" ? firefox :
  process.env.INVENTORY_WEBKIT === "1" ? webkit : chromium;

const root = path.resolve(__dirname, "..");
const app = "http://127.0.0.1:5188/";
const source = file => fs.readFileSync(path.join(root, file), "utf8");
const worker = source("service-worker.js");
const assets = JSON.parse(worker.match(/const APP_PATHS = (\[[\s\S]*?\]);/)[1]);
const paths = new Map(assets.map(asset => [new URL(asset, app).href, asset.split("?")[0]]));
let browser;

before(async () => {
  browser = await engine.launch(engine === chromium ? { executablePath: process.env.INVENTORY_BROWSER || undefined } : {});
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
  const options = { serviceWorkers: "block", viewport: { width: 320, height: 820 }, ...device };
  if (engine === firefox) delete options.isMobile; // Firefox supports touch and viewport settings only.
  const context = await browser.newContext(options);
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
    if (["activeEntriesDetails", "deletedEntriesDetails", "summaryDetails", "reportDetails"].includes(key)) await expand("inventoryAuditDetails");
    if (!await id(key).evaluate(node => node.open)) await id(key).locator(":scope > summary").click();
  }
  const idle = () => page.waitForFunction(() =>
    !auditWritePending && !cloudActionInProgress && !localRecoveryWorking && !finishClearInProgress);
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
    if (key === "finalExportBtn" || key === "finishDownloadBtn") await expand("completionPanel");
    const [file] = await Promise.all([page.waitForEvent("download"), click(key)]);
    return fs.readFileSync(await file.path());
  };
  await expand("auditDocumentDetails");
  return { page, open, id, expand, click, add, idle, codes, cloud, download };
}

test("Retry Opening Inventory recovers the saved audit after temporary storage unavailability", async t => {
  const { page, add, id, codes } = await setup(t);
  await add("D31416");
  await page.addInitScript(() => {
    if (sessionStorage.getItem("simulatedOutage")) return;
    sessionStorage.setItem("simulatedOutage", "once");
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function (name, ...args) {
      if (name === "packrat-inventory-audit-storage") {
        throw new DOMException("Test device storage unavailable", "InvalidStateError");
      }
      return open.call(this, name, ...args);
    };
  });
  await page.reload();
  const retry = page.getByRole("button", { name: "Retry Opening Inventory" });
  await retry.waitFor();
  assert.ok(await id("inventoryApp").evaluate(el => el.inert));
  assert.match(await id("auditStorageNotice").textContent(), /could not open safely/i);
  await retry.click();
  await page.locator("#inventoryApp:not([inert])").waitFor();
  assert.deepEqual(await codes(), ["D31416"]);
  assert.ok(await id("auditStorageNotice").isHidden());
});

test("device recovery preserves changed session and initials if overlay storage fills", async t => {
  const { page, id, add, click, expand, codes, cloud } = await setup(t);
  await add("D12345");
  await id("sessionName").fill("NEW SESSION");
  await id("employeeInitials").fill("EX");
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith(AUDIT_FORM_OVERLAY_PREFIX)) throw new DOMException("Full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  await click("saveRecoveryCopyBtn");
  assert.match(await id("localRecoveryStatus").textContent(), /MANUAL RECOVERY COPY/);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await id("sessionName").inputValue(), "NEW SESSION");
  assert.equal(await id("employeeInitials").inputValue(), "EX");
  assert.deepEqual(await codes(), ["D12345"]);
  assert.deepEqual(cloud.calls, []);
});

test("audit reliability: a blank session keeps its locked backup and cloud confirmation after reopening", async t => {
  const { page, id, add, click, download, expand, cloud } = await setup(t);
  await id("sessionName").fill(" ");
  await add("D37001");
  const name = await id("sessionName").inputValue();
  assert.ok(name.trim());
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  await click("saveCloudBtn");
  assert.equal(cloud.row.payload.sessionName, name);
  await expand("finishClearDetails");
  const backup = await download("finishDownloadBtn");
  assert.equal(JSON.parse(backup).sessionName, name);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await id("sessionName").inputValue(), name);
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
  assert.ok(await page.evaluate(() => editLocked && hasFreshFinalExport()));
  await expand("finishClearDetails");
  assert.ok(await id("finalReport").isHidden());
  assert.ok(await id("finishDownloadBtn").isHidden());
  await checkOptionalBackup(page, backup);
  assert.deepEqual(cloud.calls, ["save"]);
});

test("audit reliability: another tab picks up a manual cloud receipt and preserves the local draft", async t => {
  const { id, page, open, add, click, cloud } = await setup(t);
  await add("D37002");
  await id("containerInput").fill("D37003");
  await id("notesInput").fill("Door seal");
  const second = await open();
  assert.ok(await second.evaluate(() => hasUnsavedCloudChanges()));
  await click("saveCloudBtn");
  await second.waitForFunction(() => !hasUnsavedCloudChanges() && /draft excluded/i.test(cloudSaveBadge.textContent));
  assert.equal(await second.locator("#containerInput").inputValue(), "D37003");
  assert.equal(await second.locator("#notesInput").inputValue(), "DOOR SEAL");
  assert.equal(await second.evaluate(() => confirmedScans.size), 1);
  assert.equal(await second.evaluate(() => lastCloudRemoteUpdatedAt), cloud.row.updated_at);
  await page.evaluate(() => invalidateCloudConfirmation());
  await second.waitForFunction(() => hasUnsavedCloudChanges());
  assert.equal(await second.evaluate(() => lastCloudRemoteUpdatedAt), cloud.row.updated_at);
  assert.deepEqual(cloud.calls, ["save"]);
});

test("audit reliability: committed entries stay saved if draft cleanup fails, including on reload", async t => {
  const { page, id, add, click, codes, cloud } = await setup(t);
  await add("D37004");
  await id("containerInput").fill("D37005");
  await id("notesInput").fill("Small dent");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key === entryFormStateStorageKey()) throw new DOMException("Full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  await click("addBtn");
  assert.match(await id("status").textContent(), /saved #2 D37005.*draft.*do not rescan/i);
  assert.match(await id("savedText").textContent(), /saved on this device/i);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem(entryFormStateStorageKey())).containerNumber), "D37005");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D37004", "D37005"]);
  assert.equal(await page.evaluate(() => entries[1].notes), "SMALL DENT");
  assert.equal(await id("containerInput").inputValue(), "");
  assert.equal(await id("notesInput").inputValue(), "");
  // Intentionally retyping the same draft must not be mistaken for the old one.
  await page.evaluate(() => { containerEntryDetails.open = true; });
  await id("containerInput").fill("D37005");
  await id("notesInput").fill("Small dent");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await id("containerInput").inputValue(), "D37005");
  assert.equal(await id("notesInput").inputValue(), "SMALL DENT");
  assert.deepEqual(cloud.calls, []);
});

test("audit reliability: carrying a draft across a finished clear requires an explicit choice", async t => {
  const { page, id, add, click, download, codes, cloud } = await setup(t);
  await add("D37006");
  await id("containerInput").fill("D37007");
  await id("notesInput").fill("Old note");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  const clear = async () => {
    await id("finishConfirm").fill("FINISHED");
    await click("finishClearBtn");
  };
  await page.evaluate(() => {
    const ask = window.confirm;
    window.confirm = message => {
      if (!message.includes("Carry the unfinished")) return ask(message);
      window.confirm = ask;
      return false;
    };
  });
  await clear();
  assert.deepEqual(await codes(), ["D37006"]);
  assert.match(await id("finishFeedback").textContent(), /nothing was cleared/i);
  assert.equal(await id("containerInput").inputValue(), "D37007");
  await clear();
  await page.waitForFunction(() => !auditWritePending && !editLocked);
  assert.match(cloud.lastConfirmation, /carry the unfinished/i);
  assert.ok(await id("finishResult").isVisible());
  assert.match(await id("finishResult").textContent(), /review the draft/i);
  assert.doesNotMatch(await id("finishResult").textContent(), /entries cleared|before finished list clear/i);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), []);
  assert.equal(await id("containerInput").inputValue(), "D37007");
  assert.equal(await id("notesInput").inputValue(), "OLD NOTE");
  assert.deepEqual(cloud.calls, []);
});

test("every 25 new entries create a local-only copy, keeping two alongside five safety copies", async t => {
  const { page, add, id, click, expand, codes, cloud } = await setup(t);
  const scan = (from, to) => page.evaluate(async ([start, end]) => {
    for (let n = start; n <= end; n++) {
      if (!await addEntry("D" + (30000 + n))) throw new Error("Scan failed at " + n);
    }
  }, [from, to]);
  const copies = () => page.evaluate(() => inventoryStorage.getRecoveryCopies(selectedCloudPresetKey()));
  await scan(1, 24);
  assert.equal(await page.evaluate(() => addEntry("D30001")), false);
  assert.ok(await page.evaluate(() => saveEntries()));
  assert.deepEqual(await copies(), []);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  for (let n = 1; n <= 5; n++) assert.ok(await page.evaluate(n => saveRecoverySnapshot("SAFETY " + n), n));
  const safety = await copies();
  assert.equal(safety.length, 5);
  await add("D30025");
  const first = (await copies())[0];
  assert.match(first.recoveryReason, /automatic/i);
  assert.equal(first.activeCount, 25);
  await scan(26, 75);
  const all = await copies();
  assert.deepEqual(all.slice(2), safety);
  assert.deepEqual(all.slice(0, 2).map(copy => copy.activeCount), [75, 50]);
  assert.equal(await page.evaluate(id => inventoryStorage.readRecoveryCopy(selectedCloudPresetKey(), id), first.id), null);
  await expand("auditDocumentDetails");
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  await id("localRecoverySelect").selectOption(all[1].id);
  assert.equal(await id("localRecoverySelect").inputValue(), String(all[1].id));
  await id("restoreLastChangeBtn").scrollIntoViewIfNeeded();
  await click("restoreLastChangeBtn");
  assert.equal((await codes()).length, 50);
  assert.equal((await codes()).at(-1), "D30050");
  assert.match((await copies())[0].recoveryReason, /before restoring/i);
  assert.deepEqual(cloud.calls, []);
});

test("a failed automatic device copy does not lose the entry, overwrite a previous copy or trigger cloud sync", async t => {
  const { page, id, codes, cloud } = await setup(t);
  await page.evaluate(async () => {
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (value, ...args) {
      if (this.name === "recoveryCopies" && value.backup.entries.length === 50) {
        throw new DOMException("Simulated full storage", "QuotaExceededError");
      }
      return add.call(this, value, ...args);
    };
    for (let n = 1; n <= 50; n++) {
      if (!await addEntry("D" + (31000 + n))) throw new Error("Scan failed at " + n);
    }
  });
  await page.waitForFunction(() => !entryDeviceWarning.hidden);
  await id("auditDocumentDetails").locator(":scope > summary").click();
  assert.ok(await id("storageWarning").isVisible());
  assert.match(await id("entryDeviceWarning").textContent(), /automatic device copy failed/i);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal((await codes()).length, 50);
  assert.equal((await codes()).at(-1), "D31050");
  assert.deepEqual(await page.evaluate(() => inventoryStorage.getRecoveryCopies(selectedCloudPresetKey())
    .map(copy => copy.activeCount)), [25]);
  assert.deepEqual(cloud.calls, []);
});

test("unit photos use the remaining upload budget, including the thumbnail and replacing only their own photo", async t => {
  const { page, add, cloud } = await setup(t);
  await add("P12345");
  const result = await page.evaluate(() => {
    const item = entries[0];
    item.photoDataUrl = "x".repeat(20000);
    item.photoThumbDataUrl = "x".repeat(1000);
    const previous = JSON.stringify(item);
    const build = buildCloudPayload;
    let padding = "✓";
    buildCloudPayload = () => ({ ...build(), sessionName: padding });
    imageToJpegDataUrl = (_, side) => "x".repeat(({ 480: 24000, 400: 16000, 320: 12000, 260: 9000, 92: 2000 })[side]);
    const normal = compressUnitPhotoVersions({}, item);
    padding += "x".repeat(remainingUnitPhotoBytes(item, normal.photoTakenAt) - 14000);
    const tight = compressUnitPhotoVersions({}, item);
    const payload = buildCloudPayload();
    payload.entries = [{ ...item, photoDataUrl: tight.photoDataUrl, photoThumbDataUrl: tight.photoThumbDataUrl, photoTakenAt: tight.photoTakenAt }];
    return [normal.photoDataUrl.length, tight.photoDataUrl.length, tight.overLimit,
      new Blob([JSON.stringify(payload)]).size === CLOUD_MAX_PAYLOAD_BYTES, JSON.stringify(item) === previous];
  });
  assert.deepEqual(result, [24000, 12000, false, true, true]);
  assert.deepEqual(cloud.calls, []);
});

test("an oversized unit photo can be canceled or saved offline with a complete backup", async t => {
  const { page, id, click, add, cloud, download } = await setup(t, { isMobile: true, hasTouch: true });
  await click("entryModeBtn");
  await add("P54321");
  const image = await page.evaluate(() => {
    const build = buildCloudPayload;
    buildCloudPayload = () => ({ ...build(), sessionName: "x".repeat(CLOUD_MAX_PAYLOAD_BYTES) });
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 600;
    canvas.getContext("2d").fillText("P54321", 40, 40);
    return canvas.toDataURL().split(",")[1];
  });
  async function choose() {
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), click("chooseUnitPhotoBtn")]);
    await chooser.setFiles({ name: "unit.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
    await page.waitForFunction(() => !pendingPhotoTarget && !attachingPhoto && !auditWritePending);
  }
  await page.context().setOffline(true);
  cloud.cancel = true;
  await choose();
  assert.match(cloud.lastConfirmation, /too large to save to the cloud/i);
  assert.equal(await page.evaluate(() => entries[0].photoDataUrl), "");
  cloud.cancel = false;
  await choose();
  assert.match(await id("unitPhotoStatus").innerText(), /download a full backup/i);
  await click("entryBackupShortcut");
  const { entries: [row] } = JSON.parse(await download("downloadFullAuditBackupBtn"));
  assert.equal(row.code, "P54321");
  assert.match(row.photoDataUrl, /^data:image\/jpeg;base64,/);
  assert.match(row.photoThumbDataUrl, /^data:image\/jpeg;base64,/);
  assert.equal(await page.evaluate(() => pictureExportItems()[0].dataUrl), row.photoDataUrl);
  assert.deepEqual(cloud.calls, []);
});

test("pending scans track confirmed saves, edits, deletions and restores across device views and audits", async t => {
  const { page, id, expand, click, add, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  const pending = id("pendingScanStatus");
  const check = async message => {
    assert.ok(await pending.isVisible());
    assert.match(await pending.textContent(), message);
  };
  assert.ok(await pending.isHidden());
  await page.context().setOffline(true);
  await click("entryModeBtn");
  await add("D31121");
  await add("D31122");
  await check(/2 scans on device · 2 scans awaiting cloud save/);
  await page.context().setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  assert.deepEqual(cloud.calls, []);
  cloud.reply = () => ({ row: {} });
  await click("saveCloudEntryModeBtn");
  await check(/2 scans awaiting cloud save/);
  cloud.reply = null;
  await click("saveCloudEntryModeBtn");
  await check(/0 awaiting cloud save/);
  await add("D31123");
  await check(/3 scans on device · 1 scan awaiting/);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await check(/3 scans on device · 1 scan awaiting/);
  await click("entryModeBtn");
  await id("cloudPreset").selectOption("tampa_vacant");
  assert.ok(await pending.isHidden());
  await id("cloudPreset").selectOption("tampa");
  await check(/3 scans on device · 1 scan awaiting/);
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Edit D31121", exact: true }).click();
  await id("editNotes").fill("Inspect seal");
  await click("saveEditBtn");
  await check(/2 scans awaiting/);
  await page.getByRole("button", { name: "Delete D31122", exact: true }).click();
  await click("confirmDeleteBtn");
  await check(/2 scans and 1 deletion awaiting/);
  await expand("deletedEntriesDetails");
  await page.getByRole("button", { name: "Restore D31122", exact: true }).click();
  await page.waitForFunction(() => entries.length === 3 && !auditWritePending);
  await check(/3 scans awaiting/);
  assert.deepEqual(cloud.calls, ["save", "save"]);
});

test("the pending count uses the submitted scans and falls back safely without a matching receipt", async t => {
  const { page, id, add, cloud, idle } = await setup(t, { isMobile: true, hasTouch: true });
  await add("D31001");
  let release, submitted;
  const request = new Promise(resolve => { submitted = resolve; });
  cloud.reply = () => new Promise(resolve => {
    release = () => resolve({ row: { updated_at: new Date().toISOString() } });
    submitted();
  });
  await id("saveCloudBtn").click();
  await request;
  try {
    for (const key of ["guideReviewBtn", "reviewPhoneBtn"]) {
      assert.equal(await id(key).textContent(), "Save Scans to Cloud");
      assert.ok(await id(key).isDisabled(), key + " should wait for the pending save");
    }
    assert.ok(await page.evaluate(() => addEntry("D31002")));
    assert.ok(await id("reviewPhoneBtn").isDisabled());
  } finally {
    release();
  }
  await idle();
  assert.ok(await id("guideReviewBtn").isEnabled());
  assert.ok(await id("reviewPhoneBtn").isEnabled());
  assert.match(await id("pendingScanStatus").textContent(), /2 scans on device · 1 scan awaiting/);
  await page.evaluate(() => localStorage.removeItem(auditStorageKey(CLOUD_SCAN_RECEIPT_PREFIX)));
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.match(await id("pendingScanStatus").textContent(), /count available after next cloud save/i);
  assert.deepEqual(cloud.calls, ["save"]);
});

test("an optional locked backup matches the reopened audit with a photo and deleted entry", async t => {
  const { page, id, click, expand, add, download, codes, cloud } = await setup(t);
  await add("D31131");
  await add("D31132");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Delete D31132", exact: true }).click();
  await click("confirmDeleteBtn");
  await page.evaluate(async () => {
    entries[0].photoDataUrl = document.createElement("canvas").toDataURL();
    await saveEntries();
  });
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  await expand("finishClearDetails");
  const backup = await download("finishDownloadBtn");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await expand("auditDocumentDetails");
  await expand("finishClearDetails");
  await checkOptionalBackup(page, backup);
  assert.ok(await id("finishConfirm").isEnabled());
  assert.ok(await id("finishClearBtn").isDisabled());
  assert.deepEqual(await codes(), ["D31131"]);
  assert.deepEqual(cloud.calls, []);
});

test("a changed photo counts once and optional counter storage cannot block a cloud save", async t => {
  const { page, id, add, click, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  await add("D11111");
  await add("D11112");
  await page.evaluate(async () => {
    entries[0].photoDataUrl = document.createElement("canvas").toDataURL();
    await saveEntries();
    render();
  });
  await click("saveCloudBtn");
  await id("employeeInitials").fill("QA");
  assert.match(await id("pendingScanStatus").textContent(), /other audit changes awaiting/i);
  await page.evaluate(async () => {
    const value = entries[0].photoDataUrl;
    entries[0].photoDataUrl = value.replace("iVBOR", "aVBOR");
    await saveEntries();
    render();
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (key.startsWith(CLOUD_SCAN_RECEIPT_PREFIX)) throw new DOMException("Full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  assert.match(await id("pendingScanStatus").textContent(), /2 scans on device · 1 scan awaiting/);
  await click("saveCloudBtn");
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await add("D11113");
  assert.match(await id("pendingScanStatus").textContent(), /3 scans on device · 1 scan awaiting/);
  assert.deepEqual(cloud.calls, ["save", "save"]);
});

test("downloading the same locked Excel report again leaves the cloud confirmation and device revision intact", async t => {
  const { page, id, add, click, download, cloud } = await setup(t);
  await add("D57310");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  await click("saveCloudBtn");
  const revision = () => page.evaluate(() => [lastSavedAt, inventoryStorage.getAuditRevision(activeCloudPresetKey)]);
  const before = await revision();
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
  assert.ok((await download("finalExportBtn")).length);
  assert.deepEqual(await revision(), before);
  assert.ok(await page.evaluate(() => editLocked && hasFreshFinalExport()));
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
  assert.match(await id("auditExportStatus").textContent(), /editing remains locked/i);
  assert.deepEqual(cloud.calls, ["save"]);
});

test("unlocking on a phone returns to scanning with the original entries and no automatic upload", async t => {
  const { page, id, add, click, codes, download, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  await click("computerViewBtn");
  await add("D57320");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  await click("phoneViewBtn");
  await id("containerEntryDetails").locator(":scope > summary").click();
  await click("unlockBtn");
  assert.ok(await id("unlockBtn").isHidden());
  assert.ok(await id("containerInput").isEditable());
  assert.ok(await id("containerInput").isVisible());
  assert.equal(await page.evaluate(() => document.activeElement.closest("details")?.id), "containerEntryDetails");
  assert.match(await id("workNotice").textContent(), /editing unlocked/i);
  await add("D57321");
  assert.deepEqual(await codes(), ["D57320", "D57321"]);
  assert.deepEqual(cloud.calls, []);
});

// Earlier releases automatically stored scan drafts. Seed one explicitly so upgrade
// and cleanup tests exercise that format without asking the new camera to write it.
async function seedLegacyCameraDraft(page, reviewCode = null) {
  return page.evaluate(async code => {
    const draft = {
      presetKey: activeCloudPresetKey, id: "v130-fixture", revision: 1, writer: "v130",
      dataUrl: ocrCropState?.dataUrl || document.createElement("canvas").toDataURL(),
      orientation: "horizontal", zoom: 1, offsetX: 0, offsetY: 0, reviewCode: code
    };
    if (!await changeOcrDraft(activeCloudPresetKey, null, draft)) throw new Error("Legacy scan fixture already exists");
    await refreshStoredOcrDraft();
    return draft;
  }, reviewCode);
}

async function assertNoScanDraft(page) {
  assert.equal(await page.evaluate(() => readOcrDraft(activeCloudPresetKey)), null);
  assert.equal(await page.evaluate(() => storedOcrDraft), null);
}

test("real camera reader checks generated labels without prefilling, guessing or saving", async t => {
  const { page, id, click, cloud, codes } = await setup(t, {
    viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true
  });
  // WebKit also routes the scanner's locally generated worker and image URLs.
  await page.route(/^blob:/, route => route.continue());
  await click("entryModeBtn");
  const samples = [
    ...["B12345", "C67890", "D12345", "812345", "712345", "345678", "TR1234", "ZM1234"].map(code => ({ code })),
    { code: "12345" }, { code: "D123456" }, { code: "D12O45" }, { code: "D12I45" },
    { code: "D56789", ink: "#999", background: "#b9b9b9" },
    { code: "D12347", ink: "white", background: "#111827" },
    { code: "D12345", stack: true }, { code: "12345", stack: true },
    { code: "D78923", rotate: true }, { code: "D54321", size: 70 },
    { code: "12345", size: 148 }, { code: "34567", stack: true, size: 158 },
    { code: "D12345", stack: true, size: 145 }
  ];
  for (const font of ["Arial", "Courier New", "Times New Roman"]) {
    for (const code of ["B88306", "D38508", "712301", "345612", "C01711", "810362", "PS1204",
      "TR0081", "ZM7187", "D1234", "D001711"]) {
      samples.push({ code, font, tilted: true, ink: "#303333", background: "#c6c7c8" });
    }
  }

  const supported = /^[BCD378]\d{5}$/;
  const eligible = samples.filter(({code}) => supported.test(code)).length;
  let correct = 0;
  for (const sample of samples) {
    const image = await page.evaluate(({ code, stack, rotate, tilted, font = "Arial", size = 118,
      ink = "black", background = "white" }) => {
      const canvas = document.createElement("canvas");
      canvas.width = stack || rotate ? 480 : 960;
      canvas.height = stack || rotate ? 960 : 480;
      const g = canvas.getContext("2d");
      g.fillStyle = background;
      g.fillRect(0, 0, canvas.width, canvas.height);
      g.translate(canvas.width / 2, canvas.height / 2);
      g.font = "bold " + size + "px " + font;
      g.textAlign = "center";
      g.fillStyle = ink;
      if (rotate) g.rotate(Math.PI / 2);
      if (tilted) { g.rotate(-0.055); g.filter = "blur(1.8px)"; }
      if (stack) {
        [...code].forEach((ch, i) => g.fillText(ch, 0, (i - (code.length - 1) / 2) * 127 + size * 0.356));
      } else g.fillText(code, 0, size * 0.356);
      return canvas.toDataURL().split(",")[1];
    }, sample);
    const [picker] = await Promise.all([page.waitForEvent("filechooser"), click("scanContainerOcrBtn")]);
    await picker.setFiles({ name: "label.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
    await page.waitForFunction(() => ocrCropState?.stored === false && !ocrPhotoRequest && ocrReviewPanel.hidden);
    const orientation = sample.stack || sample.rotate ? "vertical" : "horizontal";
    await page.locator('[data-ocr-orientation="' + orientation + '"]').click();
    await click("ocrScanCropBtn");
    await page.waitForFunction(() => !ocrScanRunning && !ocrReviewPanel.hidden && !ocrCropState.draftPending,
      null, { timeout: 60000 });
    assert.equal(await id("ocrReviewInput").inputValue(), "");
    assert.ok(await id("ocrUseVerifiedBtn").isDisabled());
    if (await id("scanSuggestion").isVisible()) {
      assert.match(sample.code, supported, "No guesses for partial, overlong or unsupported labels");
      assert.equal(await id("scanSuggestion").textContent(), "Use " + sample.code, JSON.stringify(sample));
      correct++;
    }
  }
  t.diagnostic(correct + " correct suggestions for " + eligible + " supported labels, " +
    (eligible - correct) + " withheld. All " + (samples.length - eligible) + " unsupported labels withheld.");
  assert.ok(correct >= 10, "The real scanner should read the straightforward labels");
  await assertNoScanDraft(page);
  assert.deepEqual(await codes(), []);
  assert.deepEqual(cloud.calls, []);
});

async function openSyntheticLabel(device) {
  const { page, click } = device;
  await click("entryModeBtn");
  const photo = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 960;
    canvas.height = 480;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 960, 480);
    ctx.fillStyle = "white";
    ctx.fillRect(70, 126, 820, 228);
    ctx.fillStyle = "black";
    ctx.font = "bold 118px Arial";
    ctx.textAlign = "center";
    ctx.fillText("D12345", 480, 282);
    return canvas.toDataURL().split(",")[1];
  });
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), click("scanContainerOcrBtn")]);
  await chooser.setFiles({ name: "label.png", mimeType: "image/png", buffer: Buffer.from(photo, "base64") });
  await page.waitForFunction(() => ocrCropState?.stored === false && !ocrPhotoRequest);
  await assertNoScanDraft(page);
  await page.evaluate(() => {
    window.testReads = [];
    window.Tesseract.createWorker = async () => ({
      setParameters: async () => {},
      recognize: async () => ({ data: { text: testReads.shift() || "", confidence: 92 } })
    });
  });
}

test("camera reads reject guesses and never swap an off-list label for a similar SiteLink number", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, click, codes, cloud } = device;
  await id("occupiedFileInput").setInputFiles({
    name: "expected.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12346,16\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await openSyntheticLabel(device);
  async function scan(...reads) {
    await page.evaluate(values => { window.testReads = values; }, reads);
    await click("ocrScanCropBtn");
    await page.waitForFunction(() => !ocrScanRunning && !ocrReviewPanel.hidden && !ocrCropState.draftPending);
    assert.equal(await id("ocrReviewInput").inputValue(), "");
    assert.ok(await id("ocrUseVerifiedBtn").isDisabled());
    assert.deepEqual(await codes(), []);
  }
  await page.locator('[data-ocr-orientation="vertical"]').click();
  await scan("12345", "12345");
  assert.ok(await id("scanSuggestion").isHidden());
  await page.locator('[data-ocr-orientation="horizontal"]').click();
  for (const raw of ["D123456", "D?12345", "000008", "000012", "000016", "D12345 B12345",
    "TR1234", "ZM1234", "PS1204", "A12345", "D1234B", "112345", "912345"]) {
    await scan(raw, raw);
    assert.ok(await id("scanSuggestion").isHidden(), raw);
  }
  await scan("812345", "B12345", "812345");
  assert.ok(await id("scanSuggestion").isHidden());
  await scan("D12345");
  assert.ok(await id("scanSuggestion").isHidden());
  await scan("D12345", "D12345");
  assert.equal(await id("scanSuggestion").innerText().then(text => text.toUpperCase()), "USE D12345");
  assert.ok(await id("pcReadBtn").isHidden());
  await click("scanSuggestion");
  assert.equal(await id("ocrReviewInput").inputValue(), "D12345");
  await assertNoScanDraft(page);
  assert.match(await id("ocrReviewHint").textContent(), /missing from the list/i);
  assert.deepEqual(await codes(), []);
  await click("ocrUseVerifiedBtn");
  await page.waitForFunction(() => !ocrSavingEntry);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.deepEqual(await page.evaluate(() => occupiedComparison().extraFound), ["D12345"]);
  assert.deepEqual(cloud.calls, []);
});

test("camera PC checks are opt-in, crop only, and ignore mismatched, cancelled and late replies", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, click, codes, cloud } = device;
  await openSyntheticLabel(device);
  await page.evaluate(() => {
    window.sent = [];
    InventoryLabelLink.connect = async ({ onMessage }) => ({
      close() {},
      async send(message) {
        sent.push(message);
        if (message.type === "ping") return onMessage({ type: "ready", id: message.id });
        window.respond = code => onMessage({ type: "result", id: message.id, code });
        onMessage({ type: "result", id: "wrong", code: "D54321" });
      }
    });
    window.testReads = ["D12345", "D12345"];
  });
  await click("ocrScanCropBtn");
  await page.waitForFunction(() => !ocrScanRunning && !scanSuggestion.hidden);
  await device.expand("pcLink");
  await id("pcPairCode").fill("1234");
  await click("pcPairBtn");
  assert.deepEqual(await page.evaluate(() => sent), []);
  await id("pcPairCode").fill("ABCD-EFGH-1234-5678-JKMN-9012");
  await click("pcPairBtn");
  await page.waitForFunction(() => pairedPc && !pcRequest);
  assert.deepEqual(await page.evaluate(() => sent.map(m => m.type)), ["ping"]);
  async function request(n) {
    await click("pcReadBtn");
    await page.waitForFunction(expected => sent.filter(m => m.type === "read").length === expected, n);
  }
  await request(1);
  assert.ok(await id("scanSuggestion").isDisabled(), "Wait for the second read or explicitly stop it");
  const sent = await page.evaluate(async () => {
    const msg = window.sent.at(-1);
    const image = await loadImageFromDataUrl("data:image/jpeg;base64," + msg.jpeg);
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
    let privateRedBorder = false;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > pixels[i + 1] + 75) privateRedBorder = true;
    return { keys: Object.keys(msg).sort(), privateRedBorder, bytes: atob(msg.jpeg).length };
  });
  assert.deepEqual(sent.keys, ["id", "jpeg", "orientation", "type"]);
  assert.ok(!sent.privateRedBorder && sent.bytes <= 120 * 1024);
  await click("pcReadBtn"); // stop
  await page.evaluate(() => respond("B54321"));
  assert.ok(await id("scanSuggestion").isVisible());
  await request(2);
  await id("ocrReviewInput").fill("D32123");
  await page.evaluate(() => respond("D12345"));
  assert.equal(await id("ocrReviewInput").inputValue(), "D32123");
  await id("ocrReviewInput").fill("");
  await request(3);
  await page.evaluate(() => respond("D12346"));
  await page.waitForFunction(() => !pcRequest);
  assert.match(await id("scanEvidence").textContent(), /disagree/i);
  assert.equal(await id("ocrReviewInput").inputValue(), "");
  assert.ok(await id("ocrUseVerifiedBtn").isDisabled());
  assert.ok(await id("scanSuggestion").isHidden());
  await click("ocrZoomInBtn");
  assert.ok(await id("ocrReviewPanel").isHidden());
  await click("pcPairBtn");
  assert.equal(await id("pcPairCode").inputValue(), "");
  assert.deepEqual(await codes(), []);
  assert.deepEqual(cloud.calls, []);
});

test("camera corrections require a B, C, D, 3, 7 or 8 prefix plus five digits and explicit confirmation", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, click, codes, cloud } = device;
  await openSyntheticLabel(device);
  await page.evaluate(() => showOcrReview("", "Verify before saving", "warning"));
  for (const code of ["D1234", "D123456", "D12B45", "123456", "000008", "000012", "000016", "TR1234", "ZM1234", "PS1204"]) {
    await id("ocrReviewInput").fill(code);
    assert.ok(await id("ocrUseVerifiedBtn").isDisabled(), code);
  }
  for (const code of ["B12345", "C12345", "D12345", "312345", "712345", "812345"]) {
    await id("ocrReviewInput").fill(code);
    assert.equal(await id("ocrReviewInput").inputValue(), code);
    assert.ok(await id("ocrUseVerifiedBtn").isEnabled(), code);
    await assertNoScanDraft(page);
  }
  assert.deepEqual(await codes(), []);
  assert.equal(await id("containerInput").inputValue(), "");
  await click("ocrCancelCropBtn");
  await assertNoScanDraft(page);
  assert.deepEqual(await codes(), []);
  assert.deepEqual(cloud.calls, []);
});

async function reviewCameraCode({ page, click }, code, beforeSave) {
  const image = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), click("chooseContainerOcrPhotoBtn")]);
  await chooser.setFiles({ name: "label.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
  await page.waitForFunction(() => ocrCropState?.stored === false && !ocrPhotoRequest);
  await page.evaluate(value => showOcrReview(value, "Check the number.", "warning"), code);
  await page.waitForFunction(() => !ocrCropState.draftPending);
  await assertNoScanDraft(page);
  if (beforeSave) await beforeSave();
  await click("ocrUseVerifiedBtn");
  await page.waitForFunction(() => !ocrSavingEntry);
}

test("camera confirmation preserves inventory warnings, manual drafts and focus in Big Entry", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, click, cloud, codes } = device;
  await id("occupiedFileInput").setInputFiles({
    name: "expected.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,16\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await click("entryModeBtn");
  await id("containerSize").selectOption("12 ft");
  await id("containerInput").fill("D11111");
  // Windows WebKit's offline switch also prevents local FileReader operations.
  // The route handler above blocks external traffic in either mode.
  if (engine === webkit && process.platform === "win32") {
    await page.evaluate(() => {
      Object.defineProperty(navigator, "onLine", { value: false });
      window.dispatchEvent(new Event("offline"));
    });
  } else await page.context().setOffline(true);
  for (const [code, reason] of [["D12345", /expected 16 ft.*12 ft/i], ["D12346", /Found — Not on List/i]]) {
    await reviewCameraCode(device, code, async () => {
      const hint = id("ocrReviewHint");
      assert.equal(await hint.evaluate(node => node.classList.contains("warning")), code === "D12346");
      if (code === "D12346") assert.match(await hint.textContent(), /D12346 is missing from the list/);
    });
    assert.match(await id("ocrStatus").getAttribute("class"), /warning/);
    const message = await id("ocrStatus").textContent();
    assert.match(message, /saved.*on this device/i);
    assert.match(message, reason);
    assert.match(message, /manual draft/i);
    assert.equal(await id("containerInput").inputValue(), "D11111");
    assert.equal(await page.evaluate(() => document.activeElement.id), "scanContainerOcrBtn");
  }
  assert.deepEqual(await codes(), ["D12345", "D12346"]);
  assert.deepEqual(cloud.calls, []);
});

test("camera success returns to scanning while a blocked duplicate stays open for review", async t => {
  const device = await setup(t);
  const { page, id, expand, codes } = device;
  await expand("containerEntryDetails");
  await reviewCameraCode(device, "D34567");
  assert.match(await id("ocrStatus").textContent(), /verified and saved D34567 on this device/i);
  assert.equal(await page.evaluate(() => document.activeElement.id), "scanContainerOcrBtn");
  await reviewCameraCode(device, "D34567");
  assert.match(await id("ocrStatus").textContent(), /duplicate/i);
  assert.ok(await id("ocrReviewPanel").isVisible());
  assert.equal(await id("ocrReviewInput").inputValue(), "D34567");
  assert.deepEqual(await codes(), ["D34567"]);
});

test("camera review keeps a failed confirmation available for retry without duplicating entries", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, add, click, codes, cloud } = device;
  await add("D34567");
  await reviewCameraCode(device, "D34568", async () => {
    await id("ocrReviewInput").fill("D34569");
    await id("ocrReviewInput").press("Enter");
    assert.deepEqual(await codes(), ["D34567"]);
    await assertNoScanDraft(page);
    await page.evaluate(() => {
      const write = inventoryStorage.writeAudit;
      inventoryStorage.writeAudit = async () => {
        inventoryStorage.writeAudit = write;
        window.cameraWriteFailed = true;
        throw new Error("Out of storage");
      };
    });
  });
  assert.ok(await page.evaluate(() => window.cameraWriteFailed));
  assert.deepEqual(await codes(), ["D34567"]);
  await assertNoScanDraft(page);
  assert.ok(await id("ocrCropPanel").isVisible());
  assert.equal(await id("ocrReviewInput").inputValue(), "D34569");
  assert.ok(await id("ocrUseVerifiedBtn").isEnabled());
  await click("ocrUseVerifiedBtn");
  await page.waitForFunction(() => !ocrSavingEntry && !ocrCropState);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady && !document.getElementById("inventoryApp").inert);
  assert.deepEqual(await codes(), ["D34567", "D34569"]);
  assert.deepEqual(cloud.calls, []);
});

test("clearing a completed audit starts a fresh handoff while keeping the SiteLink list", async t => {
  const { page, id, click, add, expand, codes, cloud, download } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "SiteLink.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD41234,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length && !auditWritePending);
  await click("sendListBtn");
  assert.equal(await page.evaluate(() => handoffStage()), "receive");
  await add("D41234");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  await click("saveCloudBtn");
  const receipt = () => page.evaluate(() => [transferredListRevision(), localStorage.getItem(listReceiptKey() + "_later")]);
  await page.evaluate(() => localStorage.setItem(listReceiptKey() + "_later", "later"));
  const sent = await receipt();
  assert.ok(sent[0]);
  cloud.cancel = true;
  await id("finishConfirm").fill("FINISHED");
  await click("finishClearBtn");
  assert.deepEqual(await receipt(), sent);
  assert.deepEqual(await codes(), ["D41234"]);
  cloud.cancel = false;
  assert.equal(await id("finishConfirm").inputValue(), "");
  await id("finishConfirm").fill("FINISHED");
  await click("finishClearBtn");
  await page.waitForFunction(() => !editLocked && !auditWritePending);
  assert.deepEqual(await receipt(), ["", null]);
  assert.ok(await id("listTransferStatus").isHidden());
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await expand("auditDocumentDetails");
  assert.equal(await page.evaluate(() => handoffStage()), "send");
  assert.ok(await id("sendListBtn").isVisible());
  assert.equal(await id("guideStep").textContent(), "Step 1 of 4");
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["D41234"]);
  assert.deepEqual(await codes(), []);
  await expand("clearDocumentDetails");
  await click("clearDocumentBtn");
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), []);
  assert.ok(await id("clearDocumentBtn").isDisabled());
  assert.deepEqual(cloud.calls, ["load", "save", "save"]);
  assert.equal(cloud.row.payload.entries[0].code, "D41234");
});

test("Clear Uploaded Document protects the list on cancel or failure and preserves scans and photos", async t => {
  const device = await setup(t, { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const { page, id, click, add, expand, cloud } = device;
  await id("occupiedFileInput").setInputFiles({
    name: "expected.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await add("D12345");
  await supplyCameraPhoto(device, "takeUnitPhotoBtn", "unitPhotoInput");
  await page.waitForFunction(() => !attachingPhoto && entries[0].photoDataUrl && !auditWritePending);
  const snapshot = () => page.evaluate(() => ({ entries, deletedEntries, occupiedMaster }));
  const before = await snapshot();
  await expand("auditDocumentDetails");
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  for (let n = 0; n < 5; n++) await click("saveRecoveryCopyBtn");
  const copies = () => page.evaluate(() => inventoryStorage.getRecoveryCopies(activeCloudPresetKey));
  const history = await copies();
  assert.equal(history.length, 5);
  // This selection survives eviction of the oldest copy. Clearing must select the new one.
  await id("localRecoverySelect").selectOption(history[2].id);
  await expand("clearDocumentDetails");
  assert.match(await id("clearDocumentInfo").textContent(), /expected\.csv/i);
  cloud.cancel = true;
  await click("clearDocumentBtn");
  assert.match(cloud.lastConfirmation, /uploaded document/i);
  assert.deepEqual(await snapshot(), before);
  assert.deepEqual(await copies(), history);
  cloud.cancel = false;

  // Fail the recovery insert, then the audit write after the oldest copy's eviction was queued.
  for (const [store, operation] of [["recoveryCopies", "add"], ["audits", "put"]]) {
    await page.evaluate(([store, operation]) => {
      const original = IDBObjectStore.prototype[operation];
      const key = occupiedMasterStorageKey();
      IDBObjectStore.prototype[operation] = function (...args) {
        if (this.name === store && (operation === "add" || !JSON.parse(args[0].values[key]).codes.length)) {
          IDBObjectStore.prototype[operation] = original;
          throw new DOMException("Simulated full storage", "QuotaExceededError");
        }
        return original.apply(this, args);
      };
    }, [store, operation]);
    await expand("clearDocumentDetails");
    await click("clearDocumentBtn");
    assert.deepEqual(await snapshot(), before, operation);
    assert.deepEqual(await copies(), history, operation);
    assert.ok(await page.evaluate(id => inventoryStorage.readRecoveryCopy(activeCloudPresetKey, id), history.at(-1).id));
    assert.equal(await id("localRecoverySelect").inputValue(), history[2].id);
    assert.ok(await id("clearDocumentFeedback").isVisible());
  }

  await expand("clearDocumentDetails");
  await click("clearDocumentBtn");
  assert.ok(await id("clearDocumentBtn").isDisabled());
  const updated = await copies();
  assert.deepEqual(updated.slice(1), history.slice(0, 4));
  assert.equal(updated[0].recoveryReason, "BEFORE UPLOADED DOCUMENT REMOVAL");
  assert.equal(await id("localRecoverySelect").inputValue(), updated[0].id);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  const after = await snapshot();
  assert.deepEqual(after.occupiedMaster.codes, []);
  assert.deepEqual(after.entries, before.entries);
  assert.deepEqual(after.deletedEntries, before.deletedEntries);
  await expand("auditDocumentDetails");
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  assert.match(await id("localRecoverySelect").evaluate(el => el.selectedOptions[0].textContent), /BEFORE UPLOADED DOCUMENT REMOVAL/);
  await click("restoreLastChangeBtn");
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["D12345"]);
  assert.deepEqual(cloud.calls, []);
});

test("offline list and cloud actions explain how to reconnect before asking for a PIN", async t => {
  const { page, id, click, expand, add, cloud, codes } = await setup(t);
  let prompts = 0;
  page.on("dialog", dialog => { if (dialog.type() === "prompt") prompts++; });
  await id("occupiedFileInput").setInputFiles({
    name: "SiteLink.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD41235,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length && !auditWritePending);
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  async function blocked(button, feedback) {
    await click(button);
    assert.ok(await id(feedback).isVisible());
    assert.match(await id(feedback).textContent(), /offline.*reconnect/i);
    assert.equal(prompts, 0);
    assert.deepEqual(cloud.calls, []);
  }
  await blocked("sendListBtn", "listTransferStatus");
  await blocked("loadCloudCombinedBtn", "cloudSyncStatus");
  await expand("auditBackupDetails");
  await expand("cloudHistoryDetails");
  await blocked("refreshCloudHistoryBtn", "cloudHistoryStatus");
  await click("switchDeviceBtn");
  await blocked("loadListBtn", "listTransferStatus");
  await add("D41235");
  await blocked("saveCloudBtn", "cloudSyncStatus");
  assert.match(await id("cloudSyncStatus").textContent(), /saved entries are on this device/i);
  await page.context().setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  assert.deepEqual(cloud.calls, []);
  await click("saveCloudBtn");
  assert.equal(prompts, 1);
  assert.deepEqual(cloud.calls, ["save"]);
  assert.deepEqual(await codes(), ["D41235"]);
});

test("review shows only listed scans as progress, flags mismatches and returns to review from the report", async t => {
  const { page, id, click, add, expand, cloud } = await setup(t);
  await expand("inventoryAuditDetails");
  assert.ok(await id("listProgress").isHidden());
  await id("occupiedFileInput").setInputFiles({
    name: "SiteLink.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD21451,12\nD21452,16\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  const progress = () => id("listProgress").evaluate(bar => [bar.value, bar.max, bar.getAttribute("aria-valuetext")]);
  assert.deepEqual(await progress(), [0, 2, "0 of 2"]);
  await add("D21451");
  await add("D21453");
  assert.deepEqual(await progress(), [1, 2, "1 of 2"]);
  assert.match(await id("occupiedStatus").textContent(), /1 still to scan.*1 Found — Not on List/);
  assert.equal(await id("occupiedExtraCount").textContent(), "1");
  assert.equal(await id("comparisonMetrics").getByText("Found — Not on List", { exact: true }).count(), 1);
  assert.equal(await id("recentEntriesList").locator(".inventory-no-match-tag").textContent(), "Found — Not on List");
  assert.equal(await id("count").textContent(), "2");
  assert.equal(await id("listTotalMetric").textContent(), "2");
  await add("D21452");
  assert.deepEqual(await progress(), [2, 2, "2 of 2"]);
  assert.match(await id("occupiedStatus").textContent(), /1 Found — Not on List.*1 size mismatch/);
  assert.ok(await id("occupiedStatus").evaluate(el => el.classList.contains("warning")));
  assert.ok(await id("reviewPhoneBtn").isHidden());
  await click("reviewReportBtn");
  await page.locator("#reportDetails .back-to-review").click();
  assert.equal(await page.evaluate(() => document.activeElement.closest("details")?.id), "inventoryAuditDetails");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Delete D21452", exact: true }).click();
  await click("confirmDeleteBtn");
  assert.deepEqual(await progress(), [1, 2, "1 of 2"]);
  assert.deepEqual(cloud.calls, []);
});

test("the offline phone guide favors scanning and review only uploads on a deliberate tap after reconnect", async t => {
  const { page, id, click, add, expand, cloud, codes } = await setup(t, { isMobile: true, hasTouch: true });
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await add("D22442");
  await page.waitForFunction(() => guideNextBtn.classList.contains("primary"));
  assert.match(await id("guideText").textContent(), /scanning offline.*reconnect/i);
  assert.match(await id("progressHelp").textContent(), /reconnect/i);
  assert.equal(await id("guideReviewBtn").textContent(), "Review Scans");
  await click("guideReviewBtn");
  assert.equal(await id("reviewPhoneBtn").textContent(), "Continue Scanning");
  await click("reviewPhoneBtn");
  assert.equal(await page.evaluate(() => document.activeElement.closest("details")?.id), "containerEntryDetails");
  await page.context().setOffline(false);
  await page.waitForFunction(() => guideReviewBtn.classList.contains("primary"));
  assert.equal(await id("guideReviewBtn").textContent(), "Save Scans to Cloud");
  await click("entryReviewBtn");
  assert.deepEqual(cloud.calls, []);
  assert.equal(await id("reviewPhoneBtn").textContent(), "Save Scans to Cloud");
  await click("reviewReportBtn");
  assert.equal(await id("reportExportBtn").textContent(), "Go to Save Scans");
  assert.equal(await id("reportExportBtn").getAttribute("aria-controls"), "auditDocumentDetails");
  await click("reportExportBtn");
  assert.equal(await page.evaluate(() => document.activeElement.id), "saveCloudBtn");
  assert.deepEqual(cloud.calls, []);
  await click("reviewPhoneBtn");
  assert.deepEqual(cloud.calls, ["save"]);
  assert.match(await id("reviewHelp").textContent(), /Get Scans from Phone/);
  assert.equal(await id("reviewPhoneBtn").textContent(), "Continue Scanning");
  await click("reviewReportBtn");
  assert.ok(await id("reportExportBtn").isHidden());
  await expand("completionPanel");
  assert.ok(await id("auditFinalExportHelp").isVisible());
  assert.match(await id("auditFinalExportHelp").textContent(), /computer/i);
  assert.ok(await id("finalExportBtn").isHidden());
  assert.ok(await id("finishClearLocked").isVisible());
  assert.ok(await id("finishClearLocked").isDisabled());
  assert.match(await id("finishClearHint").innerText(), /Computer view on this device/i);
  assert.ok(await id("finishHereBtn").isVisible());
  assert.ok(await id("finishClearDetails").isHidden());
  assert.deepEqual(cloud.calls, ["save"]);
  assert.deepEqual(await codes(), ["D22442"]);
});

test("review filters and actions open the correct container and protect unfinished notes", async t => {
  const { page, id, expand, add, click, codes } = await setup(t, { isMobile: true, hasTouch: true });
  await id("occupiedFileInput").setInputFiles({
    name: "yard.csv", mimeType: "text/csv",
    buffer: Buffer.from("Unit Number,Unit Size\nD12001,16\nD12002,Unknown\nD12003,12\nD12004,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 4 && !auditWritePending);
  await expand("containerEntryDetails");
  await id("containerSize").selectOption("12 ft");
  for (const code of ["D12001", "D12002", "D12003", "D12005"]) await add(code);
  const action = name => page.getByRole("button", { name, exact: true }).click();
  await expand("activeEntriesDetails");
  await action("Delete D12003");
  await click("confirmDeleteBtn");
  await expand("occupiedMatchedSample");
  assert.match(await id("occupiedMatchedSampleText").textContent(), /D12001.*D12002/);
  await id("auditDiscrepancyReview").locator("summary").click();
  assert.ok(await id("auditDiscrepancyFilter").isHidden());
  await expand("auditDiscrepancyReview");
  const filter = async (value, expected) => {
    await id("auditDiscrepancyFilter").selectOption(value);
    const shown = await id("occupiedComparisonList").locator("li strong").allTextContents();
    assert.deepEqual(shown.sort(), expected, value);
  };
  await filter("size", ["D12001"]);
  // Deliver a pending panel toggle between pressing and releasing Edit.
  await page.evaluate(() => {
    occupiedComparisonList.addEventListener("pointerdown", () => {
      auditDiscrepancyReview.dispatchEvent(new Event("toggle"));
    }, { once: true });
  });
  await action("Edit Entry for D12001");
  assert.equal(await id("editCode").inputValue(), "D12001");
  await click("cancelEditBtn");
  await filter("extra", ["D12005"]);
  assert.equal(await id("auditDiscrepancyFilter").evaluate(select => select.selectedOptions[0].text), "Found — Not on List");
  assert.equal(await id("auditDiscrepancyReview").locator(".wrapped-choice span").innerText(), "Found — Not on List");
  assert.match(await id("occupiedComparisonList").textContent(), /Found — Not on List · Recorded/);
  await action("Edit Entry for D12005");
  assert.equal(await id("editCode").inputValue(), "D12005");
  await click("cancelEditBtn");
  await filter("unchecked", ["D12002"]);
  await action("View Entry for D12002");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "D12002");
  await filter("missing", ["D12003", "D12004"]);
  await action("View Deleted Entry for D12003");
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "D12003");
  await id("notesInput").fill("Keep this draft");
  await action("Prepare Entry for D12004");
  assert.match(await id("auditDiscrepancyActionStatus").textContent(), /draft/i);
  assert.equal(await id("notesInput").inputValue(), "KEEP THIS DRAFT");
  await id("notesInput").fill("");
  await action("Prepare Entry for D12004");
  assert.equal(await id("containerInput").inputValue(), "D12004");
  await filter("all", ["D12001", "D12002", "D12003", "D12004", "D12005"]);
  await id("auditDiscrepancySearch").fill("d12002");
  assert.deepEqual(await id("occupiedComparisonList").locator("li strong").allTextContents(), ["D12002"]);
  assert.deepEqual(await codes(), ["D12001", "D12002", "D12005"]);
});

test("discrepancy page buttons bring the first new row into view in both directions", async t => {
  const { page, id, expand, click } = await setup(t, { isMobile: true, hasTouch: true });
  await click("switchDeviceBtn");
  const rows = Array.from({ length: 53 }, (_, i) => "D" + (10000 + i) + ",16");
  await id("occupiedFileInput").setInputFiles({
    name: "list.csv", mimeType: "text/csv", buffer: Buffer.from(["Unit Number,Unit Size", ...rows].join("\n"))
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 53 && !auditWritePending);
  await expand("inventoryAuditDetails");
  const checkPage = async (button, expectedCode) => {
    await click(button);
    const first = id("occupiedComparisonList").locator("li").first();
    assert.equal(await first.locator("strong").textContent(), expectedCode);
    assert.equal(await page.evaluate(() => document.activeElement.id), "auditDiscrepancyCount");
    assert.ok(await first.evaluate(row => {
      const rect = row.getBoundingClientRect();
      return rect.top >= 0 && rect.bottom <= window.innerHeight;
    }), "first discrepancy should be visible after paging");
  };
  await checkPage("auditDiscrepancyNext", "D10025");
  await checkPage("auditDiscrepancyNext", "D10050");
  assert.ok(await id("auditDiscrepancyNext").isDisabled());
  await checkPage("auditDiscrepancyPrevious", "D10025");
  await checkPage("auditDiscrepancyPrevious", "D10000");
  assert.ok(await id("auditDiscrepancyPrevious").isDisabled());
});

test("SiteLink imports count the current rows and keep starred numbers and original cells across list changes", async t => {
  const { page, id, add, codes, cloud, expand } = await setup(t, { viewport: { width: 1180, height: 850 } });
  await add("D24680");
  await expand("auditDocumentDetails");
  const upload = async (count, report) => {
    const buffer = await page.evaluate(({ count, report }) => {
      const x = inventoryXlsxReader;
      const book = x.utils.book_new();
      const rows = [
        ["UPLOADED FILE", report], ["IMPORTED", "2026-07-15"], [], ["SHEET: SHEET1"],
        ["SiteID", "Type", "Unit", "Size", "Notes"],
        ["1", "08 FT PMSU", "000008", "8x8"],
        ["1", "08 FT PMSU", "D24680*", "8x8", "unrelated *"],
        ["1", "12 FT PMSU", "001234*", "8x12"],
        ["1", "16 FT PMSU", "ZM1251*", "8x16"]
      ];
      for (let n = 0; n < count - 3; n++) {
        if (n === 1) rows.push(["1", "12 FT PMSU", "000012", "8x12"]);
        rows.push(["1", "16 FT PMSU", String(700000 + n) + (n % 7 ? "" : "*"), "8x16"]);
      }
      rows.push(["1", "16 FT PMSU", "000016", "8x16"]);
      x.utils.book_append_sheet(book, x.utils.aoa_to_sheet(rows), "Full Uploaded Document");
      return x.write(book, { type: "base64", bookType: "xlsx" });
    }, { count, report });
    await id("occupiedFileInput").setInputFiles({
      name: "Monthly.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: Buffer.from(buffer, "base64")
    });
  };
  for (const count of [4, 1439, 37]) {
    await upload(count, "Tampa - Occupied Units.xlsx");
    await page.waitForFunction(n => occupiedMaster.codes.length === n && !auditWritePending, count);
    assert.equal(await id("listTotalMetric").textContent(), String(count));
    assert.match(cloud.lastConfirmation, new RegExp(count + " unique containers"));
    assert.match(cloud.lastConfirmation, /Skipped [23] rows with no assigned truck container number/);
    assert.doesNotMatch(cloud.lastConfirmation, /file says/i);
    assert.ok(await id("sendListBtn").isEnabled());
    assert.deepEqual(await codes(), ["D24680"]);
  }
  cloud.lastConfirmation = "";
  await upload(9, "Tampa - Vacant Units.xlsx");
  await page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
  assertWrongAudit(await id("auditDocumentStatus").textContent());
  assert.equal(cloud.lastConfirmation, "", "a conflicting original filename cannot be overridden");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D24680"]);
  assert.equal(await id("listTotalMetric").textContent(), "37");
  const result = await page.evaluate(() => {
    const backup = buildFullAuditBackup().occupiedMaster;
    const raw = buildAuditWorkbook().Sheets["Full Uploaded Document"];
    return {
      matches: ["D24680", "001234", "ZM1251", "700000", "000008", "000012", "000016", "701000"].map(isMonthlyPhysicalMatch),
      starred: backup.codes.filter(code => code.includes("*")),
      source: backup.rawRows.filter(row => row[2] === "D24680*").length,
      original: [raw.C10.v, raw.C11.v, raw.E11.v]
    };
  });
  assert.deepEqual(result, {
    matches: [true, true, true, true, false, false, false, false],
    starred: [], source: 1, original: ["000008", "D24680*", "unrelated *"]
  });
});

test("SiteLink skips repeated unassigned placeholders and accepts one terminal star in the unit column", async t => {
  const { page, id, cloud } = await setup(t);
  const file = rows => id("occupiedFileInput").setInputFiles({
    name: "occupied_units.csv", mimeType: "text/csv", buffer: Buffer.from("Unit,Size,Type,Notes\n" + rows.join("\n"))
  });
  await file(["000008,8,12,", "D12345*,16,16,", "000012,12,12,", "000016,16,16,", "D12345,16,16,",
    " 000008 ,8,8,", "000012*,8,12,", "001236,12,12,000012", "000016,16,16,"]);
  await page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  assert.match(cloud.lastConfirmation, /Skipped 6 rows with no assigned truck container number/);
  assert.match(cloud.lastConfirmation, /Kept 1 marked unit /);
  assert.match(cloud.lastConfirmation, /1 repeated row/);
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["001236", "D12345"]);
  assert.deepEqual(await page.evaluate(() => ({
    listed: listTotalMetric.textContent,
    expected: occupiedComparison().expected.length,
    sourceRows: occupiedMaster.rawRows.length,
    backup: buildFullAuditBackup().occupiedMaster.codes
  })), { listed: "2", expected: 2, sourceRows: 10, backup: ["001236", "D12345"] });
  const before = await page.evaluate(() => inventoryStorage.getAuditRevision(activeCloudPresetKey));
  await file(["000012,12,12,", "D12345*,12,12,", "D12345,16,16,", "D1234*,16,16,",
    "D12345**,16,16,", "D12*345,16,16,", "D123456,16,16,", "STATUS,16,16,", ",16,16,D55555"]);
  await page.waitForFunction(() => /7 row\(s\) need correction/i.test(auditDocumentStatus.textContent));
  assert.match(await id("auditDocumentStatus").textContent(), /row 4 conflicts.*row 5.*row 6/i);
  await file(["000008,8,8,", "000016,16,16,"]);
  await page.waitForFunction(() => /no units found/i.test(auditDocumentStatus.textContent));
  assert.equal(await page.evaluate(() => inventoryStorage.getAuditRevision(activeCloudPresetKey)), before);
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["001236", "D12345"]);
  assert.deepEqual(cloud.calls, []);
});

test("A previous Excel report supplies only the original SiteLink rows, never scans, photos or deletions", async t => {
  const source = await setup(t);
  const { page, id, cloud, add, codes } = await setup(t);
  await add("D60100");
  const upload = async buffer => id("occupiedFileInput").setInputFiles({
    name: "previous.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer
  });
  const report = async device => Buffer.from(await device.page.evaluate(() =>
    XLSX.write(buildAuditWorkbook(), { type: "base64", bookType: "xlsx" })), "base64");
  await source.add("D60111");
  await source.add("D60112");
  await source.expand("activeEntriesDetails");
  await source.page.getByRole("button", { name: "Delete D60112", exact: true }).click();
  await source.click("confirmDeleteBtn");
  const noList = await report(source);
  await source.id("occupiedFileInput").setInputFiles({
    name: "Yard.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\n000008,8\nD60111,16\nD60113*,12")
  });
  await source.page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  const noPhoto = await report(source);
  await source.add("D61999");
  await supplyCameraPhoto(source, "takeUnitPhotoBtn", "unitPhotoInput");
  await source.page.waitForFunction(() => !attachingPhoto && entries.at(-1).photoDataUrl && !auditWritePending);
  const withPhoto = await report(source);
  for (const file of [withPhoto, noPhoto]) {
    cloud.lastConfirmation = "";
    await upload(file);
    await page.waitForFunction(() => !auditWritePending && !occupiedFileInput.value);
    assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["D60111", "D60113"]);
    assert.match(cloud.lastConfirmation, /Full Uploaded Document/i);
    assert.deepEqual(await codes(), ["D60100"]);
    assert.equal(await page.evaluate(() => occupiedMaster.rawRows.some(r => r.includes("D61999"))), false);
  }
  const saved = await page.evaluate(() => occupiedMaster);
  await upload(noList);
  await page.waitForFunction(() => /original SiteLink file/i.test(auditDocumentStatus.textContent));
  assert.deepEqual(await page.evaluate(() => occupiedMaster), saved);
  assert.deepEqual(await codes(), ["D60100"]);
  // Both the original Yard.csv and the report's new name are generic.
  // Its Final Report tab still identifies the original Occupied audit.
  await id("cloudPreset").selectOption("tampa_vacant");
  await upload(noPhoto);
  await page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
  assertWrongAudit(await id("auditDocumentStatus").textContent());
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), []);
  await id("cloudPreset").selectOption("tampa");
  assert.deepEqual(await page.evaluate(() => occupiedMaster), saved);
  assert.deepEqual(await codes(), ["D60100"]);
  assert.deepEqual(cloud.calls, []);
});

test("Reusing a final report keeps multiple original SiteLink sheets separate over repeated exports", async t => {
  const { page, id, cloud, codes } = await setup(t);
  await id("cloudPreset").selectOption("tampa_vacant");
  let data = await page.evaluate(() => {
    const book = XLSX.utils.book_new();
    const sheet = rows => XLSX.utils.aoa_to_sheet(rows);
    XLSX.utils.book_append_sheet(book, sheet([["Unit", "Type"], ["D60101", "8 ft"]]), "East");
    XLSX.utils.book_append_sheet(book, sheet([["Description"], ["No unit data"]]), "Info");
    XLSX.utils.book_append_sheet(book, sheet([["Size", "Unit Number"], [12, "000012"], [16, "ZM1821*"]]), "West");
    return XLSX.write(book, { bookType: "xlsx", type: "base64" });
  });
  let initialRowCount;
  for (let i = 0; i < 3; i++) {
    const revision = await page.evaluate(() => inventoryStorage.getAuditRevision(activeCloudPresetKey));
    await id("occupiedFileInput").setInputFiles({
      name: i ? "Previous.xlsx" : "Tampa Vacant Units.xlsx",
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from(data, "base64")
    });
    await page.waitForFunction(rev => !auditWritePending && inventoryStorage.getAuditRevision(activeCloudPresetKey) > rev, revision);
    assert.match(cloud.lastConfirmation, /Tampa Vacant Unit Audit/);
    const result = await page.evaluate(() => ({
      items: occupiedMaster.items.map(item => [item.code, item.type]),
      rows: occupiedMaster.rawRows.length,
      report: XLSX.write(buildAuditWorkbook(), { bookType: "xlsx", type: "base64" })
    }));
    assert.deepEqual(result.items, [["D60101", "8 ft"], ["ZM1821", "ZM"]]);
    if (!i) initialRowCount = result.rows;
    assert.equal(result.rows, initialRowCount);
    data = result.report;
  }
  assert.deepEqual(await codes(), []);
});

test("The three unassigned SiteLink numbers cannot become new scans through typing or editing", async t => {
  const { page, id, expand, click, add, codes, cloud } = await setup(t);
  await add("D66421");
  await click("entryModeBtn");
  await id("notesInput").fill("KEEP THIS DRAFT");
  for (const value of ["000008", "000012", "000016"]) {
    await id("containerInput").fill(value);
    await click("addBtn");
    assert.deepEqual(await codes(), ["D66421"]);
    assert.match(await id("status").textContent(), /placeholder/i);
    assert.equal(await id("notesInput").inputValue(), "KEEP THIS DRAFT");
  }
  await click("entryModeBtn");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Edit D66421", exact: true }).click();
  await id("editCode").fill("000012");
  await click("saveEditBtn");
  assert.match(await id("editFeedback").textContent(), /placeholder/i);
  await id("editCode").fill("D66422");
  await click("saveEditBtn");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D66422"]);
  assert.deepEqual(cloud.calls, []);
});

test("SiteLink Excel preserves displayed IDs, uses usable sizes and builds one consistent comparison", async t => {
  const { page, id, add } = await setup(t);
  const input = await page.evaluate(() => {
    const wb = inventoryXlsxReader.utils.book_new();
    const ws = inventoryXlsxReader.utils.aoa_to_sheet([
      ["Unit Number", "Unit Size", "Type", "Price"],
      [1234, "8 x 16", "16 ft", 31.25],
      ["D12346", "12 ft", "Occupied", 39.50]
    ]);
    ws.A2.z = "000000";
    inventoryXlsxReader.utils.book_append_sheet(wb, ws, "Units");
    return inventoryXlsxReader.write(wb, { type: "base64", bookType: "xlsx" });
  });
  await id("occupiedFileInput").setInputFiles({
    name: "SiteLink.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(input, "base64")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await page.evaluate(() => occupiedMaster.items.map(item => [item.code, item.type])),
    [["001234", "16 ft"], ["D12346", "12 ft"]]);
  await add("001234");
  const result = await page.evaluate(() => {
    const original = occupiedComparison;
    let calls = 0;
    occupiedComparison = () => { calls++; return original(); };
    try {
      const file = XLSX.write(buildAuditWorkbook(), { type: "array", bookType: "xlsx" });
      const wb = inventoryXlsxReader.read(file, { type: "array" });
      const raw = wb.Sheets["Full Uploaded Document"];
      const audit = wb.Sheets["Audit Comparison"];
      return { calls, raw: [raw.A6.t, raw.A6.v, raw.D6.v], audit: [audit.A2.v, audit.B2.v, audit.G2.v],
        mismatch: wb.Sheets["Unit Size Not Matched"].A2.v };
    } finally {
      occupiedComparison = original;
    }
  });
  assert.deepEqual(result, {
    calls: 1, raw: ["s", "001234", 31.25], audit: ["FOUND - SIZE MISMATCH", "001234", "SIZE MISMATCH"],
    mismatch: "001234"
  });
});

test("SiteLink footprints with feet use a separate length or leave size unchecked", async t => {
  const { page, id, expand, add } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "footprints.csv", mimeType: "text/csv",
    buffer: Buffer.from("Unit Number,Unit Size,Type\nD12345,8 FT x 16 FT,16 ft\nD12346,8ft x 12ft,Occupied\n")
  });
  await page.waitForFunction(() => inventoryColumnPicker || (occupiedMaster.codes.length === 2 && !auditWritePending));
  assert.ok(await id("inventoryColumnPicker").isHidden(), "A footprint must not conflict with a recognized length");
  await expand("containerEntryDetails");
  await id("containerSize").selectOption("16 ft");
  await add("D12345");
  await add("D12346");
  assert.deepEqual(await page.evaluate(() => {
    const comparison = occupiedComparison();
    const checks = buildAuditWorkbook().Sheets["Audit Comparison"];
    return [expectedOccupiedSizeForCode("D12345"), comparison.uncheckedSizes.map(item => item.code),
      comparison.sizeMismatches.length, checks.G2.v, checks.G3.v];
  }), ["16 ft", ["D12346"], 0, "MATCH", "SIZE NOT CHECKED"]);
});

test("SiteLink asks about conflicting columns and discloses unchecked sizes in review and Excel", async t => {
  const { page, id, click, expand, add, cloud } = await setup(t, { viewport: { width: 1100, height: 850 } });
  const upload = () => id("occupiedFileInput").setInputFiles({ name: "list.csv", mimeType: "text/csv",
    buffer: Buffer.from("Branch report\nUnit Number,Unit Size,Type\nD12345,16 ft,12 ft\nD12346,,Unknown\n") });
  await upload();
  await id("inventoryColumnPicker").waitFor();
  assert.match(await id("auditDocumentStatus").textContent(), /disagree on row 3/i);
  assert.equal(await id("inventoryNumberColumn").inputValue(), "0");
  assert.equal(await id("inventorySizeColumn").inputValue(), "");
  await click("inventoryColumnsApply");
  assert.ok(await id("inventoryColumnPicker").isVisible());
  await click("inventoryColumnsCancel");
  assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), []);
  await upload();
  await id("inventorySizeColumn").selectOption("2");
  await click("inventoryColumnsApply");
  await page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  assert.match(cloud.lastConfirmation, /no size comparison for 1/i);
  await add("D12345");
  await add("D12346");
  await expand("inventoryAuditDetails");
  assert.match(await id("occupiedStatus").textContent(), /1 size not checked/i);
  await id("auditDiscrepancyFilter").selectOption("unchecked");
  assert.match(await id("occupiedComparisonList").textContent(), /D12346.*no usable size/i);
  const report = await page.evaluate(() => {
    const wb = buildAuditWorkbook();
    const checks = wb.Sheets["Audit Comparison"];
    return [checks.G2.v, checks.A3.v, checks.G3.v, wb.Sheets["Scanned Units Match Inventory"].E3.v, buildReportText()];
  });
  assert.deepEqual(report.slice(0, 4), ["MATCH", "FOUND - SIZE NOT CHECKED", "SIZE NOT CHECKED", "SIZE NOT CHECKED"]);
  assert.match(report[4], /FOUND WITH SIZE NOT CHECKED: 1/);
});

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
    // Supply the same rejected request in browsers with or without a native storage manager.
    Object.defineProperty(navigator, "storage", { value: {
      async persist() {
        window.persistenceCalls++;
        throw new Error("Persistent storage unavailable");
      }
    } });
  });
  await click("entryModeBtn");
  await add("D31000");
  assert.equal(await page.evaluate(() => window.persistenceCalls), 1);
  await id("containerInput").fill("D31001");
  await id("notesInput").fill("Check hinges");
  await click("toggleContainerKeyboardBtn");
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
  // A second entry cannot overwrite the only draft before the first write succeeds.
  await page.evaluate(() => renderLockState());
  for (const field of ["containerInput", "notesInput"]) assert.ok(!await id(field).isEditable(), field);
  for (const button of ["addBtn", "scanContainerOcrBtn", "chooseContainerOcrPhotoBtn", "containerSize"]) {
    assert.ok(await id(button).isDisabled(), button);
  }
  assert.equal(await id("containerKeyboard").locator("button:enabled").count(), 0);
  for (const field of ["containerInput", "notesInput"]) {
    await id(field).evaluate(node => node.focus());
    await page.keyboard.type("Z");
  }
  assert.equal(await id("containerInput").inputValue(), "D31001");
  assert.equal(await id("notesInput").inputValue(), "CHECK HINGES");
  await page.evaluate(() => window.failWrite());
  await idle();
  assert.match(await id("status").textContent(), /could not save/i);
  assert.ok(await id("containerInput").isEditable());
  assert.ok(await id("notesInput").isEditable());
  assert.ok(await id("scanContainerOcrBtn").isEnabled());
  assert.ok(await id("containerKeyboard").locator("button:enabled").count() > 0);
  assert.equal(await id("containerInput").inputValue(), "D31001");
  assert.deepEqual(await codes(), ["D31000"]);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D31000"]);
  assert.equal(await id("containerInput").inputValue(), "D31001");
  assert.equal(await id("notesInput").inputValue(), "CHECK HINGES");
  await click("addBtn");
  assert.equal(await page.evaluate(() => entries.at(-1).notes), "CHECK HINGES");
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

test("full JSON and device restores stop before carrying a draft into another audit", async t => {
  const { page, add, id, click, expand, cloud, download, codes } = await setup(t);
  await add("D31010");
  await expand("auditBackupDetails");
  const file = await download("downloadFullAuditBackupBtn");
  await expand("deviceRecoveryDetails");
  await click("saveRecoveryCopyBtn");
  await add("D31011");
  await id("notesInput").fill("Keep this note");
  cloud.lastConfirmation = "";
  await click("restoreLastChangeBtn");
  assert.match(await id("localRecoveryStatus").innerText(), /unfinished entry/i);
  assert.equal(cloud.lastConfirmation, "");
  await id("containerInput").fill("D31012");
  await click("toggleImportPanelBtn");
  await id("backupFileInput").setInputFiles({ name: "older.json", mimeType: "application/json", buffer: file });
  await page.waitForFunction(() => pendingImport?.canApply);
  await click("applyImportBtn");
  assert.match(await id("selectedFileInfo").textContent(), /unfinished entry/i);
  assert.equal(cloud.lastConfirmation, "");
  assert.deepEqual(await codes(), ["D31010", "D31011"]);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.equal(await id("containerInput").inputValue(), "D31012");
  assert.equal(await id("notesInput").inputValue(), "KEEP THIS NOTE");
  assert.deepEqual(await codes(), ["D31010", "D31011"]);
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

test("Big Entry replaces an in-memory scan only after approval and a usable photo, preserving older drafts", async t => {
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
  assert.equal(await page.evaluate(() => ocrCropState.stored), false);
  await assertNoScanDraft(page);
  const original = await page.evaluate(() => ocrCropState.id);
  async function checkReview() {
    assert.equal(await page.evaluate(() => ocrCropState?.id), original);
    assert.equal(await id("ocrReviewInput").inputValue(), "D12345");
    assert.ok(await id("ocrUseVerifiedBtn").isEnabled());
    assert.deepEqual(await codes(), []);
  }
  cloud.cancel = true;
  await choose();
  assert.match(cloud.lastConfirmation, /replace the open scan/i);
  await checkReview();
  cloud.cancel = false;
  cloud.lastConfirmation = "";
  await choose(Buffer.from("not an image"));
  assert.equal(cloud.lastConfirmation, "", "Only a usable photo may trigger the replacement prompt");
  await checkReview();
  assert.match(await id("status").textContent(), /previous scan was kept/i);
  await click("entryModeBtn");
  await id("cloudPreset").selectOption("tampa_vacant");
  assert.equal(await id("cloudPreset").inputValue(), "tampa");
  assert.match(await id("workNotice").textContent(), /before switching audits/i);
  await checkReview();
  await click("entryModeBtn");
  cloud.lastConfirmation = "";
  await choose();
  assert.match(cloud.lastConfirmation, /replace the open scan/i);
  assert.notEqual(await page.evaluate(() => ocrCropState?.id), original);
  assert.ok(await id("ocrReviewInput").isHidden());
  await assertNoScanDraft(page);
  await click("ocrCancelCropBtn");
  await id("ocrCropPanel").waitFor({ state: "hidden" });
  await assertNoScanDraft(page);

  const legacy = await seedLegacyCameraDraft(page, "D54321");
  await id("ocrResumeDraftBtn").waitFor();
  await click("ocrResumeDraftBtn");
  await page.waitForFunction(() => ocrCropState?.stored && !ocrPhotoRequest);
  assert.equal(await id("ocrReviewInput").inputValue(), "D54321");
  await id("ocrReviewInput").fill("D54322");
  assert.deepEqual(await page.evaluate(() => readOcrDraft(activeCloudPresetKey)), legacy);
  await page.evaluate(() => {
    window.scanWrites = 0;
    changeOcrDraft = async () => { window.scanWrites++; throw new Error("No storage space"); };
  });
  await choose();
  assert.notEqual(await page.evaluate(() => ocrCropState?.id), legacy.id);
  assert.ok(await id("ocrReviewInput").isHidden());
  assert.equal(await page.evaluate(() => ocrCropState.stored), false);
  await click("ocrCancelCropBtn");
  await id("ocrResumeDraftBtn").waitFor();
  assert.equal(await page.evaluate(() => window.scanWrites), 0);
  assert.deepEqual(await page.evaluate(() => readOcrDraft(activeCloudPresetKey)), legacy);
  await click("ocrResumeDraftBtn");
  await page.waitForFunction(() => ocrCropState?.stored && !ocrPhotoRequest);
  assert.equal(await id("ocrReviewInput").inputValue(), "D54321");
  assert.deepEqual(await codes(), []);
  assert.deepEqual(cloud.calls, []);
});

test("long typed, pasted and keypad numbers never save a six-character prefix, including after reopening", async t => {
  const { page, id, expand, click, idle, codes } = await setup(t, { isMobile: true, hasTouch: true });
  await expand("containerEntryDetails");
  const field = id("containerInput");
  await field.pressSequentially("d123456");
  assert.equal(await field.inputValue(), "D123456");
  assert.ok(await id("numberError").isVisible());
  await field.press("Enter");
  await idle();
  assert.deepEqual(await codes(), []);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await expand("containerEntryDetails");
  assert.equal(await field.inputValue(), "D123456");
  assert.ok(await id("numberError").isVisible());
  await click("addBtn");
  assert.deepEqual(await codes(), []);
  await field.fill("");
  await page.keyboard.insertText("d23456 7");
  assert.equal(await field.inputValue(), "D234567");
  await click("addBtn");
  assert.deepEqual(await codes(), []);
  await click("entryModeBtn");
  await click("toggleContainerKeyboardBtn");
  const key = label => id("containerKeyboard").getByRole("button", { name: label, exact: true }).tap();
  await key("Clear");
  for (const digit of "D345678") await key(digit);
  assert.equal(await field.inputValue(), "D345678");
  await key("Enter");
  await idle();
  assert.deepEqual(await codes(), []);
  await field.evaluate(el => el.setSelectionRange(6, 7));
  await key("Backspace");
  assert.equal(await field.inputValue(), "D34567");
  assert.ok(await id("numberError").isHidden());
  await key("Enter");
  await idle();
  assert.deepEqual(await codes(), ["D34567"]);
});

test("editing keeps the note caret in place and blocks saving clipped container numbers", async t => {
  const { page, id, expand, add, click, codes } = await setup(t);
  await expand("containerEntryDetails");
  async function insertWord(field, offset, word) {
    await field.focus();
    await field.evaluate((el, pos) => el.setSelectionRange(pos, pos), offset);
    await field.pressSequentially(word);
  }
  await id("notesInput").fill("LEFT SEAL");
  await insertWord(id("notesInput"), 4, " door");
  assert.equal(await id("notesInput").inputValue(), "LEFT DOOR SEAL");
  await add("D12345");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Edit D12345", exact: true }).click();
  await id("editCode").fill("d234567");
  await click("saveEditBtn");
  assert.deepEqual(await codes(), ["D12345"]);
  assert.equal(await id("editCode").inputValue(), "D234567");
  assert.match(await id("editFeedback").textContent(), /exactly 6/i);
  await id("editCode").fill("d23456");
  await insertWord(id("editNotes"), 9, " bottom");
  await click("saveEditBtn");
  assert.deepEqual(await page.evaluate(() => entries.map(row => [row.code, row.notes])), [["D23456", "LEFT DOOR BOTTOM SEAL"]]);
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
  await page.waitForFunction(() => ocrCropState?.stored === false && !ocrPhotoRequest);
  await assertNoScanDraft(page);
  await seedLegacyCameraDraft(page);
  await page.reload();
  // The scan database may finish opening before the main audit and its saved view.
  await page.waitForFunction(() => auditStorageReady && !document.getElementById("inventoryApp").inert);
  assert.equal(await id("entryModeBtn").getAttribute("aria-pressed"), "true");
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
  await id("ocrReviewInput").fill("d123456");
  assert.equal(await id("ocrReviewInput").inputValue(), "D123456");
  assert.ok(await id("ocrUseVerifiedBtn").isDisabled());
  assert.match(await id("ocrReviewHint").textContent(), /too many characters/i);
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

async function checkOptionalBackup(page, buffer) {
  const downloaded = JSON.parse(buffer);
  const current = await page.evaluate(() => makePortableAuditBackup());
  assert.equal(downloaded.editLocked, true);
  assert.ok(Number.isFinite(Date.parse(downloaded.exportedAt)));
  // Only the time of the download may differ from the reopened device audit.
  assert.deepEqual({ ...downloaded, exportedAt: current.exportedAt }, current);
  const restored = await page.evaluate(text => readImportFile(
    new File([text], "locked.json", { type: "application/json" })
  ), buffer.toString("utf8"));
  for (const key of ["entries", "deletedEntries", "occupiedMaster", "auditPreset", "editLocked", "finalExportSignature"]) {
    assert.deepEqual(restored[key], downloaded[key], key);
  }
}

test("an installed worker that already controls the page does not offer a false update", async t => {
  const { page, id } = await setup(t, {}, () => {
    const worker = Object.assign(new EventTarget(), { state: "installed", postMessage() {} });
    const registration = Object.assign(new EventTarget(), { installing: worker, waiting: null });
    const serviceWorker = Object.assign(new EventTarget(), { controller: worker, register: async () => registration });
    Object.defineProperty(navigator, "serviceWorker", { value: serviceWorker, configurable: true });
  });
  await page.evaluate(() => registerAppServiceWorker());
  assert.ok(await id("updateBanner").isHidden());
});

test("an update already installing can be applied safely after another tab activates it", async t => {
  const { page, id, add, cloud, codes } = await setup(t, {}, () => {
    const worker = Object.assign(new EventTarget(), { state: "installing", postMessage() {} });
    const registration = Object.assign(new EventTarget(), { installing: worker, waiting: null });
    const serviceWorker = Object.assign(new EventTarget(), {
      controller: { postMessage() {} }, register: async () => registration
    });
    Object.defineProperty(navigator, "serviceWorker", { value: serviceWorker, configurable: true });
    window.finishInstall = () => {
      registration.installing = null;
      registration.waiting = worker;
      worker.state = "installed";
      worker.dispatchEvent(new Event("statechange"));
    };
    window.activateInOtherTab = () => {
      registration.waiting = null;
      worker.state = "activating";
      serviceWorker.controller = worker;
      serviceWorker.dispatchEvent(new Event("controllerchange"));
      window.finishActivation = () => {
        worker.state = "activated";
        worker.dispatchEvent(new Event("statechange"));
      };
    };
  });
  await add("D12345");
  await id("containerInput").fill("D1234");
  await page.evaluate(() => registerAppServiceWorker());
  assert.ok(await id("updateBanner").isHidden());
  await page.evaluate(() => window.finishInstall());
  assert.ok(await id("updateBanner").isVisible());
  assert.equal(await id("applyUpdateBtn").textContent(), "Apply Update");
  await page.evaluate(() => { finishClearInProgress = true; });
  await id("applyUpdateBtn").click();
  assert.match(cloud.lastConfirmation, /wait.*clearing/i);
  assert.ok(await id("applyUpdateBtn").isEnabled());
  await page.evaluate(() => { finishClearInProgress = false; });
  await page.clock.install();
  await id("applyUpdateBtn").click();
  await page.evaluate(() => window.finishInstall());
  assert.ok(await id("applyUpdateBtn").isDisabled());
  await page.clock.fastForward(8500);
  assert.equal(await id("applyUpdateBtn").textContent(), "Retry Update");
  assert.ok(await id("applyUpdateBtn").isEnabled());
  assert.equal(await id("containerInput").inputValue(), "D1234");
  await page.evaluate(() => {
    window.activateInOtherTab();
  });
  assert.equal(await id("applyUpdateBtn").textContent(), "Retry Update");
  await page.evaluate(() => window.finishActivation());
  assert.equal(await id("applyUpdateBtn").textContent(), "Reload Updated App");
  assert.equal(await id("containerInput").inputValue(), "D1234");
  cloud.cancel = true;
  await id("applyUpdateBtn").click();
  assert.ok(await id("applyUpdateBtn").isEnabled());
  cloud.cancel = false;
  await Promise.all([page.waitForEvent("load"), id("applyUpdateBtn").click()]);
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.equal(await id("containerInput").inputValue(), "D1234");
  assert.deepEqual(cloud.calls, []);
});

test("an uploaded list or a cleared audit cannot overwrite cloud scans in Big Entry Mode", async t => {
  const { page, id, click, add, cloud, download } = await setup(t);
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
  assert.ok(await id("finalExportBtn").isDisabled());
  assert.match(await id("auditFinalExportHelp").textContent(), /Get Scans from Phone/i);
  assert.ok(await id("reportExportBtn").evaluate(button => button.hidden));
  assert.deepEqual(cloud.calls, []);
});

test("six desktop sections keep the final report in Inventory Review and the two clear actions separate", async t => {
  const { page, id, click, expand, add, download } = await setup(t, { viewport: { width: 1024, height: 768 } });
  const panels = page.locator("main > section.card:not(.setup-card):not([hidden]) > details");
  assert.ok(await id("deviceResetDetails").isHidden());
  assert.deepEqual(await panels.evaluateAll(nodes => nodes.map(node => node.id)), [
    "auditDocumentDetails", "containerEntryDetails", "inventoryAuditDetails",
    "completionPanel", "finishClearDetails", "clearDocumentDetails"
  ]);
  const headers = await panels.evaluateAll(nodes => nodes.map(node =>
    node.querySelector(":scope > summary").textContent.trim().replace(/\s+/g, " ")));
  assert.deepEqual(headers, ["Audit Setup", "Container Entry", "Inventory Review",
    "Export & Lock", "Clear Completed Audit (If Needed)", "Clear Uploaded Document"]);
  assert.ok(await id("clearDocumentDetails").isVisible());
  assert.ok(await id("clearDocumentBtn").isDisabled());
  const reportHeader = page.locator("#inventoryAuditDetails #deletedEntriesDetails + #reportDetails > summary");
  assert.equal(await reportHeader.textContent(), "Final Inventory Report");
  assert.ok(await id("finishClearLocked").isVisible());
  assert.ok(await id("finishClearLocked").isDisabled());
  await id("occupiedFileInput").setInputFiles({
    name: "sample.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await id("sendListBtn").waitFor();
  assert.ok(await id("changeListBtn").isHidden());
  assert.ok(await id("clearOccupiedListBtn").isHidden());
  await expand("listOptions");
  assert.ok(await id("changeListBtn").isVisible());
  assert.ok(await id("clearOccupiedListBtn").isVisible());
  await add("D12345");
  await click("entryReviewBtn");
  await expand("summaryDetails");
  await expand("deletedEntriesDetails");
  assert.ok(await id("sizeSummary").isVisible());
  await id("deletedList").getByText("No deleted entries yet.", { exact: true }).waitFor();
  assert.ok(await id("deletedList").isVisible());
  assert.ok(await id("finalReport").isHidden());
  await click("reviewReportBtn");
  await id("finalReport").filter({ hasText: "Active Entries: 1" }).waitFor();
  assert.ok(await reportHeader.evaluate(el => el === document.activeElement));
  await id("inventoryAuditDetails").locator(":scope > summary").click();
  // WebKit retains the nested report's layout box inside the closed outer details.
  assert.equal(await id("inventoryAuditDetails").evaluate(el => el.open), false);
  assert.equal(await id("finalReport").evaluate(el => el.checkVisibility()), false);
  await add("D12346");
  await expand("inventoryAuditDetails");
  await id("finalReport").filter({ hasText: "Active Entries: 2" }).waitFor();
  assert.ok(await id("finalExportBtn").isHidden());
  assert.equal(await id("reportExportBtn").getAttribute("aria-controls"), "completionPanel");
  assert.equal(await id("reportExportBtn").textContent(), "Continue to Export & Lock");
  assert.ok(await id("reportExportBtn").evaluate(button =>
    button.getBoundingClientRect().top >= document.getElementById("finalReport").getBoundingClientRect().bottom));
  await click("reportExportBtn");
  assert.ok(await id("finalExportBtn").isVisible());
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  assert.ok(await id("finishDownloadBtn").isVisible());
  assert.ok(await id("finishConfirm").isVisible());
  assert.ok(await id("finishClearBtn").isDisabled());
  assert.equal(await id("reportExportBtn").textContent(), "Open Export & Lock");
  await id("completionPanel").locator(":scope > summary").click();
  assert.ok(await id("unlockBtn").isHidden());
  assert.ok(await id("finishClearDetails").isVisible());
  assert.ok(await id("clearDocumentBtn").isDisabled());
  await click("entryUnlockBtn");
  assert.equal(await page.evaluate(() => document.activeElement.id), "unlockBtn");
  await click("unlockBtn");
  assert.ok(await id("addBtn").isEnabled());
  assert.ok(await id("clearDocumentBtn").isEnabled());
});

test("Big Entry keeps initials, notes and camera accessible without rebuilding the hidden review list", async t => {
  const { page, id, click, expand, add, cloud, codes } = await setup(t, {
    viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true
  });
  await add("D10001");
  await expand("activeEntriesDetails");
  await id("list").locator(".row").waitFor();
  await page.evaluate(() => { window.beforeScanRow = list.firstElementChild; });
  await click("entryModeBtn");
  await id("employeeInitials").fill("QA");
  await page.getByRole("textbox", { name: "Notes", exact: true }).fill("Latch");
  const checkScanPosition = async () => {
    const notes = await id("entryNotes").boundingBox();
    const recent = await id("recentEntriesDetails").boundingBox();
    assert.equal(await id("recentEntriesDetails").evaluate(el => el.previousElementSibling.id), "entryNotes");
    assert.ok(notes && recent && notes.y + notes.height <= recent.y);
    const attachment = await id("chooseUnitPhotoBtn").boundingBox();
    for (const key of ["scanContainerOcrBtn", "chooseContainerOcrPhotoBtn"]) {
      const button = id(key);
      assert.ok(await button.isEnabled());
      const box = await button.boundingBox();
      assert.ok(box && box.y >= attachment.y + attachment.height && box.y + box.height <= notes.y);
    }
  };
  await checkScanPosition();
  await page.context().setOffline(true);
  await add("D10002");
  assert.match(await id("pendingScanStatus").textContent(), /Offline.*2 scans on device/);
  assert.ok(await page.evaluate(() => list.firstElementChild === window.beforeScanRow));
  await click("entryModeBtn");
  await checkScanPosition();
  assert.deepEqual(await codes(), ["D10001", "D10002"]);
  assert.deepEqual(await page.evaluate(() => [entries.at(-1).notes, entries.at(-1).initials]), ["LATCH", "QA"]);
  await id("list").getByText("D10002", { exact: true }).waitFor();
  assert.deepEqual(cloud.calls, []);
});

for (const big of [false, true]) {
  test(`Last 10 Entries edits and takes a picture for the selected row in ${big ? "Big Entry" : "regular"} mode`, async t => {
    const { page, id, click, expand, add, cloud, download } = await setup(t, big
      ? { isMobile: true, hasTouch: true }
      : { viewport: { width: 1024, height: 820 } });
    if (big) await click("entryModeBtn");
    for (const code of ["D37101", "D37102", "D37103"]) await add(code);
    await id("containerInput").fill("D37104");
    await id("notesInput").fill("Next draft");
    await expand("recentEntriesDetails");
    const recent = id("recentEntriesList");
    const row = code => recent.locator(".recent-item").filter({ has: page.locator(".recent-code", { hasText: code }) });
    const action = (code, label) => row(code).locator("button").filter({ hasText: label });
    const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
    assert.equal(await recent.locator(".recent-item").count(), 3);
    await action("D37102", /^Edit$/i).click();
    assert.ok(await id("editPanel").isVisible());
    assert.equal(await id("editCode").inputValue(), "D37102");
    assert.equal(await id("entryModeBtn").getAttribute("aria-pressed"), String(big));
    assert.ok(await fits());
    await id("editCode").fill("D37122");
    await id("editNotes").fill("Inspect seal");
    await click("saveEditBtn");
    assert.ok(await id("editPanel").isHidden());
    const [chooser] = await Promise.all([
      page.waitForEvent("filechooser"), action("D37122", /^Take Picture$/i).click()
    ]);
    assert.equal(await chooser.element().getAttribute("id"), "unitPhotoInput");
    const image = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
    await chooser.setFiles({ name: "unit.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
    await page.waitForFunction(() => !pendingPhotoTarget && !attachingPhoto && !auditWritePending);
    const photo = await page.evaluate(() => entries[1].photoDataUrl);
    assert.match(photo, /^data:image\/jpeg;base64,/);
    assert.ok(await fits());
    cloud.cancel = true;
    await action("D37122", /^Replace Picture$/i).click();
    assert.match(cloud.lastConfirmation, /D37122/);
    cloud.cancel = false;
    await action("D37103", /^Edit$/i).click();
    await id("editNotes").fill("Discard");
    await click("cancelEditBtn");
    assert.ok(await row("D37103").isVisible());
    assert.equal(await id("entryModeBtn").getAttribute("aria-pressed"), String(big));
    await page.reload();
    await page.waitForFunction(() => auditStorageReady);
    assert.deepEqual(await page.evaluate(() => entries.map(e => [e.code, e.notes, e.photoDataUrl || ""])), [
      ["D37101", "", ""], ["D37122", "INSPECT SEAL", photo], ["D37103", "", ""]
    ]);
    assert.equal(await id("containerInput").inputValue(), "D37104");
    assert.equal(await id("notesInput").inputValue(), "NEXT DRAFT");
    assert.deepEqual(cloud.calls, []);
    if (!big) {
      await download("finalExportBtn");
      await page.waitForFunction(() => editLocked && !exportInProgress);
      await expand("containerEntryDetails");
      await expand("recentEntriesDetails");
      assert.ok(await action("D37122", /^Edit$/i).isDisabled());
      assert.ok(await action("D37122", /^Replace Picture$/i).isDisabled());
      assert.ok(await action("D37103", /^Take Picture$/i).isDisabled());
    }
  });
}

test("Container Entry comes immediately before Inventory Review and both can stay open", async t => {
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
  assert.ok(await id("finalReport").isHidden());
  assert.ok(await id("finalExportBtn").isHidden());
  assert.ok(await lockedClear.isVisible());
  assert.ok(await lockedClear.isDisabled());
  assert.match(await id("finishClearHint").innerText(), /no saved entries to clear/i);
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
  assert.ok(await id("finishClearDetails").isVisible());
  assert.ok(await id("finishClearBtn").isVisible());
  await click("guideNextBtn");
  assert.equal(await page.evaluate(() => document.activeElement.id), "completionTitle");
  assert.ok(await id("finishClearBtn").isDisabled());
  assert.ok(await id("finishConfirm").isEnabled());
  await id("reportDetails").locator(":scope > summary").click();
  assert.ok(await id("finalReport").isHidden());
  assert.ok(await id("finishConfirm").isVisible());
  await id("finishConfirm").fill("FINISH");
  assert.ok(await id("finishClearBtn").isDisabled());
  await id("finishConfirm").fill("FINISHED");
  assert.ok(await id("finishClearBtn").isEnabled());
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

test("resetting the phone after handoff leaves the computer, cloud list, scans and history intact", async t => {
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  const pc = await setup(t, { viewport: { width: 1200, height: 850 } });
  const phone = await setup(t, { ...require("playwright").devices["iPhone 15"] });
  const requests = [];
  pc.cloud.handler = phone.cloud.handler = req => {
    requests.push(req.url);
    return db.handle(req);
  };
  await pc.id("occupiedFileInput").setInputFiles({
    name: "Occupied.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await pc.page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await pc.click("sendListBtn");
  await phone.click("loadListBtn");
  await phone.add("D12345");
  await phone.click("saveCloudBtn");
  await pc.click("loadCloudCombinedBtn");
  assert.deepEqual(await pc.codes(), ["D12345"]);
  const cloudCopy = structuredClone(db.secure);
  assert.ok(cloudCopy.size >= 2);
  const pcSnapshot = () => pc.page.evaluate(() => inventoryStorage.originalAudit(activeCloudPresetKey));
  const saved = await pcSnapshot();
  const count = requests.length;
  await phone.expand("deviceResetDetails");
  assert.ok(await phone.id("deviceResetWarning").isHidden());
  await phone.id("deviceResetConfirm").fill("CLEAR");
  await phone.click("deviceResetBtn");
  assert.deepEqual(await phone.codes(), []);
  assert.equal(await phone.id("listTotalMetric").textContent(), "—");
  assert.equal(requests.length, count);
  assert.deepEqual(db.secure, cloudCopy);
  await pc.page.reload();
  await pc.page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await pcSnapshot(), saved);
});

test("a new audit after a phone reset uses today's date and carries the computer's custom name back with scans", {
  skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
}, async t => {
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  const pc = await setup(t, { viewport: { width: 1200, height: 850 } });
  const phone = await setup(t, { ...require("playwright").devices["iPhone 15"] });
  pc.cloud.handler = phone.cloud.handler = db.handle;
  const reopen = async date => {
    await phone.page.clock.setFixedTime(date);
    await phone.page.reload();
    await phone.page.waitForFunction(() => auditStorageReady);
    await phone.expand("auditDocumentDetails");
  };
  await reopen(new Date(Date.now() - 7 * 86400000));
  const previousName = await phone.id("sessionName").inputValue();
  await phone.id("employeeInitials").fill("PH");
  await phone.add("D10101");
  await phone.expand("deviceResetDetails");
  await phone.id("deviceResetConfirm").fill("CLEAR");
  await phone.click("deviceResetBtn");
  await reopen(new Date());
  const today = await phone.page.evaluate(() => defaultSessionName().toUpperCase());
  assert.notEqual(today, previousName);
  assert.equal(await phone.id("sessionName").inputValue(), today);
  assert.equal(await phone.id("employeeInitials").inputValue(), "PH");
  await pc.id("sessionName").fill("WEST LOT");
  await pc.id("occupiedFileInput").setInputFiles({
    name: "Occupied.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await pc.page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await pc.click("sendListBtn");
  phone.cloud.cancel = true;
  await phone.click("loadListBtn");
  assert.equal(await phone.id("sessionName").inputValue(), today);
  phone.cloud.cancel = false;
  await phone.click("loadListBtn");
  assert.equal(await phone.id("sessionName").inputValue(), "WEST LOT");
  await phone.add("D12345");
  await phone.click("saveCloudBtn");
  await pc.click("loadCloudCombinedBtn");
  assert.deepEqual(await pc.codes(), ["D12345"]);
  assert.equal(await pc.id("sessionName").inputValue(), "WEST LOT");
  await phone.id("sessionName").fill("MANUAL NAME");
  await phone.click("loadListBtn");
  assert.equal(await phone.id("sessionName").inputValue(), "MANUAL NAME");
  assert.deepEqual(await phone.codes(), ["D12345"]);
});

test("a lost cloud reply after a committed write leaves the list and scans unconfirmed without resending", {
  skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
}, async t => {
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  const device = await setup(t, { viewport: { width: 1200, height: 850 } });
  const { cloud, page, click, id, add, codes } = device;
  let saved = 0;
  cloud.handler = async request => {
    const write = request.method === "POST" && (await request.clone().json()).action === "save";
    const result = await db.handle(request);
    if (!write || !result.ok) return result;
    saved++;
    return new Response("Lost reply", { status: 504, headers: result.headers });
  };
  await id("occupiedFileInput").setInputFiles({
    name: "Occupied.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Size\nD12345,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await click("sendListBtn");
  assert.match(await id("listTransferStatus").textContent(), /could not be confirmed.*may already be in the cloud/i);
  assert.equal(saved, 1);
  assert.deepEqual(db.secure.get("TAMPA_MONTHLY_AUDIT").payload.occupiedMaster.codes, ["D12345"]);
  await add("D12345");
  await click("entryModeBtn");
  await click("saveCloudEntryModeBtn");
  assert.match(await id("entryModeCloudStatus").textContent(), /could not be confirmed.*may already be in the cloud/i);
  assert.equal(saved, 2);
  assert.equal(db.secure.get("TAMPA_MONTHLY_AUDIT_FULL_AUDIT").payload.entries[0].code, "D12345");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.equal(await page.evaluate(() => hasUnsavedCloudChanges()), true);
});

test("an uncertain save remains pending while definite rejections keep their error and a verified save succeeds", async t => {
  const { page, id, click, add, codes, cloud } = await setup(t, { ...require("playwright").devices["iPhone 15"] });
  await add("D12346");
  await page.evaluate(() => {
    window.attempts = 0;
    window.realFetch = window.fetch;
    window.fetch = async () => {
      window.attempts++;
      if (window.scenario === "offline") throw new TypeError("Disconnected");
      if (window.scenario === "timeout") throw new DOMException("Timeout", "AbortError");
      if (window.scenario === "truncated") return new Response("{");
      return new Response(JSON.stringify({ error: "PIN rejected" }), { status: window.scenario });
    };
  });
  const status = id("cloudSyncStatus");
  let writes = 0;
  for (const result of ["offline", "timeout", "truncated", 408, 502, 503, 401]) {
    await page.evaluate(value => { window.scenario = value; }, result);
    await click("saveCloudBtn");
    assert.equal(await page.evaluate(() => window.attempts), ++writes);
    assert.match(await status.textContent(), result === 401 ? /PIN rejected/i : /could not be confirmed.*may already be in the cloud/i);
    assert.equal(await page.evaluate(() => hasUnsavedCloudChanges()), true);
    assert.deepEqual(await codes(), ["D12346"]);
  }
  await page.evaluate(() => { window.fetch = window.realFetch; });
  await click("saveCloudBtn");
  assert.match(await status.textContent(), /cloud save complete/i);
  assert.equal(await page.evaluate(() => hasUnsavedCloudChanges()), false);
  assert.deepEqual(cloud.calls, ["save"]);
});

test("a newer phone save from an older list warns before replacing a same-name, same-count list", {
  skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
}, async t => {
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  const pc = await setup(t, { viewport: { width: 1200, height: 850 } });
  const phone = await setup(t, { ...require("playwright").devices["iPhone 15"] });
  pc.cloud.handler = phone.cloud.handler = db.handle;
  const send = async (name, rows) => {
    await pc.id("sessionName").fill(name);
    await pc.id("occupiedFileInput").setInputFiles({
      name: "Monthly.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\n" + rows)
    });
    await pc.page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
    db.now += 1000;
    await pc.click("sendListBtn");
  };
  await send("JULY", "D10001,12\nD10002,16\n");
  await phone.click("loadListBtn");
  await phone.add("D10001");
  await send("AUGUST", "D20001,12\nD10002,8\n");
  db.now += 1000;
  await phone.click("saveCloudBtn");
  pc.cloud.cancel = true;
  await pc.click("loadCloudCombinedBtn");
  assert.match(pc.cloud.lastConfirmation, /SiteLink lists differ.*D20001.*D10001.*Different listed sizes.*D10002.*AUGUST.*JULY/s);
  assert.deepEqual(await pc.page.evaluate(() => occupiedMaster.codes), ["D10002", "D20001"]);
  assert.deepEqual(await pc.codes(), []);
  assert.equal(await pc.id("sessionName").inputValue(), "AUGUST");
  pc.cloud.cancel = false;
  await pc.click("loadCloudCombinedBtn");
  assert.deepEqual(await pc.codes(), ["D10001"]);
  assert.equal(await pc.id("sessionName").inputValue(), "JULY");
  const original = await pc.page.evaluate(async () => {
    const copy = inventoryStorage.getRecoveryCopies(activeCloudPresetKey)[0];
    return (await inventoryStorage.readRecoveryCopy(activeCloudPresetKey, copy.id)).occupiedMaster;
  });
  assert.deepEqual(original.codes, ["D10002", "D20001"]);
  assert.deepEqual(db.secure.get("TAMPA_MONTHLY_AUDIT").payload.occupiedMaster.codes, ["D10002", "D20001"]);
  assert.deepEqual(await pc.page.evaluate(() => cloudListDifferences({
    ...occupiedMaster, codes: [...occupiedMaster.codes].reverse(), items: [...occupiedMaster.items].reverse()
  })), []);
});

test("a phone cleared on v126 refreshes its old date only when accepting a fresh list", {
  skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
}, async t => {
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  const pc = await setup(t, { viewport: { width: 1200, height: 850 } });
  const phone = await setup(t, { ...require("playwright").devices["iPhone 15"] });
  pc.cloud.handler = phone.cloud.handler = db.handle;
  const oldName = "TAMPA INVENTORY 1/2/2020";
  await phone.id("sessionName").fill(oldName);
  await phone.id("employeeInitials").fill("QA");
  await pc.id("occupiedFileInput").setInputFiles({
    name: "Occupied.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await pc.page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await pc.click("sendListBtn");
  phone.cloud.cancel = true;
  await phone.click("loadListBtn");
  assert.equal(await phone.id("sessionName").inputValue(), oldName);
  phone.cloud.cancel = false;
  await phone.click("loadListBtn");
  const today = await phone.page.evaluate(() => defaultSessionName().toUpperCase());
  assert.equal(await phone.id("sessionName").inputValue(), today);
  await phone.id("sessionName").fill(oldName);
  await phone.add("D12345");
  await phone.click("loadListBtn");
  assert.equal(await phone.id("sessionName").inputValue(), oldName);
  assert.deepEqual(await phone.codes(), ["D12345"]);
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
  await pc.id("loadCloudHistoryBtn").scrollIntoViewIfNeeded();
  await pc.click("loadCloudHistoryBtn");
  assert.deepEqual(await pc.codes(), ["D12345"]);
  assert.equal(db.secure.get(full).payload.entries.length, 2);
  assert.equal(db.secure.get(full).payload.editLocked, true);
  assert.deepEqual(await phone.codes(), ["D12345", "D12346"]);
  assert.equal(await pc.id("cloudSaveBadge").textContent(), "Saved on device · Cloud save needed");
});

for (const listOnly of [false, true]) {
  test("failed cloud replacements preserve all five recovery copies and local work (" + (listOnly ? "list" : "audit") + ")", async t => {
    const { page, id, add, click, codes, expand } = await setup(t);
    const upload = async code => {
      await id("occupiedFileInput").setInputFiles({
        name: code + ".csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\n" + code + ",12\n")
      });
      await page.waitForFunction(code => occupiedMaster.codes[0] === code && !auditWritePending, code);
    };
    await upload("D88888");
    if (!listOnly) await add("D88888");
    await click(listOnly ? "sendListBtn" : "saveCloudBtn");
    await upload("D88889");
    await add("D88889");
    if (listOnly) await click("switchDeviceBtn");
    const load = listOnly ? "loadListBtn" : "loadCloudCombinedBtn";
    const snapshot = () => page.evaluate(() => ({ entries, deletedEntries, occupiedMaster }));
    const copies = () => page.evaluate(() => inventoryStorage.getRecoveryCopies(activeCloudPresetKey));
    const before = await snapshot();
    for (let n = 1; n <= 5; n++) assert.ok(await page.evaluate(n => saveRecoverySnapshot("USER COPY " + n), n));
    const history = await copies();
    assert.equal(history.length, 5);

    // Fail the replacement write after any pending recovery insert and eviction.
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put;
      const key = occupiedMasterStorageKey();
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name === "audits" && JSON.parse(args[0].values[key]).codes[0] === "D88888") {
          IDBObjectStore.prototype.put = put;
          window.failedCloudWrite = true;
          throw new DOMException("Simulated full storage", "QuotaExceededError");
        }
        return put.apply(this, args);
      };
    });
    await click(load);
    assert.ok(await page.evaluate(() => window.failedCloudWrite));
    assert.deepEqual(await snapshot(), before);
    await page.reload();
    await page.waitForFunction(() => auditStorageReady);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(await copies(), history);
    assert.ok(await page.evaluate(id => inventoryStorage.readRecoveryCopy(activeCloudPresetKey, id), history.at(-1).id));

    await expand("auditDocumentDetails");
    await click(load);
    assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["D88888"]);
    assert.deepEqual(await codes(), listOnly ? ["D88889"] : ["D88888"]);
    const updated = await copies();
    assert.equal(updated[0].recoveryReason, listOnly ? "BEFORE CLOUD INVENTORY LIST LOAD" : "BEFORE CLOUD AUDIT LOAD");
    assert.deepEqual(updated.slice(1), history.slice(0, 4));
  });
}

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
    if (count > 1) await computer.expand("listOptions");
    const [picker] = await Promise.all([
      computer.page.waitForEvent("filechooser"),
      computer.click(count > 1 ? "changeListBtn" : "chooseOccupiedFileBtn")
    ]);
    assert.equal(await picker.element().getAttribute("id"), "occupiedFileInput");
    await picker.setFiles({
      name: "SiteLink.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\n" + csv)
    });
    await computer.page.waitForFunction(n => occupiedMaster.codes.length === n && !auditWritePending, count);
    assert.equal(await computer.id("listTotalMetric").textContent(), String(count));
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
  assert.equal(await phone.id("listTotalMetric").textContent(), "—");
  await phone.click("loadListBtn");
  assert.equal(await phone.id("listTotalMetric").textContent(), "1");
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
  phone.cloud.cancel = true;
  await phone.click("loadNewListBtn");
  assert.ok(await phone.id("loadListBtn").isVisible());
  assert.equal(await phone.page.evaluate(() => occupiedMaster.codes.length), 1);
  assert.deepEqual(await phone.codes(), ["D12345"]);
  await phone.click("remindListBtn");
  assert.ok(await phone.id("listUpdate").isHidden());
  await phone.expand("auditDocumentDetails");
  phone.cloud.cancel = true;
  await phone.click("loadListBtn");
  assert.equal(await phone.page.evaluate(() => occupiedMaster.codes.length), 1);
  assert.equal(await phone.id("listTotalMetric").textContent(), "1");
  phone.cloud.cancel = false;
  await phone.click("loadListBtn");
  assert.equal(await phone.id("listTotalMetric").textContent(), "2");
  assert.equal(await phone.id("count").textContent(), "1");
  assert.deepEqual(await phone.page.evaluate(() => occupiedMaster.codes), ["D12345", "D12346"]);
  assert.deepEqual(await phone.page.evaluate(() => entries), progress.payload.entries);
  assert.equal(await phone.id("cloudSaveBadge").innerText(), "SAVED ON DEVICE · CLOUD SAVE NEEDED");

  // Clearing either local section must not make a previously received list look new.
  await phone.click("finishHereBtn");
  await phone.download("finalExportBtn");
  await phone.page.waitForFunction(() => editLocked && !auditWritePending);
  await phone.id("finishConfirm").fill("FINISHED");
  await phone.click("finishClearBtn");
  await phone.expand("auditDocumentDetails");
  await phone.click("switchDeviceBtn");
  await phone.page.evaluate(() => checkForNewList());
  assert.ok(await phone.id("listUpdate").isHidden(), "same list after clearing entries");
  assert.deepEqual(await phone.codes(), []);
  assert.equal(await phone.id("listTotalMetric").textContent(), "2");
  await phone.expand("clearDocumentDetails");
  await phone.click("clearDocumentBtn");
  await phone.page.reload();
  await phone.page.waitForFunction(() => auditStorageReady);
  await phone.page.evaluate(() => checkForNewList());
  assert.ok(await phone.id("listUpdate").isHidden(), "same list after clearing the document and reopening");
  assert.equal(await phone.id("listTotalMetric").textContent(), "—");
  await phone.expand("auditDocumentDetails");
  assert.ok(await phone.id("loadListBtn").isEnabled());
  await send("D12345,12\nD12346,16\nD12347,8\n", 3);
  await phone.page.evaluate(() => checkForNewList());
  assert.ok(await phone.id("listUpdate").isVisible(), "newer list after both clears");
  assert.match(await phone.id("listUpdateSummary").innerText(), /3 expected/);
  assert.equal(await phone.id("listTotalMetric").textContent(), "—");
  assert.strictEqual(rows.get(key + "_FULL_AUDIT"), progress);
  await phone.id("cloudPreset").selectOption("tampa_vacant");
  await phone.click("loadListBtn");
  assert.deepEqual(requests.at(-1).syncKeys, ["TAMPA_VACANT_UNIT_AUDIT"]);
  assert.equal(await phone.id("listTotalMetric").textContent(), "—");
  assert.equal(await phone.page.evaluate(() => occupiedMaster.codes.length), 0);
  assert.ok(await phone.id("listUpdate").isHidden());
});

function assertWrongAudit(message) {
  assert.match(message, /blocked|cannot|wrong audit|does not match/i);
  assert.match(message, /vacant/i);
  assert.match(message, /occupied/i);
}

async function uploadSiteLink(device, name, code) {
  await device.id("occupiedFileInput").setInputFiles({
    name, mimeType: "text/csv", buffer: Buffer.from("Unit Number,Size\n" + code + ",12\n")
  });
  await device.page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
}

const auditSnapshot = device => device.page.evaluate(() => ({
  preset: activeCloudPresetKey, revision: inventoryStorage.getAuditRevision(activeCloudPresetKey),
  entries, deletedEntries, occupiedMaster, form: currentEntryForm(), count: listTotalMetric.textContent
}));

test("SiteLink checks report titles above the unit header in CSV and Excel, ignoring notes and customer data", async t => {
  const pc = await setup(t);
  for (const [preset, opposite] of [["tampa", "Vacant"], ["tampa_vacant", "Occupied"]]) {
    await pc.id("cloudPreset").selectOption(preset);
    const upload = async (rows, ext) => {
      const buffer = ext === "csv" ? Buffer.from(rows.map(row => row.join(",")).join("\n")) :
        Buffer.from(await pc.page.evaluate(rows => {
          const book = XLSX.utils.book_new();
          XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet(rows), "Sheet1");
          return XLSX.write(book, { bookType: "xlsx", type: "base64" });
        }, rows), "base64");
      await pc.id("occupiedFileInput").setInputFiles({
        name: "July." + ext, mimeType: ext === "csv" ? "text/csv" :
          "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer
      });
      await pc.page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
    };
    const title = opposite + " Units";
    const table = [["Unit #", "Size", "Customer", opposite], ["D12222", 12, title, ""]];
    for (const ext of ["csv", "xlsx"]) {
      await upload([["SiteLink"], ["Notes", title], ["Tenant", title], ...table], ext);
      const before = await auditSnapshot(pc);
      assert.deepEqual(before.occupiedMaster.codes, ["D12222"]);
      assert.equal(before.occupiedMaster.fileName, "JULY." + ext.toUpperCase());
      for (const cover of [
        [["SiteLink"], [title]], [["", title]], [[title, "Tampa"]],
        [["SiteLink"], ["", "SiteLink - " + title]],
        [["SiteLink"], ["", title + " as of 7/15/26"]],
        [["SiteLink"], ["", title + " as of July 15, 2026"]]
      ]) {
        pc.cloud.lastConfirmation = "";
        await upload([...cover, ...table], ext);
        assertWrongAudit(await pc.id("auditDocumentStatus").textContent());
        assert.equal(pc.cloud.lastConfirmation, "");
        assert.deepEqual(await auditSnapshot(pc), before);
      }
    }
  }
});

test("SiteLink accepts generic names without inferring an audit from unit rows", async t => {
  const pc = await setup(t);
  for (const name of ["Unoccupied.csv", "July.csv"]) {
    await pc.id("occupiedFileInput").setInputFiles({
      name, mimeType: "text/csv", buffer: Buffer.from("Unit Number,Size,Notes\nD10000,12,Vacant\n")
    });
    await pc.page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
    assert.equal(await pc.page.evaluate(() => occupiedMaster.fileName), name.toUpperCase());
  }
  pc.cloud.cancel = true;
  await pc.click("sendListBtn");
  assert.deepEqual(pc.cloud.calls, ["load", "save"], "neutral first send has no extra confirmation");
});

test("SiteLink blocks mismatched and mixed uploads and keeps both audits' lists, scans and drafts separate", async t => {
  const pc = await setup(t);
  const snapshots = new Map();
  for (const [preset, correct, code, draft, wrong] of [
    ["tampa", "Tampa_Occupied_Units.csv", "D10101", "D10102", ["July_Vacant.csv", "TampaVacantUnits.csv"]],
    ["tampa_vacant", "Tampa-Vacant.csv", "D20201", "D20202", ["July-Occupied-Units.csv", "TampaOccupiedUnits.csv"]]
  ]) {
    await pc.id("cloudPreset").selectOption(preset);
    assert.deepEqual(await pc.codes(), []);
    assert.equal(await pc.id("listTotalMetric").textContent(), "—");
    assert.equal(await pc.id("containerInput").inputValue(), "");
    assert.equal(await pc.id("notesInput").inputValue(), "");
    await uploadSiteLink(pc, correct, code);
    await pc.add(code);
    await pc.id("containerInput").fill(draft);
    await pc.id("notesInput").fill("Check " + draft);
    const before = await auditSnapshot(pc);
    assert.deepEqual(before.occupiedMaster.codes, [code]);
    assert.equal(before.count, "1");
    snapshots.set(preset, before);
    for (const name of [...wrong, "Vacant_and_Occupied.csv"]) {
      pc.cloud.lastConfirmation = "";
      await uploadSiteLink(pc, name, "D90909");
      assertWrongAudit(await pc.id("auditDocumentStatus").textContent());
      assert.equal(pc.cloud.lastConfirmation, "", name + " must not offer an override");
      assert.deepEqual(await auditSnapshot(pc), before, name);
    }
  }
  await pc.page.reload();
  await pc.page.waitForFunction(() => auditStorageReady);
  for (const [preset, expected] of snapshots) {
    await pc.id("cloudPreset").selectOption(preset);
    assert.deepEqual(await auditSnapshot(pc), expected);
  }
  assert.deepEqual(pc.cloud.calls, []);
});

test("SiteLink blocks a generic workbook with both Vacant and Occupied sheets before combining rows", async t => {
  const pc = await setup(t);
  await uploadSiteLink(pc, "Current.csv", "D30301");
  const before = await auditSnapshot(pc);
  const data = await pc.page.evaluate(() => {
    const book = XLSX.utils.book_new();
    for (const [sheet, code] of [["Vacant Units", "D30302"], ["Occupied Units", "D30303"]]) {
      XLSX.utils.book_append_sheet(book, XLSX.utils.aoa_to_sheet([["Unit", "Size"], [code, 12]]), sheet);
    }
    return XLSX.write(book, { bookType: "xlsx", type: "base64" });
  });
  await pc.id("occupiedFileInput").setInputFiles({
    name: "Monthly.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    buffer: Buffer.from(data, "base64")
  });
  await pc.page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
  assertWrongAudit(await pc.id("auditDocumentStatus").textContent());
  assert.deepEqual(await auditSnapshot(pc), before);
});

test("SiteLink blocks an opposite report title even when a CSV has a generic name", async t => {
  const pc = await setup(t);
  const before = await auditSnapshot(pc);
  await pc.id("occupiedFileInput").setInputFiles({
    name: "July.csv", mimeType: "text/csv", buffer: Buffer.from("Tampa Vacant Units\nUnit Number,Size\nD90909,12\n")
  });
  await pc.page.waitForFunction(() => !occupiedFileInput.value && !auditWritePending);
  assertWrongAudit(await pc.id("auditDocumentStatus").textContent());
  assert.deepEqual(await auditSnapshot(pc), before);
});

test("an unassigned shared SiteLink list stays recoverable without appearing in either audit", async t => {
  const pc = await setup(t, {}, () => localStorage.setItem("warehouse_inventory_monthly_occupied_v1",
    JSON.stringify({ fileName: "JULY.xlsx", codes: ["D20201"] })));
  assertWrongAudit(await pc.id("blockedListNotice").textContent());
  assert.equal(await pc.id("listTotalMetric").textContent(), "—");
  const stored = () => pc.page.evaluate(() => {
    const original = JSON.parse(localStorage.getItem("warehouse_inventory_monthly_occupied_v1"));
    const backup = makePortableAuditBackup();
    const restored = dataFromJsonBackup(backup);
    return [original, restored.occupiedMaster.blockedListArchive.source, restored.occupiedMaster.codes];
  });
  const [original, recovered, codes] = await stored();
  assert.deepEqual(original.codes, ["D20201"]);
  assert.deepEqual(recovered, original);
  assert.deepEqual(codes, []);
  await pc.id("cloudPreset").selectOption("tampa_vacant");
  assert.ok(await pc.id("blockedListNotice").isHidden());
  assert.equal(await pc.id("listTotalMetric").textContent(), "—");
  await pc.id("cloudPreset").selectOption("tampa");
  assert.deepEqual(await stored(), [original, recovered, codes]);
});

test("A wrong-audit SiteLink list from an older device stays stored but cannot be sent", async t => {
  const pc = await setup(t, {}, () => {
    localStorage.setItem("warehouse_inventory_monthly_occupied_v1_tampa", JSON.stringify({
      fileName: "TAMPA VACANT UNITS.CSV", importedAt: "2026-07-01T14:00:00.000Z", codes: ["D20201"],
      items: [{ code: "D20201", type: "12 ft", rawType: "12" }], rawRows: [["Unit", "Size"], ["D20201", 12]]
    }));
  });
  const before = await auditSnapshot(pc);
  assert.deepEqual(before.occupiedMaster.codes, []);
  assert.equal(before.count, "—");
  assert.ok(await pc.id("blockedListNotice").isVisible());
  assertWrongAudit(await pc.id("blockedListNotice").textContent());
  assert.ok(await pc.id("sendListBtn").isHidden() || await pc.id("sendListBtn").isDisabled());
  await pc.page.evaluate(() => transferInventoryList(true));
  assert.equal(pc.cloud.row, null);
  assert.ok(!pc.cloud.calls.includes("save"));
  assert.deepEqual(await auditSnapshot(pc), before);
  const stored = () => pc.page.evaluate(() => JSON.parse(
    inventoryStorage.getValue("tampa", occupiedMasterStorageKey("tampa"))));
  const originalList = await stored();
  assert.deepEqual(originalList.codes, ["D20201"]);
  await pc.add("D10101");
  await pc.page.reload();
  await pc.page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await stored(), originalList);
  assert.deepEqual(await pc.codes(), ["D10101"]);
  assert.ok(await pc.id("blockedListNotice").isVisible());
  assert.doesNotMatch(await pc.page.evaluate(() => JSON.stringify(buildCloudPayload())), /D20201/);
  await uploadSiteLink(pc, "Occupied.csv", "D10101");
  assert.ok(await pc.id("blockedListNotice").isHidden());
  assert.deepEqual((await stored()).codes, ["D10101"]);
  assert.deepEqual(await pc.codes(), ["D10101"]);
  const recovery = await pc.page.evaluate(() => inventoryStorage.readRecoveryCopy(
    activeCloudPresetKey, inventoryStorage.getRecoveryCopies(activeCloudPresetKey)[0].id));
  assert.deepEqual(recovery.occupiedMaster.blockedListArchive, originalList);
});

test("SiteLink checks the actual outgoing list even if it has changed since upload", async t => {
  const pc = await setup(t);
  await uploadSiteLink(pc, "Current.csv", "D10101");
  await pc.page.evaluate(() => { occupiedMaster.fileName = "VACANT_UNITS.CSV"; });
  const before = await auditSnapshot(pc);
  await pc.page.evaluate(() => transferInventoryList(true));
  assertWrongAudit(await pc.id("listTransferStatus").textContent());
  assert.ok(!pc.cloud.calls.includes("save"));
  assert.deepEqual(await auditSnapshot(pc), before);
});

test("SiteLink mismatch cannot enter an audit through JSON, device recovery, cloud scans or cloud history", async t => {
  const pc = await setup(t);
  await uploadSiteLink(pc, "Occupied.csv", "D10101");
  await pc.add("D10101");
  const { page, id, click, expand, cloud } = pc;
  const bad = await page.evaluate(() => {
    const copy = structuredClone(makePortableAuditBackup());
    copy.occupiedMaster.fileName = "TAMPA - VACANT UNITS.XLSX";
    copy.entries[0].code = "D22222";
    return copy;
  });
  const saved = await page.evaluate(async bad => {
    const copy = { ...buildRecoverySnapshot("PRIOR AUDIT", activeCloudPresetKey),
      entries: bad.entries, occupiedMaster: bad.occupiedMaster };
    const ok = await appendAuditRecoveryCopy(activeCloudPresetKey, copy);
    renderRecoveryStatus();
    return ok;
  }, bad);
  assert.ok(saved);
  const before = await auditSnapshot(pc);
  cloud.lastConfirmation = "";
  const current = { sync_key: "TAMPA_MONTHLY_AUDIT_FULL_AUDIT", updated_at: bad.exportedAt, payload: bad };
  const revision = { ...current, sync_key: current.sync_key + "_REV_1234567890123" };
  cloud.row = current;
  await click("loadCloudCombinedBtn");
  assertWrongAudit(await id("cloudSyncStatus").textContent());
  assert.deepEqual(await auditSnapshot(pc), before);
  await expand("auditBackupDetails");
  await expand("cloudHistoryDetails");
  cloud.reply = data => data.action === "history" ? { current, revisions: [revision] } :
    { row: revision, currentUpdatedAt: current.updated_at };
  await click("refreshCloudHistoryBtn");
  await id("cloudHistorySelect").selectOption({ index: 1 });
  await click("loadCloudHistoryBtn");
  assertWrongAudit(await id("cloudHistoryStatus").textContent());
  assert.deepEqual(await auditSnapshot(pc), before);
  await expand("deviceRecoveryDetails");
  await click("restoreLastChangeBtn");
  assert.match(await id("localRecoveryStatus").textContent(), /could not be restored|blocked/i);
  assert.equal(cloud.lastConfirmation, "");
  assert.deepEqual(await auditSnapshot(pc), before);
  await click("toggleImportPanelBtn");
  for (const backup of [bad, { transferType: "monthlyOccupiedSetup", occupiedMaster: bad.occupiedMaster }]) {
    await id("backupFileInput").setInputFiles({
      name: "previous.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backup))
    });
    await page.waitForFunction(() => pendingImport || /import preview failed/i.test(selectedFileInfo.textContent));
    assertWrongAudit(await id("selectedFileInfo").textContent());
    assert.ok(await id("applyImportBtn").isDisabled());
    await click("clearFileBtn");
    assert.deepEqual(await auditSnapshot(pc), before);
  }
});

for (const [preset, key, valid, invalid] of [
  ["tampa", "TAMPA_MONTHLY_AUDIT", "Occupied", "Vacant"],
  ["tampa_vacant", "TAMPA_VACANT_UNIT_AUDIT", "Vacant", "Occupied"]
]) {
  test("SiteLink blocks old wrong-audit cloud lists but allows a confirmed correction in " + preset, {
    skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
  }, async t => {
    const pc = await setup(t);
    const phone = await setup(t, { isMobile: true, hasTouch: true, userAgent: "Test iPhone" });
    const db = require("./mock-cloud.cjs").mockCloud("0000");
    for (const device of [pc, phone]) {
      device.cloud.handler = db.handle;
      await device.id("cloudPreset").selectOption(preset);
    }
    await uploadSiteLink(pc, valid + "_July.csv", "D10101");
    await pc.click("sendListBtn");
    await phone.click("loadListBtn");
    await phone.expand("containerEntryDetails");
    await phone.id("notesInput").fill("Seal checked");
    await phone.add("D10101");
    await phone.click("saveCloudBtn");
    const progressKey = key + "_FULL_AUDIT";
    const progress = structuredClone(db.secure.get(progressKey));
    const original = await auditSnapshot(phone);
    assert.deepEqual(original.occupiedMaster.codes, ["D10101"]);
    assert.deepEqual(progress.payload.entries, original.entries);
    const master = {
      fileName: "Tampa - " + invalid + " Units.xlsx", importedAt: "2026-07-01T14:00:00.000Z", codes: ["D22222"],
      items: [{ code: "D22222", type: "12 ft", rawType: "12" }], rawRows: [["Unit", "Size"], ["D22222", 12]]
    };
    // Simulate the wrong file already present in the correct slot before the fix.
    const old = { sync_key: key, updated_at: master.importedAt,
      payload: { appVersion: 4, syncType: "monthlyOccupiedList", occupiedMaster: master } };
    for (const metadata of [{ listVersion: 1, auditPreset: preset }, {}]) {
      const row = { ...old, payload: { ...old.payload, ...metadata } };
      db.secure.set(key, structuredClone(row));
      // An older server sends the entire row, even for a conflicting filename.
      phone.cloud.handler = null;
      phone.cloud.row = structuredClone(row);
      phone.cloud.lastConfirmation = "";
      await phone.click("loadListBtn");
      assertWrongAudit(await phone.id("listTransferStatus").textContent());
      assert.equal(phone.cloud.lastConfirmation, "", "a wrong list cannot be confirmed");
      assert.deepEqual(await auditSnapshot(phone), original);
      assert.deepEqual(db.secure.get(key), row);
    }
    phone.cloud.handler = db.handle;
    await phone.click("loadListBtn");
    assertWrongAudit(await phone.id("listTransferStatus").textContent());
    assert.deepEqual(await auditSnapshot(phone), original);

    await uploadSiteLink(pc, valid + "-Updated.csv", "D10102");
    pc.cloud.cancel = true;
    await pc.click("sendListBtn");
    assert.match(pc.cloud.lastConfirmation, /replace/i);
    assert.deepEqual(db.secure.get(key), old);
    pc.cloud.cancel = false;
    await pc.click("sendListBtn");
    assert.equal(db.secure.get(key).payload.auditPreset, preset);
    assert.deepEqual(db.secure.get(key).payload.occupiedMaster.codes, ["D10102"]);
    await phone.click("loadListBtn");
    const corrected = await auditSnapshot(phone);
    assert.deepEqual(corrected.occupiedMaster.codes, ["D10102"]);
    assert.deepEqual(corrected.entries, original.entries);
    assert.deepEqual(db.secure.get(progressKey), progress);
    const recovery = await phone.page.evaluate(() => {
      const copies = inventoryStorage.getRecoveryCopies(activeCloudPresetKey);
      return inventoryStorage.readRecoveryCopy(activeCloudPresetKey, copies[0].id);
    });
    assert.deepEqual(recovery.occupiedMaster, original.occupiedMaster);
    assert.deepEqual(recovery.entries, original.entries);
  });
}

test("older cloud lists with three unassigned placeholders can be reviewed, loaded and replaced without touching scans", {
  skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
}, async t => {
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  const phone = await setup(t, { isMobile: true, hasTouch: true });
  const pc = await setup(t, { viewport: { width: 1200, height: 850 } });
  pc.cloud.handler = phone.cloud.handler = db.handle;
  const codes = ["000008","000012","000016", ...Array.from({ length: 275 }, (_, i) => "D" + (10000 + i))];
  const master = { fileName: "OLD.CSV", importedAt: "2026-07-01T14:00:00.000Z", codes,
    items: codes.map(code => ({ code, type: "12 FT", rawType: "12" })), rawRows: [["Unit","Size"], ["000008",8]] };
  const key = "TAMPA_MONTHLY_AUDIT";
  const old = { sync_key: key, updated_at: master.importedAt,
    payload: { syncType: "monthlyOccupiedList", occupiedMaster: master } };
  db.secure.set(key, structuredClone(old));
  await phone.add("D10002");
  await phone.click("saveCloudBtn");
  const scans = structuredClone(db.secure.get(key + "_FULL_AUDIT"));
  assert.equal(scans.payload.entries[0].code, "D10002");
  phone.cloud.cancel = true;
  await phone.click("loadListBtn");
  assert.match(phone.cloud.lastConfirmation, /0 → 275.*excludes placeholders 000008, 000012 and 000016/s);
  assert.equal(await phone.id("listTotalMetric").textContent(), "—");
  phone.cloud.cancel = false;
  await phone.click("loadListBtn");
  assert.equal(await phone.id("listTotalMetric").textContent(), "275");
  assert.deepEqual(await phone.page.evaluate(() => occupiedMaster.codes), codes.slice(3));
  assert.deepEqual(await phone.page.evaluate(() => occupiedMaster.rawRows), master.rawRows);
  assert.deepEqual(await phone.codes(), ["D10002"]);
  assert.deepEqual(db.secure.get(key), old);
  await pc.id("occupiedFileInput").setInputFiles({ name: "new.csv", mimeType: "text/csv",
    buffer: Buffer.from("Unit Number,Unit Size\nD10002,12\nD10007,16\n") });
  await pc.page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  pc.cloud.cancel = true;
  await pc.click("sendListBtn");
  assert.match(pc.cloud.lastConfirmation, /275 containers.*excludes placeholders.*2 containers/s);
  assert.deepEqual(db.secure.get(key), old);
  pc.cloud.cancel = false;
  await pc.click("sendListBtn");
  await phone.click("loadListBtn");
  assert.deepEqual(await phone.page.evaluate(() => occupiedMaster.codes), ["D10002", "D10007"]);
  assert.deepEqual(await phone.codes(), ["D10002"]);
  assert.deepEqual(db.secure.get(key + "_FULL_AUDIT"), scans);

  // The exception is limited to the unversioned list with all three placeholders in both arrays.
  for (const kind of ["partial", "mismatch", "duplicate", "modern", "no containers"]) {
    const bad = structuredClone(old);
    const list = bad.payload.occupiedMaster;
    if (kind === "partial") { list.codes.shift(); list.items.shift(); }
    if (kind === "mismatch") list.items.pop();
    if (kind === "duplicate") { list.codes.push("000012"); list.items.push(list.items[1]); }
    if (kind === "modern") Object.assign(bad.payload, { listVersion: 1, auditPreset: "tampa" });
    if (kind === "no containers") { list.codes.length = 3; list.items.length = 3; }
    db.secure.set(key, bad);
    await phone.click("loadListBtn");
    assert.match(await phone.id("listTransferStatus").textContent(), /transfer failed/i, kind);
    assert.deepEqual(await phone.page.evaluate(() => occupiedMaster.codes), ["D10002", "D10007"]);
    assert.deepEqual(await phone.codes(), ["D10002"]);
  }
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
  await page.evaluate(() => render());
  assert.match(await id("selectedFileInfo").textContent(), /import preview failed.*missing/i);
  await click("clearFileBtn");
  assert.match(await id("selectedFileInfo").textContent(), /no import file selected/i);
  assert.ok(await id("clearFileBtn").isHidden());
  assert.deepEqual(await page.evaluate(() => entries), saved);
});

test("unsafe entry counters cannot make a restored audit unreadable after restart", async t => {
  const { page, add, codes, id, expand, click } = await setup(t);
  await add("D12345");
  for (const field of ["nextSequence", "duplicateBlocks", "sequence"]) {
    const rejected = await page.evaluate(async field => {
      const data = structuredClone(makePortableAuditBackup());
      data.entries[0].code = "D12346";
      if (field === "sequence") data.entries[0].sequence = Number.MAX_SAFE_INTEGER - 1;
      else data[field] = Number.MAX_SAFE_INTEGER;
      const settings = cloudSettings();
      const key = fullAuditCloudSyncName(settings);
      const row = { sync_key: key, updated_at: data.exportedAt, payload: data };
      const attempts = await Promise.allSettled([
        readImportFile(new File([JSON.stringify(data)], "bad.json")),
        Promise.resolve().then(() => validatedCloudData(row, settings, key))
      ]);
      delete data.backupType;
      delete data.backupFormatVersion;
      data.recoveryPresetKey = selectedCloudPresetKey();
      if (!await appendAuditRecoveryCopy(data.recoveryPresetKey, data)) throw new Error("Fixture failed");
      renderRecoveryStatus();
      return attempts.map(item => item.status);
    }, field);
    assert.deepEqual(rejected, ["rejected", "rejected"], field);
    await expand("auditBackupDetails");
    await expand("deviceRecoveryDetails");
    await click("restoreLastChangeBtn");
    assert.match(await id("localRecoveryStatus").textContent(), /could not be restored/i);
    assert.deepEqual(await codes(), ["D12345"]);
  }
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.ok(await id("auditDamagePanel").isHidden());
  await add("D12347");
  assert.deepEqual(await codes(), ["D12345", "D12347"]);
});

test("unsupported stored inspections cannot replace a cloud audit or lock editing", async t => {
  const { page, cloud, id, click, add, expand } = await setup(t);
  await add("D12345");
  await page.evaluate(() => { entries[0].size = "20 ft"; render(); });
  assert.deepEqual(await page.evaluate(async () => {
    let blocked = false;
    try { makePortableAuditBackup(); } catch (error) { blocked = error.message.includes("D12345"); }
    return [blocked, await saveRecoverySnapshot("MANUAL RECOVERY COPY"),
      inventoryStorage.getRecoveryCopies(selectedCloudPresetKey()).length];
  }), [true, false, 0]);
  await click("saveCloudBtn");
  assert.ok(!cloud.row);
  assert.match(await id("cloudSyncStatus").textContent(), /check the size.*D12345/i);
  await expand("completionPanel");
  await click("finalExportBtn");
  assert.match(await id("auditExportStatus").textContent(), /check the size.*D12345/i);
  assert.equal(await page.evaluate(() => editLocked), false);
  await page.evaluate(() => { entries[0].size = "12 ft"; render(); });
  await click("saveCloudBtn");
  assert.equal(cloud.row.payload.entries[0].size, "12 ft");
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

test("legacy file and cloud restores require real inspections and preserve legitimate deletion history", async t => {
  const { page, add, codes } = await setup(t);
  await add("D55001");
  const result = await page.evaluate(async () => {
    const data = structuredClone(buildFullAuditBackup());
    const active = data.entries[0];
    const past = { ...active, "Deleted Date/Time": data.exportedAt };
    data.deletedEntries.push(past);
    active.sequence = 2;
    data.nextSequence = 3;
    const settings = cloudSettings();
    const key = fullAuditCloudSyncName(settings);
    const file = async backup => buildImportPreview(await readImportFile(
      new File([JSON.stringify(backup)], "legacy.json")));
    const cloud = backup => validatedCloudData({
      sync_key: key, updated_at: data.exportedAt, payload: backup
    }, settings, key);
    const preview = await file(data);
    const rejected = [];
    for (const field of ["size", "condition", "status", "timestamp", "Deleted Date/Time"]) {
      const broken = structuredClone(data);
      delete (field === "Deleted Date/Time" ? broken.deletedEntries[0] : broken.entries[0])[field];
      try { await file(broken); } catch (e) { if (/missing/i.test(e.message)) rejected.push("file"); }
      try { cloud(broken); } catch (e) { if (/missing/i.test(e.message)) rejected.push("cloud"); }
    }
    const duplicate = structuredClone(data);
    duplicate.entries.push(duplicate.deletedEntries.pop());
    return [preview.canApply, preview.warnings.some(w => /without a verified audit type/i.test(w.text)),
      preview.data.deletedEntries[0].deletedAt === past["Deleted Date/Time"],
      cloud(data).entries.length, rejected.join(" "), (await file(duplicate)).canApply];
  });
  assert.deepEqual(result, [true, true, true, 1, "file cloud file cloud file cloud file cloud file cloud", false]);
  assert.deepEqual(await codes(), ["D55001"]);
});

test("duplicate warnings, review and Excel use the latest deletion even for unsorted legacy history", async t => {
  const { page, id, click, expand, add, codes } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "expected.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await add("D12346");
  const data = await page.evaluate(() => buildFullAuditBackup());
  data.deletedEntries = ["2025-02-02", Date.parse("2025-03-03T10:00:00Z"), "2025-01-01"].map((deletedAt, i) => ({
    ...data.entries[0], code: "D12345", sequence: i + 2, notes: "NOTE " + (i + 2), timestamp: "2024-12-12", deletedAt
  }));
  data.nextSequence = 5;
  await expand("auditBackupDetails");
  await click("toggleImportPanelBtn");
  await id("backupFileInput").setInputFiles({
    name: "legacy.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data))
  });
  await page.waitForFunction(() => pendingImport?.canApply);
  await click("applyImportBtn");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await expand("containerEntryDetails");
  await id("containerInput").fill("D12345");
  await click("addBtn");
  assert.match(await id("status").textContent(), /deleted as entry #3/i);
  await id("containerInput").fill("");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Edit D12346", exact: true }).click();
  await id("editCode").fill("D12345");
  await click("saveEditBtn");
  assert.match(await id("editFeedback").textContent(), /deleted entries as entry #3/i);
  await click("cancelEditBtn");
  await page.getByRole("button", { name: "View Deleted Entry for D12345" }).click();
  assert.equal(await page.evaluate(() => document.activeElement.closest(".row").dataset.auditEntrySequence), "3");
  assert.deepEqual(await page.evaluate(() => {
    const sheets = buildAuditWorkbook().Sheets;
    const row = sheets["Audit Comparison"];
    return [row.Q2.v, row.U2.v, deletedEntries.map(entry => entry.sequence),
      ["A2", "A3", "A4"].map(cell => sheets["Deleted Entry"][cell].v)];
  }), [3, "NOTE 3", [2, 3, 4], [2, 3, 4]]);
  assert.deepEqual(await codes(), ["D12346"]);
});

test("incomplete saved inspections are read-only and stay in the original data alongside readable entries", async t => {
  const { page, add, codes, id, cloud, expand } = await setup(t);
  await add("D44011");
  await add("D44012");
  const original = await page.evaluate(async () => {
    const damaged = { ...entries[1] };
    delete damaged.condition;
    delete damaged.size;
    delete damaged.timestamp;
    const raw = JSON.stringify([entries[0], damaged]);
    const preset = activeCloudPresetKey;
    const ok = await inventoryStorage.writeAudit(preset, inventoryStorage.getAuditRevision(preset),
      [[auditStorageKey(STORAGE_KEY_PREFIX), raw]]);
    if (!ok) throw new Error("Failed to simulate damage to the stored inspection");
    return raw;
  });
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.ok(await page.evaluate(() => auditNeedsRepair()));
  assert.ok(await id("auditDamagePanel").isVisible());
  for (const key of ["saveCloudBtn", "loadCloudCombinedBtn", "toggleImportPanelBtn", "saveRecoveryCopyBtn"]) {
    assert.ok(await id(key).isDisabled(), key);
  }
  await expand("reportDetails");
  assert.ok(await id("reportExportBtn").isHidden());
  assert.deepEqual(await codes(), ["D44011"]);
  assert.equal(await page.evaluate(() => addEntry("D44013")), false);
  assert.equal(await page.evaluate(() =>
    inventoryStorage.originalAudit(activeCloudPresetKey).values[auditStorageKey(STORAGE_KEY_PREFIX)]), original);
  assert.deepEqual(cloud.calls, []);
});

test("a failed restore keeps the oldest selected device copy available for retry", async t => {
  const { page, add, expand, click, id, codes, cloud } = await setup(t);
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  for (let n = 1; n <= 5; n++) {
    await add("D4100" + n);
    await click("saveRecoveryCopyBtn");
  }
  await add("D41006");
  const current = await codes();
  const copies = await page.evaluate(() => inventoryStorage.getRecoveryCopies(activeCloudPresetKey));
  assert.deepEqual(copies.map(copy => copy.activeCount), [5, 4, 3, 2, 1]);
  const oldest = copies.at(-1).id;
  await id("localRecoverySelect").selectOption(oldest);
  // Fail only the write replacing the audit. Saving the safety copy can still succeed.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    const key = auditStorageKey(STORAGE_KEY_PREFIX);
    IDBObjectStore.prototype.put = function (record, ...args) {
      if (this.name === "audits" && JSON.parse(record.values[key]).length === 1) {
        IDBObjectStore.prototype.put = put;
        throw new DOMException("Simulated full storage", "QuotaExceededError");
      }
      return put.call(this, record, ...args);
    };
  });
  await click("restoreLastChangeBtn");
  assert.match(await id("localRecoveryStatus").textContent(), /could not restore|could not be restored/i);
  assert.deepEqual(await codes(), current);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), current);
  assert.deepEqual(await page.evaluate(() => inventoryStorage.getRecoveryCopies(activeCloudPresetKey)), copies);
  assert.ok(await page.evaluate(id => inventoryStorage.readRecoveryCopy(activeCloudPresetKey, id), oldest));
  await expand("auditDocumentDetails");
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  await id("localRecoverySelect").selectOption(oldest);
  await click("restoreLastChangeBtn");
  assert.deepEqual(await codes(), ["D41001"]);
  assert.deepEqual(cloud.calls, []);
});

test("a damaged modern device copy cannot replace scans with invented inspection details or an incomplete list", async t => {
  const { page, add, expand, click, id, cloud } = await setup(t);
  await add("D42001");
  const original = await page.evaluate(() => entries);
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  cloud.lastConfirmation = "";
  for (const field of ["size", "condition", "status", "timestamp", "deletedAt", "list"]) {
    const saved = await page.evaluate(async field => {
      const copy = structuredClone(buildRecoverySnapshot("MANUAL RECOVERY COPY", activeCloudPresetKey));
      copy.entries[0].code = "D42002";
      if (field === "deletedAt") copy.deletedEntries.push(copy.entries.pop());
      else if (field === "list") copy.occupiedMaster.codes = ["D42002"];
      else delete copy.entries[0][field];
      const ok = await appendAuditRecoveryCopy(activeCloudPresetKey, copy);
      renderRecoveryStatus();
      return ok;
    }, field);
    assert.ok(saved);
    await click("restoreLastChangeBtn");
    assert.equal(cloud.lastConfirmation, "", field);
    assert.match(await id("localRecoveryStatus").textContent(), /could not be restored|invalid|incomplete/i, field);
    assert.deepEqual(await page.evaluate(() => entries), original, field);
  }
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await page.evaluate(() => entries), original);
  assert.deepEqual(cloud.calls, []);
});

test("migrated device recovery still accepts older entry field names", async t => {
  const { page, expand, click, cloud } = await setup(t, {}, () => {
    localStorage.setItem("warehouse_inventory_last_change_recovery_v1_tampa", JSON.stringify({
      entries: [{
        "Entry Number": 7, "Container Number": "D43001", "Container Size": "16 ft",
        "Container Condition": "Bad", "Container Status": "Flat", "Date/Time Entered": "2025-10-12T12:00:00Z"
      }],
      deletedEntries: [], recoveryCreatedAt: "2025-10-13T12:00:00Z"
    }));
  });
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  await click("restoreLastChangeBtn");
  const restored = await page.evaluate(() => entries.map(row =>
    [row.sequence, row.code, row.size, row.condition, row.status, row.timestamp]));
  assert.deepEqual(restored, [[7, "D43001", "16 ft", "Bad", "Flat", "2025-10-12T12:00:00Z"]]);
  assert.deepEqual(cloud.calls, []);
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
  assert.equal(await phone.id("listTotalMetric").innerText(), "1500");
  assert.equal(await phone.id("count").innerText(), "1499");
  await phone.id("containerInput").fill(numbers.at(-1));
  await phone.page.evaluate(() => {
    for (let tap = 0; tap < 5; tap++) addBtn.click();
  });
  await phone.idle();
  assert.deepEqual(await phone.codes(), numbers);
  assert.equal(await phone.page.evaluate(() => nextSequence), 1501);
  await phone.click("entryModeBtn");
  await phone.expand("activeEntriesDetails");
  await phone.id("listPages").waitFor();
  assert.equal(await phone.id("list").locator(".row").count(), 50);
  await phone.page.getByRole("button", { name: "Next active entries" }).click();
  assert.match(await phone.id("listPages").innerText(), /51–100 of 1500/);
  await phone.page.getByRole("button", { name: "Previous active entries" }).click();
  assert.match(await phone.id("listPages").innerText(), /1–50 of 1500/);
  await phone.id("listSearch").fill(numbers[0]);
  assert.equal(await phone.id("list").locator(".row").count(), 1);
  assert.equal(await phone.id("list").locator(".code").innerText(), numbers[0]);
  await phone.id("listSearch").fill("X99999");
  assert.equal(await phone.id("list").locator(".row").count(), 0);
  assert.match(await phone.id("listPages").textContent(), /No matching containers/);
  const backup = await phone.download("downloadFullAuditBackupBtn");
  await restore(tablet, backup);
  await tablet.page.reload();
  await tablet.page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await tablet.codes(), numbers);
  assert.deepEqual(await tablet.page.evaluate(() => occupiedMaster.codes), numbers);
  assert.equal(await tablet.id("listTotalMetric").textContent(), "1500");
  const expected = JSON.parse(backup).entries;
  assert.deepEqual(await tablet.page.evaluate(() => entries), expected);
  assert.equal(expected[1498].notes, "CHECK D11498");
  assert.equal(expected[1499].notes, "");
  assert.deepEqual(phone.cloud.calls, []);
  assert.deepEqual(tablet.cloud.calls, []);
});

test("capacity and import backup shortcuts preserve the current audit while previewing a replacement", async t => {
  const { page, id, add, expand, codes, click, download, cloud } = await setup(t);
  await add("D53001");
  await page.waitForFunction(() => !cloudCapacity.hidden);
  await page.evaluate(() => showCloudCapacity(CLOUD_MAX_PAYLOAD_BYTES * 0.9));
  await click("cloudBackupShortcut");
  assert.equal(await page.evaluate(() => document.activeElement.id), "downloadFullAuditBackupBtn");
  const sample = JSON.parse(await download("downloadFullAuditBackupBtn"));
  sample.entries[0].code = "D53002";
  sample.deletedEntries = Array.from({ length: 51 }, (_, i) => ({
    ...sample.entries[0], code: "D" + (60000 + i), sequence: i + 2, deletedAt: sample.exportedAt
  }));
  sample.nextSequence = 53;
  await click("toggleImportPanelBtn");
  await id("backupFileInput").setInputFiles({
    name: "replacement.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(sample))
  });
  const current = JSON.parse(await download("downloadBeforeImportBtn"));
  assert.deepEqual(current.entries.map(row => row.code), ["D53001"]);
  assert.equal(current.deletedEntries.length, 0);
  assert.deepEqual(await codes(), ["D53001"]);
  await click("applyImportBtn");
  await page.waitForFunction(() => !pendingImport && !auditWritePending);
  assert.deepEqual(await codes(), ["D53002"]);
  await expand("deletedEntriesDetails");
  await page.getByRole("button", { name: "Next deleted entries" }).click();
  assert.match(await id("deletedListPages").innerText(), /51–51 of 51/);
  await page.getByRole("button", { name: "Previous deleted entries" }).click();
  assert.match(await id("deletedListPages").innerText(), /1–50 of 51/);
  await id("deletedListSearch").fill("D60000");
  assert.equal(await id("deletedList").locator(".row").count(), 1);
  assert.equal(JSON.parse(await download("downloadFullAuditBackupBtn")).deletedEntries.length, 51);
  assert.deepEqual(cloud.calls, []);
});

test("the phone clear shortcut needs only the Excel export, FINISHED and confirmation, with offline undo", async t => {
  const { page, id, add, click, expand, download, cloud, codes } = await setup(t,
    { isMobile: true, hasTouch: true, viewport: { width: 375, height: 812 } });
  assert.ok(await id("finishHereBtn").isHidden());
  await add("D44001");
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  const downloads = [];
  page.on("download", download => downloads.push(download.suggestedFilename()));
  assert.ok(await id("finishClearLocked").isDisabled());
  await id("finishHereBtn").tap();
  assert.equal(await id("computerViewBtn").getAttribute("aria-pressed"), "true");
  assert.ok(await id("finishHereBtn").isHidden());
  assert.ok(await id("finalExportBtn").isVisible());
  assert.equal(await page.evaluate(() => document.activeElement.id), "finalExportBtn");
  assert.equal(await page.evaluate(() => editLocked), false);
  assert.deepEqual(await codes(), ["D44001"]);
  assert.ok((await download("finalExportBtn")).length);
  await page.waitForFunction(() => editLocked && !auditWritePending);
  assert.ok(await id("finishClearDetails").evaluate(panel => panel.open));
  assert.equal(await id("finishClearDetails").locator('input[type="file"]').count(), 0);
  assert.ok(await id("finishConfirm").isVisible());
  assert.ok(await id("finishConfirm").isEnabled());
  assert.ok(await id("finishClearBtn").isDisabled());
  await id("finishConfirm").fill("FINISH");
  assert.ok(await id("finishClearBtn").isDisabled());
  await id("finishConfirm").fill("FINISHED");
  await click("finishClearBtn");
  await id("finishClearLocked").waitFor();
  assert.deepEqual(await codes(), []);
  assert.equal(downloads.length, 1);
  assert.match(downloads[0], /\.xlsx$/i);
  assert.match(cloud.lastConfirmation, /1 active/i);
  // Firefox and Windows WebKit block the test runner's intercepted route while offline.
  // Use that route for the fixture document only. Both clear and undo run offline.
  const reconnectForFixture = engine === firefox || (engine === webkit && process.platform === "win32");
  if (reconnectForFixture) await page.context().setOffline(false);
  await page.reload();
  if (reconnectForFixture) await page.context().setOffline(true);
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), []);
  await expand("auditDocumentDetails");
  await expand("auditBackupDetails");
  await expand("deviceRecoveryDetails");
  await click("restoreLastChangeBtn");
  assert.deepEqual(await codes(), ["D44001"]);
  assert.deepEqual(cloud.calls, []);
});

test("clearing keeps scans and photos when canceled or when automatic recovery fails or changes", async t => {
  const { page, add, click, id, expand, codes, download, cloud } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "expected.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number,Unit Size\nD12345,12\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  await add("D12345");
  await page.evaluate(async () => {
    entries[0].photoDataUrl = document.createElement("canvas").toDataURL();
    deletedEntries.push(normalizeDeleted({ ...entries[0], sequence: 2, code: "D12346", deletedAt: new Date().toISOString() }));
    nextSequence = 3;
    await saveEntries();
  });
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  const state = () => page.evaluate(() => ({ entries, deletedEntries, occupiedMaster, editLocked, nextSequence }));
  const before = await state();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await id("finishConfirm").fill("FINISHED");
  await id("finishClearDetails").locator("summary").click();
  await page.waitForFunction(() => finishConfirm.disabled && !finishConfirm.value);
  await expand("finishClearDetails");
  assert.ok(await id("finishClearBtn").isDisabled());
  await id("finishConfirm").fill("FINISH");
  await page.evaluate(() => clearFinishedList());
  await page.evaluate(async () => {
    finishConfirm.value = "FINISHED";
    cloudActionInProgress = true;
    try { await clearFinishedList(); }
    finally { cloudActionInProgress = false; }
  });
  assert.deepEqual(await state(), before);

  async function attemptClear() {
    await id("finishConfirm").fill("FINISHED");
    await click("finishClearBtn");
    assert.equal(await id("finishConfirm").inputValue(), "");
    assert.ok(await id("finishClearBtn").isDisabled());
  }
  cloud.cancel = true;
  await attemptClear();
  assert.match(cloud.lastConfirmation, /1 active and 1 deleted/i);
  assert.deepEqual(await state(), before);
  cloud.cancel = false;

  for (const fault of ["storage", "missing", "preset", "lock", "signature", "notes", "deleted", "photo", "list", "counter"]) {
    await page.evaluate(fault => {
      if (fault === "storage") {
        const save = inventoryStorage.appendRecoveryCopy;
        inventoryStorage.appendRecoveryCopy = async () => {
          inventoryStorage.appendRecoveryCopy = save;
          throw new Error("Device full");
        };
        return;
      }
      const read = inventoryStorage.readRecoveryCopy;
      inventoryStorage.readRecoveryCopy = async (...args) => {
        inventoryStorage.readRecoveryCopy = read;
        const copy = await read(...args);
        switch (fault) {
          case "missing": return null;
          case "preset": copy.recoveryPresetKey = "other"; break;
          case "lock": copy.editLocked = false; break;
          case "signature": copy.finalExportSignature = ""; break;
          case "notes": copy.entries[0].notes = "CHANGED"; break;
          case "deleted": copy.deletedEntries = []; break;
          case "photo": copy.entries[0].photoDataUrl = copy.entries[0].photoDataUrl.replace("iVBOR", "aVBOR"); break;
          case "list": copy.occupiedMaster.rawRows[0][0] = "CHANGED"; break;
          case "counter": copy.duplicateBlocks++; break;
        }
        return copy;
      };
    }, fault);
    await attemptClear();
    assert.match(await id("finishFeedback").textContent(), /recovery copy/i, fault);
    assert.deepEqual(await state(), before, fault);
  }

  // Storage can also fill after the recovery copy succeeds, during the final commit.
  await page.evaluate(() => {
    const write = inventoryStorage.writeAudit;
    inventoryStorage.writeAudit = async () => {
      inventoryStorage.writeAudit = write;
      throw new Error("Device full");
    };
  });
  await attemptClear();
  assert.deepEqual(await state(), before);

  // The audit must still match the copy when the device finishes reading it back.
  await page.evaluate(() => {
    const read = inventoryStorage.readRecoveryCopy;
    inventoryStorage.readRecoveryCopy = async (...args) => {
      inventoryStorage.readRecoveryCopy = read;
      const copy = await read(...args);
      return new Promise(resolve => { window.resumeRead = () => resolve(copy); });
    };
  });
  await id("finishConfirm").fill("FINISHED");
  await id("finishClearBtn").click();
  await page.waitForFunction(() => typeof window.resumeRead === "function");
  assert.ok(await id("finishClearBtn").isDisabled());
  await page.evaluate(() => {
    occupiedMaster.rawRows[0][0] = "CHANGED";
    window.resumeRead();
  });
  await page.waitForFunction(() => !finishClearInProgress);
  assert.deepEqual(await codes(), ["D12345"]);
  assert.equal(await page.evaluate(() => deletedEntries.length), 1);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await state(), before);
  assert.deepEqual(cloud.calls, []);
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
  await id("completionPanel").locator(":scope > summary").click();
  assert.ok(await id("finalReport").isHidden());
  assert.ok(await id("finalExportBtn").isHidden());
  assert.ok(await id("finishConfirm").isEnabled());
  await id("finishConfirm").fill("FINISHED");
  await click("finishClearBtn");
  await page.waitForFunction(() => !editLocked && !auditWritePending);
  assert.deepEqual(await codes(), []);
  assert.ok(await id("finishClearLocked").isVisible());
  assert.ok(await id("finishClearLocked").isDisabled());
  assert.ok(await id("finishClearDetails").isHidden());
  assert.ok(await id("finishResult").isHidden());
  assert.equal(await id("listTotalMetric").textContent(), "1");
  await expand("deviceRecoveryDetails");
  assert.match(await id("localRecoverySelect").evaluate(el => el.selectedOptions[0].textContent), /BEFORE FINISHED LIST CLEAR/);
  await click("restoreLastChangeBtn");
  assert.deepEqual(await codes(), ["D12345"]);
  await expand("completionPanel");
  await click("unlockBtn");
  await expand("listOptions");
  await click("clearOccupiedListBtn");
  assert.equal(await id("listTotalMetric").textContent(), "—");
  assert.equal(await id("count").textContent(), "1");
  await click("toggleImportPanelBtn");
  await id("backupFileInput").setInputFiles({ name: "audit.json", mimeType: "application/json", buffer: backup });
  await click("applyImportBtn");
  await page.waitForFunction(() => occupiedMaster.codes.length === 1 && !auditWritePending);
  assert.equal(await id("listTotalMetric").textContent(), "1");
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

test("the empty comparison shows one setup hint and leaves setup navigation in Start Here", async t => {
  const { id, expand, click, page, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  await expand("inventoryAuditDetails");
  async function checkView(hint, target) {
    const status = id("occupiedStatus");
    assert.ok(await status.isVisible());
    assert.match(await status.textContent(), /Audit Setup/i);
    assert.match(await status.textContent(), hint);
    for (const key of ["occupiedAuditText", "reviewHelp", "reviewEntriesBtn"]) {
      assert.ok(await id(key).isHidden(), key);
    }
    assert.ok(await id("inventoryAuditDetails").locator(".review-next").isHidden());
    await page.locator("#auditDocumentDetails > summary").click();
    await click("guideNextBtn");
    assert.equal(await page.evaluate(() => document.activeElement.id), target);
    assert.ok(await id(target).isVisible());
  }
  await checkView(/Get List from Computer/, "loadListBtn");
  await click("switchDeviceBtn");
  await checkView(/Choose SiteLink File/, "chooseOccupiedFileBtn");
  assert.deepEqual(cloud.calls, []);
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
  await click("reportExportBtn");
  await id("finalExportBtn").scrollIntoViewIfNeeded();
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

test("legacy SiteLink placeholders migrate on the first successful device save", async t => {
  const { page, add, codes } = await setup(t, {}, () => {
    const numbers = ["000008", "000012", "000016", "D12345"];
    localStorage.setItem("warehouse_inventory_monthly_occupied_v1_tampa", JSON.stringify({
      fileName: "OLD.CSV", importedAt: "2026-07-01T14:00:00.000Z", codes: numbers,
      items: numbers.map(code => ({ code, type: "12 FT", rawType: "12" })), rawRows: [["Unit"], ["000008"], ["D12345"]]
    }));
  });
  const stored = () => page.evaluate(() => JSON.parse(inventoryStorage.getValue("tampa", occupiedMasterStorageKey("tampa"))));
  assert.deepEqual((await stored()).codes, ["000008", "000012", "000016", "D12345"]);
  assert.deepEqual(await page.evaluate(() => [auditNeedsRepair(), occupiedMaster.codes]), [false, ["D12345"]]);
  await add("D12345");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12345"]);
  const list = await stored();
  assert.deepEqual(list.codes, ["D12345"]);
  assert.deepEqual(list.items.map(item => item.code), ["D12345"]);
  assert.deepEqual(list.rawRows, [["Unit"], ["000008"], ["D12345"]]);
});

test("legacy SiteLink device migration keeps damaged records read-only", async t => {
  const { page } = await setup(t, {}, () => {
    for (const preset of ["tampa", "tampa_vacant"]) {
      const numbers = ["000008", "000012", "000016", "D12345"];
      if (preset === "tampa") numbers.push("d12345");
      localStorage.setItem("warehouse_inventory_monthly_occupied_v1_" + preset, JSON.stringify({
        codes: numbers, items: numbers.map(code => ({ code })), rawRows: preset === "tampa" ? [] : [[{ invalid: true }]]
      }));
    }
  });
  assert.deepEqual(await page.evaluate(() => {
    loadOccupiedMaster("tampa_vacant");
    return ["tampa", "tampa_vacant"].map(key => [auditNeedsRepair(key),
      JSON.parse(inventoryStorage.getValue(key, occupiedMasterStorageKey(key))).codes.length]);
  }), [[true, 5], [true, 4]]);
});

test("legacy SiteLink transfer excludes only a complete matching set of placeholders", async t => {
  const { page } = await setup(t);
  const result = await page.evaluate(() => {
    const trio = ["000008", "000012", "000016"];
    const numbers = [...trio, "D12345"];
    const transfer = (codes, items = codes) => {
      const source = { codes, items: items.map(code => ({ code })), rawRows: [["000012"], ["D12345"]] };
      try {
        const list = dataFromJsonBackup({ transferType: "monthlyOccupiedSetup", occupiedMaster: source }).occupiedMaster;
        return [list.codes, list.rawRows, source.codes, source.items.map(item => item.code)];
      } catch { return null; }
    };
    return [transfer(numbers), transfer(trio), transfer(numbers.slice(1)), transfer(numbers, trio),
      transfer([...numbers, "000008"]), transfer([...numbers, "d12345"]), transfer(numbers, [...trio, "D54321"])];
  });
  const original = ["000008", "000012", "000016", "D12345"];
  assert.deepEqual(result, [[["D12345"], [["000012"], ["D12345"]], original, original], null, null, null, null, null, null]);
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

test("spreadsheet entry imports reject inventory lists and incomplete inspections without changing saved scans", async t => {
  const { page, id, expand, add, click, codes } = await setup(t);
  await add("D12345");
  await expand("auditBackupDetails");
  await click("toggleImportPanelBtn");
  await click("switchImportBtn");
  const csv = text => id("backupFileInput").setInputFiles({ name: "scan.csv", mimeType: "text/csv", buffer: Buffer.from(text) });
  const header = "Container Number,Container Size,Container Condition,Container Status,Date/Time Entered";
  const scan = "D12346,16 ft,Bad,Flat,2026-01-01";
  await csv("Container Number\nD12346\nD12347");
  await page.waitForFunction(() => /choose sitelink file/i.test(selectedFileInfo.textContent));
  assert.ok(await id("applyImportBtn").isDisabled());
  const workbook = await page.evaluate(() => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Container Number", "Container Size"], ["D12346", 16]]), "List");
    return XLSX.write(wb, { bookType: "xlsx", type: "base64" });
  });
  await id("backupFileInput").setInputFiles({ name: "list.xlsx",
    mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from(workbook, "base64") });
  await page.waitForFunction(() => /Missing Container Condition/.test(selectedFileInfo.textContent));
  assert.ok(await id("applyImportBtn").isDisabled());
  for (let index = 1; index < 5; index++) {
    const row = scan.replace("D12346", "D12347").split(",");
    row[index] = " ";
    await csv([header, scan, row.join(",")].join("\n"));
    await page.waitForFunction(key => selectedFileInfo.textContent.includes("Missing " + key + "."), header.split(",")[index]);
    assert.ok(await id("applyImportBtn").isDisabled());
  }
  assert.deepEqual(await codes(), ["D12345"]);
  await csv(header + "\n" + scan);
  await page.waitForFunction(() => pendingImport?.canApply);
  await click("applyImportBtn");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D12345", "D12346"]);
  assert.deepEqual(await page.evaluate(() => {
    const row = entries[1];
    return [row.size, row.condition, row.status, row.timestamp];
  }), ["16 ft", "Bad", "Flat", "2026-01-01"]);
});

test("date-only CSV scans keep their calendar day in Eastern time in reports and exports", async t => {
  const { page, id, expand, click } = await setup(t, { timezoneId: "America/New_York", locale: "en-US" });
  await expand("auditBackupDetails");
  await click("toggleImportPanelBtn");
  await click("switchImportBtn");
  // The file supplies calendar dates in winter and summer, with no time or UTC offset.
  await id("backupFileInput").setInputFiles({
    name: "dates.csv", mimeType: "text/csv",
    buffer: Buffer.from([
      "Container Number,Container Size,Container Condition,Container Status,Date/Time Entered",
      "D12346,12 ft,Bad,Flat,2026-08-23",
      "D12345,16 ft,Good,Built,2026-01-01"
    ].join("\n"))
  });
  await page.waitForFunction(() => pendingImport?.canApply);
  await click("applyImportBtn");
  const result = await page.evaluate(() => {
    const workbook = buildAuditWorkbook();
    const sheet = workbook.Sheets["Scanned Units"];
    const instant = "2026-01-01T00:00:00.000Z";
    return {
      excelReport: XLSX.utils.sheet_to_json(workbook.Sheets["Final Report"], { header: 1 }).map(row => row[0]).join("\n"),
      report: buildReportText(), short: entries.map(entry => formatShortTime(entry.timestamp)),
      csv: activeCsvRows().slice(1).map(row => row[9]), excel: [sheet.K2.v, sheet.K3.v],
      instant: formatLocalTime(instant), local: new Date(2025, 11, 31, 19).toLocaleString()
    };
  });
  const dates = ["2026-08-23", "2026-01-01"];
  assert.match(result.report, /First Entry: 2026-01-01\nLast Entry: 2026-08-23\n/);
  assert.match(result.excelReport, /First Entry: 2026-01-01\nLast Entry: 2026-08-23\n/);
  assert.deepEqual(result.short, dates);
  assert.deepEqual(result.csv, dates);
  assert.deepEqual(result.excel, dates);
  assert.equal(result.instant, result.local, "Timestamps with a UTC offset still convert to Eastern time");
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

for (const source of ["JSON backup", "device recovery copy"]) {
  test(`restoring a ${source} cannot silently overwrite the last cloud save, even after reopening`, async t => {
    const { page, cloud, add, codes, expand, click, download, id } = await setup(t);
    cloud.checkRevision = true;
    await add("D12345");
    await expand("auditBackupDetails");
    let backup;
    if (source === "JSON backup") {
      backup = await download("downloadFullAuditBackupBtn");
    } else {
      await expand("deviceRecoveryDetails");
      await click("saveRecoveryCopyBtn");
    }
    await add("D12346");
    await click("saveCloudBtn");
    const cloudCodes = () => cloud.row.payload.entries.map(row => row.code);
    assert.deepEqual(cloudCodes(), ["D12345", "D12346"]);
    if (backup) {
      await click("toggleImportPanelBtn");
      await id("backupFileInput").setInputFiles({ name: "older.json", mimeType: "application/json", buffer: backup });
      await page.waitForFunction(() => pendingImport?.canApply);
      await click("applyImportBtn");
    } else {
      await click("restoreLastChangeBtn");
    }
    assert.deepEqual(await codes(), ["D12345"]);
    assert.deepEqual(cloud.calls, ["save"]);
    for (const reopen of [false, true]) {
      if (reopen) {
        await page.reload();
        await page.waitForFunction(() => auditStorageReady);
        await expand("auditDocumentDetails");
      }
      cloud.overwritePrompt = "";
      await click("saveCloudBtn");
      assert.match(cloud.overwritePrompt, /OVERWRITE/);
      assert.deepEqual(cloudCodes(), ["D12345", "D12346"]);
      assert.deepEqual(await codes(), ["D12345"]);
    }
    cloud.allowOverwrite = true;
    await click("saveCloudBtn");
    assert.deepEqual(cloudCodes(), ["D12345"]);
    assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
  });
}

for (const readable of [true, false]) {
  test("Excel export of a restored photo " + (readable ? "converts GIF without changing the backup" : "stops before locking on unreadable data"), async t => {
    const { page, id, add, expand, click, download, cloud } = await setup(t);
    await add("D42101");
    await add("D42102");
    await expand("auditBackupDetails");
    const backup = JSON.parse(await download("downloadFullAuditBackupBtn"));
    const png = await page.evaluate(() => document.createElement("canvas").toDataURL());
    const gif = "data:image/gif;base64," + (readable ? "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==" : "AA==");
    backup.entries[0].photoDataUrl = png;
    backup.entries[1].photoDataUrl = gif;
    await click("toggleImportPanelBtn");
    await id("backupFileInput").setInputFiles({
      name: "photos.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(backup))
    });
    await page.waitForFunction(() => pendingImport?.canApply);
    await click("applyImportBtn");
    await page.waitForFunction(() => !pendingImport && !auditWritePending);
    if (readable) {
      const bytes = await download("finalExportBtn");
      await page.waitForFunction(() => editLocked && !exportInProgress);
      const media = await page.evaluate(async file => {
        const zip = await JSZip.loadAsync(file, { base64: true });
        const images = zip.file(/^xl\/media\/inventory-photo-/);
        return Promise.all(images.map(image => image.async("base64")));
      }, bytes.toString("base64"));
      assert.equal(media.length, 2);
      assert.equal(media[0], png.split(",")[1]);
      assert.match(media[1], /^\/9j\//);
    } else {
      const downloads = [];
      page.on("download", file => downloads.push(file.suggestedFilename()));
      await expand("completionPanel");
      await click("finalExportBtn");
      await page.waitForFunction(() => !exportInProgress);
      assert.match(await id("auditExportStatus").innerText(), /could not read or convert.*D42102/i);
      assert.equal(await page.evaluate(() => editLocked), false);
      assert.ok(await id("finalExportBtn").isEnabled());
      assert.deepEqual(downloads, []);
    }
    await expand("auditDocumentDetails");
    await expand("auditBackupDetails");
    const after = JSON.parse(await download("downloadFullAuditBackupBtn"));
    assert.deepEqual(after.entries.map(row => row.photoDataUrl), [png, gif]);
    assert.deepEqual(cloud.calls, []);
  });
}

test("a locked ZM audit with no source size round-trips through an optional backup after reopening", async t => {
  const { page, id, expand, add, download } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "unit-numbers.csv", mimeType: "text/csv", buffer: Buffer.from("Unit Number\nZM1234\nD12345\n")
  });
  await page.waitForFunction(() => occupiedMaster.codes.length === 2 && !auditWritePending);
  await add("D12345");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !exportInProgress);
  await expand("finishClearDetails");
  const backup = await download("finishDownloadBtn");
  const original = JSON.parse(backup).occupiedMaster;
  assert.deepEqual(original.items[1], { code: "ZM1234", type: "ZM", rawType: "" });
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  await expand("auditDocumentDetails");
  await expand("finishClearDetails");
  assert.deepEqual(await page.evaluate(() => occupiedMaster), original);
  await checkOptionalBackup(page, backup);
  const copies = await page.evaluate(data => {
    const settings = cloudSettings();
    const row = { sync_key: settings.syncName, updated_at: data.exportedAt,
      payload: { syncType: "monthlyOccupiedList", auditPreset: settings.key, listVersion: 1, occupiedMaster: data.occupiedMaster } };
    return [dataFromJsonBackup(data).occupiedMaster, readLegacyInventoryList(data.occupiedMaster),
      validatedCloudData(row, settings, settings.syncName).occupiedMaster];
  }, JSON.parse(backup));
  for (const copy of copies) assert.deepEqual(copy, original);
});

test("duplicate scan columns cannot silently replace a container number in CSV or Excel", async t => {
  const { page, id, expand, click, add, codes } = await setup(t);
  await add("D12345");
  await expand("auditBackupDetails");
  await click("toggleImportPanelBtn");
  await click("switchImportBtn");
  const rows = [
    ["Container Number", "Container Size", "Container Condition", "Container Status", "Date/Time Entered", " container NUMBER "],
    ["D12346", "12 ft", "Good", "Built", "2026-12-12", "D12347"]
  ];
  const xlsx = await page.evaluate(rows => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Scanned Units");
    return XLSX.write(wb, { type: "base64", bookType: "xlsx" });
  }, rows);
  for (const file of [
    { name: "ambiguous.csv", mimeType: "text/csv", buffer: Buffer.from(rows.map(row => row.join(",")).join("\n")) },
    { name: "ambiguous.xlsx", mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", buffer: Buffer.from(xlsx, "base64") }
  ]) {
    await id("backupFileInput").setInputFiles(file);
    await page.waitForFunction(() => pendingImport || /import preview failed/i.test(selectedFileInfo.textContent));
    assert.match(await id("selectedFileInfo").textContent(), /duplicate.*container number/i);
    assert.ok(await id("applyImportBtn").isDisabled());
    await click("clearFileBtn");
    assert.deepEqual(await codes(), ["D12345"]);
  }
});

test("decimal sizes and ranges cannot create false matches from partial SiteLink lengths", async t => {
  const { page, id, add } = await setup(t);
  await id("occupiedFileInput").setInputFiles({
    name: "sizes.csv", mimeType: "text/csv",
    buffer: Buffer.from("Unit Number,Unit Size,Type\nD12345,12.8 ft,\nD12346,12-16 FT,\nD12347,8 FT / 16,Occupied 12 ft\n")
  });
  await page.waitForFunction(() => inventoryColumnPicker || occupiedMaster.codes.length === 3 && !auditWritePending);
  assert.ok(await id("inventoryColumnPicker").isHidden());
  await add("D12345");
  await add("D12346");
  await add("D12347");
  assert.deepEqual(await page.evaluate(() => {
    const sheet = buildAuditWorkbook().Sheets["Audit Comparison"];
    return [sheet.G2.v, sheet.G3.v, sheet.G4.v, expectedOccupiedSizeForCode("D12347")];
  }), ["SIZE NOT CHECKED", "SIZE NOT CHECKED", "MATCH", "12 ft"]);
});

test("a restored cloud history version needs a separate overwrite confirmation even after reopening", {
  skip: !require("node:module").stripTypeScriptTypes && "The TypeScript cloud handler requires Node 24+"
}, async t => {
  const { page, id, add, click, expand, codes, cloud } = await setup(t);
  const db = require("./mock-cloud.cjs").mockCloud("0000");
  cloud.handler = db.handle;
  const current = () => db.secure.get("TAMPA_MONTHLY_AUDIT_FULL_AUDIT");
  await add("D44001");
  await click("saveCloudBtn");
  await add("D44002");
  await click("saveCloudBtn");
  const latest = structuredClone(current());
  assert.deepEqual(latest.payload.entries.map(entry => entry.code), ["D44001", "D44002"]);
  await expand("auditBackupDetails");
  await expand("cloudHistoryDetails");
  await click("refreshCloudHistoryBtn");
  await id("cloudHistorySelect").selectOption({ index: 1 });
  cloud.cancel = true;
  await click("loadCloudHistoryBtn");
  assert.deepEqual(await codes(), ["D44001", "D44002"]);
  assert.deepEqual(current(), latest);
  cloud.cancel = false;
  await click("loadCloudHistoryBtn");
  assert.deepEqual(await codes(), ["D44001"]);
  assert.deepEqual(current(), latest);
  for (const reopen of [false, true]) {
    if (reopen) {
      await page.reload();
      await page.waitForFunction(() => auditStorageReady);
      await expand("auditDocumentDetails");
      await add("D44003");
    }
    cloud.overwritePrompt = "";
    await click("saveCloudBtn");
    assert.match(cloud.overwritePrompt, /OVERWRITE/);
    assert.deepEqual(current(), latest);
    assert.deepEqual(await codes(), reopen ? ["D44001", "D44003"] : ["D44001"]);
  }
  cloud.allowOverwrite = true;
  await click("saveCloudBtn");
  assert.deepEqual(current().payload.entries.map(entry => entry.code), ["D44001", "D44003"]);
  assert.equal(await id("cloudSaveBadge").textContent(), "Saved to Cloud");
});

for (const kind of ["full restore", "entries spreadsheet", "legacy list"]) {
  test("file import controls stay busy through the safety copy and write for " + kind, async t => {
    const { page, id, expand, click, add, codes, download, idle, cloud } = await setup(t);
    await add("D10210");
    await expand("auditBackupDetails");
    const file = kind === "full restore"
      ? { name: "audit.json", mimeType: "application/json", buffer: await download("downloadFullAuditBackupBtn") }
      : kind === "entries spreadsheet"
        ? { name: "entries.csv", mimeType: "text/csv", buffer: Buffer.from(
          "Container Number,Container Size,Container Condition,Container Status,Date/Time Entered\nD10212,16 ft,Good,Built,2026-01-01") }
        : { name: "transfer.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({
          transferType: "monthlyOccupiedSetup", occupiedMaster: { codes: ["D10213"] }
        })) };
    await add("D10211");
    await click("toggleImportPanelBtn");
    if (kind === "entries spreadsheet") await click("switchImportBtn");
    const preview = async () => {
      await id("backupFileInput").setInputFiles(file);
      await page.waitForFunction(() => pendingImport?.canApply);
    };
    await preview();
    await click("cancelImportBtn");
    assert.ok(await id("importPreviewPanel").isHidden());
    assert.deepEqual(await codes(), ["D10210", "D10211"]);
    await preview();
    if (kind === "full restore") {
      cloud.cancel = true;
      await click("applyImportBtn");
      cloud.cancel = false;
      assert.deepEqual(await codes(), ["D10210", "D10211"]);
      assert.ok(await id("cancelImportBtn").isEnabled());
    }
    const pauseWrite = method => page.evaluate(method => {
      const write = inventoryStorage[method];
      inventoryStorage[method] = (...args) => new Promise((resolve, reject) => {
        window.releaseImportWrite = fail => {
          inventoryStorage[method] = write;
          delete window.releaseImportWrite;
          if (fail) reject(new Error("No space"));
          else resolve(write(...args));
        };
      });
    }, method);
    const busy = async () => {
      await page.waitForFunction(() => auditWritePending && window.releaseImportWrite);
      await page.evaluate(() => render());
      assert.equal(await id("importPreviewPanel").getAttribute("aria-busy"), "true");
      for (const key of ["applyImportBtn", "cancelImportBtn", "downloadBeforeImportBtn", "toggleImportPanelBtn"]) {
        assert.ok(await id(key).isDisabled(), key);
      }
    };
    const copies = () => page.evaluate(() => inventoryStorage.getRecoveryCopies(activeCloudPresetKey));
    await page.evaluate(async () => {
      for (let i = 0; i < 5; i++) {
        if (!await saveRecoverySnapshot("PRIOR " + i)) throw new Error("Could not seed recovery history");
      }
    });
    const prior = await copies();
    assert.equal(prior.length, 5);
    await pauseWrite("writeAudit");
    await id("applyImportBtn").click();
    await busy();
    await page.evaluate(() => window.releaseImportWrite(true));
    await idle();
    assert.deepEqual(await codes(), ["D10210", "D10211"]);
    assert.deepEqual(await copies(), prior);
    assert.ok(await id("applyImportBtn").isEnabled());
    assert.ok(await id("cancelImportBtn").isEnabled());
    await pauseWrite("writeAudit");
    await id("applyImportBtn").click();
    await busy();
    await page.evaluate(() => window.releaseImportWrite(false));
    await idle();
    const after = await copies();
    assert.deepEqual(after.slice(1), prior.slice(0, 4));
    const kept = await page.evaluate(id => inventoryStorage.readRecoveryCopy(activeCloudPresetKey, id), after[0].id);
    assert.deepEqual(kept.entries.map(row => row.code), ["D10210", "D10211"]);
    assert.ok(await id("importPreviewPanel").isHidden());
    assert.ok(await id("toggleImportPanelBtn").isEnabled());
    assert.ok(await id("downloadFullAuditBackupBtn").isEnabled());
    await page.reload();
    await page.waitForFunction(() => auditStorageReady);
    assert.deepEqual(await codes(), kind === "full restore" ? ["D10210"]
      : kind === "entries spreadsheet" ? ["D10210", "D10211", "D10212"] : ["D10210", "D10211"]);
    if (kind === "legacy list") assert.deepEqual(await page.evaluate(() => occupiedMaster.codes), ["D10213"]);
  });
}

async function supplyCameraPhoto({ page, click }, button, expectedInput) {
  const image = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), click(button)]);
  assert.equal(await chooser.element().getAttribute("id"), expectedInput);
  assert.equal(await chooser.element().getAttribute("capture"), "environment");
  await chooser.setFiles({ name: "camera.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
}

test("Big Entry persists all inspection combinations and keeps the two audit types separate", async t => {
  const { page, id, add, click, codes, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  await click("entryModeBtn");
  const expected = [];
  for (const size of ["8 ft", "12 ft", "16 ft", "ZM", "SHELL", "TR"]) {
    await id("containerSize").selectOption(size);
    for (const condition of ["Good", "Bad"]) {
      await page.locator('label.option-pill').filter({ hasText: condition }).tap();
      for (const status of ["Built", "Flat"]) {
        await page.locator('label.option-pill').filter({ hasText: status }).tap();
        const code = "D" + (81000 + expected.length);
        await add(code);
        expected.push([code, size, condition, status]);
      }
    }
  }
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await page.evaluate(() => entries.map(e => [e.code, e.size, e.condition, e.status])), expected);
  await click("entryModeBtn");
  await id("cloudPreset").selectOption("tampa_vacant");
  assert.deepEqual(await codes(), []);
  await add("D82000");
  await id("cloudPreset").selectOption("tampa");
  assert.deepEqual(await codes(), expected.map(row => row[0]));
  assert.deepEqual(cloud.calls, []);
});

test("every keypad button works and a photo on a deleted row returns with its entry", async t => {
  const { page, id, expand, click, codes, cloud } = await setup(t, { isMobile: true, hasTouch: true });
  await expand("containerEntryDetails");
  await click("toggleContainerKeyboardBtn");
  const key = name => id("containerKeyboard").getByRole("button", { name, exact: true }).tap();
  for (const group of ["DSBCM", "PRTZ", "01234", "56789"]) {
    for (const char of group) await key(char);
    assert.equal(await id("containerInput").inputValue(), group);
    await key("Backspace");
    assert.equal(await id("containerInput").inputValue(), group.slice(0, -1));
    await key("Clear");
    assert.equal(await id("containerInput").inputValue(), "");
  }
  for (const char of "D88007") await key(char);
  assert.deepEqual(await id("containerInput").evaluate(field => [
    field.value, document.activeElement === field, field.inputMode, field.selectionStart, field.selectionEnd
  ]), ["D88007", true, "none", 6, 6]);
  await key("Enter");
  await page.waitForFunction(() => entries.length === 1 && !auditWritePending);
  await click("toggleContainerKeyboardBtn");
  assert.equal(await id("containerInput").getAttribute("inputmode"), "text");
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Delete D88007", exact: true }).click();
  assert.deepEqual(await codes(), ["D88007"]);
  await click("confirmDeleteBtn");
  await expand("deletedEntriesDetails");
  await supplyCameraPhoto({
    page, click: name => page.getByRole("button", { name, exact: true }).click()
  }, "Take Photo for deleted D88007", "unitPhotoInput");
  await page.waitForFunction(() => !attachingPhoto && deletedEntries[0]?.photoDataUrl);
  const photo = await page.evaluate(() => deletedEntries[0].photoDataUrl);
  cloud.cancel = true;
  await page.getByRole("button", { name: "Replace Photo for deleted D88007" }).click();
  assert.match(cloud.lastConfirmation, /replace.*photo/i);
  cloud.cancel = false;
  await page.getByRole("button", { name: "Restore D88007" }).click();
  await page.waitForFunction(() => entries.length === 1 && !auditWritePending);
  await page.locator("#deletedEntriesDetails .back-to-review").click();
  assert.equal(await page.evaluate(() => document.activeElement.closest("details")?.id), "inventoryAuditDetails");
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D88007"]);
  assert.equal(await page.evaluate(() => entries[0].photoDataUrl), photo);
  assert.deepEqual(cloud.calls, []);
});

test("phone photo buttons target the last and edited entries and canceling deletion keeps both photos", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, add, expand, click, codes, cloud } = device;
  await add("D88001");
  await add("D88002");
  await supplyCameraPhoto(device, "takeUnitPhotoBtn", "unitPhotoInput");
  await page.waitForFunction(() => !attachingPhoto && entries[1].photoDataUrl);
  assert.equal(await page.evaluate(() => Boolean(entries[0].photoDataUrl)), false);
  await expand("activeEntriesDetails");
  await page.getByRole("button", { name: "Edit D88001", exact: true }).click();
  // On a small phone the editor focuses the code field above the photo action.
  // Scroll down to the actual button before attempting a single tap.
  await id("editPhotoBtn").scrollIntoViewIfNeeded();
  await supplyCameraPhoto(device, "editPhotoBtn", "unitPhotoInput");
  await page.waitForFunction(() => !attachingPhoto && entries[0].photoDataUrl);
  await click("cancelEditBtn");
  await page.getByRole("button", { name: "Delete D88001", exact: true }).click();
  await click("cancelDeleteBtn");
  assert.ok(await id("deleteConfirmPanel").isHidden());
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D88001", "D88002"]);
  assert.ok(await page.evaluate(() => entries.every(row => row.photoDataUrl) && !deletedEntries.length));
  assert.deepEqual(cloud.calls, []);
});

for (const interruption of ["stalled delete", "failed delete", "another tab's later edit"]) {
  test("camera confirmation survives interrupted legacy cleanup " + interruption, async t => {
    const device = await setup(t, { isMobile: true, hasTouch: true });
    const { page, id, click, codes, cloud } = device;
    await click("entryModeBtn");
    const legacy = await seedLegacyCameraDraft(page, "D50004");
    await click("ocrResumeDraftBtn");
    await page.waitForFunction(() => ocrCropState?.stored && !ocrPhotoRequest);
    assert.equal(await id("ocrReviewInput").inputValue(), "D50004");
    await page.evaluate(({ legacy, interruption }) => {
      const write = changeOcrDraft;
      window.scanWrites = 0;
      changeOcrDraft = async (key, expected, replacement) => {
        window.scanWrites++;
        if (replacement) throw new Error("A correction must never be persisted");
        window.cleanupStarted = true;
        if (interruption === "stalled delete") return new Promise(() => {});
        if (interruption === "failed delete") throw new Error("Storage unavailable");
        // Simulate another tab writing its own revision just before cleanup.
        const next = { ...legacy, revision: legacy.revision + 1, writer: "other-tab", reviewCode: "D50005" };
        window.otherTabSaved = await write(key, expected, next);
        return write(key, expected, null);
      };
    }, { legacy, interruption });
    await id("ocrReviewInput").fill("D50003");
    assert.equal(await page.evaluate(() => window.scanWrites), 0);
    assert.deepEqual(await page.evaluate(() => readOcrDraft(activeCloudPresetKey)), legacy);
    await click("ocrUseVerifiedBtn");
    await page.waitForFunction(() => !auditWritePending && entries.length === 1 && window.cleanupStarted);
    const other = interruption === "another tab's later edit";
    if (interruption !== "stalled delete") await page.waitForFunction(() => !ocrSavingEntry);
    if (other) assert.ok(await page.evaluate(() => window.otherTabSaved));
    assert.equal(await page.evaluate(() => window.scanWrites), 1);
    await page.reload();
    await page.locator("#inventoryApp:not([inert])").waitFor();
    assert.deepEqual(await codes(), ["D50003"]);
    if (other) {
      await click("ocrResumeDraftBtn");
      await page.waitForFunction(() => ocrCropState?.stored && !ocrPhotoRequest);
      assert.equal(await id("ocrReviewInput").inputValue(), "D50005");
    } else {
      assert.ok(await id("ocrResumeDraftBtn").isHidden());
      await reviewCameraCode(device, "D50006");
      assert.deepEqual(await codes(), ["D50003", "D50006"]);
    }
    assert.deepEqual(cloud.calls, []);
  });
}

test("Big Entry keeps corrections only until the crop moves or the page closes", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, click, codes } = device;
  await click("entryModeBtn");
  await supplyCameraPhoto(device, "scanContainerOcrBtn", "ocrPhotoInput");
  await page.waitForFunction(() => ocrCropState?.stored === false && !ocrPhotoRequest);
  const canvas = id("ocrCropCanvas");
  await page.evaluate(() => showOcrReview("D12345", "Verify before saving", "warning"));
  await id("ocrReviewInput").fill("D12347");
  await page.waitForFunction(() => !ocrCropState.draftPending);

  // At 1× the whole photo fits. Neither action can actually shift the crop.
  await canvas.press("ArrowLeft");
  await canvas.scrollIntoViewIfNeeded();
  const box = await canvas.boundingBox();
  await page.mouse.move(box.x + 60, box.y + 60);
  await page.mouse.down();
  await page.mouse.move(box.x + 65, box.y + 60);
  await page.mouse.up();
  await page.waitForFunction(() => !ocrCropState.draftPending);
  assert.equal(await id("ocrReviewInput").inputValue(), "D12347");
  await assertNoScanDraft(page);

  await click("ocrZoomInBtn");
  await page.evaluate(() => showOcrReview("D12347", "Verify before saving", "warning"));
  await canvas.press("ArrowRight");
  await page.waitForFunction(() => !ocrCropState.draftPending);
  assert.ok(await page.evaluate(() => ocrCropState.offsetX > 0));
  assert.ok(await id("ocrReviewPanel").isHidden());
  await assertNoScanDraft(page);
  await page.evaluate(() => showOcrReview("D12347", "Verify before saving", "warning"));
  await page.reload();
  await page.waitForFunction(() => auditStorageReady && !document.getElementById("inventoryApp").inert);
  await assertNoScanDraft(page);
  assert.ok(await id("ocrResumeDraftBtn").isHidden());
  assert.ok(await id("ocrCropPanel").isHidden());
  assert.equal(await id("containerInput").inputValue(), "");
  assert.deepEqual(await codes(), []);
});

test("Big Entry camera zoom returns to baseline and discarding a reopened draft requires confirmation", async t => {
  const device = await setup(t, { isMobile: true, hasTouch: true });
  const { page, id, add, expand, click, codes, cloud } = device;
  await add("D88003");
  await click("entryModeBtn");
  await supplyCameraPhoto(device, "scanContainerOcrBtn", "ocrPhotoInput");
  await page.waitForFunction(() => ocrCropState?.stored === false && !ocrPhotoRequest);
  assert.ok(await id("ocrZoomOutBtn").isDisabled());
  await click("ocrZoomInBtn");
  assert.ok(await page.evaluate(() => ocrCropState.zoom > 1));
  await click("ocrZoomOutBtn");
  assert.equal(await page.evaluate(() => ocrCropState.zoom), 1);
  assert.ok(await id("ocrZoomOutBtn").isDisabled());
  await page.waitForFunction(() => !ocrCropState.draftPending);
  await assertNoScanDraft(page);
  await seedLegacyCameraDraft(page);
  await page.reload();
  await page.waitForFunction(() => auditStorageReady && storedOcrDraft && ocrCropPanel.hidden);
  await expand("containerEntryDetails");
  cloud.cancel = true;
  await click("ocrDiscardDraftBtn");
  assert.match(cloud.lastConfirmation, /discard the unfinished scan/i);
  assert.ok(await id("ocrResumeDraftBtn").isVisible());
  cloud.cancel = false;
  await click("ocrDiscardDraftBtn");
  await page.waitForFunction(() => !storedOcrDraft && ocrDraftActions.hidden);
  assert.equal(await page.evaluate(async () => Boolean(await readOcrDraft(activeCloudPresetKey))), false);
  assert.deepEqual(await codes(), ["D88003"]);
  assert.deepEqual(cloud.calls, []);
});

test("entry sync saves on tap and locked audit navigation waits for a separate upload", async t => {
  const { page, click, add, download, cloud, id } = await setup(t, { isMobile: true, hasTouch: true });
  await add("D88004");
  await click("entrySyncBtn");
  assert.deepEqual(cloud.calls, ["save"]);
  assert.equal(cloud.row.payload.entries[0].code, "D88004");
  await click("computerViewBtn");
  await download("finalExportBtn");
  await page.waitForFunction(() => editLocked && !auditWritePending);
  await click("finishCloudBtn");
  assert.ok(await id("saveCloudBtn").isVisible());
  assert.equal(await page.evaluate(() => document.activeElement.id), "saveCloudBtn");
  assert.deepEqual(cloud.calls, ["save"]);
});

test("read-only damaged audits block row changes and repair archives the exact original", async t => {
  const { page, click, id, expand, download, codes, cloud } = await setup(t, { isMobile: true, hasTouch: true }, () => {
    const record = { code: "D88005", sequence: 1, size: "12 ft", condition: "Good", status: "Built",
      timestamp: "2026-12-12T00:20:00.000Z", notes: "CHECK SEAL" };
    localStorage.setItem("warehouse_inventory_entries_v4_tampa", JSON.stringify([record, { sequence: 2, code: "X" }]));
    localStorage.setItem("warehouse_inventory_deleted_entries_v4_tampa", JSON.stringify([
      { ...record, sequence: 3, code: "D88006", deletedAt: "2026-12-12T00:21:00.000Z" }
    ]));
  });
  assert.ok(await id("auditDamagePanel").isVisible());
  for (const [section, list, count] of [["activeEntriesDetails", "list", 3], ["deletedEntriesDetails", "deletedList", 2]]) {
    await expand(section);
    await id(list).locator("button").first().waitFor();
    assert.equal(await id(list).locator("button:disabled").count(), count);
  }
  const original = JSON.parse(await download("downloadDamagedAuditBtn"));
  const recovered = JSON.parse(await download("downloadRecoveredAuditBtn"));
  assert.deepEqual(recovered.entries.map(row => row.code), ["D88005"]);
  assert.deepEqual(recovered.deletedEntries.map(row => row.code), ["D88006"]);
  assert.equal(JSON.parse(original.values.warehouse_inventory_entries_v4_tampa)[1].code, "X");
  cloud.cancel = true;
  await click("repairAuditBtn");
  assert.ok(await id("auditDamagePanel").isVisible());
  cloud.cancel = false;
  await click("repairAuditBtn");
  assert.ok(await id("auditDamagePanel").isHidden());
  assert.equal(await id("list").locator("button:enabled").count(), 3);
  assert.ok(await id("saveCloudBtn").isEnabled());
  assert.ok(await id("toggleImportPanelBtn").isEnabled());
  await page.reload();
  await page.waitForFunction(() => auditStorageReady);
  assert.deepEqual(await codes(), ["D88005"]);
  await expand("auditDocumentDetails");
  await expand("auditBackupDetails");
  assert.deepEqual(JSON.parse(await download("downloadOriginalAuditBtn")), original);
  assert.deepEqual(cloud.calls, []);
});
