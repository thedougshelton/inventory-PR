// Run with Node 24+ using node --test tests/list-cloud.test.cjs.
// Exercise the actual edge handler with in-memory rows, fake keys and no network.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { mockCloud } = require("./mock-cloud.cjs");
const occupied = "TAMPA_MONTHLY_AUDIT";
const vacant = "TAMPA_VACANT_UNIT_AUDIT";
const full = occupied + "_FULL_AUDIT";
const zippy = "ZIPPY_SHELL_WAREHOUSE_AUDIT";
const pin = "1234";
const payload = {
  syncType: "monthlyOccupiedList", auditPreset: "tampa", listVersion: 1,
  occupiedMaster: {
    fileName: "private.xlsx", importedAt: "2026-12-01T00:00:00Z", codes: ["D12345"],
    items: [{ code: "D12345", type: "12 ft" }], rawRows: [["Unit Number"], ["D12345"]]
  }
};
const save = (sync_key = occupied, data = payload) => ({
  action: "save", pin, expectedUpdatedAt: "",
  record: { sync_key, payload: data, updated_by: "QA" }
});
const load = (key = occupied) => ({ action: "load", pin, syncKeys: [key] });
const status = (listWatch, syncKey = occupied) => ({ action: "list_status", syncKey, listWatch });

test("history retains five prior saves per audit, ordered newest first and restorable by revision", async () => {
  const db = mockCloud();
  let expectedUpdatedAt = "";
  for (let n = 1; n <= 8; n++) {
    const data = { entries: [{ code: "D1000" + n }], deletedEntries: [] };
    const { row } = await db.send({ ...save(full, data), expectedUpdatedAt });
    expectedUpdatedAt = row.updated_at;
  }
  const { current, revisions } = await db.send({ action: "history", pin, syncKey: full });
  assert.equal(current.updated_at, expectedUpdatedAt);
  assert.equal(current.payload, undefined);
  assert.equal(db.secure.size, 6);
  assert.equal(revisions.length, 5);
  for (const [i, revision] of revisions.entries()) {
    assert.equal(revision.payload, undefined);
    const result = await db.send({ action: "load_revision", pin, syncKey: full, revisionKey: revision.sync_key });
    assert.equal(result.row.payload.entries[0].code, "D1000" + (7 - i));
    assert.equal(result.currentUpdatedAt, current.updated_at);
  }
  assert.equal(db.secure.get(full).payload.entries[0].code, "D10008");
});

test("PIN-authenticated loads and saves can issue watches revealing only PR list metadata", async () => {
  const db = mockCloud();
  const first = await db.send({ ...load(), wantListWatch: true });
  assert.ok(first.listWatch);
  assert.deepEqual(await db.send(status(first.listWatch)), { list: null });
  const { row, listWatch } = await db.send({ ...save(), wantListWatch: true });
  assert.ok(listWatch);
  assert.deepEqual(await db.send(status(listWatch)), {
    list: { sync_key: occupied, updated_at: row.updated_at, count: 1 }
  });
  assert.deepEqual(await db.send(status(listWatch, vacant)), { list: null });
  await db.send(save(vacant, { ...payload, auditPreset: "tampa_vacant" }));
  assert.equal((await db.send(status(listWatch, vacant))).list.sync_key, vacant);
  const loaded = await db.send(load());
  assert.equal(loaded.listWatch, undefined);
  assert.deepEqual(loaded.rows[0].payload, payload);
  db.secure.get(occupied).payload = { entries: [], occupiedMaster: payload.occupiedMaster };
  assert.deepEqual(await db.send(status(listWatch)), { list: null });
});

