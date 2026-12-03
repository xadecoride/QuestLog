import { useId, type ComponentProps, type ReactNode } from "react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./select";

export const inputClass = "h-9 w-full min-w-0 rounded-sm border bg-background px-2 text-[13px] outline-none focus-visible:border-primary max-sm:h-11";
export function InputField({ label, ...props }: ComponentProps<"input"> & { label: string }) {
  const id = useId();
  return <div className="min-w-0 space-y-1.5"><label htmlFor={id} className="block text-[11px] text-muted-foreground">{label}</label><input id={id} className={inputClass} {...props} /></div>;
}
export function TextField({ label, ...props }: ComponentProps<"textarea"> & { label: string }) {
  const id = useId();
  return <div className="min-w-0 space-y-1.5"><label htmlFor={id} className="block text-[11px] text-muted-foreground">{label}</label><textarea id={id} className="block min-h-24 w-full rounded-sm border bg-background px-2 py-2 text-[13px] outline-none focus-visible:border-primary" {...props} /></div>;
}
export function SelectField({ label, value, onChange, options, disabled }: {
  label: string; value: string; onChange: (value: string) => void; options: Array<{ value: string; label: ReactNode }>; disabled?: boolean;
}) {
  const id = useId();
  return <div className="min-w-0 space-y-1.5"><label htmlFor={id} className="block text-[11px] text-muted-foreground">{label}</label><Select value={value} onValueChange={onChange} disabled={disabled}><SelectTrigger id={id} className="h-9 w-full border text-foreground"><span className="truncate"><SelectValue /></span></SelectTrigger><SelectContent className="z-[80] max-w-[calc(100vw-24px)]">{options.map((option) => <SelectItem key={option.value} value={option.value} className="max-w-[540px] truncate">{option.label}</SelectItem>)}</SelectContent></Select></div>;
}
