import type { OfflineSyncCommand } from "@liquistock/domain";
import type {
  ISyncRepository,
  SyncActorContext,
  SyncCommandReceipt,
} from "../../domain/ports/sync-repository.port.js";

export interface SyncBatchOutput {
  receipts: SyncCommandReceipt[];
  serverTime: string;
}

export class SyncRejectionError extends Error {
  readonly errorCode: string;

  constructor(errorCode: string, message: string) {
    super(message);
    this.name = "SyncRejectionError";
    this.errorCode = errorCode;
  }
}

/**
 * Application Use Case: processes an offline tablet's outbox batch in chronological order
 * (guaranteed by UUIDv7 keys) with strict idempotency and per-command error isolation
 * so one rejected command never deadlocks or crashes the entire offline outbox batch.
 */
export class ProcessSyncBatchUseCase {
  constructor(private readonly syncRepo: ISyncRepository) {}

  async execute(
    commands: readonly OfflineSyncCommand[],
    actor?: SyncActorContext,
  ): Promise<SyncBatchOutput> {
    const ordered = [...commands].sort((a, b) =>
      a.idempotencyKey.localeCompare(b.idempotencyKey),
    );

    const receipts: SyncCommandReceipt[] = [];
    for (const cmd of ordered) {
      try {
        const receipt = await this.syncRepo.processCommandIdempotently(cmd, actor);
        receipts.push(receipt);
      } catch (err) {
        if (err instanceof SyncRejectionError) {
          receipts.push({
            idempotencyKey: cmd.idempotencyKey,
            status: "rejected",
            errorCode: err.errorCode,
            detail: err.message,
          });
        } else {
          receipts.push({
            idempotencyKey: cmd.idempotencyKey,
            status: "rejected",
            errorCode: "SYNC_COMMAND_FAILED",
            detail: err instanceof Error ? err.message : "Error al procesar comando de sincronización.",
          });
        }
      }
    }

    return {
      receipts,
      serverTime: new Date().toISOString(),
    };
  }
}
