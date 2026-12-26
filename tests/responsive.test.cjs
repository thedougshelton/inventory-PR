// Run once per engine. Set INVENTORY_WEBKIT=1 to use the iPhone and iPad profiles.
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chromium, webkit, devices } = require("playwright");

const apple = process.env.INVENTORY_WEBKIT === "1";
const models = apple ? [
  "iPhone SE", "iPhone 13 Mini", "iPhone 15", "iPhone 17 Pro Max",
  "iPad Mini", "iPad (gen 11)", "iPad Pro 11"
] : [
  "Galaxy S9+", "Galaxy S24", "Galaxy A55", "Galaxy Z Flip 6", "Galaxy Z Fold 6 Cover",
  "Galaxy Z Fold 6", "Galaxy Tab S4", "Galaxy Tab S9", "Pixel 7", "Pixel 10 Pro XL",
  "Moto G4", "Nexus 7", "Nexus 10"
];
const app = "http://127.0.0.1:5188/";
const root = path.resolve(__dirname, "..");
const worker = fs.readFileSync(path.join(root, "service-worker.js"), "utf8");
const assets = JSON.parse(worker.match(/const APP_PATHS = (\[[\s\S]*?\]);/)[1]);
const files = new Map(assets.map(name => [new URL(name, app).href,
  path.join(root, name === "./" ? "index.html" : name.split("?")[0])]));
let browser;
before(async () => {
  browser = apple ? await webkit.launch() : await chromium.launch({ executablePath: process.env.INVENTORY_BROWSER || undefined });
});
after(async () => browser?.close());

// Page width alone misses cut-off controls, e.g. the orientation buttons inside the crop panel.
function layoutProblems(expectedWidth) {
  const problems = [];
  const width = document.documentElement.clientWidth;
  if (width !== expectedWidth || document.documentElement.scrollWidth > width + 1) problems.push("page width");
  const size = document.getElementById("containerSize").getBoundingClientRect();
  if (size.width) {
    const [condition, status] = Array.from(document.querySelectorAll(".inspection-fields .option-grid"),
      group => group.getBoundingClientRect());
    if (Math.abs(size.left - condition.left) > 1 || Math.abs(size.right - status.right) > 1 ||
        size.bottom > condition.top || Math.abs(condition.top - status.top) > 1 ||
        condition.right >= status.left || Math.abs(condition.width - status.width) > 1)
      problems.push("Size should span the row above equal Condition and Status columns");
  }
  const session = document.getElementById("sessionName");
  if (session.clientWidth && width > 600) {
    const initials = document.getElementById("employeeInitials");
    const label = initials.labels[0].getBoundingClientRect();
    const field = initials.getBoundingClientRect();
    const button = document.getElementById("entryModeBtn").getBoundingClientRect();
    if (Math.abs(button.top - label.top) > 1 || Math.abs(button.bottom - field.bottom) > 1 || button.left < field.right)
      problems.push("Big Entry Mode should span the initials label and field");
    if (width > 820) {
      const box = session.getBoundingClientRect();
      if (Math.abs(box.top - field.top) > 1 || Math.abs(box.bottom - field.bottom) > 1)
        problems.push("session name out of alignment with initials");
    }
  }
  const ctx = document.createElement("canvas").getContext("2d");
  for (const el of document.querySelectorAll("#inventoryApp *")) {
    if (!el.clientWidth || !el.clientHeight || el instanceof SVGElement) continue;
    const rect = el.getBoundingClientRect();
    const name = el.id || el.className || el.tagName;
    if (rect.left < -1 || rect.right > width + 1) problems.push(name + " outside viewport");
    if (!el.matches("input, textarea, select") && el.scrollWidth > el.clientWidth + 1) problems.push(name + " too wide");
    if (el.matches("button, summary, .option-pill, #sessionName") && el.scrollHeight > el.clientHeight + 2)
      problems.push(name + " too tall");
    if (el.matches(".recent-code,.code") && el.firstChild?.nodeType === Node.TEXT_NODE) {
      const range = document.createRange();
      range.selectNodeContents(el.firstChild);
      if (range.getClientRects().length > 1) problems.push(name + " split across lines");
    }
    if (el.matches(".wrapped-choice select")) {
      if (!el.nextElementSibling.clientWidth || el.selectedOptions[0]?.textContent !== el.nextElementSibling.textContent)
        problems.push(name + " missing full label");
    } else if (el.matches("select, #containerInput, #ocrReviewInput, #editCode")) {
      const style = getComputedStyle(el);
      let text = el.tagName === "SELECT" ? el.selectedOptions[0]?.text || "" : el.value;
      if (style.textTransform === "uppercase") text = text.toUpperCase();
      ctx.font = [style.fontWeight, style.fontSize, style.fontFamily].join(" ");
      const size = ctx.measureText(text).width + text.length * (parseFloat(style.letterSpacing) || 0);
      const padding = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      if (size + padding + (el.tagName === "SELECT" ? 20 : 0) > el.clientWidth + 1) problems.push(name + " value cut off");
    }
    if (el.matches(".ocr-crop-canvas-wrap") && rect.height > innerHeight - 32) problems.push("crop too tall to scroll");
    if (el.matches(".keyboard-key") && (rect.height < 44 || rect.width < 39)) problems.push("small keyboard target");
  }
  return [...new Set(problems)];
}

