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

test("a blocked list correction stops on archive failure or a newer cloud save", async () => {
  for (const failed of [true, false]) {
    const db = mockCloud();
    const old = { sync_key: occupied, updated_at: "2026-08-20T16:00:00Z",
      payload: { occupiedMaster: { ...payload.occupiedMaster, fileName: "VACANT.xlsx" } } };
    const newer = { sync_key: occupied, updated_at: "2026-12-24T16:00:00Z", payload };
    db.secure.set(occupied, old);
    db.beforeWrite = rows => {
      if (failed) throw new Error("Simulated archive failure");
      rows.set(occupied, newer);
    };
    await db.send({ ...save(), expectedUpdatedAt: old.updated_at }, failed ? 500 : 409);
    assert.deepEqual(db.secure.get(occupied), failed ? old : newer);
    if (!failed) assert.deepEqual([...db.secure.values()].find(row => row.sync_key.includes("_BLOCKED_LIST_")).payload, old.payload);
  }
});

test("a list-only upload cannot erase PR scans, even from an older app with the current revision", async () => {
  for (const key of [full, vacant + "_FULL_AUDIT"]) {
    for (const historyOnly of [false, true]) {
      const db = mockCloud();
      const empty = {
        ...payload, syncType: "fullAuditBackup", auditPreset: key === full ? "tampa" : "tampa_vacant",
        entries: [], deletedEntries: []
      };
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

for (const [slot, preset, label, otherPreset, otherLabel] of [
  [occupied, "tampa", "Occupied", "tampa_vacant", "Vacant"],
  [vacant, "tampa_vacant", "Vacant", "tampa", "Occupied"]
]) {
  test(label + " cloud slots reject wrong presets and conflicting names before modifying data or history", async () => {
    const db = mockCloud();
    const master = {
      ...payload.occupiedMaster, fileName: "Tampa" + label + "Units.xlsx", auditPreset: preset,
      rawRows: [
        ["SHEET: " + label + " Units"], ["Notes", otherLabel + " Units"], ["Customer", otherLabel],
        ["Unit", "Notes", otherLabel], ["D12345", otherLabel],
        ["UPLOADED FILE", otherLabel + ".xlsx"], ["SHEET: " + otherLabel], [],
        ["SHEET: " + otherLabel, "ordinary row with multiple cells"]
      ]
    };
    const list = { ...payload, occupiedMaster: master, auditPreset: preset };
    const audit = {
      syncType: "fullAuditBackup", auditPreset: preset, sessionName: otherLabel, occupiedMaster: master,
      entries: [{ code: "D12345", notes: otherLabel }], deletedEntries: [{ code: "D54321" }]
    };
    const rows = [];
    for (const [key, data] of [[slot, list], [slot + "_FULL_AUDIT", audit]]) {
      const { row } = await db.send(save(key, data));
      rows.push([key, data, row.updated_at]);
    }
    const before = structuredClone(db.secure);
    for (const [key, data, expectedUpdatedAt] of rows) {
      const reject = async changes => {
        const attempt = save(key, { ...data, ...changes });
        const result = await db.send({ ...attempt, expectedUpdatedAt }, 400);
        assert.equal(result.code, "AUDIT_TYPE_MISMATCH", JSON.stringify(changes));
        assert.deepEqual(db.secure, before);
      };
      await reject({ auditPreset: otherPreset });
      await reject({ auditPreset: "unknown" });
      await reject({ occupiedMaster: { ...master, auditPreset: otherPreset } });
      await reject({ occupiedMaster: { ...master, blockedListArchive: { codes: ["D99999"] } } });
      for (const fileName of [
        "Tampa_" + otherLabel.toUpperCase() + "_Units.csv", "Tampa" + otherLabel + "Units.xls",
        otherLabel + "2026.xlsx", "TAMPA" + otherLabel.toUpperCase() + "UNITAUDIT.xlsx",
        "Vacant_and_Occupied.xlsx", "OccupiedVacant.csv"
      ]) await reject({ occupiedMaster: { ...master, fileName } });
      await reject({ occupiedMaster: { ...master, sourceFileName: otherLabel + ".xlsx" } });
      const cover = [["UPLOADED FILE", otherLabel + ".csv"], ["IMPORTED", "July"], [], ["Unit"], ["D12345"]];
      const otherSheet = [["SHEET: " + otherLabel + " Units"], ["Unit"], ["D12345"]];
      for (const rawRows of [
        cover, [["SHEET: FULL UPLOADED DOCUMENT"], ...cover], otherSheet,
        [["SiteLink"], [otherLabel + " Units"], ["Unit", "Type"], ["D12345", 12]],
        [["", otherLabel + " Units"], ["Unit ID", "Type"], ["D12345", 12]],
        [["SiteLink"], ["", "SiteLink - " + otherLabel + " Units"], ["Unit Number", "Size"], ["D12345", 12]],
        [["SiteLink"], ["", otherLabel + " Units as of 7/15/26"], ["Unit Number", "Size"], ["D12345", 12]],
        [["SiteLink"], ["", otherLabel + " Units as of July 15, 2026"], ["Unit Number", "Size"], ["D12345", 12]],
        [[otherLabel + " Units", "Tampa"], ["Unit #"], ["D12345"]],
        [...master.rawRows, [], ["SHEET: July"], ["SiteLink"], [otherLabel + " Units"], ["Unit"], ["D12345"]],
        [["Tampa " + otherLabel + " Units"], ["Unit", "Size"], ["D12345", 12]],
        [...master.rawRows, [], ...otherSheet],
        [...master.rawRows, ["", ""], ["SHEET: July", ""], ...cover]
      ]) {
        await reject({ occupiedMaster: { ...master, rawRows } });
      }
    }
  });

  test(label + " accepts neutral legacy records and replaces a mismatched list without touching scans or other slots", async () => {
    const db = mockCloud();
    const fullKey = slot + "_FULL_AUDIT";
    const wrong = { occupiedMaster: { ...payload.occupiedMaster, fileName: otherLabel + ".xlsx" } };
    const original = { ...wrong, entries: [{ code: "D12345" }], deletedEntries: [{ code: "D54321" }] };
    const expectedUpdatedAt = "2026-01-01T10:00:00Z";
    const otherSlot = slot === vacant ? occupied : vacant;
    for (const [key, data] of [[slot, wrong], [fullKey, original], [otherSlot, wrong]]) {
      db.secure.set(key, { sync_key: key, updated_at: expectedUpdatedAt, payload: structuredClone(data) });
    }
    const before = structuredClone(db.secure);
    const { rows, blockedAuditList, listWatch } = await db.send({ ...load(slot), wantListWatch: true });
    assert.deepEqual(rows, []);
    assert.deepEqual(blockedAuditList, { sync_key: slot, updated_at: expectedUpdatedAt });
    assert.deepEqual(await db.send(status(listWatch, slot)), { list: null });
    assert.equal((await db.send(status(listWatch, otherSlot))).list.count, 1);
    const conflict = await db.send(load(fullKey), 400);
    assert.equal(conflict.code, "AUDIT_TYPE_MISMATCH");
    await db.send({ ...load(), syncKeys: [slot, otherSlot] }, 400);
    await db.send({ ...load(), syncKeys: [fullKey, otherSlot] }, 400);
    const legacy = { occupiedMaster: { ...payload.occupiedMaster, fileName: "Unoccupied_July.xlsx" } };
    await db.send(save(slot, legacy), 409);
    const blind = save(slot, legacy);
    delete blind.expectedUpdatedAt;
    await db.send(blind, 409);
    assert.deepEqual(db.secure, before);
    await db.send({ ...save(slot, legacy), expectedUpdatedAt: blockedAuditList.updated_at });
    const archived = [...db.secure.keys()].find(key => key.startsWith(slot + "_BLOCKED_LIST_"));
    assert.deepEqual(db.secure.get(archived).payload, wrong);
    await db.send(load(archived), 400);
    assert.equal((await db.send(status(listWatch, slot))).list.count, 1);
    assert.deepEqual((await db.send(load(slot))).rows[0].payload, legacy);
    assert.deepEqual(db.secure.get(fullKey), before.get(fullKey));
    assert.deepEqual((await db.send(load(otherSlot))).rows[0].payload, wrong);
    const corrected = { ...original, ...legacy, auditPreset: preset };
    await db.send({ ...save(fullKey, corrected), expectedUpdatedAt });
    const { revisions } = await db.send({ action: "history", pin, syncKey: fullKey });
    assert.equal(revisions.length, 1);
    const previous = await db.send({ action: "load_revision", pin, syncKey: fullKey, revisionKey: revisions[0].sync_key }, 400);
    assert.equal(previous.code, "AUDIT_TYPE_MISMATCH");
    assert.deepEqual(db.secure.get(revisions[0].sync_key).payload, original);
    assert.deepEqual((await db.send(load(fullKey))).rows[0].payload, corrected);
    const pair = await db.send({ ...load(), syncKeys: [slot, fullKey] });
    assert.deepEqual(pair.rows.map(row => row.payload), [legacy, corrected]);
    assert.equal(pair.blockedAuditList, undefined);
  });
}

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
