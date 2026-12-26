// node --test tests/device-reset.test.cjs. Only synthetic records and isolated browser contexts.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, firefox, webkit, devices } = require("playwright");
const engine = process.env.INVENTORY_FIREFOX === "1" ? firefox :
  process.env.INVENTORY_WEBKIT === "1" ? webkit : chromium;
const root = path.resolve(__dirname, "..");
const app = "http://127.0.0.1:5188/";
const worker = fs.readFileSync(path.join(root, "service-worker.js"), "utf8");
const assets = JSON.parse(worker.match(/const APP_PATHS = (\[[\s\S]*?\]);/)[1]);
const files = new Map(assets.map(file => [new URL(file, app).href, file === "./" ? "index.html" : file.split("?")[0]]));
let browser;

before(async () => {
  browser = await engine.launch(engine === chromium ? { executablePath: process.env.INVENTORY_BROWSER || undefined } : {});
});
after(async () => browser?.close());

async function openApp(t, phone = true) {
  const profile = phone ? { ...devices["iPhone 15"] } : { viewport: { width: 390, height: 844 } };
  if (engine === firefox) delete profile.isMobile;
  const context = await browser.newContext({ ...profile, serviceWorkers: "block" });
  const errors = [];
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await context.route("**/*", route => {
    const request = route.request();
    const file = files.get(request.url());
    if (file && request.method() === "GET") return route.fulfill({ path: path.join(root, file) });
    errors.push("Unexpected request " + request.method() + " " + request.url());
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("download", file => errors.push("Unexpected export " + file.suggestedFilename()));
  const dialogs = { accept: true, messages: [] };
  page.on("dialog", dialog => {
    dialogs.messages.push(dialog.message());
    if (dialog.type() !== "confirm") errors.push(dialog.message());
    return dialogs.accept ? dialog.accept() : dialog.dismiss();
  });
  await page.goto(app);
  const ready = () => page.locator("#inventoryApp:not([inert])").waitFor();
  await ready();
  async function reopen() {
    await page.reload();
    await ready();
  }
  async function expand(id) {
    const panel = page.locator("#" + id);
    if (!await panel.evaluate(el => el.open)) await panel.locator(":scope > summary").click();
    // The toggle event populates the selected audit and warnings asynchronously.
    if (id === "deviceResetDetails") await page.locator("#deviceResetAudit").waitFor({ state: "visible" });
  }
  async function reset() {
    await expand("deviceResetDetails");
    await page.fill("#deviceResetConfirm", "CLEAR");
    await page.click("#deviceResetBtn");
    await page.waitForFunction(() => !auditWritePending && !finishClearInProgress && !deviceResetConfirm.value);
  }
  async function recover() {
    for (const section of ["auditDocumentDetails", "auditBackupDetails", "deviceRecoveryDetails"]) await expand(section);
    const [copy] = await history(page);
    assert.equal(copy.recoveryReason, "BEFORE DEVICE RESET");
    assert.equal(await page.inputValue("#localRecoverySelect"), String(copy.id));
    await page.click("#restoreLastChangeBtn");
    await page.waitForFunction(() => !localRecoveryWorking && !auditWritePending);
    await reopen();
  }
  return { page, dialogs, expand, reopen, reset, recover };
}

// Add a deleted record, photo and a stored scan from an earlier release to a synthetic audit.
async function seed({ page, expand }, preset, code) {
  await page.selectOption("#cloudPreset", preset);
  await page.setInputFiles("#occupiedFileInput", {
    name: preset === "tampa" ? "Occupied.csv" : "Vacant.csv", mimeType: "text/csv",
    buffer: Buffer.from("Unit Number,Size\n" + code + ",12\n")
  });
  await page.waitForFunction(value => occupiedMaster.codes[0] === value && !auditWritePending, code);
  await expand("containerEntryDetails");
  await page.fill("#notesInput", "INSPECT " + code);
  await page.fill("#containerInput", code);
  await page.click("#addBtn");
  await page.waitForFunction(() => entries.length === 1 && !auditWritePending);
  await page.evaluate(async () => {
    const photo = document.createElement("canvas").toDataURL();
    entries[0].photoDataUrl = photo;
    deletedEntries.push(normalizeDeleted({ ...entries[0], sequence: 2, code: "D10102" }));
    nextSequence = 3;
    if (!await saveEntries()) throw new Error("Test entries were not saved");
    const draft = {
      presetKey: activeCloudPresetKey, id: "scan-" + activeCloudPresetKey, revision: 0, dataUrl: photo,
      orientation: ocrCropOrientation, zoom: 1, offsetX: 0, offsetY: 0, reviewCode: "D20202"
    };
    if (!await changeOcrDraft(activeCloudPresetKey, null, draft)) throw new Error("Test scan was not saved");
    await refreshStoredOcrDraft();
  });
  await page.fill("#containerInput", "D55667");
  await page.fill("#notesInput", "NEXT " + code);
}

const state = page => page.evaluate(async () => {
  const scan = await readOcrDraft(activeCloudPresetKey);
  return {
    preset: activeCloudPresetKey, entries, deletedEntries, occupiedMaster, nextSequence, editLocked,
    form: entryFormValues(), scan: scan && { photo: scan.dataUrl, code: scan.reviewCode }
  };
});
const history = page => page.evaluate(() => inventoryStorage.getRecoveryCopies(activeCloudPresetKey));

test("a phone reset clears only the selected audit, survives reopening and restores from the new device copy", async t => {
  const device = await openApp(t);
  const { page, expand, dialogs, reset, reopen } = device;
  await seed(device, "tampa_vacant", "D71001");
  const vacant = await state(page);
  const vacantHistory = await history(page);
  await seed(device, "tampa", "D72001");
  const occupied = await state(page);
  const historyBefore = await history(page);
  dialogs.messages.length = 0;
  await expand("deviceResetDetails");
  assert.match(await page.innerText("#deviceResetAudit"), /tampa occupied/i);
  assert.match(await page.innerText("#deviceResetWarning"), /not been saved to the cloud/i);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  assert.ok(await page.locator("#deviceResetBtn").isDisabled());
  await page.fill("#deviceResetConfirm", "CLEA");
  assert.ok(await page.locator("#deviceResetBtn").isDisabled());
  dialogs.accept = false;
  await reset();
  assert.match(dialogs.messages.join(" "), /tampa occupied/i);
  assert.match(dialogs.messages.join(" "), /cloud/i);
  assert.deepEqual(await state(page), occupied);
  assert.deepEqual(await history(page), historyBefore);

  // A confirmation entered on one audit must never carry over to the other.
  await expand("deviceResetDetails");
  await page.fill("#deviceResetConfirm", "CLEAR");
  await page.selectOption("#cloudPreset", "tampa_vacant");
  await expand("deviceResetDetails");
  assert.equal(await page.inputValue("#deviceResetConfirm"), "");
  assert.ok(await page.locator("#deviceResetBtn").isDisabled());
  await page.selectOption("#cloudPreset", "tampa");
  dialogs.accept = true;
  await reset();
  await reopen();
  const cleared = await state(page);
  assert.equal(cleared.preset, "tampa");
  assert.deepEqual(cleared.entries, []);
  assert.deepEqual(cleared.deletedEntries, []);
  assert.deepEqual(cleared.occupiedMaster.codes, []);
  assert.deepEqual(cleared.occupiedMaster.rawRows, []);
  assert.equal(cleared.form.containerNumber, "");
  assert.equal(cleared.form.notes, "");
  assert.equal(cleared.scan, null);
  assert.equal(cleared.nextSequence, 1);
  assert.equal(cleared.editLocked, false);
  await page.selectOption("#cloudPreset", "tampa_vacant");
  assert.deepEqual(await state(page), vacant);
  assert.deepEqual(await history(page), vacantHistory);
  await page.selectOption("#cloudPreset", "tampa");
  await device.recover();
  assert.deepEqual(await state(page), occupied);
});

test("a phone can clear a draft alone offline and recover it without a saved entry or export", async t => {
  const { page, expand, reset, reopen, recover } = await openApp(t);
  await expand("containerEntryDetails");
  await page.fill("#notesInput", "CHECK NEXT LABEL");
  await expand("auditGuide");
  await page.click("#computerViewBtn");
  assert.ok(await page.locator("#deviceResetDetails").isHidden());
  await page.click("#phoneViewBtn");
  const before = await state(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { value: false });
    window.dispatchEvent(new Event("offline"));
  });
  await reset();
  await reopen();
  assert.equal(await page.inputValue("#notesInput"), "");
  await recover();
  assert.deepEqual(await state(page), before);
});

