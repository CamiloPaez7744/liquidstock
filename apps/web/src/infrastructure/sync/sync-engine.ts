import {
  API_BASE_URL,
  clearStoredSession,
  getAuthToken,
  WS_BASE_URL,
} from "../api/api-client.js";
import { getOrCreateDeviceId, localDb } from "../storage/dexie/db.js";

export type ConnectivityState = "online" | "syncing" | "offline";

export interface SyncStatusSnapshot {
  connectivity: ConnectivityState;
  pendingCount: number;
  lastSyncedAt: string | null;
  wsConnected: boolean;
  lastSyncError?: string | null;
}

type StatusListener = (snapshot: SyncStatusSnapshot) => void;
type RemoteEventListener = (eventType: string) => void;

const MAX_BATCH_COMMANDS = 200;
const MAX_CLIENT_ERROR_ATTEMPTS = 3;

export class SyncEngine {
  private readonly statusListeners = new Set<StatusListener>();
  private readonly remoteListeners = new Set<RemoteEventListener>();
  private readonly flushingBranches = new Set<string>();
  private socket: WebSocket | null = null;
  private flushTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private activeBranchId: string | null = null;
  private state: SyncStatusSnapshot = {
    connectivity: typeof navigator !== "undefined" && navigator.onLine ? "online" : "offline",
    pendingCount: 0,
    lastSyncedAt: null,
    wsConnected: false,
    lastSyncError: null,
  };

  subscribe(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.state);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  onRemoteChange(listener: RemoteEventListener): () => void {
    this.remoteListeners.add(listener);
    return () => {
      this.remoteListeners.delete(listener);
    };
  }

