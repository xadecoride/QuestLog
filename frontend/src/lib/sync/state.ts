import { z } from "../schema";
import { errorCodeSchema, uuidSchema, timestampSchema } from "../domain/contracts";
import { mutationSchema, receiptSchema, serverWorkspaceSchema } from "./protocol";

export const controlSchema = z.strictObject({ slot: z.literal("active"), server_workspace_id: serverWorkspaceSchema,
  enabled: z.boolean(), last_error_code: errorCodeSchema.nullable(), last_run_at: timestampSchema.nullable() });
export const requestSchema = z.strictObject({ id: uuidSchema, mutation: mutationSchema }).refine((value) => value.id === value.mutation.mutation_id);
export const storedReceiptSchema = z.strictObject({ id: uuidSchema, receipt: receiptSchema }).refine((value) => value.id === value.receipt.mutation_id);
export type SyncControl = z.infer<typeof controlSchema>;
export type FrozenRequest = z.infer<typeof requestSchema>;
export type StoredReceipt = z.infer<typeof storedReceiptSchema>;
