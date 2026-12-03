import { Fragment } from "react";
import { Checkbox } from "./ui/checkbox";
import { markdownLines, safeLink } from "@/lib/markdown";

function Inline({ text }: { text: string }) {
  return text.split(/(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g).map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("*") && part.endsWith("*")) return <em key={i}>{part.slice(1, -1)}</em>;
    if (part.startsWith("`") && part.endsWith("`")) return <code key={i} className="rounded-sm bg-muted px-1 font-mono text-xs">{part.slice(1, -1)}</code>;
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    const href = link ? safeLink(link[2]!) : null;
    return href ? <a key={i} href={href} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{link![1]}</a> : <Fragment key={i}>{part}</Fragment>;
  });
}

export function MarkdownPreview({ source, disabled = false, onToggle }: { source: string; disabled?: boolean; onToggle: (line: number) => void }) {
  return <div className="space-y-1 break-words text-[13px] leading-6" aria-label="Предпросмотр Markdown">
    {markdownLines(source).map((item) => item.kind === "check" ? <div key={item.line} className="flex items-start gap-2"><Checkbox disabled={disabled} checked={item.checked} aria-label={`Пункт: ${item.text}`} className="mt-1 shrink-0" onCheckedChange={() => onToggle(item.line)} /><span><Inline text={item.text} /></span></div>
      : item.kind === "code" ? <pre key={item.line} className="whitespace-pre-wrap rounded-sm bg-muted px-2 font-mono text-xs">{item.text || " "}</pre>
      : item.kind === "heading" ? <p key={item.line} className="pt-2 font-semibold"><Inline text={item.text} /></p>
      : <p key={item.line}>{item.kind === "bullet" ? "• " : ""}<Inline text={item.text || "\u00a0"} /></p>)}
  </div>;
}