  private emit(patch: Partial<SyncStatusSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.statusListeners) {
      listener(this.state);
    }
  }

  start(branchId: string): () => void {
    this.activeBranchId = branchId;

    const onOnline = () => {
      this.emit({ connectivity: "online" });
      void this.flushOutbox(branchId);
      this.connectWebSocket(branchId);
    };
    const onOffline = () => {
      this.emit({ connectivity: "offline", wsConnected: false });
    };

    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);

    void this.refreshPendingCount(branchId);
    this.connectWebSocket(branchId);
    this.flushTimer = window.setInterval(() => {
      void this.flushOutbox(branchId);
    }, 5_000);

    return () => {
      this.activeBranchId = null;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
      if (this.flushTimer !== null) window.clearInterval(this.flushTimer);
      if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
      this.socket?.close();
    };
  }

  private connectWebSocket(branchId: string): void {
    if (typeof navigator !== "undefined" && !navigator.onLine) return;
    const token = getAuthToken();
    if (!token) return;
    try {
      this.socket?.close();
      const ws = new WebSocket(`${WS_BASE_URL}/ws/${branchId}?token=${encodeURIComponent(token)}`);
      this.socket = ws;

      ws.onopen = () => this.emit({ wsConnected: true, connectivity: "online" });
      ws.onclose = () => {
        this.emit({ wsConnected: false });
        if (this.activeBranchId === branchId && navigator.onLine) {
          this.reconnectTimer = window.setTimeout(() => this.connectWebSocket(branchId), 4_000);
        }
      };
      ws.onerror = () => this.emit({ wsConnected: false });
      ws.onmessage = (evt) => {
        try {
          const parsed = JSON.parse(String(evt.data)) as { type?: string };
          if (parsed.type && parsed.type !== "CONNECTED") {
            for (const cb of this.remoteListeners) {
              cb(parsed.type);
            }
          }
        } catch {
          // Ignore malformed ws messages
        }
      };
    } catch {
      this.emit({ wsConnected: false });
    }
  }

  async refreshPendingCount(branchId?: string): Promise<number> {
    const targetBranch = branchId ?? this.activeBranchId;
    const pendingCount = targetBranch
      ? await localDb.syncOutbox
          .where("[branchId+syncStatus]")
          .equals([targetBranch, "pending"])
          .count()
      : await localDb.syncOutbox.where("syncStatus").equals("pending").count();
    this.emit({ pendingCount });
    return pendingCount;
  }

  async flushOutbox(branchId: string): Promise<boolean> {
    if (this.flushingBranches.has(branchId)) {
      return false;
    }

    const pending = await localDb.syncOutbox
      .where("[branchId+syncStatus]")
      .equals([branchId, "pending"])
      .sortBy("idempotencyKey");

    this.emit({ pendingCount: pending.length });
    if (pending.length === 0 || (typeof navigator !== "undefined" && !navigator.onLine)) {
      return false;
    }

    const batch = pending.slice(0, MAX_BATCH_COMMANDS);
    this.flushingBranches.add(branchId);
    this.emit({ connectivity: "syncing" });
    try {
      const token = getAuthToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;

      const response = await fetch(`${API_BASE_URL}/api/v1/sync/batch`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          branchId,
          deviceId: getOrCreateDeviceId(),
          commands: batch.map((p) => ({
            idempotencyKey: p.idempotencyKey,
            branchId: p.branchId,
            deviceId: p.deviceId,
            userId: p.userId,
            commandType: p.commandType,
            clientHlc: p.clientHlc,
            payload: p.payload,
          })),
        }),
      });

      if (response.status === 401) {
        clearStoredSession();
        if (typeof window !== "undefined") {
          window.dispatchEvent(new CustomEvent("liquistock:unauthorized"));
        }
        this.emit({ connectivity: "online", lastSyncError: "Sesión expirada. Inicia sesión nuevamente." });
        return false;
      }

      if (!response.ok) {
        let serverErrorCode: string | null = null;
        let serverErrorMessage = `Sync HTTP ${response.status}`;
        try {
          const errBody = (await response.json()) as { error?: string; message?: string };
          serverErrorCode = typeof errBody.error === "string" ? errBody.error : null;
          if (typeof errBody.message === "string" && errBody.message) {
            serverErrorMessage = errBody.message;
          } else if (serverErrorCode) {
            serverErrorMessage = serverErrorCode;
          }
        } catch {
          // Ignore non-JSON error body
        }

        // 409 SHIFT_REQUIRED / SHIFT_EXPIRED_24H: server is reachable, keep commands pending until shift is open
        if (response.status === 409) {
          this.emit({ connectivity: "online", lastSyncError: serverErrorMessage });
          return false;
        }

        // Permanent/poison 4xx client errors: track attempts and quarantine after threshold so outbox doesn't deadlock
        if (response.status >= 400 && response.status < 500) {
          let quarantined = false;
          await localDb.transaction("rw", localDb.syncOutbox, async () => {
            for (const cmd of batch) {
              const nextAttempts = (cmd.attempts ?? 0) + 1;
              const nextStatus =
                nextAttempts >= MAX_CLIENT_ERROR_ATTEMPTS ? "rejected" : "pending";
              if (nextStatus === "rejected") quarantined = true;
              await localDb.syncOutbox.update(cmd.idempotencyKey, {
                attempts: nextAttempts,
                lastError: serverErrorMessage,
                syncStatus: nextStatus,
              });
            }
          });
          const remaining = await this.refreshPendingCount(branchId);
          this.emit({
            connectivity: "online",
            pendingCount: remaining,
            lastSyncError: serverErrorMessage,
          });
          if (quarantined) {
            for (const cb of this.remoteListeners) {
              cb("SYNC_QUARANTINED");
            }
          }
          return false;
        }

        throw new Error(serverErrorMessage);
      }

      const data = (await response.json()) as {
        receipts: Array<{
          idempotencyKey: string;
          status: string;
          errorCode?: string;
          detail?: string;
        }>;
        serverTime: string;
      };

      let hadRejectionOrConflict = false;
      let latestError: string | null = null;

      await localDb.transaction("rw", localDb.syncOutbox, async () => {
        for (const receipt of data.receipts) {
          const existing = await localDb.syncOutbox.get(receipt.idempotencyKey);
          if (receipt.status === "rejected") {
            hadRejectionOrConflict = true;
            latestError = receipt.detail ?? receipt.errorCode ?? "Operación rechazada por el servidor";
            await localDb.syncOutbox.update(receipt.idempotencyKey, {
              syncStatus: "rejected",
              attempts: (existing?.attempts ?? 0) + 1,
              lastError: latestError,
            });
          } else if (receipt.status === "conflict_flagged") {
            hadRejectionOrConflict = true;
            await localDb.syncOutbox.update(receipt.idempotencyKey, {
              syncStatus: "conflict",
              lastError: receipt.detail,
            });
          } else {
            await localDb.syncOutbox.update(receipt.idempotencyKey, {
              syncStatus: "synced",
            });
          }
        }
      });

      const remaining = await this.refreshPendingCount(branchId);
      this.emit({
        connectivity: "online",
        pendingCount: remaining,
        lastSyncedAt: data.serverTime,
        lastSyncError: latestError,
      });

      if (hadRejectionOrConflict) {
        for (const cb of this.remoteListeners) {
          cb("SYNC_RECONCILE");
        }
      }

      return true;
    } catch {
      this.emit({ connectivity: "offline" });
      return false;
    } finally {
      this.flushingBranches.delete(branchId);
    }
  }
}

export const syncEngine = new SyncEngine();
