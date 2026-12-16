import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Award,
  BarChart3,
  Beer,
  Building2,
  Calendar,
  ChevronRight,
  Droplets,
  Package,
  Percent,
  RefreshCw,
  ShieldAlert,
  TrendingDown,
  TrendingUp,
  Users,
} from "lucide-react";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { formatBaseQuantity, formatCOP } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import {
  DeltaBadge,
  KpiDetailModal,
  type KpiModalTopic,
  type KpiPeriod,
  type KpiResponse,
} from "./KpiDetailModal.js";

type StoreType = ReturnType<typeof useLiquiStock>;

const PERIOD_PILLS: Array<{ id: KpiPeriod; label: string }> = [
  { id: "daily", label: "Diario" },
  { id: "weekly", label: "Semanal" },
  { id: "monthly", label: "Mensual" },
  { id: "all", label: "Todo" },
];

interface SmartAlert {
  id: string;
  type: "low_stock" | "credit_limit" | "foam_high" | "cash_discrepancy";
  severity: "critical" | "warning" | "info";
  title: string;
  detail: string;
}

interface AuditEntry {
  id: string;
  eventType: "void" | "courtesy" | "price_adjustment" | "promotion_discount";
  productName: string;
  presentationName: string;
  quantity: number;
  originalTotal: number;
  discountAmount: number;
  finalTotal: number;
  reason: string | null;
  actorName: string | null;
  createdAt: string;
}

interface MultiBranchResponse {
  period: KpiPeriod;
  consolidated: {
    totalNetSales: number;
    totalDiscounts: number;
    totalUnitsSold: number;
    totalTickets: number;
    totalFoamLossBase: number;
    totalPendingCredit: number;
    totalLowStockCount: number;
  } | null;
  branches: Array<{
    branchId: string;
    branchName: string;
    organizationName: string;
    netSales: number;
    discounts: number;
    unitsSold: number;
    tickets: number;
    foamLossBase: number;
    pendingCredit: number;
    lowStockCount: number;
    salesSharePct: number;
  }>;
}