test("cloud list notices exclude unassigned SiteLink placeholders without rewriting stored rows", async () => {
  const db = mockCloud();
  const { listWatch } = await db.send({ ...load(), wantListWatch: true });
  for (const key of [occupied, vacant]) {
    const codes = ["000008", "D12345", "000012", "000016", "001234"];
    const list = { codes, items: codes.map(code => ({ code })) };
    const old = { sync_key: key, updated_at: "2026-06-01T00:00:00Z", payload: { occupiedMaster: list } };
    db.secure.set(key, structuredClone(old));
    assert.equal((await db.send(status(listWatch, key))).list.count, 2);
    assert.deepEqual(db.secure.get(key), old);
    db.secure.get(key).payload.occupiedMaster.codes = ["000008", "000012", "000016"];
    assert.deepEqual(await db.send(status(listWatch, key)), { list: null });
  }
});

test("metadata watches expire, follow PIN rotation and never authorize data access or change PIN attempts", async () => {
  const db = mockCloud();
  const { listWatch } = await db.send({ ...load(), wantListWatch: true });
  const before = db.attempts;
  await db.send(status(undefined), 401);
  await db.send({ ...status("bogus"), pin }, 401);
  await db.send(status(listWatch.slice(0, -1) + (listWatch.endsWith("0") ? "1" : "0")), 401);
  await db.send(status(listWatch, full), 400);
  await db.send(status(listWatch, zippy), 400);
  await db.send({ ...status(listWatch), app: "zs" }, 401);
  await db.send({ ...load(), pin: undefined, listWatch }, 401);
  await db.send({ ...save(), pin: undefined, listWatch }, 401);
  db.now += 29 * 86_400_000;
  await db.send(status(listWatch));
  db.now += 86_400_000;
  await db.send(status(listWatch), 401);
  db.now -= 30 * 86_400_000;
  db.security.pin_hash = "rotated";
  await db.send(status(listWatch), 401);
  assert.equal(db.attempts, before);
  assert.equal(db.secure.size, 0);
});

test("list saves verify the caller's revision, including a missing or newly created row", async () => {
  const db = mockCloud();
  await db.send({ ...save(), expectedUpdatedAt: "stale" }, 409);
  await db.send({ ...save(), expectedUpdatedAt: null }, 400);
  const { row } = await db.send(save());
  const conflict = await db.send(save(), 409);
  assert.equal(conflict.current.updated_at, row.updated_at);
  assert.equal(conflict.current.payload, undefined);
  const update = { ...save(), expectedUpdatedAt: row.updated_at };
  const next = await db.send(update);
  assert.ok(Date.parse(next.row.updated_at) > Date.parse(row.updated_at));
  await db.send(update, 409);
  const legacy = save(occupied, { syncType: "monthlyOccupiedList", occupiedMaster: payload.occupiedMaster });
  delete legacy.expectedUpdatedAt;
  await db.send(legacy);
  assert.equal(db.secure.size, 1);
});

test("concurrent inserts and updates preserve the newer row even for legacy list uploads", async () => {
  for (const mode of ["insert", "update", "legacy"]) {
    const db = mockCloud();
    const write = save();
    if (mode !== "insert") write.expectedUpdatedAt = (await db.send(save())).row.updated_at;
    if (mode === "legacy") delete write.expectedUpdatedAt;
    const other = { sync_key: occupied, updated_at: "2030-01-01T00:00:00Z", updated_by: "OTHER", payload };
    db.beforeWrite = (rows, key) => rows.set(key, other);
    const conflict = await db.send(write, 409);
    assert.equal(conflict.current.updated_at, other.updated_at);
    assert.equal(db.secure.get(occupied), other);
  }
});

test("a list-only upload cannot erase PR scans, even from an older app with the current revision", async () => {
  for (const key of [full, vacant + "_FULL_AUDIT"]) {
    for (const historyOnly of [false, true]) {
      const db = mockCloud();
      const empty = { ...payload, syncType: "fullAuditBackup", entries: [], deletedEntries: [] };
      const recorded = { ...empty, [historyOnly ? "deletedEntries" : "entries"]: [{ code: "D43210" }] };
      const { row } = await db.send(save(key, recorded));
      const blocked = await db.send({ ...save(key, empty), expectedUpdatedAt: row.updated_at }, 400);
      assert.match(blocked.error, /empty audit/i);
      assert.deepEqual((await db.send(load(key))).rows[0].payload, recorded);
      assert.equal(db.secure.size, 1);
    }
  }
});

