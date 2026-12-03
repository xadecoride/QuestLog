import { useEffect, useMemo, useState } from "react";
import type { LevelProgress } from "../domain/progression";
import { ProgressionWorker } from "./client";

export type LevelInput = { id?: string; total: number };

// Confirmed totals only: pending estimates never raise a confirmed level.
export function useLevels(globalInput: LevelInput, statInputs: LevelInput[]) {
  const worker = useMemo(() => new ProgressionWorker(), []);
  useEffect(() => () => worker.dispose(), [worker]);
  const values = useMemo(() => [
    { kind: "global" as const, total: globalInput.total },
    ...statInputs.map((input) => ({ kind: "stat" as const, total: input.total })),
  ], [globalInput.total, statInputs]);
  const [levels, setLevels] = useState<LevelProgress[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    worker.calculate(values).then((computed) => {
      if (!cancelled) setLevels(computed);
    }).catch(() => {
      if (!cancelled) setLevels(null);
    });
    return () => { cancelled = true; };
  }, [worker, values]);
  const byId = useMemo(() => {
    const map = new Map<string, LevelProgress>();
    if (levels) for (let index = 0; index < statInputs.length; index++) {
      const id = statInputs[index]!.id;
      if (id) map.set(id, levels[index + 1]!);
    }
    return map;
  }, [levels, statInputs]);
  return { global: levels?.[0] ?? null, byId };
}
