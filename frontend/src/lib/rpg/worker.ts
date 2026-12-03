import { ProgressionCalculator, type ProgressionKind } from "../domain/progression";

const calculator = new ProgressionCalculator();
self.onmessage = (event: MessageEvent<unknown>) => {
  const request = event.data as { id?: unknown; values?: unknown } | null;
  const id = request?.id;
  try {
    if (!request || Object.keys(request).some((key) => key !== "id" && key !== "values") || !Number.isSafeInteger(id) || !Array.isArray(request.values) || request.values.length > 50_000) throw new Error("PROGRESSION_INVALID");
    const values = request.values.map((value: { kind: ProgressionKind; total: number }) => {
      if (!value || Object.keys(value).some((key) => key !== "kind" && key !== "total")) throw new Error("PROGRESSION_INVALID");
      return calculator.calculate(value.kind, value.total);
    });
    self.postMessage({ id, ok: true, values });
  } catch (error) {
    self.postMessage({ id, ok: false, code: error instanceof Error && error.message === "PROGRESSION_OVERFLOW" ? error.message : "PROGRESSION_INVALID" });
  }
};