test("failed device-copy verification preserves the working audit, drafts and recovery history offline", async t => {
  const device = await openApp(t);
  const { page, reset, reopen } = device;
  await seed(device, "tampa_vacant", "D73001");
  const before = await state(page);
  const copies = await history(page);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "onLine", { value: false });
    window.dispatchEvent(new Event("offline"));
    // Drop one photo from the persisted copy, without changing the in-memory audit.
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (record) {
      if (this.name !== "recoveryCopies") return add.apply(this, arguments);
      window.damagedRecovery = true;
      const copy = structuredClone(record);
      copy.backup.entries[0].photoDataUrl = "";
      return add.call(this, copy);
    };
  });
  await reset();
  assert.ok(await page.evaluate(() => window.damagedRecovery));
  assert.ok(await page.locator("#deviceResetFeedback").isVisible());
  assert.deepEqual(await state(page), before);
  assert.deepEqual(await history(page), copies);
  await reopen();
  assert.deepEqual(await state(page), before);
  assert.deepEqual(await history(page), copies);
});

test("phone view alone cannot enable a device reset on a narrow desktop", async t => {
  const device = await openApp(t, false);
  const { page, expand } = device;
  await seed(device, "tampa", "D74001");
  const before = await state(page);
  assert.ok(await page.locator("#deviceResetDetails").isHidden());
  await expand("auditGuide");
  await page.click("#phoneViewBtn");
  assert.equal(await page.getAttribute("#phoneViewBtn", "aria-pressed"), "true");
  assert.ok(await page.locator("#deviceResetDetails").isHidden());
  assert.deepEqual(await state(page), before);
});

