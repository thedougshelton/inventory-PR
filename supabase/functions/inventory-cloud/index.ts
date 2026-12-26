import { createClient } from "npm:@supabase/supabase-js@2.95.0";

const ALLOWED_ORIGINS = new Set(["https://thedougshelton.github.io"]);
const ALLOWED_SYNC_KEYS = new Set([
  "TAMPA_MONTHLY_AUDIT",
  "TAMPA_MONTHLY_AUDIT_FULL_AUDIT",
  "TAMPA_VACANT_UNIT_AUDIT",
  "TAMPA_VACANT_UNIT_AUDIT_FULL_AUDIT",
]);
const FULL_AUDIT_KEYS = new Set([
  "TAMPA_MONTHLY_AUDIT_FULL_AUDIT",
  "TAMPA_VACANT_UNIT_AUDIT_FULL_AUDIT",
]);
const LIST_SYNC_KEYS = new Set([...ALLOWED_SYNC_KEYS].filter(key => !FULL_AUDIT_KEYS.has(key)));
const LIST_WATCH_MS = 30 * 24 * 60 * 60 * 1000;
const ZIPPY_SYNC_KEYS = new Set([
  "ZIPPY_SHELL_WAREHOUSE_AUDIT",
  "ZIPPY_SHELL_WAREHOUSE_PRODUCT_IN",
  "ZIPPY_SHELL_WAREHOUSE_PRODUCT_OUT",
]);
const MAX_PAYLOAD_BYTES = 4_750_000;
const MAX_HISTORY_VERSIONS = 5;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 30 * 60 * 1000;
const BLOCK_MS = 15 * 60 * 1000;

function allowedOrigin(origin: string): boolean {
  if (!origin) return true;
  if (ALLOWED_ORIGINS.has(origin)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
}

function responseHeaders(origin: string): HeadersInit {
  return {
    "Access-Control-Allow-Origin": allowedOrigin(origin) && origin ? origin : "https://thedougshelton.github.io",
    "Access-Control-Allow-Headers": "apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Vary": "Origin",
  };
}

function jsonResponse(origin: string, status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), { status, headers: responseHeaders(origin) });
}

function secretKey(): string {
  const keys = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (keys) {
    const parsed = JSON.parse(keys);
    if (parsed.default) return parsed.default;
  }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
}

