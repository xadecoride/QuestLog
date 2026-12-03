import { localIdentitySchema, syncMetaSchema, type LocalIdentity } from "../domain/contracts";
import { DomainError } from "../domain/errors";
import { newId } from "../domain/ids";
import { LocalRegistry, WorkspaceDatabase } from "./database";

export async function initializeWorkspace(db: WorkspaceDatabase, deviceId: string): Promise<void> {
  await db.open();
  await db.transaction("rw", db.sync_meta, async () => {
    const existing = await db.sync_meta.get(db.workspaceId);
    if (existing) {
      const meta = syncMetaSchema.parse(existing);
      if (meta.device_id !== deviceId) throw new DomainError("WORKSPACE_MISMATCH");
      return;
    }
    await db.sync_meta.add(syncMetaSchema.parse({
      workspace_id: db.workspaceId, device_id: deviceId, last_pull_cursor: "0",
      last_successful_sync_at: null, server_time_offset_ms: 0, schema_version: 2,
      hlc_wall_time_ms: 0, hlc_logical_counter: 0,
    }));
  });
}

export async function bootstrapLocalWorkspace(): Promise<{ identity: LocalIdentity; db: WorkspaceDatabase }> {
  const registry = new LocalRegistry();
  let db: WorkspaceDatabase | undefined;
  try {
    const identity = await registry.transaction("rw", registry.workspaces, async () => {
      const existing = await registry.workspaces.get("active");
      if (existing) return localIdentitySchema.parse(existing);
      const created = localIdentitySchema.parse({
        slot: "active", workspace_id: `local:${newId()}`, device_id: newId(), created_at: new Date().toISOString(),
      });
      await registry.workspaces.add(created);
      return created;
    });
    db = new WorkspaceDatabase(identity.workspace_id);
    await initializeWorkspace(db, identity.device_id);
    return { identity, db };
  } catch (error) {
    db?.close();
    throw error; // No deletion, silent reset or in-memory fallback.
  } finally {
    registry.close();
  }
}
