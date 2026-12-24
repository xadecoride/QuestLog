export type MarkdownLine = { line: number; text: string; kind: "text" | "heading" | "bullet" | "check" | "code"; checked?: boolean };
export function markdownLines(source: string): MarkdownLine[] {
  let fenced = false;
  return source.split("\n").flatMap((text, line): MarkdownLine[] => {
    if (/^\s*```/.test(text)) { fenced = !fenced; return []; }
    if (fenced) return [{ line, text, kind: "code" }];
    const check = text.match(/^\s*[-*] \[([ xX])\] (.*)$/);
    if (check) return [{ line, text: check[2]!, checked: check[1] !== " ", kind: "check" }];
    if (/^#{1,6} /.test(text)) return [{ line, text: text.replace(/^#{1,6} /, ""), kind: "heading" }];
    if (/^\s*[-*] /.test(text)) return [{ line, text: text.replace(/^\s*[-*] /, ""), kind: "bullet" }];
    return [{ line, text, kind: "text" }];
  });
}
export function toggleMarkdownCheck(source: string, index: number): string {
  const item = markdownLines(source).find((line) => line.line === index && line.kind === "check");
  if (!item) return source;
  return source.split("\n").map((line, i) => i === index ? line.replace(/^(\s*[-*] \[)[ xX](\])/, `$1${item.checked ? " " : "x"}$2`) : line).join("\n");
}
export function safeLink(url: string): string | null {
  if (!/^https?:\/\//i.test(url) || [...url].some((char) => char.charCodeAt(0) <= 32)) return null;
  try { return ["http:", "https:"].includes(new URL(url).protocol) ? url : null; } catch { return null; }
}

/** Local Obsidian-style [[Target]] / [[Target|Label]] reference. */
export function wikilinkTarget(raw: string): { target: string; label: string } | null {
  const body = raw.startsWith("[[") && raw.endsWith("]]") ? raw.slice(2, -2) : "";
  if (!body || body.length > 300) return null;
  const [targetRaw, ...alias] = body.split("|");
  const target = targetRaw?.trim() ?? "";
  if (!target || [...target].some((char) => char.charCodeAt(0) <= 32)) return null;
  return { target, label: alias.join("|").trim() || target };
}
