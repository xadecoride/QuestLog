import type { Placement } from "./contracts";

const alphabet = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz";
export const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
export const comparePosition = (a: { sort_key: string; id: string }, b: { sort_key: string; id: string }) => compareText(a.sort_key, b.sort_key) || compareText(a.id, b.id);
export const samePlacement = (a: Placement, b: Placement) => a.project_id === b.project_id && a.section_id === b.section_id && a.parent_task_id === b.parent_task_id;

// null means the existing interval needs a transactional sibling rebalance.
export function keyBetween(lower: string | null, upper: string | null): string | null {
  if (lower !== null && upper !== null && lower >= upper) return null;
  let prefix = "", a = lower ?? "", b = upper;
  for (let i = 0; i < 128; i++) {
    if (b === "") return null;
    const lo = a.length ? alphabet.indexOf(a[0]!) : -1;
    const hi = b === null ? alphabet.length : alphabet.indexOf(b[0]!);
    if (lo === hi) { prefix += a[0]; a = a.slice(1); b = b!.slice(1); continue; }
    if (hi - lo > 1) {
      const result = prefix + alphabet[Math.floor((lo + hi) / 2)]!;
      return result.length <= 128 && (lower === null || result > lower) && (upper === null || result < upper) ? result : null;
    }
    if (lo === -1) { prefix += alphabet[hi]; b = b!.slice(1); }
    else { prefix += alphabet[lo]; a = a.slice(1); b = null; }
  }
  return null;
}

export function balancedKeys(count: number): string[] {
  const base = BigInt(alphabet.length), width = 10, capacity = base ** BigInt(width);
  const step = capacity / BigInt(count + 1);
  return Array.from({ length: count }, (_, index) => {
    let number = step * BigInt(index + 1), key = "";
    for (let digit = 0; digit < width; digit++) { key = alphabet[Number(number % base)] + key; number /= base; }
    return key;
  });
}