export function KpisView({ store, branchId }: { store: StoreType; branchId: string }) {
  const [period, setPeriod] = useState<KpiPeriod>("monthly");
  const [data, setData] = useState<KpiResponse | null>(null);
  const [alerts, setAlerts] = useState<SmartAlert[]>([]);
  const [auditLog, setAuditLog] = useState<AuditEntry[]>([]);
  const [multiBranch, setMultiBranch] = useState<MultiBranchResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [modalTopic, setModalTopic] = useState<KpiModalTopic | null>(null);

  const loadKpis = useCallback(
    async (targetPeriod: KpiPeriod = period) => {
      try {
        setLoadError(null);
        const [kpiRes, alertsRes, multiRes] = await Promise.all([
          apiFetch<KpiResponse>(`/api/v1/branches/${branchId}/kpis?period=${targetPeriod}`),
          apiFetch<{ alerts: SmartAlert[]; auditLog: AuditEntry[] }>(
            `/api/v1/branches/${branchId}/alerts-audit`,
          ).catch(() => ({ alerts: [], auditLog: [] })),
          apiFetch<MultiBranchResponse>(`/api/v1/kpis/multi-branch?period=${targetPeriod}`).catch(
            () => null,
          ),
        ]);
        setData(kpiRes);
        setAlerts(alertsRes.alerts ?? []);
        setAuditLog(alertsRes.auditLog ?? []);
        setMultiBranch(multiRes);
      } catch (err) {
        setLoadError(
          err instanceof Error ? err.message : "No se pudo conectar al servidor de KPIs",
        );
      }
    },
    [branchId, period],
  );

  useEffect(() => {
    void loadKpis(period);
  }, [loadKpis, period, store.lastHydratedAt]);

  useEffect(() => {
    if (!loadError || data) return;
    const t = window.setTimeout(() => {
      void loadKpis(period);
    }, 1500);
    return () => window.clearTimeout(t);
  }, [loadError, data, loadKpis, period]);

  const handleChangePeriod = (next: KpiPeriod) => {
    haptics.tap();
    setPeriod(next);
  };

  if (!data) {
    return (
      <div className="solid-card space-y-3 rounded-2xl p-8 text-center text-sm text-muted-foreground">
        <p>
          {loadError
            ? "Reconectando para cargar los KPIs..."
            : "Cargando métricas en tiempo real del bar..."}
        </p>
        {loadError && (
          <button
            type="button"
            onClick={() => void loadKpis(period)}
            className="press-response rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground"
          >
            Reintentar ahora
          </button>
        )}
      </div>
    );
  }

  const deltas = data.deltas ?? {
    salesPct: null,
    discountsPct: null,
    unitsPct: null,
    ticketsPct: null,
    foamPct: null,
  };
  const periodLabel = data.periodLabel ?? "Este mes";
  const comparisonLabel = data.comparisonLabel ?? "";
  const topProducts = data.topProducts ?? [];
  const topPresentations = data.topPresentations ?? [];
  const inventoryHealth = data.inventoryHealth ?? [];
  const profitability = data.profitability;
  const lossRadar = data.lossRadar;
  const productMargins = data.productMargins ?? [];
  const salesByWeekday = data.salesByWeekday ?? [];
  const inventoryCapital = data.inventoryCapital;
  const maxProdRevenue = Math.max(1, ...topProducts.map((p) => p.revenue));
  const maxPresUnits = Math.max(1, ...topPresentations.map((p) => p.unitsSold));
  const maxWeekdaySales = Math.max(1, ...salesByWeekday.map((d) => d.netSales));
  const bestWeekday = [...salesByWeekday].sort((a, b) => b.netSales - a.netSales)[0];

  return (
    <div className="space-y-5">
      {/* Cabecera + Filtros Diario / Semanal / Mensual / Todo */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-xl font-bold">Dashboard, Alertas & KPIs</h2>
          <p className="text-xs text-muted-foreground">
            Toca cualquier tarjeta para ver su evolución detallada y comparación por periodo
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-xl bg-secondary/70 p-1">
            {PERIOD_PILLS.map((pill) => (
              <button
                key={pill.id}
                type="button"
                onClick={() => handleChangePeriod(pill.id)}
                className={`press-response min-h-9 rounded-lg px-3 text-xs font-bold ${
                  period === pill.id
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                {pill.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => void loadKpis(period)}
            className="press-response flex min-h-10 items-center gap-1.5 rounded-xl bg-secondary px-3 text-xs font-semibold"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Centro de Alertas Inteligentes */}
      {alerts.length > 0 && (
        <section className="solid-card space-y-2.5 rounded-2xl border-warning/35 p-4">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-warning" />
              <h3 className="font-display text-sm font-bold">
                Alertas Activas ({alerts.length})
              </h3>
            </div>
            <span className="text-[11px] text-muted-foreground">
              Stock bajo · Cupos de fiado · Espuma · Caja
            </span>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            {alerts.slice(0, 6).map((al) => (
              <div
                key={al.id}
                className={`rounded-xl border px-3 py-2.5 text-xs ${
                  al.severity === "critical"
                    ? "border-destructive/40 bg-destructive/10"
                    : "border-warning/35 bg-warning/10"
                }`}
              >
                <p
                  className={`font-bold ${
                    al.severity === "critical" ? "text-destructive" : "text-warning"
                  }`}
                >
                  {al.title}
                </p>
                <p className="mt-0.5 text-[11px] text-muted-foreground">{al.detail}</p>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Tarjetas KPI Principales (Interactivas -> abren Modal de Evolución) */}
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <button
          type="button"
          onClick={() => {
            haptics.tap();
            setModalTopic("sales");
          }}
          className="solid-card press-response flex flex-col justify-between rounded-2xl p-4 text-left hover:border-primary/50"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Ventas Netas · {periodLabel}</span>
              <TrendingUp className="h-4 w-4 text-primary" />
            </div>
            <p className="mt-2 font-display text-2xl font-bold tabular-nums text-primary">
              {formatCOP(data.summary?.totalNetSales ?? 0)}
            </p>
          </div>
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <DeltaBadge pct={deltas.salesPct} label={comparisonLabel} />
            <span className="flex items-center text-[11px] font-semibold text-primary">
              Evolución <ChevronRight className="h-3.5 w-3.5" />
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            haptics.tap();
            setModalTopic("foam");
          }}
          className="solid-card press-response flex flex-col justify-between rounded-2xl p-4 text-left hover:border-warning/50"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Espuma / Purga · {periodLabel}</span>
              <Droplets className="h-4 w-4 text-warning" />
            </div>
            <p className="mt-2 font-display text-2xl font-bold tabular-nums text-warning">
              {formatBaseQuantity(data.foamAnalytics?.totalFoamLossBase ?? 0, "ml")}
            </p>
          </div>
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span className="text-[11px] tabular-nums text-muted-foreground">
              {data.foamAnalytics?.foamRatioPercent ?? 0}% servido
            </span>
            <span className="flex items-center text-[11px] font-semibold text-warning">
              Detalle <ChevronRight className="h-3.5 w-3.5" />
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            haptics.tap();
            setModalTopic("credit");
          }}
          className="solid-card press-response flex flex-col justify-between rounded-2xl p-4 text-left hover:border-accent/50"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Cartera Pendiente (Fiado)</span>
              <Users className="h-4 w-4 text-accent" />
            </div>
            <p className="mt-2 font-display text-2xl font-bold tabular-nums text-accent">
              {formatCOP(data.creditPortfolio?.totalPendingCredit ?? 0)}
            </p>
          </div>
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <span className="text-[11px] text-muted-foreground">
              {data.creditPortfolio?.debtorCount ?? 0} deudor(es)
            </span>
            <span className="flex items-center text-[11px] font-semibold text-accent">
              Ver lista <ChevronRight className="h-3.5 w-3.5" />
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            haptics.tap();
            setModalTopic("discounts");
          }}
          className="solid-card press-response flex flex-col justify-between rounded-2xl p-4 text-left hover:border-success/50"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground">
              <span>Promos & Cortesías</span>
              <Award className="h-4 w-4 text-success" />
            </div>
            <p className="mt-2 font-display text-2xl font-bold tabular-nums text-success">
              {formatCOP(data.summary?.totalDiscounts ?? 0)}
            </p>
          </div>
          <div className="mt-2.5 flex items-center justify-between gap-2">
            <DeltaBadge pct={deltas.discountsPct} label={comparisonLabel} />
            <span className="flex items-center text-[11px] font-semibold text-success">
              Evolución <ChevronRight className="h-3.5 w-3.5" />
            </span>
          </div>
        </button>
      </div>

      {/* Estado de Resultados Real (% Ganancia o Pérdida) + Radar de Fugas */}
      {profitability && (
        <section
          className={`solid-card space-y-4 rounded-2xl p-5 ${
            profitability.netProfit < 0
              ? "border-destructive/45 bg-destructive/[0.04]"
              : "border-success/35 bg-success/[0.03]"
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div
                className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${
                  profitability.netProfit < 0
                    ? "bg-destructive/20 text-destructive"
                    : "bg-success/20 text-success"
                }`}
              >
                {profitability.netProfit < 0 ? (
                  <TrendingDown className="h-5 w-5" />
                ) : (
                  <Percent className="h-5 w-5" />
                )}
              </div>
              <div>
                <h3 className="font-display text-base font-bold">
                  Rentabilidad Real · {periodLabel}
                </h3>
                <p className="text-xs text-muted-foreground">
                  Utilidad neta descontando costo real de insumos vendidos, aliados, gastos operativos y pérdidas
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2 tabular-nums">
              {profitability.netMarginPct !== null && (
                <span
                  className={`rounded-full px-3 py-1 text-xs font-bold ${
                    profitability.netProfit < 0
                      ? "bg-destructive/20 text-destructive"
                      : "bg-success/20 text-success"
                  }`}
                >
                  {profitability.netProfit >= 0 ? "+" : ""}
                  {profitability.netMarginPct}%{" "}
                  {profitability.netProfit >= 0 ? "Ganancia Neta" : "Pérdida Neta"}
                </span>
              )}
              {profitability.grossMarginPct !== null && (
                <span className="rounded-full bg-primary/15 px-3 py-1 text-xs font-bold text-primary">
                  Margen Bruto: {profitability.grossMarginPct}%
                </span>
              )}
              {profitability.roiPct !== null && (
                <span className="rounded-full bg-secondary px-3 py-1 text-xs font-semibold text-foreground">
                  Retorno s/costos: {profitability.roiPct >= 0 ? "+" : ""}
                  {profitability.roiPct}%
                </span>
              )}
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-5">
            <div className="rounded-xl border border-white/10 bg-background/60 p-3 tabular-nums">
              <p className="text-[11px] text-muted-foreground">Ventas Netas</p>
              <p className="mt-1 font-display text-lg font-bold text-foreground">
                {formatCOP(profitability.netSales)}
              </p>
              <p className="mt-0.5 text-[10px] text-muted-foreground">
                Ticket prom.: {formatCOP(profitability.avgTicket)} ({profitability.avgUnitsPerTicket} und)
              </p>
            </div>
            <div className="rounded-xl border border-white/10 bg-background/60 p-3 tabular-nums">
              <p className="text-[11px] text-muted-foreground">Costo Mercancía + Aliados</p>
              <p className="mt-1 font-display text-lg font-bold text-warning">
                -{formatCOP(profitability.totalCogs)}
              </p>
              <p className="mt-0.5 text-[10px] text-muted-foreground">
                Stock: {formatCOP(profitability.inventoryCogs)} · Aliados: {formatCOP(profitability.allyCogs)}
              </p>
            </div>
            <div className="rounded-xl border border-white/10 bg-background/60 p-3 tabular-nums">
              <p className="text-[11px] text-muted-foreground">Utilidad Bruta</p>
              <p className="mt-1 font-display text-lg font-bold text-primary">
                {formatCOP(profitability.grossProfit)}
              </p>
              <p className="mt-0.5 text-[10px] text-muted-foreground">
                {profitability.grossMarginPct !== null
                  ? `${profitability.grossMarginPct}% sobre ventas`
                  : "Sin ventas aún"}
              </p>
            </div>
            <div className="rounded-xl border border-white/10 bg-background/60 p-3 tabular-nums">
              <p className="text-[11px] text-muted-foreground">Gastos Operativos y Pérdidas</p>
              <p className="mt-1 font-display text-lg font-bold text-destructive">
                -{formatCOP(profitability.operatingExpenses + profitability.directOperationalLosses)}
              </p>
              <p className="mt-0.5 text-[10px] text-muted-foreground">
                Gastos: {formatCOP(profitability.operatingExpenses)} · Pérd.:{" "}
                {formatCOP(profitability.directOperationalLosses)}
              </p>
            </div>
            <div
              className={`rounded-xl border p-3 tabular-nums ${
                profitability.netProfit < 0
                  ? "border-destructive/45 bg-destructive/15"
                  : "border-success/45 bg-success/15"
              }`}
            >
              <p className="text-[11px] font-semibold text-foreground">
                {profitability.netProfit < 0 ? "Pérdida Neta" : "Ganancia Neta"}
              </p>
              <p
                className={`mt-1 font-display text-xl font-bold ${
                  profitability.netProfit < 0 ? "text-destructive" : "text-success"
                }`}
              >
                {profitability.netProfit >= 0 ? "+" : ""}
                {formatCOP(profitability.netProfit)}
              </p>
              <p className="mt-0.5 text-[10px] text-muted-foreground">
                {profitability.netMarginPct !== null
                  ? `${profitability.netMarginPct}% de cada peso vendido`
                  : "Registra ventas y costos"}
              </p>
            </div>
          </div>

          {profitability.breakEvenSales !== null && profitability.breakEvenSales > 0 && (
            <div className="space-y-1.5 rounded-xl border border-white/10 bg-background/50 px-3.5 py-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2 tabular-nums">
                <span className="font-semibold text-foreground">
                  Punto de equilibrio del periodo:{" "}
                  <strong className="text-primary">{formatCOP(profitability.breakEvenSales)}</strong>
                </span>
                <span
                  className={`font-bold ${
                    (profitability.breakEvenCoveragePct ?? 0) >= 100
                      ? "text-success"
                      : "text-warning"
                  }`}
                >
                  {(profitability.breakEvenCoveragePct ?? 0) >= 100
                    ? `Superado (${profitability.breakEvenCoveragePct}%)`
                    : `${profitability.breakEvenCoveragePct ?? 0}% cubierto · Faltan ${formatCOP(
                        Math.max(0, profitability.breakEvenSales - profitability.netSales),
                      )}`}
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-background">
                <div
                  className={`h-full rounded-full ${
                    (profitability.breakEvenCoveragePct ?? 0) >= 100 ? "bg-success" : "bg-warning"
                  }`}
                  style={{
                    width: `${Math.min(100, Math.max(3, profitability.breakEvenCoveragePct ?? 0))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {/* Radar de Fugas y Pérdidas en COP */}
          {lossRadar && (
            <div className="space-y-2 border-t border-white/10 pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                  <AlertTriangle className="h-3.5 w-3.5 text-warning" />
                  Radar de Fugas y Pérdidas ({periodLabel})
                </p>
                <span className="rounded-full bg-destructive/15 px-2.5 py-0.5 text-[11px] font-bold tabular-nums text-destructive">
                  Total fugas: {formatCOP(lossRadar.totalLeakageAmount)} ({lossRadar.leakagePctOfGrossSales}% venta bruta)
                </span>
              </div>
              <div className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6">
                {[
                  { label: "Espuma / Purga ($)", val: lossRadar.foamLossCost, sub: "Incluido en COGS" },
                  { label: "Desperdicio / Rotura", val: lossRadar.wasteCost, sub: "Bajas manuales" },
                  { label: "Faltantes Conteo", val: lossRadar.shrinkageCost, sub: "Cuadre inventario" },
                  { label: "Promos & Cortesías", val: lossRadar.discountsAmount, sub: "Descuentos aplicados" },
                  {
                    label: "Anulaciones",
                    val: lossRadar.voidAmount,
                    sub: `${lossRadar.voidCount} ítem(s) anulados`,
                  },
                  {
                    label: "Faltantes de Caja",
                    val: lossRadar.cashShortageTotal,
                    sub:
                      lossRadar.shortageShiftsCount > 0
                        ? `${lossRadar.shortageShiftsCount} cierre(s) con faltante`
                        : "Sin faltantes en cierre",
                  },
                ].map((m) => (
                  <div
                    key={m.label}
                    className={`rounded-xl border px-3 py-2 text-xs tabular-nums ${
                      m.val > 0
                        ? "border-warning/30 bg-warning/[0.06]"
                        : "border-white/10 bg-background/50"
                    }`}
                  >
                    <p className="truncate text-[10px] text-muted-foreground">{m.label}</p>
                    <p
                      className={`mt-0.5 text-sm font-bold ${
                        m.val > 0 ? "text-warning" : "text-foreground"
                      }`}
                    >
                      {formatCOP(m.val)}
                    </p>
                    <p className="truncate text-[10px] text-muted-foreground">{m.sub}</p>
                  </div>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      {/* Rentabilidad por Producto (Estrellas vs Margen Bajo) */}
      {productMargins.length > 0 && (
        <section className="solid-card space-y-3 rounded-2xl p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <BarChart3 className="h-5 w-5 text-primary" />
              <div>
                <h3 className="font-display text-base font-bold">
                  Rentabilidad por Producto ({periodLabel})
                </h3>
                <p className="text-xs text-muted-foreground">
                  Compara ingresos vs costo real para detectar productos estrella y alertas de margen bajo
                </p>
              </div>
            </div>
            <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
              <span className="rounded-full bg-success/15 px-2 py-0.5 text-success">≥ 50% Estrella</span>
              <span className="rounded-full bg-primary/15 px-2 py-0.5 text-primary">25–49% Saludable</span>
              <span className="rounded-full bg-destructive/15 px-2 py-0.5 text-destructive">&lt; 25% Revisar</span>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs tabular-nums">
              <thead>
                <tr className="border-b border-white/10 text-[11px] text-muted-foreground">
                  <th className="py-2 pr-3 font-semibold">Producto</th>
                  <th className="px-2 py-2 text-right font-semibold">Und</th>
                  <th className="px-2 py-2 text-right font-semibold">Ventas</th>
                  <th className="px-2 py-2 text-right font-semibold">Costo real</th>
                  <th className="px-2 py-2 text-right font-semibold">Utilidad</th>
                  <th className="py-2 pl-2 text-right font-semibold">Margen %</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/5">
                {productMargins.slice(0, 10).map((pm) => {
                  const hasCost = pm.cost > 0;
                  const badgeCls = !hasCost
                    ? "bg-secondary text-muted-foreground"
                    : pm.marginPct >= 50
                      ? "bg-success/20 text-success"
                      : pm.marginPct >= 25
                        ? "bg-primary/20 text-primary"
                        : "bg-destructive/20 text-destructive";
                  return (
                    <tr key={pm.productId} className="hover:bg-white/[0.02]">
                      <td className="py-2.5 pr-3 font-semibold text-foreground">{pm.productName}</td>
                      <td className="px-2 py-2.5 text-right text-muted-foreground">{pm.unitsSold}</td>
                      <td className="px-2 py-2.5 text-right font-semibold">{formatCOP(pm.revenue)}</td>
                      <td className="px-2 py-2.5 text-right text-muted-foreground">
                        {hasCost ? formatCOP(pm.cost) : "Sin costo"}
                      </td>
                      <td
                        className={`px-2 py-2.5 text-right font-bold ${
                          pm.profit < 0 ? "text-destructive" : "text-success"
                        }`}
                      >
                        {formatCOP(pm.profit)}
                      </td>
                      <td className="py-2.5 pl-2 text-right">
                        <span className={`rounded-full px-2 py-0.5 text-[11px] font-bold ${badgeCls}`}>
                          {hasCost ? `${pm.marginPct}%` : "N/D"}
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Ritmo Semanal (Mejores Días) + Capital en Bodega / Inventario Quieto */}
      {(salesByWeekday.some((d) => d.netSales > 0) || inventoryCapital) && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="solid-card space-y-3 rounded-2xl p-5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Calendar className="h-5 w-5 text-primary" />
                <div>
                  <h3 className="font-display text-base font-bold">Ventas por Día de la Semana</h3>
                  <p className="text-xs text-muted-foreground">
                    Útil para planear personal, compras y promociones en días flojos
                  </p>
                </div>
              </div>
              {bestWeekday && bestWeekday.netSales > 0 && (
                <span className="rounded-full bg-primary/15 px-2.5 py-0.5 text-[11px] font-bold text-primary">
                  Pico: {bestWeekday.label}
                </span>
              )}
            </div>
            <div className="grid grid-cols-7 gap-2 pt-2">
              {salesByWeekday.map((d) => {
                const hPct =
                  d.netSales > 0 ? Math.max(10, Math.round((d.netSales / maxWeekdaySales) * 100)) : 4;
                const isBest = bestWeekday && bestWeekday.isoDay === d.isoDay && d.netSales > 0;
                return (
                  <div key={d.isoDay} className="flex flex-col items-center gap-1.5 text-center">
                    <span className="text-[10px] font-semibold tabular-nums text-muted-foreground">
                      {d.netSales > 0 ? `${Math.round(d.netSales / 1000)}k` : "—"}
                    </span>
                    <div className="flex h-24 w-full items-end rounded-lg bg-background/70 p-1">
                      <div
                        className={`w-full rounded-md transition-all ${
                          isBest ? "bg-primary" : d.netSales > 0 ? "bg-primary/55" : "bg-white/5"
                        }`}
                        style={{ height: `${hPct}%` }}
                      />
                    </div>
                    <span className={`text-[11px] font-bold ${isBest ? "text-primary" : "text-foreground"}`}>
                      {d.label}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          {inventoryCapital && (
            <div className="solid-card space-y-3 rounded-2xl p-5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Package className="h-5 w-5 text-warning" />
                  <div>
                    <h3 className="font-display text-base font-bold">
                      Capital en Inventario y Rotación
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      Dinero invertido actualmente en bodega y productos sin salida en {periodLabel.toLowerCase()}
                    </p>
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-2.5 tabular-nums">
                <div className="rounded-xl border border-white/10 bg-background/60 p-3">
                  <p className="text-[11px] text-muted-foreground">Valor total en bodega</p>
                  <p className="mt-1 font-display text-lg font-bold text-primary">
                    {formatCOP(inventoryCapital.totalInventoryValue)}
                  </p>
                </div>
                <div className="rounded-xl border border-warning/30 bg-warning/10 p-3">
                  <p className="text-[11px] text-warning">Capital quieto (sin venta)</p>
                  <p className="mt-1 font-display text-lg font-bold text-warning">
                    {formatCOP(inventoryCapital.idleInventoryValue)}
                  </p>
                  <p className="text-[10px] text-muted-foreground">
                    {inventoryCapital.idleItemsCount} insumo(s) sin movimiento
                  </p>
                </div>
              </div>
              {inventoryCapital.idleItems.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[11px] font-semibold text-muted-foreground">
                    Mayor capital sin rotación (sugerencia: crear promo o combo):
                  </p>
                  <div className="max-h-32 space-y-1 overflow-y-auto text-xs tabular-nums">
                    {inventoryCapital.idleItems.slice(0, 5).map((it) => (
                      <div
                        key={it.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-background/50 px-2.5 py-1.5"
                      >
                        <span className="truncate font-semibold text-foreground">{it.name}</span>
                        <span className="shrink-0 font-bold text-warning">
                          {formatCOP(it.stockValue)}{" "}
                          <span className="font-normal text-muted-foreground">
                            ({formatBaseQuantity(it.currentStockBase, it.baseUnit)})
                          </span>
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Comparativa Multi-Sucursal (visible automáticamente cuando el Admin tiene >= 2 sucursales) */}
      {multiBranch && multiBranch.branches.length > 1 && multiBranch.consolidated && (
        <section className="solid-card space-y-3 rounded-2xl border-primary/25 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Building2 className="h-5 w-5 text-primary" />
              <div>
                <h3 className="font-display text-base font-bold">
                  Comparativa Multi-Sucursal ({periodLabel})
                </h3>
                <p className="text-xs text-muted-foreground">
                  Consolidado total:{" "}
                  <strong className="text-primary">
                    {formatCOP(multiBranch.consolidated.totalNetSales)}
                  </strong>{" "}
                  · {multiBranch.consolidated.totalTickets} cuentas · Cartera global:{" "}
                  {formatCOP(multiBranch.consolidated.totalPendingCredit)}
                </p>
              </div>
            </div>
          </div>

          <div className="grid gap-3 md:grid-cols-2 lg:grid-cols-3">
            {multiBranch.branches.map((b) => (
              <div
                key={b.branchId}
                className={`rounded-xl border p-3.5 ${
                  b.branchId === branchId
                    ? "border-primary/50 bg-primary/10"
                    : "border-white/10 bg-background/50"
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate text-[10px] font-semibold text-primary">
                      {b.organizationName}
                    </p>
                    <p className="truncate font-display text-sm font-bold">{b.branchName}</p>
                  </div>
                  <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-bold tabular-nums">
                    {b.salesSharePct}%
                  </span>
                </div>
                <p className="mt-2 font-display text-lg font-bold tabular-nums text-foreground">
                  {formatCOP(b.netSales)}
                </p>
                <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-background">
                  <div
                    className="h-full rounded-full bg-primary"
                    style={{ width: `${Math.max(4, b.salesSharePct)}%` }}
                  />
                </div>
                <div className="mt-2 flex flex-wrap gap-x-3 gap-y-0.5 text-[11px] tabular-nums text-muted-foreground">
                  <span>{b.tickets} cuentas</span>
                  <span>Espuma: {formatBaseQuantity(b.foamLossBase, "ml")}</span>
                  <span>Fiado: {formatCOP(b.pendingCredit)}</span>
                  {b.lowStockCount > 0 && (
                    <span className="font-bold text-destructive">
                      {b.lowStockCount} stock bajo
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Rankings: Producto Más Vendido vs Presentación Más Vendida */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="solid-card rounded-2xl p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-base font-bold">Top Productos ({periodLabel})</h3>
              <p className="text-xs text-muted-foreground">Sumando todas sus presentaciones</p>
            </div>
            <button
              type="button"
              onClick={() => {
                haptics.tap();
                setModalTopic("products");
              }}
              className="press-response flex items-center gap-0.5 rounded-xl bg-secondary px-3 py-1.5 text-xs font-bold text-primary"
            >
              Ampliar <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
          {topProducts.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              Sin ventas en {periodLabel.toLowerCase()}.
            </p>
          ) : (
            <div className="space-y-3">
              {topProducts.slice(0, 6).map((p, idx) => (
                <div key={p.productId} className="space-y-1">
                  <div className="flex items-center justify-between text-sm">
                    <span className="font-semibold">
                      #{idx + 1} {p.productName}
                    </span>
                    <span className="font-bold tabular-nums text-primary">
                      {formatCOP(p.revenue)}{" "}
                      <span className="text-xs font-normal text-muted-foreground">
                        ({p.unitsSold} und)
                      </span>
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-background">
                    <div
                      className="h-full rounded-full bg-primary"
                      style={{ width: `${Math.round((p.revenue / maxProdRevenue) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="solid-card rounded-2xl p-5">
          <div className="mb-3 flex items-center justify-between gap-2">
            <div>
              <h3 className="font-display text-base font-bold">
                Top Presentaciones ({periodLabel})
              </h3>
              <p className="text-xs text-muted-foreground">
                Pintas vs Vasos vs Jirafas vs Shots
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                haptics.tap();
                setModalTopic("presentations");
              }}
              className="press-response flex items-center gap-0.5 rounded-xl bg-secondary px-3 py-1.5 text-xs font-bold text-warning"
            >
              Ampliar <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
          {topPresentations.length === 0 ? (
            <p className="py-6 text-center text-xs text-muted-foreground">
              Sin ventas en {periodLabel.toLowerCase()}.
            </p>
          ) : (
            <div className="space-y-3">
              {topPresentations.slice(0, 6).map((pr, idx) => (
                <div key={pr.presentationId} className="space-y-1">
                  <div className="flex items-center justify-between text-sm">
                    <div>
                      <span className="font-semibold">
                        #{idx + 1} {pr.presentationName}
                      </span>{" "}
                      <span className="text-xs text-muted-foreground">· {pr.productName}</span>
                    </div>
                    <span className="font-bold tabular-nums text-warning">
                      {pr.unitsSold} und{" "}
                      <span className="text-xs font-normal text-muted-foreground">
                        ({formatCOP(pr.revenue)})
                      </span>
                    </span>
                  </div>
                  <div className="h-2 overflow-hidden rounded-full bg-background">
                    <div
                      className="h-full rounded-full bg-warning"
                      style={{ width: `${Math.round((pr.unitsSold / maxPresUnits) * 100)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Salud de Barriles + Auditoría de Cortesías y Anulaciones */}
      <div className="grid gap-4 lg:grid-cols-2">
        <div className="solid-card rounded-2xl p-5">
          <div className="mb-3 flex items-center gap-2">
            <Beer className="h-5 w-5 text-warning" />
            <h3 className="font-display text-base font-bold">Nivel Actual de Barriles y Stock</h3>
          </div>
          {inventoryHealth.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              Aún no hay insumos registrados en inventario.
            </p>
          ) : (
            <div className="grid gap-2.5 sm:grid-cols-2">
              {inventoryHealth.map((inv) => {
                const critical = inv.currentStockBase <= inv.minStockBase;
                return (
                  <div
                    key={inv.id}
                    className={`rounded-xl border p-3 ${
                      critical
                        ? "border-destructive/40 bg-destructive/10"
                        : "border-white/10 bg-background/50"
                    }`}
                  >
                    <p className="truncate text-sm font-bold">{inv.name}</p>
                    <p className="mt-1 text-lg font-bold tabular-nums">
                      {formatBaseQuantity(inv.currentStockBase, inv.baseUnit)}
                    </p>
                    <p className="text-[11px] text-muted-foreground">
                      Mínimo alerta: {formatBaseQuantity(inv.minStockBase, inv.baseUnit)}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="solid-card rounded-2xl p-5">
          <div className="mb-3 flex items-center gap-2">
            <ShieldAlert className="h-5 w-5 text-accent" />
            <div>
              <h3 className="font-display text-base font-bold">
                Auditoría: Cortesías, Ajustes y Anulaciones
              </h3>
              <p className="text-xs text-muted-foreground">
                Control de descuentos manuales y anulaciones por usuario
              </p>
            </div>
          </div>
          {auditLog.length === 0 ? (
            <p className="py-4 text-center text-xs text-muted-foreground">
              Sin cortesías, ajustes ni anulaciones registradas.
            </p>
          ) : (
            <div className="max-h-72 divide-y divide-white/10 overflow-y-auto text-xs tabular-nums">
              {auditLog.slice(0, 15).map((ev) => {
                const badge =
                  ev.eventType === "void"
                    ? { text: "ANULADO", cls: "bg-destructive/20 text-destructive" }
                    : ev.eventType === "courtesy"
                      ? { text: "CORTESÍA", cls: "bg-accent/20 text-accent" }
                      : ev.eventType === "price_adjustment"
                        ? { text: "AJUSTE", cls: "bg-warning/20 text-warning" }
                        : { text: "PROMO", cls: "bg-success/20 text-success" };
                return (
                  <div key={ev.id} className="flex items-start justify-between gap-2 py-2.5">
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${badge.cls}`}>
                          {badge.text}
                        </span>
                        <span className="truncate font-semibold">
                          {ev.quantity}x {ev.productName} ({ev.presentationName})
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        {ev.actorName ?? "Usuario"} ·{" "}
                        {new Date(ev.createdAt).toLocaleString("es-CO")}
                        {ev.reason ? ` · "${ev.reason}"` : ""}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="font-bold text-destructive">
                        -{formatCOP(ev.eventType === "void" ? ev.originalTotal : ev.discountAmount)}
                      </p>
                      <p className="text-[11px] text-muted-foreground">
                        Final: {formatCOP(ev.eventType === "void" ? 0 : ev.finalTotal)}
                      </p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Modal de Evolución y Comparación */}
      {modalTopic && (
        <KpiDetailModal
          topic={modalTopic}
          data={data}
          period={period}
          onChangePeriod={handleChangePeriod}
          onClose={() => setModalTopic(null)}
        />
      )}
    </div>
  );
}
