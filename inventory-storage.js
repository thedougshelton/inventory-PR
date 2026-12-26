const inventoryStorage = (() => {
  const databaseName = "packrat-inventory-audit-storage";
  const auditStoreName = "audits";
  const recoveryStoreName = "recoveryCopies";
  const recoveryLimit = 5;
  const checkpointInterval = 25;
  const checkpointLimit = 2;
  let database = null;
  let initialization = null;
  let cachedAudits = new Map();

  function openDatabase() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB is unavailable on this device."));
        return;
      }

      const request = indexedDB.open(databaseName, 1);
      let blocked = false;
      request.onblocked = () => {
        blocked = true;
        reject(new Error("Close other inventory tabs, then reload to open device storage."));
      };
      request.onupgradeneeded = () => {
        if (blocked) {
          request.transaction.abort();
          return;
        }
        request.result.createObjectStore(auditStoreName, { keyPath: "presetKey" });
        request.result.createObjectStore(recoveryStoreName, { keyPath: ["presetKey", "id"] });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        if (blocked) request.result.close();
        else resolve(request.result);
      };
    });
  }

  function transact(connection, stores, mode, work) {
    return new Promise((resolve, reject) => {
      const transaction = mode === "readwrite"
        ? connection.transaction(stores, mode, { durability: "strict" })
        : connection.transaction(stores, mode);
      let result;
      let callbackError;

      const abort = error => {
        callbackError = error;
        try {
          transaction.abort();
        } catch {
          reject(error);
        }
      };
      const read = (request, receive) => {
        request.onsuccess = () => {
          try {
            receive(request.result);
          } catch (error) {
            abort(error);
          }
        };
      };
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(callbackError || transaction.error || new Error("Inventory storage transaction was aborted."));

      try {
        work(transaction, read, value => { result = value; });
      } catch (error) {
        abort(error);
      }
    });
  }

  function recoveryMetadata(backup, id) {
    const rows = [backup.entries, backup.deletedEntries].flatMap(items => Array.isArray(items) ? items : []);
    const hasFullPhoto = rows.some(item => item?.photoDataUrl || item?.unitPhoto);
    const hasThumbnailOnly = rows.some(item => item?.photoThumbDataUrl && !item.photoDataUrl && !item.unitPhoto);
    let photoRecoveryMode = "none";
    if (hasFullPhoto || hasThumbnailOnly) {
      if (backup.photoRecoveryMode === "thumbnail" || !hasFullPhoto) photoRecoveryMode = "thumbnail";
      else photoRecoveryMode = hasThumbnailOnly ? "mixed" : "full";
    }
    return {
      id,
      recoveryCreatedAt: backup.recoveryCreatedAt || new Date().toISOString(),
      recoveryReason: backup.recoveryReason || "Recovery copy",
      activeCount: backup.entries?.length || 0,
      deletedCount: backup.deletedEntries?.length || 0,
      photoCount: rows.filter(item => item?.photoDataUrl || item?.unitPhoto || item?.photoThumbDataUrl).length,
      photoRecoveryMode
    };
  }

  function recoveryRecord(presetKey, metadata, backup) {
    return { presetKey, id: metadata.id, backup };
  }

  async function loadAudits(connection, legacyAudits) {
    return transact(connection, [auditStoreName, recoveryStoreName], "readwrite", (transaction, read, done) => {
      const auditStore = transaction.objectStore(auditStoreName);
      const recoveryStore = transaction.objectStore(recoveryStoreName);
      read(auditStore.getAll(), existing => {
        const records = new Map(existing.map(record => [record.presetKey, record]));
        for (const legacy of legacyAudits) {
          const { presetKey } = legacy;
          if (records.has(presetKey)) continue;

          const values = Object.fromEntries(Object.entries(legacy.values || {}).filter(([, value]) => typeof value === "string"));
          const backups = (legacy.recoveries || []).filter(Boolean)
            .sort((left, right) => (Date.parse(right.recoveryCreatedAt) || 0) - (Date.parse(left.recoveryCreatedAt) || 0))
            .slice(0, recoveryLimit);
          const recoveries = backups.map((backup, index) => {
            const metadata = recoveryMetadata(backup, "legacy-" + index);
            recoveryStore.put(recoveryRecord(presetKey, metadata, backup));
            return metadata;
          });
          const record = { presetKey, revision: 0, values, recoveries };
          auditStore.add(record);
          records.set(presetKey, record);
        }
        done(records);
      });
    });
  }

  function initialize(legacyAudits) {
    if (!initialization) {
      initialization = (async () => {
        const connection = await openDatabase();
        let closed = false;
        function markClosed() {
          closed = true;
          if (database === connection) database = null;
        }
        connection.onversionchange = () => {
          markClosed();
          connection.close();
        };
        connection.onclose = markClosed;

        try {
          const records = await loadAudits(connection, legacyAudits);
          if (closed) throw new Error("Inventory storage changed. Reload the app to continue.");
          cachedAudits = records;
          database = connection;
        } catch (error) {
          connection.close();
          throw error;
        }
      })();
    }
    return initialization;
  }

  function requireDatabase() {
    if (!database) throw new Error("Inventory storage is not available. Reload the app to continue.");
    return database;
  }

  function getValue(presetKey, key) {
    const value = cachedAudits.get(presetKey)?.values[key];
    return typeof value === "string" ? value : null;
  }

  function getAuditRevision(presetKey) {
    return cachedAudits.get(presetKey)?.revision ?? null;
  }

  function getRecoveryCopies(presetKey) {
    const record = cachedAudits.get(presetKey);
    return [...(record?.recoveries || []), ...(record?.checkpoints || [])]
      .sort((a, b) => (b.revision || 0) - (a.revision || 0))
      .map(metadata => ({ ...metadata }));
  }

  function checkpointSkipped(presetKey) {
    return Boolean(cachedAudits.get(presetKey)?.checkpointSkipped);
  }

  function originalAudit(presetKey) {
    const record = cachedAudits.get(presetKey);
    if (!record) throw new Error("The original audit is unavailable.");
    return { auditPreset: presetKey, revision: record.revision, values: { ...record.values } };
  }

  function latestRepairId(presetKey) {
    return cachedAudits.get(presetKey)?.repairId || "";
  }

  async function updateAudit(presetKey, expectedRevision, extraStores, update) {
    const connection = requireDatabase();
    const next = await transact(connection, [auditStoreName, ...extraStores], "readwrite", (transaction, read, done) => {
      const store = transaction.objectStore(auditStoreName);
      read(store.get(presetKey), current => {
        if ((current?.revision ?? null) !== expectedRevision) {
          done(null);
          return;
        }
        const previous = current || { presetKey, revision: 0, values: {}, recoveries: [] };
        const record = update({ ...previous, revision: previous.revision + 1 }, transaction, read);
        store.put(record);
        done(record);
      });
    });
    if (!next) return false;
    cachedAudits.set(presetKey, next);
    return true;
  }

  async function writeAudit(presetKey, expectedRevision, pairs, { newEntry, resetCheckpoint, makeCheckpoint, beforeRestore, preserveRecoveryId, verifyRecovery } = {}) {
    // The counter shares the audit's revision, so a rejected or stale entry cannot advance it.
    const count = (cachedAudits.get(presetKey)?.checkpointCount || 0) + 1;
    const due = Boolean(newEntry) && count >= checkpointInterval;
    const stores = due || beforeRestore ? [recoveryStoreName] : [];
    const commit = backup => updateAudit(presetKey, expectedRevision, stores, (record, transaction, read) => {
      // A failed restore must also roll back any eviction from the five-copy history.
      if (beforeRestore) addRecovery(record, transaction, beforeRestore, preserveRecoveryId);
      // Read back the exact new copy before allowing a device reset to commit.
      // An error rolls back the working audit and any change to the copy history.
      if (verifyRecovery) {
        if (!beforeRestore) throw new Error("A device reset requires a recovery copy.");
        const id = record.recoveries[0].id;
        read(transaction.objectStore(recoveryStoreName).get([presetKey, id]), saved => {
          if (saved?.presetKey !== presetKey || saved.id !== id || verifyRecovery(saved.backup) !== true) {
            throw new Error("Could not verify the device recovery copy.");
          }
        });
      }
      record.values = { ...record.values, ...Object.fromEntries(pairs) };
      if (resetCheckpoint || newEntry) record.checkpointCount = resetCheckpoint || due ? 0 : count;
      if (resetCheckpoint || due) record.checkpointSkipped = due && !backup;
      if (backup) {
        const store = transaction.objectStore(recoveryStoreName);
        const metadata = recoveryMetadata(backup, "automatic-" + record.revision);
        metadata.revision = record.revision;
        store.add(recoveryRecord(presetKey, metadata, backup));
        record.checkpoints = [metadata, ...(record.checkpoints || [])];
        for (const { id } of record.checkpoints.splice(checkpointLimit)) store.delete([presetKey, id]);
      }
      return record;
    });
    if (!due) return commit();
    try {
      return await commit(makeCheckpoint());
    } catch {
      // An optional copy may exceed quota even when the scan fits. An aborted transaction
      // leaves both previous copies intact. Retry the scan alone with the same revision.
      return commit();
    }
  }

  // The raw strings and repaired values commit together. Repair archives are
  // separate from the rolling five device copies, so a later save cannot evict them.
  function repairAudit(presetKey, expectedRevision, pairs) {
    return updateAudit(presetKey, expectedRevision, [recoveryStoreName], (record, transaction) => {
      const repairId = "before-repair-" + record.revision;
      const original = { auditPreset: presetKey, revision: expectedRevision, values: record.values };
      transaction.objectStore(recoveryStoreName).add(recoveryRecord(presetKey, { id: repairId }, original));
      return { ...record, repairId, values: { ...record.values, ...Object.fromEntries(pairs) } };
    });
  }

  function addRecovery(record, transaction, backup, preserveRecoveryId) {
    const store = transaction.objectStore(recoveryStoreName);
    const metadata = recoveryMetadata(backup, "revision-" + record.revision);
    metadata.revision = record.revision;
    store.add(recoveryRecord(record.presetKey, metadata, backup));
    record.recoveries = [metadata, ...record.recoveries];
    // Draft restoration follows this transaction. Keep its source in the
    // five-copy rotation, even if it would usually expire on this write.
    while (record.recoveries.length > recoveryLimit) {
      let index = record.recoveries.length - 1;
      if (record.recoveries[index].id === preserveRecoveryId) index--;
      const [expired] = record.recoveries.splice(index, 1);
      store.delete([record.presetKey, expired.id]);
    }
  }

  function appendRecoveryCopy(presetKey, expectedRevision, backup, formPairs = []) {
    return updateAudit(presetKey, expectedRevision, [recoveryStoreName], (record, transaction) => {
      addRecovery(record, transaction, backup);
      record.values = { ...record.values, ...Object.fromEntries(formPairs) };
      return record;
    });
  }

  async function readRecoveryCopy(presetKey, id) {
    if (!id) return null;
    return transact(requireDatabase(), recoveryStoreName, "readonly", (transaction, read, done) => {
      read(transaction.objectStore(recoveryStoreName).get([presetKey, id]), record => done(record?.backup ?? null));
    });
  }

  return {
    initialize, getValue, getAuditRevision, getRecoveryCopies, checkpointSkipped, writeAudit, appendRecoveryCopy,
    readRecoveryCopy, originalAudit, repairAudit, latestRepairId
  };
})();