async function sha256(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function timingSafeEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function readCloudSecurity(supabase: ReturnType<typeof createClient>, zippy = false) {
  const { data, error } = await supabase.from("inventory_pr_cloud_security")
    .select(zippy ? "*" : "pin_salt,pin_hash").eq("config_id", 1).single();
  if (error || !data) throw new Error("Cloud security is not configured.");
  return data;
}

// The device can check the two PR list timestamps and counts, but still needs a
// PIN to load or save any data. Changing the PIN or server key revokes watches.
async function signListWatch(serverKey: string, pinHash: string, expiresAt: number): Promise<string> {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(serverKey),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const header = "v1." + expiresAt;
  const message = encoder.encode("inventory-pr:list_status:" + header + ":" + pinHash);
  const signature = await crypto.subtle.sign("HMAC", key, message);
  const hex = [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, "0")).join("");
  return header + "." + hex;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function prPreset(syncKey: string): string {
  return syncKey.startsWith("TAMPA_VACANT_UNIT_AUDIT") ? "tampa_vacant" : "tampa";
}

function matchesPrAudit(syncKey: string, payload: unknown): boolean {
  if (!ALLOWED_SYNC_KEYS.has(syncKey) || !isRecord(payload)) return false;
  const preset = prPreset(syncKey);
  // Legacy clients can omit the preset. A supplied preset must match the slot.
  if (payload.auditPreset !== undefined && payload.auditPreset !== preset) return false;
  const master = payload.occupiedMaster;
  if (!isRecord(master)) return true;
  // Quarantined copies are for device recovery only.
  if ("blockedListArchive" in master) return false;
  if (master.auditPreset !== undefined && master.auditPreset !== preset) return false;

  // Only explicit file metadata identifies the list. A unit, a note or the
  // user's session name can legitimately mention the other audit.
  // Earlier clients uppercased file names, including common compound titles.
  const opposite = preset === "tampa_vacant"
    ? /\b(?:tampa|sitelink)?occupied(?:units?)?(?:list|audit|inventory)?\b/i
    : /\b(?:tampa|sitelink)?vacant(?:units?)?(?:list|audit|inventory)?\b/i;
  const conflicts = (name: unknown): boolean => {
    if (typeof name !== "string") return false;
    const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
      .replace(/[_0-9]/g, " ");
    return opposite.test(words);
  };
  if (conflicts(master.fileName) || conflicts(master.sourceFileName)) return false;
  const rows = master.rawRows;
  if (!Array.isArray(rows)) return true;
  // Workbook imports prefix each sheet with its title on a separate row.
  // Further titles must be preceded by an empty row, as in a round-trip export.
  const blank = (value: unknown) => value == null || value === "";
  const UNIT_HEADERS = new Set([
    "UNIT", "UNITNAME", "UNITNUMBER", "UNITNO", "UNITID", "CONTAINER", "CONTAINERNUMBER",
    "CONTAINERNO", "CONTAINERID", "EQUIPMENTNUMBER", "ASSETNUMBER", "SERIALNUMBER"
  ]);
  // Allow a report title anywhere above the first SiteLink unit header.
  const isTitle = (cell: unknown) => typeof cell === "string" && conflicts(cell) &&
    /^(?:(?:site ?link|tampa|weekly|monthly|inventory|report|audit|list|of|for) )*(?:vacant|occupied)(?: (?:units?|containers?|inventory|audit|list|report|tampa|and|vacant|occupied))*(?: as of)?(?: (?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?))?$/i
      .test(cell.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[^A-Za-z]+/g, " ").trim());
  let pendingTitle = false;
  let seenHeader = false;
  let coverIndex = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!Array.isArray(row)) continue;
    if (typeof row[0] === "string") {
      if (i === coverIndex && row[0].trim().toUpperCase() === "UPLOADED FILE" && conflicts(row[1])) {
        return false;
      }
      if (/^SHEET: .+/i.test(row[0]) && row.slice(1).every(blank) &&
          (i === 0 || (Array.isArray(rows[i - 1]) && rows[i - 1].every(blank)))) {
        if (conflicts(row[0])) return false;
        coverIndex = i + 1;
        pendingTitle = seenHeader = false;
        continue;
      }
    }
    if (i === coverIndex && row.slice(1).every(blank) && conflicts(row[0])) return false;
    if (seenHeader || i - coverIndex >= 20) continue;
    if (row.some((cell: unknown) => typeof cell === "string" && UNIT_HEADERS.has(cell.toUpperCase().replace(/[^A-Z0-9]/g, "")))) {
      if (pendingTitle) return false;
      seenHeader = true;
      continue;
    }
    if (row.some((cell: unknown) => typeof cell === "string" && /^\s*(?:notes?|comments?|customer|tenant|remarks?)\b/i.test(cell))) continue;
    if (row.some(isTitle)) pendingTitle = true;
  }
  return true;
}

function listContainerCount(syncKey: string, payload: unknown): number {
  if (!LIST_SYNC_KEYS.has(syncKey) || !isRecord(payload) || !isRecord(payload.occupiedMaster)) return 0;
  // Older list uploads had no version or preset. Never accept a full audit here.
  if ("entries" in payload || "deletedEntries" in payload || "editLocked" in payload ||
      "entries" in payload.occupiedMaster || "deletedEntries" in payload.occupiedMaster ||
      (payload.syncType !== undefined && payload.syncType !== "monthlyOccupiedList") ||
      (payload.listVersion !== undefined && (payload.listVersion !== 1 ||
        payload.auditPreset === undefined || payload.syncType !== "monthlyOccupiedList"))) return 0;
  const codes = payload.occupiedMaster.codes;
  if (!Array.isArray(codes) || !codes.every(code => typeof code === "string" && /^[A-Z0-9]{6}$/.test(code)) ||
      new Set(codes).size !== codes.length) return 0;
  // Older PR lists can include SiteLink rows with no truck container assigned.
  // Report the same container count as the import preview without rewriting the list.
  return codes.filter(code => code !== "000008" && code !== "000012" && code !== "000016").length;
}

