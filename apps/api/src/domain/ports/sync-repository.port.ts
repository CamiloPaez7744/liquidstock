import type { OfflineSyncCommand, UserRole } from "@liquistock/domain";

export interface SyncActorContext {
  role: UserRole;
}

export interface SyncCommandReceipt {
  idempotencyKey: string;
  status: "applied" | "already_processed" | "conflict_flagged" | "rejected";
  errorCode?: string;
  detail?: string;
}

export interface ISyncRepository {
  processCommandIdempotently(
    command: OfflineSyncCommand,
    actor?: SyncActorContext,
  ): Promise<SyncCommandReceipt>;
}