test("a reset that loses its draft cleanup still permits retyping the same number", async t => {
  const { page, expand, reset, reopen } = await openApp(t);
  await expand("containerEntryDetails");
  await page.fill("#containerInput", "D74123");
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === entryFormStateStorageKey() && !JSON.parse(value).containerNumber) {
        throw new DOMException("Full", "QuotaExceededError");
      }
      return set.apply(this, arguments);
    };
  });
  await reset();
  assert.equal(await page.inputValue("#containerInput"), "");
  await page.fill("#containerInput", "D74123");
  await reopen();
  assert.equal(await page.inputValue("#containerInput"), "D74123");
});

test("changing audits during the draft check cannot redirect a reset", async t => {
  const device = await openApp(t);
  const { page, expand, dialogs, reopen } = device;
  await seed(device, "tampa", "D78101");
  const occupied = await state(page);
  await seed(device, "tampa_vacant", "D78102");
  await expand("deviceResetDetails");
  await page.fill("#deviceResetConfirm", "CLEAR");
  await page.evaluate(() => {
    const original = readOcrDraft;
    readOcrDraft = async key => {
      await new Promise(resolve => { window.finishRead = resolve; });
      readOcrDraft = original;
      return original(key);
    };
  });
  await page.click("#deviceResetBtn");
  await page.waitForFunction(() => !!window.finishRead);
  assert.match(dialogs.messages.at(-1), /Tampa Vacant/i);
  await page.selectOption("#cloudPreset", "tampa");
  assert.equal(await page.inputValue("#cloudPreset"), "tampa_vacant");
  await page.evaluate(() => window.finishRead());
  await page.waitForFunction(() => !finishClearInProgress);
  await reopen();
  assert.deepEqual((await state(page)).entries, []);
  await page.selectOption("#cloudPreset", "tampa");
  assert.deepEqual(await state(page), occupied);
});

