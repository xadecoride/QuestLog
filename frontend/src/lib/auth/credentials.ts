import Dexie, { type Table } from "dexie";
import { z } from "../schema";
import { deriveRoot, decodeKey, normalizeRoot } from "./crypto";
import { timestampSchema, workspaceIdSchema } from "../domain/contracts";

const recordSchema = z.strictObject({
  local_workspace_id: workspaceIdSchema.refine((id) => id.startsWith("local:")),
  master: z.string().refine((value) => { try { decodeKey(value); return true; } catch { return false; } }),
  workspace_id: z.string().regex(/^[0-9a-f]{64}$/), created_at: timestampSchema,
});
export type RootRecord = z.infer<typeof recordSchema>;

export class CredentialsDatabase extends Dexie {
  roots!: Table<RootRecord, string>;
  constructor() { super("questlog::credentials"); this.version(1).stores({ roots: "&local_workspace_id" }); }
}

async function validate(value: unknown): Promise<RootRecord> {
  const parsed = recordSchema.safeParse(value);
  if (!parsed.success || (await deriveRoot(parsed.data.master)).workspaceId !== parsed.data.workspace_id) throw new Error("ROOT_STORAGE_ERROR");
  return parsed.data;
}

export async function readRoot(localWorkspaceId: string): Promise<RootRecord | null> {
  const db = new CredentialsDatabase();
  try { const value = await db.roots.get(localWorkspaceId); return value ? await validate(value) : null; }
  catch { throw new Error("ROOT_STORAGE_ERROR"); } finally { db.close(); }
}

export async function saveRoot(localWorkspaceId: string, input: string): Promise<RootRecord> {
  const master = normalizeRoot(input), derived = await deriveRoot(master);
  const record = await validate({ local_workspace_id: localWorkspaceId, master, workspace_id: derived.workspaceId, created_at: new Date().toISOString() });
  const db = new CredentialsDatabase();
  try {
    return await db.transaction("rw", db.roots, async () => {
      const current = await db.roots.get(localWorkspaceId);
      if (current) {
        const checked = recordSchema.safeParse(current);
        if (!checked.success) throw new Error("ROOT_STORAGE_ERROR");
        if (checked.data.master !== master || checked.data.workspace_id !== derived.workspaceId) throw new Error("ROOT_CONFLICT");
        return checked.data;
      }
      await db.roots.add(record); return record;
    });
  } catch (error) {
    // eslint-disable-next-line preserve-caught-error -- IndexedDB errors may contain a root-bearing record
    throw new Error(error instanceof Error && error.message === "ROOT_CONFLICT" ? "ROOT_CONFLICT" : "ROOT_STORAGE_ERROR");
  }
  finally { db.close(); }
}