async function exercise(t, device, extraWidths = []) {
  const context = await browser.newContext({ ...device, serviceWorkers: "block" });
  t.after(() => context.close());
  const errors = [];
  await context.route("**/*", route => {
    if (route.request().url().startsWith("blob:" + app)) return route.continue();
    const file = files.get(route.request().url());
    if (file) return route.fulfill({ path: file });
    errors.push("Unexpected network request " + new URL(route.request().url()).pathname);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(9000);
  page.on("pageerror", error => errors.push(error.message));
  page.on("dialog", dialog => dialog.accept());
  await page.goto(app);
  await page.waitForFunction(() => !document.getElementById("inventoryApp").inert);
  const { width, height } = device.viewport;
  const layouts = [device.viewport, { width: height, height: width }, ...extraWidths];
  async function check(phase) {
    for (const size of layouts) {
      await page.setViewportSize(size);
      const measure = async label => {
        const problems = await page.evaluate(layoutProblems, size.width);
        if (problems.length) errors.push([phase, size.width, size.height, label, problems]);
      };
      await measure("default");
      if (extraWidths.length) {
        // Stress the layout with enlarged text and simulated landscape cutouts.
        // These are CSS approximations, not the OS accessibility or safe-area settings.
        const style = await page.evaluateHandle(() => {
          const elements = [...document.querySelectorAll("#inventoryApp, #inventoryApp *")];
          const initial = elements.map(el => [el, el.style.fontSize, parseFloat(getComputedStyle(el).fontSize)]);
          const app = document.getElementById("inventoryApp");
          const padding = app.style.paddingInline;
          if (innerWidth > innerHeight && innerWidth < 920) app.style.paddingInline = "60px";
          for (const [el, , size] of initial) el.style.fontSize = (size * 1.25) + "px";
          return () => {
            for (const [el, size] of initial) el.style.fontSize = size;
            app.style.paddingInline = padding;
          };
        });
        await measure("125% text");
        await style.evaluate(restore => restore());
        await style.dispose();
      }
    }
    await page.setViewportSize(device.viewport);
  }
  const openAll = () => page.evaluate(() => document.querySelectorAll("details").forEach(d => d.open = true));
  await page.selectOption("#cloudPreset", "tampa_vacant");
  await page.fill("#employeeInitials", "WWWWWWWW");
  await openAll();
  await page.tap("#phoneViewBtn");
  await page.tap("#toggleImportPanelBtn");
  await check("phone and recovery");
  await page.tap("#computerViewBtn");
  await page.fill("#sessionName", "Inventory".repeat(12));
  await page.setInputFiles("#occupiedFileInput", {
    name: "TampaSiteLink".repeat(9) + ".csv", mimeType: "text/csv",
    buffer: Buffer.from("My numbers,Length\nD12345,12\nD98765,8")
  });
  await page.selectOption("#inventoryNumberColumn", "0");
  await page.selectOption("#inventorySizeColumn", "1");
  await check("column picker");
  await page.tap("#inventoryColumnsApply");
  await page.waitForFunction(() => occupiedMaster.codes.includes("D12345") && !auditWritePending);
  await page.fill("#notesInput", "Condition".repeat(18));
  await page.fill("#containerInput", "D12345");
  await page.tap("#addBtn");
  await page.waitForFunction(() => entries.length === 1 && !auditWritePending);
  await openAll();
  await page.selectOption("#auditDiscrepancyFilter", "extra");
  await page.getByRole("button", { name: "Edit D12345", exact: true }).tap();
  await page.selectOption("#cloudPreset", "tampa");
  assert.equal(await page.inputValue("#cloudPreset"), "tampa_vacant", "do not switch audits during an edit");
  await check("edit, list and report");
  await page.tap("#cancelEditBtn");
  await page.tap("#phoneViewBtn");
  if (await page.locator("#deviceResetCard").isVisible()) {
    await page.locator("#deviceResetDetails").evaluate(panel => { panel.open = true; });
    await page.locator("#deviceResetConfirm").waitFor();
    await check("phone reset");
    await page.locator("#deviceResetDetails").evaluate(panel => { panel.open = false; });
  }
  await page.tap("#entryModeBtn");
  await page.setViewportSize(layouts[1]);
  await page.tap("#toggleContainerKeyboardBtn");
  const key = name => page.locator("#containerKeyboard").getByRole("button", { name, exact: true }).tap();
  for (const digit of "D98765") await key(digit);
  assert.equal(await page.inputValue("#containerInput"), "D98765");
  const visible = await page.evaluate(() => {
    const field = document.getElementById("containerInput").getBoundingClientRect();
    const keys = document.getElementById("containerKeyboard").getBoundingClientRect();
    return field.top >= -1 && keys.bottom <= innerHeight + 1;
  });
  if (!visible) errors.push("number and keyboard not both visible in landscape");
  await check("Big Entry keyboard");
  await key("Enter");
  await page.waitForFunction(() => entries.length === 2 && !auditWritePending);
  await page.tap("#toggleContainerKeyboardBtn");

  const recent = page.locator("#recentEntriesList");
  await recent.getByRole("button", { name: "Edit D12345 in Last 10 Entries" }).tap();
  assert.equal(await page.inputValue("#editCode"), "D12345");
  assert.ok(await page.isVisible("#saveEditBtn"));
  assert.ok(await recent.getByRole("button", { name: "Take Picture for D12345" }).isVisible());
  await check("Big Entry recent edit");
  await page.tap("#cancelEditBtn");

  // Exercise the file picker and crop tools. Real OCR runs in offline-reopen.test.cjs.
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 640;
    canvas.height = 480;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 640, 480);
    ctx.fillStyle = "black";
    ctx.font = "bold 80px sans-serif";
    ctx.fillText("D12346", 160, 265);
    return canvas.toDataURL().split(",")[1];
  });
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.tap("#chooseContainerOcrPhotoBtn")]);
  await chooser.setFiles({ name: "scan.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  await page.tap('[data-ocr-orientation="vertical"]');
  await page.tap('[data-ocr-orientation="horizontal"]');
  await page.evaluate(() => showOcrReview("D12346", "Check number", "info"));
  await check("photo review");
  if (extraWidths.length) {
    // Older WebKit kept the previous row height when rotating in regular entry mode.
    await page.tap("#entryModeBtn");
    assert.equal(await page.getAttribute("#entryModeBtn", "aria-pressed"), "false");
    const scan = page.locator("#ocrScanCropBtn");
    await scan.waitFor({ state: "visible" });
    for (const width of [629, 481, 768, 506]) {
      await page.setViewportSize({ width, height: width === 629 ? 375 : 800 });
      assert.ok(await scan.evaluate(el => el.scrollHeight <= el.clientHeight + 2),
        "Scan Cropped Photo label must fit at " + width + "px");
    }
  }
  assert.deepEqual(await page.evaluate(() => entries.map(e => e.code)), ["D12345", "D98765"]);
  assert.deepEqual(errors, []);
}

for (const name of models) test(name + " portrait and landscape", t => exercise(t, devices[name]));
test("compact phone, tablet split view and layout boundaries", t => exercise(t, {
  viewport: { width: 280, height: 653 }, isMobile: true, hasTouch: true
}, [
  { width: 320, height: 568 }, { width: 480, height: 800 }, { width: 481, height: 800 },
  { width: 568, height: 320 }, { width: 820, height: 1180 }, { width: 821, height: 1180 },
  { width: 1024, height: 1366 }, { width: 1366, height: 1024 }
]));
