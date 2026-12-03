import type { ComponentProps } from "react";
import { cn } from "@/lib/utils";

export function Kbd({ className, ...props }: ComponentProps<"kbd">) {
  return (
    <kbd className={cn("inline-flex min-w-4 items-center justify-center rounded-sm border bg-sidebar px-1 font-mono text-[10px] leading-[18px] text-muted-foreground", className)} {...props} />
  );
}
