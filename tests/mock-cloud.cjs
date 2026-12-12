// Exercise the actual inventory-cloud handler with isolated in-memory rows and no network.
const assert = require("node:assert/strict");
const { createHash, webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { stripTypeScriptTypes } = require("node:module");
const path = require("node:path");
const vm = require("node:vm");

const source = readFileSync(path.join(__dirname, "../supabase/functions/inventory-cloud/index.ts"), "utf8");
const handler = new vm.Script(stripTypeScriptTypes(source.replace(/^import \{ createClient \} from .+;/m, "")));

function mockCloud(pin = "1234") {
  const db = {
    now: Date.now(), attempts: 0, secure: new Map(), rpcCalls: [],
    security: { pin_salt: "stub", pin_hash: createHash("sha256").update("stub" + pin).digest("hex") }
  };
  function from(table) {
    const filters = {};
    let op = "read", record, prefix, limit, columns;
    function project(row) {
      if (!row || !columns) return row;
      return Object.fromEntries(columns.split(",").map(name => [name, row[name]]));
    }
    function execute() {
      if (table === "inventory_pr_cloud_security") return { data: db.security };
      if (table === "inventory_pr_cloud_attempts") {
        db.attempts++;
        return { data: null };
      }
      assert.equal(table, "inventory_pr_secure_cloud");
      const rows = db.secure;
      if (prefix) {
        const history = [...rows.values()].filter(row => row.sync_key.startsWith(prefix));
        history.sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at));
        return { data: history.slice(0, limit).map(project) };
      }
      if (Array.isArray(filters.sync_key)) {
        if (op === "delete") {
          for (const key of filters.sync_key) rows.delete(key);
          return { data: null };
        }
        return { data: filters.sync_key.map(key => rows.get(key)).filter(Boolean).map(project) };
      }
      const key = filters.sync_key ?? record.sync_key;
      if (op !== "read" && db.beforeWrite) {
        db.beforeWrite(rows, key);
        db.beforeWrite = null;
      }
      const current = rows.get(key);
      if (op === "read") return { data: project(current) ?? null };
      if (op === "insert" && current) return { error: { code: "23505" } };
      if (op === "update" && (!current || ("updated_at" in filters && filters.updated_at !== current.updated_at))) {
        return { data: null };
      }
      rows.set(key, { ...current, ...record });
      return { data: { sync_key: key, updated_at: record.updated_at, updated_by: record.updated_by } };
    }
    return {
      select(fields) { columns = fields; return this; },
      like(field, pattern) {
        assert.equal(field, "sync_key");
        assert.ok(pattern.endsWith("_REV_%"));
        prefix = pattern.slice(0, -1);
        return this;
      },
      order(field, options) {
        assert.equal(field, "updated_at");
        assert.equal(options.ascending, false);
        return this;
      },
      limit(count) { limit = count; return this; },
      eq(field, value) { filters[field] = value; return this; },
      in(field, values) { filters[field] = values; return this; },
      insert(value) { op = "insert"; record = value; return this; },
      upsert(value) { op = "upsert"; record = value; return this; },
      update(value) { op = "update"; record = value; return this; },
      delete() { op = "delete"; return this; },
      single: execute, maybeSingle: execute,
      then(resolve) { resolve(execute()); }
    };
  }
  let serve;
  handler.runInNewContext({
    Deno: {
      serve(fn) { serve = fn; },
      env: { get: key => ({ SUPABASE_SERVICE_ROLE_KEY: "isolated-server-key", SUPABASE_URL: "https://example.invalid" })[key] }
    },
    createClient: () => ({
      from,
      rpc(name, args) {
        db.rpcCalls.push({ name, args });
        return db.rpc(name, args);
      }
    }), crypto: webcrypto, Response, TextEncoder,
    Date: class extends Date { static now() { return db.now; } }
  });
  db.handle = serve;
  db.send = async (body, expected = 200) => {
    const response = await serve(new Request("https://example.invalid", {
      method: "POST", headers: { origin: "http://localhost:5188" }, body: JSON.stringify(body)
    }));
    const result = await response.json();
    assert.equal(response.status, expected, result.error);
    return result;
  };
  return db;
}


module.exports = { mockCloud };
