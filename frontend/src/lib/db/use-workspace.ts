import { useEffect, useMemo, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { bootstrapLocalWorkspace } from "./bootstrap";
import { LocalRegistry, type WorkspaceDatabase } from "./database";
import { localIdentitySchema } from "../domain/contracts";
import { createWorkspaceReader } from "./read-workspace";

type Workspace = Awaited<ReturnType<typeof bootstrapLocalWorkspace>>;
export function useWorkspace() {
  const [state, setState] = useState<{ workspace?: Workspace; error?: unknown }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let cancelled = false;
    let owned: WorkspaceDatabase | undefined;
    void bootstrapLocalWorkspace().then((workspace) => {
      owned = workspace.db;
      if (cancelled) owned.close(); else setState({ workspace });
    }).catch((error: unknown) => { if (!cancelled) setState({ error }); });
    return () => { cancelled = true; owned?.close(); };
  }, [attempt]);
  return { ...state, retry: () => { setState({}); setAttempt((value) => value + 1); } };
}

export function useWorkspaceData(db: WorkspaceDatabase, attempt: number) {
  const read = useMemo(() => createWorkspaceReader(db), [db]);
  return useLiveQuery(read, [read, attempt]);
}

export function useActiveIdentity() {
  const registry = useMemo(() => new LocalRegistry(), []);
  useEffect(() => () => registry.close(), [registry]);
  return useLiveQuery(async () => {
    try { return { identity: localIdentitySchema.parse(await registry.workspaces.get("active")), error: false }; }
    catch { return { identity: null, error: true }; }
  }, [registry]);
}
