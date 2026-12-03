import type { ComponentProps } from "react";
import * as SelectPrimitive from "@radix-ui/react-select";
import { Check, ChevronDown, ChevronUp } from "lucide-react";
import { cn } from "@/lib/utils";

export const Select = SelectPrimitive.Root;
export const SelectValue = SelectPrimitive.Value;

export function SelectTrigger({ children, className, ...props }: ComponentProps<typeof SelectPrimitive.Trigger>) {
  return (
    <SelectPrimitive.Trigger className={cn("flex h-8 items-center justify-between gap-2 rounded-sm px-2 text-xs text-muted-foreground outline-none hover:bg-muted focus-visible:ring-1 focus-visible:ring-ring data-[state=open]:bg-muted max-sm:h-11", className)} {...props}>
      {children}<SelectPrimitive.Icon><ChevronDown className="size-3" aria-hidden="true" /></SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

export function SelectContent({ children, className, ...props }: ComponentProps<typeof SelectPrimitive.Content>) {
  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content position="popper" sideOffset={4} className={cn("z-50 min-w-40 overflow-hidden rounded-md border bg-popover p-1 text-foreground", className)} {...props}>
        <SelectPrimitive.ScrollUpButton className="flex h-5 justify-center"><ChevronUp className="size-3" /></SelectPrimitive.ScrollUpButton>
        <SelectPrimitive.Viewport className="max-h-64">{children}</SelectPrimitive.Viewport>
        <SelectPrimitive.ScrollDownButton className="flex h-5 justify-center"><ChevronDown className="size-3" /></SelectPrimitive.ScrollDownButton>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

export function SelectItem({ children, className, ...props }: ComponentProps<typeof SelectPrimitive.Item>) {
  return (
    <SelectPrimitive.Item className={cn("relative flex h-8 cursor-pointer items-center gap-2 rounded-sm pl-2 pr-7 text-xs outline-none data-[highlighted]:bg-muted max-sm:h-11", className)} {...props}>
      <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      <SelectPrimitive.ItemIndicator className="absolute right-2"><Check className="size-3" /></SelectPrimitive.ItemIndicator>
    </SelectPrimitive.Item>
  );
}