test("a new PR audit needs explicit conflict resolution and the previous version stays in history", async () => {
  const db = mockCloud();
  const original = { entries: [{ code: "D12345", notes: "Checked" }], deletedEntries: [], editLocked: true };
  const { row } = await db.send(save(full, original));
  const next = save(full, { entries: [{ code: "D12346" }], deletedEntries: [] });
  const conflict = await db.send(next, 409);
  assert.equal(conflict.current.updated_at, row.updated_at);
  assert.deepEqual(db.secure.get(full).payload, original);
  await db.send({ ...next, expectedUpdatedAt: conflict.current.updated_at });
  assert.deepEqual(db.secure.get(full).payload, next.record.payload);
  const history = [...db.secure.values()].filter(r => r.sync_key !== full);
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].payload, original);
});

test("PR list slots reject full audits and wrong presets, preserving full audit and ZS paths", async () => {
  const db = mockCloud();
  const audit = { ...payload, entries: [{ code: "D12345" }], deletedEntries: [] };
  await db.send(save(occupied, audit), 400);
  await db.send(save(occupied, { ...payload, syncType: "fullAuditBackup" }), 400);
  await db.send(save(vacant), 400);
  await db.send(save(occupied, { ...payload, occupiedMaster: { codes: ["D12345", "D12345"] } }), 400);
  await db.send(save(full), 400);
  assert.equal(db.secure.size, 0);
  const fullSave = await db.send({ ...save(full, audit), wantListWatch: true });
  assert.ok(fullSave.listWatch);
  await db.send(save());
  assert.deepEqual((await db.send(load(full))).rows[0].payload, audit);
  await db.send(save(zippy, audit), 400);
  await db.send({ ...save(), app: "zs" }, 503);
  assert.equal(db.secure.size, 2);
  assert.equal(db.rpcCalls.length, 0);
});

test("protected ZS is disabled until cutover and only forwards authenticated, paired revision checks", async () => {
  const db = mockCloud();
  const read = { app: "zs", action: "load", pin, syncKey: zippy };
  const revision = { monthly: null, full: null };
  const records = [
    { sync_key: zippy, payload: { syncType: "monthlyOccupiedList", occupiedMaster: { codes: ["Q10000"] } } },
    { sync_key: zippy + "_FULL_AUDIT", payload: { syncType: "fullAuditBackup", entries: [{ code: "Q10000" }], deletedEntries: [] } }
  ];
  const write = { ...read, action: "save", records, revision, wantListWatch: true };
  await db.send(read, 503);
  await db.send(write, 503);
  db.security.zs_enabled = true;
  await db.send({ ...read, pin: "" }, 401);
  await db.send({ ...read, syncKey: occupied }, 400);
  await db.send({ ...write, revision: null }, 400);
  await db.send({ ...write, records: records.slice(0, 1) }, 400);
  await db.send({ ...write, records: [records[0], { ...records[1], sync_key: full }] }, 400);
  assert.equal(db.rpcCalls.length, 0);
  db.rpc = () => ({ data: { rows: records, revision } });
  assert.deepEqual((await db.send(read)).rows, records);
  assert.deepEqual(db.rpcCalls[0].args.p_sync_key, zippy);
  assert.equal(db.rpcCalls[0].name, "read_zippy_inventory_audit");
  db.rpc = () => ({ data: { revision: { monthly: "a", full: "b" } } });
  const result = await db.send(write);
  assert.equal(result.listWatch, undefined);
  assert.equal(db.rpcCalls[1].name, "save_zippy_inventory_audit");
  assert.deepEqual({ ...db.rpcCalls[1].args }, { p_sync_key: zippy, p_expected_revision: revision, p_records: records });
  db.rpc = () => ({ error: { code: "PT409" } });
  assert.equal((await db.send(write, 409)).code, "PT409");
  assert.equal(db.secure.size, 0);
});