type PinAttempt = { failed_attempts: number; window_started: string; blocked_until: string | null };

async function readPinAttempt(supabase: ReturnType<typeof createClient>, clientKey: string): Promise<PinAttempt | null> {
  const { data, error } = await supabase.from("inventory_pr_cloud_attempts")
    .select("failed_attempts,window_started,blocked_until").eq("client_key", clientKey).maybeSingle();
  if (error) throw error;
  return data;
}

async function recordFailedPin(
  supabase: ReturnType<typeof createClient>,
  clientKey: string,
  attempt: PinAttempt | null,
  now: Date,
): Promise<boolean> {
  for (let retry = 0; retry < MAX_FAILURES; retry += 1) {
    if (attempt?.blocked_until && Date.parse(attempt.blocked_until) > now.getTime()) return true;
    const windowStarted = attempt ? new Date(attempt.window_started) : now;
    const insideWindow = now.getTime() - windowStarted.getTime() < FAILURE_WINDOW_MS;
    const failedAttempts = insideWindow ? Number(attempt?.failed_attempts || 0) + 1 : 1;
    const blocked = failedAttempts >= MAX_FAILURES;
    const next = {
      failed_attempts: failedAttempts,
      window_started: insideWindow ? windowStarted.toISOString() : now.toISOString(),
      blocked_until: blocked ? new Date(now.getTime() + BLOCK_MS).toISOString() : null,
      updated_at: now.toISOString(),
    };
    if (attempt) {
      const { data, error } = await supabase.from("inventory_pr_cloud_attempts").update(next)
        .eq("client_key", clientKey).eq("failed_attempts", attempt.failed_attempts)
        .eq("window_started", attempt.window_started).select("client_key").maybeSingle();
      if (error) throw error;
      if (data) return blocked;
    } else {
      const { error } = await supabase.from("inventory_pr_cloud_attempts").insert({ client_key: clientKey, ...next });
      if (!error) return blocked;
      if (error.code !== "23505") throw error;
    }
    attempt = await readPinAttempt(supabase, clientKey);
  }
  return true;
}

function revisionPrefix(syncKey: string): string {
  return syncKey + "_REV_";
}

function revisionKey(syncKey: string, updatedAt: string): string {
  const stamp = updatedAt.replace(/\D/g, "").slice(0, 17) || String(Date.now());
  return revisionPrefix(syncKey) + stamp;
}

function isAllowedRevision(syncKey: string, candidate: string): boolean {
  return FULL_AUDIT_KEYS.has(syncKey) && candidate.startsWith(revisionPrefix(syncKey)) && /^[A-Z0-9_]+$/.test(candidate);
}

