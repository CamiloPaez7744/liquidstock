import { useCallback, useEffect, useState } from "react";
import {
  Clock,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  UserCheck,
  Wallet,
  X,
} from "lucide-react";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { formatCOP } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import { StaffConsumptionPicker } from "./StaffConsumptionPicker.js";
import {
  formatEntryTypeLabel,
  formatPricingPolicyLabel,
  formatRoleLabel,
  formatSettlementModeLabel,
  type MyStaffAccountResponse,
  type StaffAccountEntryItem,
} from "./staff-accounts.types.js";

type StoreType = ReturnType<typeof useLiquiStock>;

function formatMmSs(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${m}:${String(rem).padStart(2, "0")}`;
}

export function MyStaffAccountModal({
  store,
  branchId,
  isAdmin,
  onClose,
  onBalanceChange,
  onOpenTeamPayroll,
}: {
  store: StoreType;
  branchId: string;
  isAdmin: boolean;
  onClose: () => void;
  onBalanceChange?: (pendingBalance: number, pendingCount: number) => void;
  onOpenTeamPayroll?: () => void;
}) {
  const { toast } = useFeedback();
  const [data, setData] = useState<MyStaffAccountResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [showPicker, setShowPicker] = useState(false);
  const [voidingId, setVoidingId] = useState<string | null>(null);
  const [voidReason, setVoidReason] = useState("Error al registrar");
  const [busy, setBusy] = useState(false);
  const [loadedAtMs, setLoadedAtMs] = useState(() => Date.now());
  const [nowMs, setNowMs] = useState(() => Date.now());

  const loadAccount = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<MyStaffAccountResponse>(
        `/api/v1/branches/${branchId}/staff-accounts/me`,
      );
      setData(res);
      const t = Date.now();
      setLoadedAtMs(t);
      setNowMs(t);
      onBalanceChange?.(res.pendingBalance, res.pendingCount);
    } catch (err) {
      toast({
        kind: "error",
        title: "No se pudo cargar tu cuenta",
        description: err instanceof Error ? err.message : "Error de conexión",
      });
    } finally {
      setLoading(false);
    }
  }, [branchId, onBalanceChange, toast]);

  useEffect(() => {
    void loadAccount();
  }, [loadAccount]);

  // Live countdown ticker while any entry has an active 3-minute self-void window
  useEffect(() => {
    if (!data?.entries.some((e) => e.canSelfVoid && e.selfVoidSecondsLeft > 0)) return;
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [data]);

  const elapsedSinceLoadSec = Math.max(0, Math.floor((nowMs - loadedAtMs) / 1000));

  const handleConfirmVoid = async (entry: StaffAccountEntryItem) => {
    setBusy(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/staff-accounts/entries/${entry.id}/void`, {
        method: "POST",
        body: JSON.stringify({ reason: voidReason.trim() || "Error al registrar" }),
      });
      haptics.success();
      setVoidingId(null);
      setVoidReason("Error al registrar");
      toast({
        kind: "success",
        title: "Consumo anulado",
        description: `${entry.description} fue anulado y el stock se restauró.`,
      });
      await Promise.all([store.refresh(), loadAccount()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo anular",
        description: err instanceof Error ? err.message : "Error anulando el movimiento",
      });
    } finally {
      setBusy(false);
    }
  };

  const pendingEntries = (data?.entries ?? []).filter((e) => e.status === "pending");
  const historyEntries = (data?.entries ?? []).filter((e) => e.status !== "pending");
  const canAddConsumption = Boolean(isAdmin || data?.hasOpenShift);

  return (
    <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 backdrop-blur-sm sm:items-center sm:p-4">
      <div className="solid-card flex max-h-[92dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl border border-white/15 sm:rounded-3xl">
        {/* Header */}
        <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-3.5 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary ring-1 ring-primary/30">
              <Wallet className="h-5 w-5" />
            </div>
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h2 className="truncate font-display text-base font-bold">Mi Cuenta Personal</h2>
                {data && (
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-bold uppercase text-primary">
                    {formatRoleLabel(data.user.role)}
                  </span>
                )}
              </div>
              <p className="truncate text-xs text-muted-foreground">
                {data?.user.fullName ?? "Cargando..."} ·{" "}
                {formatPricingPolicyLabel(data?.pricingPolicy)}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1.5">
            {isAdmin && onOpenTeamPayroll && (
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenTeamPayroll();
                }}
                className="press-response hidden items-center gap-1.5 rounded-xl bg-accent/15 px-3 py-2 text-xs font-bold text-accent ring-1 ring-accent/35 sm:flex"
              >
                <UserCheck className="h-3.5 w-3.5" />
                Equipo / Nómina
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadAccount()}
              title="Actualizar"
              className="press-response flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-muted-foreground hover:text-foreground"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              className="press-response flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-muted-foreground hover:text-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 sm:p-5">
          {/* Summary KPI Strip */}
          {data && (
            <div className="grid gap-2.5 sm:grid-cols-3">
              <div className="rounded-2xl border border-primary/30 bg-primary/10 p-3.5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-primary">
                  Saldo Pendiente
                </p>
                <p className="mt-1 font-display text-2xl font-bold tabular-nums text-foreground">
                  {formatCOP(data.pendingBalance)}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  {data.pendingCount} {data.pendingCount === 1 ? "movimiento" : "movimientos"} por
                  liquidar
                </p>
              </div>
              <div className="rounded-2xl border border-white/10 bg-background/60 p-3.5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Consumos Pendientes
                </p>
                <p className="mt-1 font-display text-lg font-bold tabular-nums text-foreground">
                  {formatCOP(data.pendingConsumptionTotal)}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  Turno actual: {formatCOP(data.currentShiftTotal)}
                </p>
              </div>
              <div className="rounded-2xl border border-white/10 bg-background/60 p-3.5">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Adelantos y Novedades
                </p>
                <p className="mt-1 font-display text-lg font-bold tabular-nums text-foreground">
                  {formatCOP(data.pendingAdvancesTotal + data.pendingAdjustmentsTotal)}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">
                  Adelantos: {formatCOP(data.pendingAdvancesTotal)}
                </p>
              </div>
            </div>
          )}

          {/* Action Bar */}
          {data && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              {!canAddConsumption ? (
                <div className="flex flex-1 items-center gap-2 rounded-xl border border-warning/35 bg-warning/10 px-3 py-2 text-xs text-warning">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span>Debe haber un turno de caja abierto para registrar consumos en tu cuenta.</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    haptics.tap();
                    setShowPicker((v) => !v);
                  }}
                  className="press-response flex min-h-11 items-center gap-1.5 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground"
                >
                  <Plus className="h-4 w-4" />
                  {showPicker ? "Ocultar catálogo" : "Agregar consumo"}
                </button>
              )}

              {!isAdmin && (
                <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
                  <Clock className="h-3.5 w-3.5" />
                  Puedes anular un consumo propio hasta 3 min después de registrarlo.
                </span>
              )}
            </div>
          )}

          {/* Inline Product Picker */}
          {showPicker && data && (
            <StaffConsumptionPicker
              store={store}
              branchId={branchId}
              targetUserId={data.user.id}
              targetUserName={data.user.fullName}
              pricingPolicy={data.pricingPolicy}
              onAdded={loadAccount}
              onClose={() => setShowPicker(false)}
            />
          )}

          {/* Pending Entries */}
          <section className="space-y-2">
            <h3 className="font-display text-sm font-bold text-foreground">
              Pendientes por Liquidar ({pendingEntries.length})
            </h3>
            {pendingEntries.length === 0 ? (
              <p className="rounded-2xl border border-white/10 bg-background/50 p-5 text-center text-xs text-muted-foreground">
                No tienes consumos ni novedades pendientes. Tu cuenta está al día.
              </p>
            ) : (
              <div className="divide-y divide-white/10 rounded-2xl border border-white/10 bg-background/50 px-3">
                {pendingEntries.map((entry) => {
                  const liveSecondsLeft = entry.canSelfVoid
                    ? Math.max(0, entry.selfVoidSecondsLeft - elapsedSinceLoadSec)
                    : 0;
                  const canVoidNow = isAdmin || (entry.canSelfVoid && liveSecondsLeft > 0);
                  const isVoiding = voidingId === entry.id;

                  return (
                    <div key={entry.id} className="py-3 text-xs">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-foreground">
                              {entry.description}
                            </span>
                            <span
                              className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                entry.entryType === "consumption"
                                  ? "bg-primary/15 text-primary"
                                  : entry.entryType === "cash_advance"
                                    ? "bg-warning/15 text-warning"
                                    : entry.entryType === "credit_adjustment"
                                      ? "bg-success/15 text-success"
                                      : "bg-destructive/15 text-destructive"
                              }`}
                            >
                              {formatEntryTypeLabel(entry.entryType)}
                            </span>
                            {!isAdmin && entry.canSelfVoid && liveSecondsLeft > 0 && (
                              <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-bold tabular-nums text-warning">
                                Anulable {formatMmSs(liveSecondsLeft)}
                              </span>
                            )}
                          </div>
                          <p className="mt-0.5 text-[11px] text-muted-foreground">
                            {new Date(entry.createdAt).toLocaleString("es-CO", {
                              day: "2-digit",
                              month: "short",
                              hour: "2-digit",
                              minute: "2-digit",
                            })}
                            {entry.paymentMethodName ? ` · Sale de ${entry.paymentMethodName}` : ""}
                            {entry.reason ? ` · ${entry.reason}` : ""}
                            {entry.createdBy !== entry.userId
                              ? ` · Registrado por ${entry.createdByName}`
                              : ""}
                          </p>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <span
                            className={`font-display text-sm font-bold tabular-nums ${
                              entry.amount < 0 ? "text-success" : "text-foreground"
                            }`}
                          >
                            {entry.amount < 0 ? "-" : ""}
                            {formatCOP(Math.abs(entry.amount))}
                          </span>
                          {canVoidNow && !isVoiding && (
                            <button
                              type="button"
                              onClick={() => {
                                haptics.tap();
                                setVoidingId(entry.id);
                                setVoidReason("Error al registrar");
                              }}
                              className="press-response flex items-center gap-1 rounded-lg bg-destructive/15 px-2 py-1 text-[11px] font-bold text-destructive hover:bg-destructive/25"
                            >
                              <RotateCcw className="h-3 w-3" />
                              Anular
                            </button>
                          )}
                        </div>
                      </div>

                      {isVoiding && (
                        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl border border-destructive/30 bg-destructive/10 p-2">
                          <input
                            type="text"
                            value={voidReason}
                            onChange={(e) => setVoidReason(e.target.value)}
                            placeholder="Motivo de anulación"
                            className="min-w-0 flex-1 rounded-lg border border-white/15 bg-card px-2.5 py-1.5 text-xs"
                          />
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleConfirmVoid(entry)}
                            className="press-response rounded-lg bg-destructive px-3 py-1.5 text-[11px] font-bold text-white disabled:opacity-50"
                          >
                            Confirmar anulación
                          </button>
                          <button
                            type="button"
                            onClick={() => setVoidingId(null)}
                            className="press-response rounded-lg bg-secondary px-2.5 py-1.5 text-[11px] font-semibold text-muted-foreground"
                          >
                            Cancelar
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          {/* Recent Settlements */}
          {data && data.settlements.length > 0 && (
            <section className="space-y-2">
              <h3 className="flex items-center gap-1.5 font-display text-sm font-bold text-foreground">
                <Receipt className="h-4 w-4 text-primary" />
                Liquidaciones Recientes
              </h3>
              <div className="divide-y divide-white/10 rounded-2xl border border-white/10 bg-background/40 px-3 text-xs">
                {data.settlements.map((s) => (
                  <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                    <div>
                      <p className="font-semibold text-foreground">
                        {formatSettlementModeLabel(s.settlementMode)}
                        {s.paymentMethodName ? ` · ${s.paymentMethodName}` : ""}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        {new Date(s.createdAt).toLocaleString("es-CO", {
                          day: "2-digit",
                          month: "short",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}{" "}
                        · Por {s.settledByName}
                        {s.notes ? ` · ${s.notes}` : ""}
                      </p>
                    </div>
                    <div className="text-right tabular-nums">
                      {s.settlementMode === "payroll_deduction" ? (
                        <>
                          <p className="font-bold text-success">
                            Neto pagado: {formatCOP(s.netCashAmount)}
                          </p>
                          <p className="text-[11px] text-muted-foreground">
                            Bruto {formatCOP(s.grossPayrollAmount)} − Cuenta{" "}
                            {formatCOP(s.settledEntriesTotal)}
                          </p>
                        </>
                      ) : (
                        <p className="font-bold text-foreground">
                          {formatCOP(s.settledEntriesTotal)}
                        </p>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Settled/Voided Entries History */}
          {historyEntries.length > 0 && (
            <details className="rounded-2xl border border-white/10 bg-background/40 p-3">
              <summary className="cursor-pointer text-xs font-bold text-muted-foreground">
                Ver historial liquidado o anulado ({historyEntries.length})
              </summary>
              <div className="mt-2 divide-y divide-white/10 text-xs">
                {historyEntries.map((entry) => (
                  <div
                    key={entry.id}
                    className={`flex items-center justify-between gap-2 py-2 ${
                      entry.status === "voided" ? "opacity-55" : ""
                    }`}
                  >
                    <div className="min-w-0">
                      <p
                        className={`truncate font-semibold ${
                          entry.status === "voided" ? "line-through" : ""
                        }`}
                      >
                        {entry.description}
                      </p>
                      <p className="text-[10px] text-muted-foreground">
                        {entry.status === "voided"
                          ? `Anulado por ${entry.voidedByName ?? "Admin"} · ${entry.voidReason ?? ""}`
                          : "Liquidado"}{" "}
                        ·{" "}
                        {new Date(entry.createdAt).toLocaleDateString("es-CO", {
                          day: "2-digit",
                          month: "short",
                        })}
                      </p>
                    </div>
                    <span className="shrink-0 font-bold tabular-nums">
                      {formatCOP(entry.amount)}
                    </span>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      </div>
    </div>
  );
}