test("a phone reset cannot erase a new unconfirmed camera scan or the audit beneath it", async t => {
  const device = await openApp(t);
  const { page, expand, dialogs, reopen } = device;
  await seed(device, "tampa", "D32102");
  const original = await state(page);
  const copies = await history(page);
  // WebKit routes even the local object URL created for this synthetic image.
  await page.route(/^blob:http:\/\/127\.0\.0\.1:5188\//, route => route.continue());
  const image = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.click("#chooseContainerOcrPhotoBtn")]);
  await chooser.setFiles({ name: "label.png", mimeType: "image/png", buffer: Buffer.from(image, "base64") });
  await page.waitForFunction(() => ocrCropState?.stored === false && !ocrPhotoRequest);
  await page.evaluate(() => showOcrReview("D32103", "Check the number.", "warning"));
  dialogs.messages.length = 0;
  await expand("deviceResetDetails");
  await page.fill("#deviceResetConfirm", "CLEAR");
  await page.click("#deviceResetBtn");
  assert.match(await page.innerText("#deviceResetFeedback"), /finish.*scan/i);
  assert.deepEqual(dialogs.messages, []);
  assert.equal(await page.inputValue("#ocrReviewInput"), "D32103");
  assert.deepEqual(await state(page), original);
  assert.deepEqual(await history(page), copies);
  await reopen();
  assert.deepEqual(await state(page), original);
  assert.deepEqual(await history(page), copies);
});

test("legacy camera-only drafts recover their original inspection fields after later changes", async t => {
  const device = await openApp(t);
  const { page, reset, recover, expand } = device;
  await seed(device, "tampa", "D32101");
  await page.fill("#containerInput", "");
  await page.fill("#notesInput", "");
  await page.selectOption("#containerSize", "16 ft");
  await page.locator("label:has([name=containerCondition][value=Bad])").click();
  await page.locator("label:has([name=containerStatus][value=Flat])").click();
  const original = await state(page);
  await reset();
  await expand("containerEntryDetails");
  await page.selectOption("#containerSize", "12 ft");
  await page.locator("label:has([name=containerCondition][value=Good])").click();
  await page.locator("label:has([name=containerStatus][value=Built])").click();
  await recover();
  assert.deepEqual(await state(page), original);
  await page.click("#ocrResumeDraftBtn");
  await page.click("#ocrUseVerifiedBtn");
  await page.waitForFunction(() => !ocrSavingEntry && !auditWritePending && entries.length === 2);
  const saved = (await state(page)).entries[1];
  assert.deepEqual([saved.code, saved.size, saved.condition, saved.status], ["D20202", "16 ft", "Bad", "Flat"]);
});