Deno.serve(async request => {
  const origin = request.headers.get("Origin") || "";
  if (!allowedOrigin(origin)) return jsonResponse(origin, 403, { error: "Origin is not allowed." });
  if (request.method === "OPTIONS") return new Response("ok", { headers: responseHeaders(origin) });
  if (request.method !== "POST") return jsonResponse(origin, 405, { error: "Method is not allowed." });

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(origin, 400, { error: "Invalid JSON request." });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse(origin, 400, { error: "Cloud request must be a JSON object." });
  }

  try {
    const key = secretKey();
    const url = Deno.env.get("SUPABASE_URL") || "";
    if (!key || !url) throw new Error("Cloud function is not configured.");
    const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const pin = typeof body.pin === "string" ? body.pin.trim() : "";
    const action = String(body.action || "").toLowerCase();
    if (body.app !== undefined && body.app !== "pr" && body.app !== "zs") {
      return jsonResponse(origin, 400, { error: "Unknown inventory app." });
    }
    const zippy = body.app === "zs";
    const cloudTable = "inventory_pr_secure_cloud";
    if (!zippy && action === "list_status") {
      const syncKey = body.syncKey;
      if (!LIST_SYNC_KEYS.has(syncKey)) return jsonResponse(origin, 400, { error: "Invalid inventory list slot." });
      const watch = typeof body.listWatch === "string" ? body.listWatch : "";
      const expiresAt = Number(/^v1\.(\d{13})\.[0-9a-f]{64}$/.exec(watch)?.[1]);
      const unauthorized = () => jsonResponse(origin, 401, { error: "List check expired. Enter your PIN to check again." });
      if (!(expiresAt > Date.now())) return unauthorized();
      const security = await readCloudSecurity(supabase);
      if (!timingSafeEqual(watch, await signListWatch(key, security.pin_hash, expiresAt))) return unauthorized();

      const { data, error } = await supabase.from("inventory_pr_secure_cloud")
        .select("updated_at,payload").eq("sync_key", syncKey).maybeSingle();
      if (error) throw error;
      const count = matchesPrAudit(syncKey, data?.payload) ? listContainerCount(syncKey, data?.payload) : 0;
      return jsonResponse(origin, 200, {
        list: data && count ? { sync_key: syncKey, updated_at: data.updated_at, count } : null,
      });
    }
    if (!/^\d{4}$/.test(pin)) return jsonResponse(origin, 401, { error: "Incorrect cloud PIN." });
    if (zippy && action !== "save" && action !== "load") {
      return jsonResponse(origin, 400, { error: "Unsupported inventory cloud action." });
    }

    const forwarded = request.headers.get("x-forwarded-for") || request.headers.get("cf-connecting-ip") || "unknown";
    const clientKey = await sha256("inventory-pr:" + forwarded.split(",")[0].trim());
    const now = new Date();
    const attempt = await readPinAttempt(supabase, clientKey);

    if (attempt?.blocked_until && new Date(attempt.blocked_until) > now) {
      return jsonResponse(origin, 429, { error: "Too many incorrect PIN attempts. Try again in 15 minutes." });
    }

    const security = await readCloudSecurity(supabase, zippy);
    // Existing installations have no opt-in field. Enable ZS only at the shared PIN cutover.
    if (zippy && security.zs_enabled !== true) {
      return jsonResponse(origin, 503, { error: "Protected ZS sync is not enabled yet." });
    }
    const enteredHash = await sha256(security.pin_salt + pin);
    if (!timingSafeEqual(enteredHash, security.pin_hash)) {
      const blocked = await recordFailedPin(supabase, clientKey, attempt, now);
      return jsonResponse(origin, blocked ? 429 : 401, {
        error: blocked
          ? "Too many incorrect PIN attempts. Try again in 15 minutes."
          : "Incorrect cloud PIN.",
      });
    }

    await supabase.from("inventory_pr_cloud_attempts").delete().eq("client_key", clientKey);

    // ZS saves the complete audit and list together. Preserve the database revision
    // checks and backup trigger instead of allowing separate table writes.
    if (zippy) {
      const { syncKey, revision, records } = body;
      if (!ZIPPY_SYNC_KEYS.has(syncKey)) return jsonResponse(origin, 400, { error: "Invalid ZS audit." });
      if (action === "save") {
        const full = syncKey + "_FULL_AUDIT";
        const valid = isRecord(revision) && ["monthly", "full"].every(part =>
          revision[part] === null || (typeof revision[part] === "string" && revision[part].length > 0)) &&
          Array.isArray(records) && records.length === 2 &&
          records.every(row => isRecord(row) && isRecord(row.payload)) &&
          records.some(row => row.sync_key === full && Array.isArray(row.payload.entries) &&
            Array.isArray(row.payload.deletedEntries) && row.payload.syncType === "fullAuditBackup") &&
          records.some(row => row.sync_key === syncKey && row.payload.syncType === "monthlyOccupiedList" &&
            Array.isArray(row.payload.occupiedMaster?.codes));
        if (!valid) return jsonResponse(origin, 400, { error: "Both ZS records and their revisions are required." });
      }
      const { data, error } = action === "save"
        ? await supabase.rpc("save_zippy_inventory_audit", {
          p_sync_key: syncKey, p_expected_revision: revision, p_records: records,
        })
        : await supabase.rpc("read_zippy_inventory_audit", { p_sync_key: syncKey });
      if (error?.code === "PT409") {
        return jsonResponse(origin, 409, { code: "PT409", error: "The cloud audit has a newer revision." });
      }
      if (error || !isRecord(data)) throw new Error("ZS sync failed.");
      return jsonResponse(origin, 200, data);
    }

    const watch = body.wantListWatch === true && (action === "save" || action === "load")
      ? { listWatch: await signListWatch(key, security.pin_hash, Date.now() + LIST_WATCH_MS) }
      : {};

    if (action === "save") {
      const record = body.record || {};
      const syncKey = record.sync_key;
      if (!ALLOWED_SYNC_KEYS.has(syncKey)) return jsonResponse(origin, 400, { error: "Invalid audit cloud slot." });
      if (!record.payload || typeof record.payload !== "object" || Array.isArray(record.payload)) {
        return jsonResponse(origin, 400, { error: "Audit payload is missing or invalid." });
      }
      const isFullAudit = FULL_AUDIT_KEYS.has(syncKey);
      if (isFullAudit && (!Array.isArray(record.payload.entries) || !Array.isArray(record.payload.deletedEntries))) {
        return jsonResponse(origin, 400, { error: "Audit payload must contain active and deleted entries." });
      }
      const payloadBytes = new TextEncoder().encode(JSON.stringify(record.payload)).length;
      if (payloadBytes > MAX_PAYLOAD_BYTES) return jsonResponse(origin, 413, { error: "Audit is too large for cloud save." });
      if (!matchesPrAudit(syncKey, record.payload)) {
        return jsonResponse(origin, 400, {
          code: "AUDIT_TYPE_MISMATCH",
          error: "The audit or list does not match the selected audit type. Check Vacant or Occupied. No cloud data was changed.",
        });
      }
      const isList = LIST_SYNC_KEYS.has(syncKey);
      if (isList && !listContainerCount(syncKey, record.payload)) {
        return jsonResponse(origin, 400, { error: "Expected a valid inventory list for this audit." });
      }
      if (isList && body.expectedUpdatedAt !== undefined && typeof body.expectedUpdatedAt !== "string") {
        return jsonResponse(origin, 400, { error: "Invalid inventory list revision." });
      }

      const updatedBy = String(record.updated_by || "").toUpperCase().slice(0, 64);
      const expectedUpdatedAt = String(body.expectedUpdatedAt || "");
      const { data: current, error: currentError } = await supabase
        .from(cloudTable)
        .select("sync_key,payload,updated_at,updated_by")
        .eq("sync_key", syncKey)
        .maybeSingle();
      if (currentError) throw currentError;

      // Older PR clients can send the SiteLink list as a full audit with no scans.
      // Clearing a completed audit is local and must never erase the cloud record.
      if (isFullAudit && !record.payload.entries.length && !record.payload.deletedEntries.length &&
          (current?.payload?.entries?.length || current?.payload?.deletedEntries?.length)) {
        return jsonResponse(origin, 400, {
          error: "An empty audit cannot replace saved scans. Use Send List to Phone to transfer only the list.",
        });
      }

      const suppliedRevision = isList && typeof body.expectedUpdatedAt === "string";
      // Never let an older client blindly overwrite a list it could not see.
      const blockedList = isList && current && !matchesPrAudit(syncKey, current.payload);
      if (((isFullAudit && current) || suppliedRevision || blockedList) && expectedUpdatedAt !== (current?.updated_at || "")) {
        return jsonResponse(origin, 409, {
          error: "A newer cloud version exists. Load it first or explicitly overwrite it.",
          code: "CLOUD_CONFLICT",
          current: current ? { sync_key: current.sync_key, updated_at: current.updated_at, updated_by: current.updated_by } : null,
        });
      }

      if (blockedList) {
        // A confirmed correction must not destroy the old source document.
        // Keep it outside the readable audit and rotation keys. If this write
        // fails, stop before the conditional update of the active list.
        const { error: archiveError } = await supabase.from("inventory_pr_secure_cloud").upsert({
          sync_key: syncKey + "_BLOCKED_LIST_" + current.updated_at.replace(/\D/g, ""),
          payload: current.payload,
          updated_at: current.updated_at,
          updated_by: current.updated_by || "",
        }, { onConflict: "sync_key", ignoreDuplicates: true });
        if (archiveError) throw archiveError;
      }

      if (isFullAudit && current) {
        const { error: historyError } = await supabase.from("inventory_pr_secure_cloud").upsert({
          sync_key: revisionKey(syncKey, current.updated_at),
          payload: current.payload,
          updated_at: current.updated_at,
          updated_by: current.updated_by || "",
        }, { onConflict: "sync_key" });
        if (historyError) throw historyError;
      }

      const previousTime = Date.parse(current?.updated_at || "");
      const updatedAt = new Date(Math.max(Date.now(), Number.isFinite(previousTime) ? previousTime + 1 : 0)).toISOString();
      let savedRow = null;
      if (current) {
        let updateQuery = supabase.from(cloudTable).update({
          payload: record.payload,
          updated_at: updatedAt,
          updated_by: updatedBy,
        }).eq("sync_key", syncKey);
        if (isFullAudit) updateQuery = updateQuery.eq("updated_at", expectedUpdatedAt);
        if (isList) updateQuery = updateQuery.eq("updated_at", current.updated_at);
        const { data, error } = await updateQuery.select("sync_key,updated_at,updated_by").maybeSingle();
        if (error) throw error;
        if (!data) {
          const { data: newest } = await supabase
            .from(cloudTable)
            .select("sync_key,updated_at,updated_by")
            .eq("sync_key", syncKey)
            .maybeSingle();
          return jsonResponse(origin, 409, {
            error: "The cloud audit changed during this save. Load it first or explicitly overwrite it.",
            code: "CLOUD_CONFLICT",
            current: newest || null,
          });
        }
        savedRow = data;
      } else {
        const { data, error } = await supabase.from(cloudTable).insert({
          sync_key: syncKey,
          payload: record.payload,
          updated_at: updatedAt,
          updated_by: updatedBy,
        }).select("sync_key,updated_at,updated_by").single();
        if (error) {
          if (error.code === "23505") {
            const { data: newest } = await supabase
              .from(cloudTable)
              .select("sync_key,updated_at,updated_by")
              .eq("sync_key", syncKey)
              .maybeSingle();
            return jsonResponse(origin, 409, {
              error: "The cloud audit was created by another device. Load it first or explicitly overwrite it.",
              code: "CLOUD_CONFLICT",
              current: newest || null,
            });
          }
          throw error;
        }
        savedRow = data;
      }

      if (isFullAudit) {
        try {
          const { data: revisions, error: revisionsError } = await supabase
            .from("inventory_pr_secure_cloud")
            .select("sync_key,updated_at")
            .like("sync_key", revisionPrefix(syncKey) + "%")
            .order("updated_at", { ascending: false });
          if (revisionsError) throw revisionsError;
          const removeKeys = (revisions || [])
            .filter(row => isAllowedRevision(syncKey, row.sync_key))
            .slice(MAX_HISTORY_VERSIONS)
            .map(row => row.sync_key);
          if (removeKeys.length) {
            const { error: pruneError } = await supabase.from("inventory_pr_secure_cloud").delete().in("sync_key", removeKeys);
            if (pruneError) throw pruneError;
          }
        } catch {
          // The save has already committed. Leave older versions available for a later cleanup.
          console.error("Inventory cloud history cleanup failed");
        }
      }

      return jsonResponse(origin, 200, { row: savedRow, ...watch });
    }

    if (action === "load") {
      const syncKeys = Array.isArray(body.syncKeys) ? [...new Set<string>(body.syncKeys)] : [];
      if (!syncKeys.length || syncKeys.some(key => !ALLOWED_SYNC_KEYS.has(key)) ||
          syncKeys.some(key => prPreset(key) !== prPreset(syncKeys[0]))) {
        return jsonResponse(origin, 400, { error: "Select the cloud slots for one audit type at a time." });
      }
      const { data, error } = await supabase
        .from(cloudTable)
        .select("sync_key,payload,updated_at,updated_by")
        .in("sync_key", syncKeys);
      if (error) throw error;
      // Withhold old mismatches from installed clients, but let a corrected
      // list replace the exact revision after the user confirms on a new one.
      const rows = [];
      let blockedAuditList;
      for (const row of data || []) {
        if (matchesPrAudit(row.sync_key, row.payload)) {
          rows.push(row);
        } else if (LIST_SYNC_KEYS.has(row.sync_key)) {
          blockedAuditList = { sync_key: row.sync_key, updated_at: row.updated_at };
        } else {
          return jsonResponse(origin, 400, {
            code: "AUDIT_TYPE_MISMATCH",
            error: "This cloud audit has conflicting Vacant and Occupied information. Check Cloud Save History for a matching version. Your scans were kept.",
          });
        }
      }
      return jsonResponse(origin, 200, { rows, blockedAuditList, ...watch });
    }

    if (action === "history") {
      const syncKey = String(body.syncKey || "");
      if (!FULL_AUDIT_KEYS.has(syncKey)) return jsonResponse(origin, 400, { error: "Invalid audit cloud slot." });
      const { data: current, error: currentError } = await supabase
        .from("inventory_pr_secure_cloud")
        .select("sync_key,updated_at,updated_by")
        .eq("sync_key", syncKey)
        .maybeSingle();
      if (currentError) throw currentError;
      const { data: revisions, error: revisionsError } = await supabase
        .from("inventory_pr_secure_cloud")
        .select("sync_key,updated_at,updated_by")
        .like("sync_key", revisionPrefix(syncKey) + "%")
        .order("updated_at", { ascending: false })
        .limit(MAX_HISTORY_VERSIONS);
      if (revisionsError) throw revisionsError;
      return jsonResponse(origin, 200, { current: current || null, revisions: revisions || [] });
    }

    if (action === "load_revision") {
      const syncKey = String(body.syncKey || "");
      const requestedRevision = String(body.revisionKey || "");
      if (!isAllowedRevision(syncKey, requestedRevision)) {
        return jsonResponse(origin, 400, { error: "Invalid cloud history version." });
      }
      const { data: row, error: revisionError } = await supabase
        .from("inventory_pr_secure_cloud")
        .select("sync_key,payload,updated_at,updated_by")
        .eq("sync_key", requestedRevision)
        .maybeSingle();
      if (revisionError) throw revisionError;
      if (!row) return jsonResponse(origin, 404, { error: "Cloud history version was not found." });
      if (!matchesPrAudit(syncKey, row.payload)) {
        return jsonResponse(origin, 400, {
          code: "AUDIT_TYPE_MISMATCH",
          error: "Blocked a cloud version with conflicting Vacant and Occupied information. Choose a matching version. Your scans were kept.",
        });
      }
      const { data: current, error: currentError } = await supabase
        .from("inventory_pr_secure_cloud")
        .select("updated_at")
        .eq("sync_key", syncKey)
        .maybeSingle();
      if (currentError) throw currentError;
      return jsonResponse(origin, 200, { row, currentUpdatedAt: current?.updated_at || "" });
    }

    return jsonResponse(origin, 400, { error: "Unknown cloud action." });
  } catch (error) {
    console.error("Inventory cloud request failed", error instanceof Error ? error.message : "Unknown error");
    return jsonResponse(origin, 500, { error: "Cloud service could not complete the request." });
  }
});
