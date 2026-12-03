import { canonicalTables, MAX_BACKUP_BYTES, validateBackup, type BackupTables } from "./format";

self.onmessage = (event: MessageEvent<{ action: "parse" | "serialize" | "validate" | "compare"; value: unknown }>) => {
  try {
    const { action, value } = event.data;
    if (action === "compare") { const [a, b] = value as [BackupTables, BackupTables]; self.postMessage({ ok: true, value: canonicalTables(a) === canonicalTables(b) }); return; }
    if (action === "parse" && (typeof value !== "string" || new TextEncoder().encode(value).length > MAX_BACKUP_BYTES)) throw new Error("BACKUP_LIMIT");
    const backup = validateBackup(action === "parse" ? JSON.parse(value as string) : value);
    if (action === "parse" || action === "validate") self.postMessage({ ok: true, value: backup });
    else {
      const json = JSON.stringify(backup);
      if (new TextEncoder().encode(json).length > MAX_BACKUP_BYTES) throw new Error("BACKUP_LIMIT");
      self.postMessage({ ok: true, value: json });
    }
  } catch (error) { self.postMessage({ ok: false, code: error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "BACKUP_INVALID" }); }
};