for (const failure of ["storage failure", "interrupted restore"]) {
  test("the oldest reset copy still contains its camera draft after " + failure, async t => {
    const device = await openApp(t);
    const { page, reset, reopen, expand } = device;
    await seed(device, "tampa_vacant", "D32102");
    await page.fill("#containerInput", "");
    await page.fill("#notesInput", "");
    const original = await state(page);
    await reset();
    await reopen();
    for (const section of ["auditDocumentDetails", "auditBackupDetails", "deviceRecoveryDetails"]) await expand(section);
    for (let i = 0; i < 4; i++) {
      await page.click("#saveRecoveryCopyBtn");
      await page.waitForFunction(() => !localRecoveryWorking && !auditWritePending);
    }
    const copies = await history(page);
    assert.equal(copies.length, 5);
    const target = copies.at(-1);
    assert.equal(target.recoveryReason, "BEFORE DEVICE RESET");
    await page.selectOption("#localRecoverySelect", target.id);
    await page.evaluate(mode => {
      if (mode === "storage failure") {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          if (this.name === "drafts") return this.transaction.abort();
          return put.apply(this, args);
        };
      } else {
        changeOcrDraft = () => {
          window.restoringPhoto = true;
          return new Promise(() => {});
        };
      }
    }, failure);
    await page.click("#restoreLastChangeBtn");
    if (failure === "storage failure") {
      await page.waitForFunction(() => !localRecoveryWorking && !auditWritePending);
      assert.match(await page.innerText("#localRecoveryStatus"), /unfinished work could not be saved/i);
      assert.equal(await page.inputValue("#localRecoverySelect"), target.id);
    } else {
      await page.waitForFunction(() => window.restoringPhoto);
    }
    await reopen();
    const retained = await history(page);
    assert.equal(retained.length, 5);
    assert.ok(retained.some(copy => copy.id === target.id));
    assert.equal((await state(page)).scan, null);
    for (const section of ["auditDocumentDetails", "auditBackupDetails", "deviceRecoveryDetails"]) await expand(section);
    await page.selectOption("#localRecoverySelect", target.id);
    await page.click("#restoreLastChangeBtn");
    await page.waitForFunction(() => !localRecoveryWorking && !auditWritePending);
    await reopen();
    assert.deepEqual(await state(page), original);
  });
}

for (const failure of ["photo", "inspection", "interrupted photo"]) {
  test("a draft can retry after a failed " + failure + " restore without losing inspection values", async t => {
    const device = await openApp(t);
    const { page, reset, reopen, expand } = device;
    await seed(device, "tampa", "D31111");
    if (failure === "inspection") {
      await page.fill("#containerInput", "");
      await page.fill("#notesInput", "");
    }
    await page.selectOption("#containerSize", "16 ft");
    await page.locator("label:has([name=containerCondition][value=Bad])").click();
    await page.locator("label:has([name=containerStatus][value=Flat])").click();
    const before = await state(page);
    await reset();
    await page.selectOption("#containerSize", "12 ft");
    await page.locator("label:has([name=containerCondition][value=Good])").click();
    await page.locator("label:has([name=containerStatus][value=Built])").click();
    const openCopies = async () => {
      for (const section of ["auditDocumentDetails", "auditBackupDetails", "deviceRecoveryDetails"]) await expand(section);
    };
    await openCopies();
    const source = (await history(page))[0];
    await page.evaluate(mode => {
      if (mode === "inspection") {
        const set = Storage.prototype.setItem;
        Storage.prototype.setItem = function(key, value) {
          if (key === entryFormStateStorageKey()) throw new DOMException("Full", "QuotaExceededError");
          return set.apply(this, arguments);
        };
      } else if (mode === "photo") {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function(...args) {
          if (this.name === "drafts") return this.transaction.abort();
          return put.apply(this, args);
        };
      } else {
        changeOcrDraft = () => { window.interrupted = true; return new Promise(() => {}); };
      }
    }, failure);
    await page.click("#restoreLastChangeBtn");
    await page.waitForFunction(() => window.interrupted || (!localRecoveryWorking && !auditWritePending));
    await reopen();
    assert.equal((await state(page)).scan, null);
    await openCopies();
    await page.selectOption("#localRecoverySelect", source.id);
    if (failure === "photo") {
      await expand("containerEntryDetails");
      await page.fill("#notesInput", "A DIFFERENT DRAFT");
      await page.click("#restoreLastChangeBtn");
      await page.waitForFunction(() => !localRecoveryWorking && !auditWritePending);
      assert.equal((await state(page)).scan, null);
      assert.equal(await page.inputValue("#notesInput"), "A DIFFERENT DRAFT");
      await page.fill("#notesInput", before.form.notes);
    }
    await page.click("#restoreLastChangeBtn");
    await page.waitForFunction(() => !localRecoveryWorking && !auditWritePending);
    await reopen();
    assert.deepEqual(await state(page), before);
  });
}
