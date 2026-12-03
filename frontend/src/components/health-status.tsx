import { useEffect, useState } from "react";
import { CircleCheck, CloudOff, LoaderCircle, RotateCw } from "lucide-react";
import { z } from "@/lib/schema";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

const healthSchema = z.object({
  status: z.literal("ok"),
  service: z.literal("questlog-api"),
  database: z.literal("ready"),
});

type Status = "checking" | "ready" | "unavailable";

export function HealthStatus() {
  const [status, setStatus] = useState<Status>("checking");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const timeout = window.setTimeout(() => controller.abort(), 5000);

    async function check() {
      try {
        const response = await fetch("/api/healthz", {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!response.ok) throw new Error("API unavailable");
        healthSchema.parse(await response.json());
        if (active) setStatus("ready");
      } catch {
        if (active) setStatus("unavailable");
      } finally {
        window.clearTimeout(timeout);
      }
    }

    void check();
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timeout);
    };
  }, [attempt]);

  const Icon = status === "ready" ? CircleCheck : status === "checking" ? LoaderCircle : CloudOff;
  const label = status === "ready" ? "API · SQLite OK" : status === "checking" ? "Проверяем API" : "API недоступен";

  return (
    <div className="flex items-center gap-1">
      <Badge
        role="status"
        className={cn(
          "border-transparent px-0 text-muted-foreground",
          status === "ready" && "text-foreground/70",
        )}
      >
        <Icon aria-hidden="true" className={cn("size-3.5", status === "checking" && "animate-spin")} />
        {label}
      </Badge>
      <Button
        size="icon"
        variant="ghost"
        className="ml-auto size-7 text-muted-foreground"
        aria-label="Проверить API повторно"
        title="Проверить API повторно"
        disabled={status === "checking"}
        onClick={() => {
          setStatus("checking");
          setAttempt((value) => value + 1);
        }}
      >
        <RotateCw className="!size-3" />
      </Button>
    </div>
  );
}
