import { useCallback, useEffect, useState } from "react";
import {
  Banknote,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Gift,
  HandCoins,
  Plus,
  Receipt,
  RefreshCw,
  RotateCcw,
  Scale,
  Users,
  Wallet,
  X,
} from "lucide-react";
import type { StaffSettlementMode } from "@liquistock/domain";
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
  type StaffMemberSummary,
  type TeamStaffAccountsResponse,
} from "./staff-accounts.types.js";

type StoreType = ReturnType<typeof useLiquiStock>;

export function TeamStaffAccountsPanel({
  store,
  branchId,
  onAfterMutation,
}: {
  store: StoreType;
  branchId: string;
  onAfterMutation?: () => Promise<void> | void;
}) {
  const { toast } = useFeedback();
  const [data, setData] = useState<TeamStaffAccountsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const [expandedUserId, setExpandedUserId] = useState<string | null>(null);
  const [consumptionMember, setConsumptionMember] = useState<StaffMemberSummary | null>(null);

  // Adjustment / cash advance inline modal
  const [adjustMember, setAdjustMember] = useState<StaffMemberSummary | null>(null);
  const [adjustType, setAdjustType] = useState<
    "cash_advance" | "charge_adjustment" | "credit_adjustment"
  >("cash_advance");
  const [adjustAmount, setAdjustAmount] = useState("");
  const [adjustDesc, setAdjustDesc] = useState("");
  const [adjustMethodId, setAdjustMethodId] = useState("");

  // Settlement modal
  const [settleMember, setSettleMember] = useState<StaffMemberSummary | null>(null);
  const [settleSelectedIds, setSettleSelectedIds] = useState<string[]>([]);
  const [settleMode, setSettleMode] = useState<StaffSettlementMode>("payroll_deduction");
  const [settleGrossPayroll, setSettleGrossPayroll] = useState("");
  const [settleMethodId, setSettleMethodId] = useState("");
  const [settleNotes, setSettleNotes] = useState("");

  const accounts =
    store.treasuryAccounts.length > 0 ? store.treasuryAccounts : store.paymentMethods;
  const defaultAccountId =
    accounts.find((a) => a.countsAsPhysicalCash)?.id ?? accounts[0]?.id ?? "";

  const loadTeam = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<TeamStaffAccountsResponse>(
        `/api/v1/branches/${branchId}/staff-accounts`,
      );
      setData(res);
    } catch (err) {
      toast({
        kind: "error",
        title: "No se pudieron cargar las cuentas del equipo",
        description: err instanceof Error ? err.message : "Error de conexión",
      });
    } finally {
      setLoading(false);
    }
  }, [branchId, toast]);

  useEffect(() => {
    void loadTeam();
  }, [loadTeam]);

  const openAdjustment = (member: StaffMemberSummary) => {
    haptics.tap();
    setConsumptionMember(null);
    setAdjustMember(member);
    setAdjustType("cash_advance");
    setAdjustAmount("");
    setAdjustDesc("");
    setAdjustMethodId(defaultAccountId);
  };

  const handleSaveAdjustment = async () => {
    if (!adjustMember) return;
    const amt = Number(adjustAmount);
    if (!amt || amt <= 0) {
      toast({ kind: "error", title: "Monto inválido", description: "Ingresa un valor mayor a $0." });
      return;
    }
    if (!adjustDesc.trim()) {
      toast({
        kind: "error",
        title: "Descripción requerida",
        description: "Describe el adelanto o la novedad.",
      });
      return;
    }
    setBusy(true);
    try {
      await apiFetch(
        `/api/v1/branches/${branchId}/staff-accounts/${adjustMember.userId}/adjustments`,
        {
          method: "POST",
          body: JSON.stringify({
            entryType: adjustType,
            amount: amt,
            description: adjustDesc.trim(),
            paymentMethodId: adjustType === "cash_advance" ? adjustMethodId : null,
          }),
        },
      );
      haptics.success();
      toast({
        kind: "success",
        title:
          adjustType === "cash_advance"
            ? "Adelanto registrado"
            : adjustType === "credit_adjustment"
              ? "Bono / saldo a favor registrado"
              : "Novedad cargada",
        description:
          adjustType === "cash_advance"
            ? `${formatCOP(amt)} descontados de tesorería y sumados a la cuenta de ${adjustMember.fullName}.`
            : `Cuenta de ${adjustMember.fullName} actualizada.`,
      });
      setAdjustMember(null);
      await Promise.all([loadTeam(), onAfterMutation?.()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo registrar",
        description: err instanceof Error ? err.message : "Error guardando la novedad",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleAdminVoid = async (entryId: string, description: string) => {
    setBusy(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/staff-accounts/entries/${entryId}/void`, {
        method: "POST",
        body: JSON.stringify({ reason: "Anulado por administrador" }),
      });
      haptics.success();
      toast({
        kind: "success",
        title: "Movimiento anulado",
        description: `${description} fue anulado y reversado.`,
      });
      await Promise.all([store.refresh(), loadTeam(), onAfterMutation?.()]);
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

  const openSettleModal = (member: StaffMemberSummary) => {
    haptics.tap();
    const pendingIds = member.entries.filter((e) => e.status === "pending").map((e) => e.id);
    setSettleMember(member);
    setSettleSelectedIds(pendingIds);
    setSettleMode(member.role === "admin" ? "direct_payment" : "payroll_deduction");
    setSettleGrossPayroll("");
    setSettleMethodId(defaultAccountId);
    setSettleNotes("");
  };

  const toggleSettleEntryId = (id: string) => {
    setSettleSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id],
    );
  };

  const selectedPendingEntries = settleMember
    ? settleMember.entries.filter(
        (e) => e.status === "pending" && settleSelectedIds.includes(e.id),
      )
    : [];
  const selectedTotal =
    Math.round(selectedPendingEntries.reduce((acc, e) => acc + e.amount, 0) * 100) / 100;
  const selectedCostTotal =
    Math.round(
      selectedPendingEntries
        .filter((e) => e.entryType === "consumption")
        .reduce((acc, e) => acc + e.unitCostSnap * e.quantity, 0) * 100,
    ) / 100;
  const grossPayrollNum = Number(settleGrossPayroll || "0");
  const payrollNetCash = Math.max(0, Math.round((grossPayrollNum - selectedTotal) * 100) / 100);
  const payrollCarryover = Math.max(0, Math.round((selectedTotal - grossPayrollNum) * 100) / 100);

  const handleConfirmSettle = async () => {
    if (!settleMember) return;
    if (settleMode === "payroll_deduction" && (Number.isNaN(grossPayrollNum) || grossPayrollNum < 0)) {
      toast({
        kind: "error",
        title: "Sueldo inválido",
        description: "Ingresa el monto bruto del turno o nómina.",
      });
      return;
    }
    if (
      (settleMode === "payroll_deduction" && payrollNetCash > 0 && !settleMethodId) ||
      (settleMode === "direct_payment" && !settleMethodId)
    ) {
      toast({
        kind: "error",
        title: "Cuenta requerida",
        description: "Selecciona la cuenta o medio de pago.",
      });
      return;
    }

    setBusy(true);
    try {
      const res = await apiFetch<{
        userName: string;
        settlementMode: StaffSettlementMode;
        netCashAmount: number;
        carryoverAmount: number;
        paymentMethodName: string | null;
      }>(`/api/v1/branches/${branchId}/staff-accounts/${settleMember.userId}/settle`, {
        method: "POST",
        body: JSON.stringify({
          settlementMode: settleMode,
          entryIds: settleSelectedIds,
          grossPayrollAmount: settleMode === "payroll_deduction" ? grossPayrollNum : 0,
          paymentMethodId:
            settleMode === "direct_payment" ||
            (settleMode === "payroll_deduction" && payrollNetCash > 0)
              ? settleMethodId
              : null,
          notes: settleNotes.trim() || null,
        }),
      });
      haptics.success();
      const detailMsg =
        res.settlementMode === "payroll_deduction"
          ? res.netCashAmount > 0
            ? `Egreso neto de ${formatCOP(res.netCashAmount)} desde ${res.paymentMethodName ?? "Caja"} registrado en Finanzas.`
            : res.carryoverAmount > 0
              ? `Cruce aplicado ($0 en efectivo). Quedó arrastre de ${formatCOP(res.carryoverAmount)}.`
              : "Cuenta cruzada en $0 sin salida de efectivo."
          : res.settlementMode === "direct_payment"
            ? `Ingreso de ${formatCOP(res.netCashAmount)} en ${res.paymentMethodName ?? "Caja"} registrado en Finanzas.`
            : res.settlementMode === "owner_draw"
              ? "Registrado como retiro de socio en especie (descontable de utilidades)."
              : "Registrado como cortesía/beneficio asumido por el bar ($0 en caja).";

      toast({
        kind: "success",
        title: `Cuenta liquidada · ${res.userName}`,
        description: detailMsg,
      });
      setSettleMember(null);
      await Promise.all([loadTeam(), onAfterMutation?.()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo liquidar",
        description: err instanceof Error ? err.message : "Error liquidando la cuenta",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* KPI Summary */}
      <div className="grid gap-3 sm:grid-cols-3">
        <div className="solid-card rounded-2xl border-primary/30 p-4">
          <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-primary">
            <Users className="h-3.5 w-3.5" />
            Pendiente del Equipo
          </p>
          <p className="mt-1.5 font-display text-2xl font-bold tabular-nums text-foreground">
            {formatCOP(data?.summary.totalPendingBalance ?? 0)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {data?.summary.totalPendingCount ?? 0} ítems · Costo insumo{" "}
            {formatCOP(data?.summary.totalPendingCost ?? 0)}
          </p>
        </div>

        <div className="solid-card rounded-2xl p-4">
          <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <Gift className="h-3.5 w-3.5 text-warning" />
            Cortesías / Beneficio Bar
          </p>
          <p className="mt-1.5 font-display text-2xl font-bold tabular-nums text-warning">
            {formatCOP(data?.summary.totalBusinessAbsorbedValue ?? 0)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Costo real de inventario: {formatCOP(data?.summary.totalBusinessAbsorbedCost ?? 0)}
          </p>
        </div>

        <div className="solid-card rounded-2xl p-4">
          <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
            <Scale className="h-3.5 w-3.5 text-accent" />
            Retiros de Socios (En especie)
          </p>
          <p className="mt-1.5 font-display text-2xl font-bold tabular-nums text-accent">
            {formatCOP(data?.summary.totalOwnerDrawValue ?? 0)}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            Descontable de utilidades · Costo {formatCOP(data?.summary.totalOwnerDrawCost ?? 0)}
          </p>
        </div>
      </div>

      {/* Pricing Policy Banner + Refresh */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-white/10 bg-card/60 px-4 py-2.5 text-xs">
        <span className="text-muted-foreground">
          Tarifa de consumo personal:{" "}
          <strong className="text-primary">
            {formatPricingPolicyLabel(data?.pricingPolicy)}
          </strong>{" "}
          (configurable en <strong>Config Bar → Reglas</strong>)
        </span>
        <button
          type="button"
          onClick={() => void loadTeam()}
          className="press-response flex items-center gap-1.5 rounded-xl bg-secondary px-3 py-1.5 font-bold text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
          Actualizar
        </button>
      </div>

      {/* Inline Consumption Picker for Selected Member */}
      {consumptionMember && data && (
        <StaffConsumptionPicker
          store={store}
          branchId={branchId}
          targetUserId={consumptionMember.userId}
          targetUserName={consumptionMember.fullName}
          pricingPolicy={data.pricingPolicy}
          onAdded={async () => {
            await Promise.all([loadTeam(), onAfterMutation?.()]);
          }}
          onClose={() => setConsumptionMember(null)}
        />
      )}

      {/* Inline Adjustment / Cash Advance Form */}
      {adjustMember && (
        <div className="space-y-3 rounded-2xl border border-warning/35 bg-warning/5 p-4">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h4 className="font-display text-sm font-bold text-foreground">
                Cargar novedad o adelanto · {adjustMember.fullName}
              </h4>
              <p className="text-[11px] text-muted-foreground">
                Los adelantos en efectivo descuentan la cuenta elegida al instante y se cruzan luego
                con la nómina.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setAdjustMember(null)}
              className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
            >
              <X className="h-4 w-4" />
            </button>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(
              [
                { id: "cash_advance", label: "Adelanto en efectivo (saca dinero)" },
                { id: "charge_adjustment", label: "Cargo / Rotura / Faltante (+ deuda)" },
                { id: "credit_adjustment", label: "Bono / Horas extra (a favor)" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setAdjustType(opt.id)}
                className={`press-response rounded-xl px-3 py-1.5 text-xs font-bold ${
                  adjustType === opt.id
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-muted-foreground"
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <div className="grid gap-2 sm:grid-cols-12">
            <input
              type="text"
              value={adjustDesc}
              onChange={(e) => setAdjustDesc(e.target.value)}
              placeholder={
                adjustType === "cash_advance"
                  ? "Concepto (ej. Adelanto transporte / vale)"
                  : adjustType === "credit_adjustment"
                    ? "Concepto (ej. Bono turno largo / horas extra)"
                    : "Concepto (ej. Copa rota / faltante de caja)"
              }
              className="rounded-xl border border-white/15 bg-card px-3 py-2 text-xs sm:col-span-5"
            />
            {adjustType === "cash_advance" && (
              <select
                value={adjustMethodId}
                onChange={(e) => setAdjustMethodId(e.target.value)}
                className="rounded-xl border border-white/15 bg-card px-3 py-2 text-xs sm:col-span-3"
              >
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    Sale de: {acc.name}
                  </option>
                ))}
              </select>
            )}
            <input
              type="number"
              min={1}
              value={adjustAmount}
              onChange={(e) => setAdjustAmount(e.target.value)}
              placeholder="Monto COP"
              className={`rounded-xl border border-white/15 bg-card px-3 py-2 text-xs font-bold tabular-nums ${
                adjustType === "cash_advance" ? "sm:col-span-2" : "sm:col-span-4"
              }`}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleSaveAdjustment()}
              className="press-response min-h-10 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground disabled:opacity-50 sm:col-span-2"
            >
              Guardar
            </button>
          </div>
        </div>
      )}

      {/* Team Members Cards */}
      <section className="space-y-2.5">
        <h3 className="font-display text-base font-bold text-foreground">
          Cuentas del Personal ({data?.members.length ?? 0})
        </h3>
        {!data || data.members.length === 0 ? (
          <p className="solid-card rounded-2xl p-6 text-center text-xs text-muted-foreground">
            No hay integrantes activos registrados en esta sucursal.
          </p>
        ) : (
          <div className="space-y-2.5">
            {data.members.map((member) => {
              const isExpanded = expandedUserId === member.userId;
              const pending = member.entries.filter((e) => e.status === "pending");

              return (
                <div
                  key={member.userId}
                  className="solid-card overflow-hidden rounded-2xl border border-white/10"
                >
                  <div className="flex flex-wrap items-center justify-between gap-3 p-4">
                    <button
                      type="button"
                      onClick={() =>
                        setExpandedUserId((prev) =>
                          prev === member.userId ? null : member.userId,
                        )
                      }
                      className="flex min-w-0 flex-1 items-center gap-3 text-left"
                    >
                      <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-secondary text-primary">
                        <Wallet className="h-5 w-5" />
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="truncate font-display text-sm font-bold text-foreground">
                            {member.fullName}
                          </span>
                          <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-bold uppercase text-primary">
                            {formatRoleLabel(member.role)}
                          </span>
                        </div>
                        <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
                          {member.pendingCount} pendientes · Consumos{" "}
                          {formatCOP(member.pendingConsumptionTotal)} · Adelantos{" "}
                          {formatCOP(member.pendingAdvancesTotal)}
                          {member.pendingAdjustmentsTotal !== 0
                            ? ` · Ajustes ${formatCOP(member.pendingAdjustmentsTotal)}`
                            : ""}
                        </p>
                      </div>
                    </button>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="mr-1 text-right">
                        <p className="text-[10px] uppercase text-muted-foreground">Saldo</p>
                        <p
                          className={`font-display text-base font-bold tabular-nums ${
                            member.pendingBalance > 0
                              ? "text-warning"
                              : member.pendingBalance < 0
                                ? "text-success"
                                : "text-muted-foreground"
                          }`}
                        >
                          {formatCOP(member.pendingBalance)}
                        </p>
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          haptics.tap();
                          setAdjustMember(null);
                          setConsumptionMember(member);
                        }}
                        className="press-response flex min-h-9 items-center gap-1 rounded-xl bg-secondary px-2.5 text-xs font-bold text-foreground hover:bg-secondary/80"
                      >
                        <Plus className="h-3.5 w-3.5" />
                        Consumo
                      </button>

                      <button
                        type="button"
                        onClick={() => openAdjustment(member)}
                        className="press-response flex min-h-9 items-center gap-1 rounded-xl bg-warning/15 px-2.5 text-xs font-bold text-warning ring-1 ring-warning/30"
                      >
                        <HandCoins className="h-3.5 w-3.5" />
                        Novedad
                      </button>

                      <button
                        type="button"
                        onClick={() => openSettleModal(member)}
                        className="press-response flex min-h-9 items-center gap-1 rounded-xl bg-primary px-3 text-xs font-bold text-primary-foreground"
                      >
                        <Banknote className="h-3.5 w-3.5" />
                        Liquidar
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setExpandedUserId((prev) =>
                            prev === member.userId ? null : member.userId,
                          )
                        }
                        className="press-response flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-muted-foreground"
                      >
                        {isExpanded ? (
                          <ChevronUp className="h-4 w-4" />
                        ) : (
                          <ChevronDown className="h-4 w-4" />
                        )}
                      </button>
                    </div>
                  </div>

                  {isExpanded && (
                    <div className="border-t border-white/10 bg-background/45 px-4 py-3 text-xs">
                      {pending.length === 0 ? (
                        <p className="py-2 text-center text-muted-foreground">
                          Sin movimientos pendientes. Puedes usar &quot;Liquidar&quot; igualmente para
                          registrar pago de nómina/turno.
                        </p>
                      ) : (
                        <div className="divide-y divide-white/10">
                          {pending.map((entry) => (
                            <div
                              key={entry.id}
                              className="flex flex-wrap items-center justify-between gap-2 py-2"
                            >
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <span className="font-semibold text-foreground">
                                    {entry.description}
                                  </span>
                                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-bold text-muted-foreground">
                                    {formatEntryTypeLabel(entry.entryType)}
                                  </span>
                                  {entry.entryType === "consumption" && entry.unitCostSnap > 0 && (
                                    <span className="text-[10px] tabular-nums text-muted-foreground">
                                      Costo {formatCOP(entry.unitCostSnap * entry.quantity)}
                                    </span>
                                  )}
                                </div>
                                <p className="text-[11px] text-muted-foreground">
                                  {new Date(entry.createdAt).toLocaleString("es-CO", {
                                    day: "2-digit",
                                    month: "short",
                                    hour: "2-digit",
                                    minute: "2-digit",
                                  })}
                                  {entry.paymentMethodName
                                    ? ` · Sale de ${entry.paymentMethodName}`
                                    : ""}
                                  {entry.reason ? ` · ${entry.reason}` : ""}
                                </p>
                              </div>

                              <div className="flex items-center gap-2">
                                <span
                                  className={`font-bold tabular-nums ${
                                    entry.amount < 0 ? "text-success" : "text-foreground"
                                  }`}
                                >
                                  {formatCOP(entry.amount)}
                                </span>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() => void handleAdminVoid(entry.id, entry.description)}
                                  className="press-response flex items-center gap-1 rounded-lg bg-destructive/15 px-2 py-1 text-[11px] font-bold text-destructive hover:bg-destructive/25"
                                >
                                  <RotateCcw className="h-3 w-3" />
                                  Anular
                                </button>
                              </div>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {/* Recent Branch Settlements Audit */}
      {data && data.recentSettlements.length > 0 && (
        <section className="solid-card space-y-2.5 rounded-2xl p-4">
          <h3 className="flex items-center gap-1.5 font-display text-sm font-bold">
            <Receipt className="h-4 w-4 text-primary" />
            Historial de Liquidaciones del Equipo ({data.recentSettlements.length})
          </h3>
          <div className="divide-y divide-white/10 rounded-xl bg-background/50 px-3 text-xs tabular-nums">
            {data.recentSettlements.slice(0, 20).map((s) => (
              <div key={s.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-foreground">{s.userName}</span>
                    <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] font-bold text-primary">
                      {formatSettlementModeLabel(s.settlementMode)}
                    </span>
                    {s.paymentMethodName && (
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-semibold text-muted-foreground">
                        {s.paymentMethodName}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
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

                <div className="text-right">
                  {s.settlementMode === "payroll_deduction" ? (
                    <>
                      <p className="font-bold text-destructive">
                        Egreso neto: -{formatCOP(s.netCashAmount)}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Bruto {formatCOP(s.grossPayrollAmount)} − Cuenta{" "}
                        {formatCOP(s.settledEntriesTotal)}
                        {s.carryoverAmount > 0 ? ` · Arrastre ${formatCOP(s.carryoverAmount)}` : ""}
                      </p>
                    </>
                  ) : s.settlementMode === "direct_payment" ? (
                    <p className="font-bold text-success">
                      Ingreso: +{formatCOP(s.netCashAmount)}
                    </p>
                  ) : (
                    <>
                      <p className="font-bold text-accent">
                        {formatCOP(s.settledEntriesTotal)} ($0 caja)
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Costo stock {formatCOP(s.costTotalSnap)}
                      </p>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Settlement Modal */}
      {settleMember && (
        <div className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-0 backdrop-blur-sm sm:items-center sm:p-4">
          <div className="solid-card flex max-h-[92dvh] w-full max-w-xl flex-col overflow-hidden rounded-t-3xl border border-white/15 sm:rounded-3xl">
            <div className="flex items-center justify-between border-b border-white/10 px-5 py-3.5">
              <div>
                <h3 className="font-display text-base font-bold">
                  Liquidar cuenta · {settleMember.fullName}
                </h3>
                <p className="text-xs text-muted-foreground">
                  {formatRoleLabel(settleMember.role)} · Selecciona ítems y modalidad contable
                </p>
              </div>
              <button
                type="button"
                onClick={() => setSettleMember(null)}
                className="press-response flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-muted-foreground"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5 text-xs">
              {/* Pending items checkboxes */}
              {settleMember.entries.some((e) => e.status === "pending") && (
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between">
                    <span className="font-bold text-foreground">
                      Movimientos incluidos ({selectedPendingEntries.length})
                    </span>
                    <span className="font-bold tabular-nums text-primary">
                      Subtotal seleccionado: {formatCOP(selectedTotal)}
                    </span>
                  </div>
                  <div className="max-h-40 divide-y divide-white/10 overflow-y-auto rounded-xl border border-white/10 bg-background/60 px-3">
                    {settleMember.entries
                      .filter((e) => e.status === "pending")
                      .map((entry) => {
                        const checked = settleSelectedIds.includes(entry.id);
                        return (
                          <label
                            key={entry.id}
                            className="flex cursor-pointer items-center justify-between gap-2 py-2"
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => toggleSettleEntryId(entry.id)}
                                className="h-4 w-4 rounded accent-primary"
                              />
                              <span className="truncate font-medium text-foreground">
                                {entry.description}
                              </span>
                            </span>
                            <span className="shrink-0 font-bold tabular-nums">
                              {formatCOP(entry.amount)}
                            </span>
                          </label>
                        );
                      })}
                  </div>
                </div>
              )}

              {/* Settlement Mode Selector */}
              <div className="space-y-2">
                <p className="font-bold text-foreground">¿Cómo impacta Finanzas / Caja?</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {(
                    [
                      {
                        id: "payroll_deduction" as const,
                        title: "Descontar de Nómina / Turno",
                        desc: "Rebaja la cuenta del sueldo y registra solo el egreso neto.",
                      },
                      {
                        id: "direct_payment" as const,
                        title: "Pago Directo (Entra a caja)",
                        desc: "La persona paga su consumo y entra el dinero a la cuenta.",
                      },
                      {
                        id: "business_absorbed" as const,
                        title: "Cortesía / Asume el Bar",
                        desc: "$0 en caja; queda auditado el costo real del inventario.",
                      },
                      ...(settleMember.role === "admin"
                        ? [
                            {
                              id: "owner_draw" as const,
                              title: "Retiro de Socio (Utilidades)",
                              desc: "$0 en caja; se descuenta al repartir ganancias.",
                            },
                          ]
                        : []),
                    ]
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setSettleMode(opt.id)}
                      className={`press-response rounded-xl border p-3 text-left ${
                        settleMode === opt.id
                          ? "border-primary bg-primary/15"
                          : "border-white/10 bg-background/50 hover:border-white/25"
                      }`}
                    >
                      <p className="font-bold text-foreground">{opt.title}</p>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">{opt.desc}</p>
                    </button>
                  ))}
                </div>
              </div>

              {/* Mode-specific inputs */}
              {settleMode === "payroll_deduction" && (
                <div className="space-y-3 rounded-2xl border border-primary/30 bg-primary/5 p-3.5">
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span className="font-semibold text-muted-foreground">
                        Sueldo / Pago bruto (COP)
                      </span>
                      <input
                        type="number"
                        min={0}
                        value={settleGrossPayroll}
                        onChange={(e) => setSettleGrossPayroll(e.target.value)}
                        placeholder="Ej. 120000"
                        className="w-full rounded-xl border border-white/15 bg-card px-3 py-2 text-sm font-bold tabular-nums"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="font-semibold text-muted-foreground">
                        Sale de cuenta (para el neto)
                      </span>
                      <select
                        value={settleMethodId}
                        onChange={(e) => setSettleMethodId(e.target.value)}
                        disabled={payrollNetCash <= 0}
                        className="w-full rounded-xl border border-white/15 bg-card px-3 py-2 text-xs font-semibold disabled:opacity-50"
                      >
                        {accounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            Sale de: {acc.name}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-background/70 px-3 py-2.5 tabular-nums">
                    <div>
                      <p className="text-[11px] text-muted-foreground">
                        Bruto {formatCOP(grossPayrollNum)} − Cuenta {formatCOP(selectedTotal)}
                      </p>
                      {payrollCarryover > 0 && (
                        <p className="text-[11px] font-bold text-warning">
                          Arrastre pendiente al próximo corte: {formatCOP(payrollCarryover)}
                        </p>
                      )}
                    </div>
                    <div className="text-right">
                      <p className="text-[10px] uppercase text-muted-foreground">Neto a pagar hoy</p>
                      <p className="font-display text-lg font-bold text-success">
                        {formatCOP(payrollNetCash)}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {settleMode === "direct_payment" && (
                <div className="space-y-2 rounded-2xl border border-success/30 bg-success/5 p-3.5">
                  <label className="block space-y-1">
                    <span className="font-semibold text-muted-foreground">
                      Cuenta donde ingresa el pago ({formatCOP(selectedTotal)})
                    </span>
                    <select
                      value={settleMethodId}
                      onChange={(e) => setSettleMethodId(e.target.value)}
                      className="w-full rounded-xl border border-white/15 bg-card px-3 py-2 text-xs font-semibold"
                    >
                      {accounts.map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          Entra a: {acc.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
              )}

              {(settleMode === "business_absorbed" || settleMode === "owner_draw") && (
                <div className="rounded-2xl border border-accent/30 bg-accent/10 p-3.5 tabular-nums">
                  <p className="font-bold text-foreground">
                    Sin movimiento de efectivo ($0 en cuentas bancarias/caja)
                  </p>
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    Valor liquidado: <strong>{formatCOP(selectedTotal)}</strong> · Costo real de
                    inventario ya descontado: <strong>{formatCOP(selectedCostTotal)}</strong>.
                  </p>
                </div>
              )}

              <label className="block space-y-1">
                <span className="font-semibold text-muted-foreground">Nota opcional</span>
                <input
                  type="text"
                  value={settleNotes}
                  onChange={(e) => setSettleNotes(e.target.value)}
                  placeholder="Ej. Pago turno sábado / Quincena 1"
                  className="w-full rounded-xl border border-white/15 bg-card px-3 py-2 text-xs"
                />
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 border-t border-white/10 px-5 py-3.5">
              <button
                type="button"
                onClick={() => setSettleMember(null)}
                className="press-response min-h-10 rounded-xl bg-secondary px-4 text-xs font-bold text-muted-foreground"
              >
                Cancelar
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleConfirmSettle()}
                className="press-response flex min-h-10 items-center gap-1.5 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground disabled:opacity-50"
              >
                <CheckCircle2 className="h-4 w-4" />
                Confirmar Liquidación
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
