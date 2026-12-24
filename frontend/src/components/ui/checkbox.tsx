import type { ComponentProps } from "react";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { Check } from "lucide-react";
import { cn } from "@/lib/utils";

export function Checkbox({ className, ...props }: ComponentProps<typeof CheckboxPrimitive.Root>) {
  return (
    <CheckboxPrimitive.Root
      data-slot="checkbox"
      className={cn("group flex size-3.5 shrink-0 items-center justify-center bg-transparent text-foreground outline-none focus-visible:ring-1 focus-visible:ring-ring max-sm:-ml-1.5 max-sm:size-11", className)}
      {...props}
    >
      <span className="flex size-3.5 items-center justify-center rounded-sm border border-zinc-600 transition-colors duration-150 ease-tactical group-hover:border-zinc-400 group-data-[state=checked]:border-zinc-400 group-data-[state=checked]:bg-zinc-700 max-sm:size-5 max-sm:border-zinc-500"><CheckboxPrimitive.Indicator><Check className="size-3" strokeWidth={2} /></CheckboxPrimitive.Indicator></span>
    </CheckboxPrimitive.Root>
  );
}
