import { useState } from "react";
import {
  BarChart3,
  ChevronDown,
  ChevronRight,
  Filter,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import { formatCOP } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import {
  getCategoryColorClasses,
  type CategoryBreakdownParent,
  type FinanceAnalyticsPayload,
} from "./finance.types.js";

function DeltaBadge({
  deltaPct,
  goodWhenDown = false,
}: {
  deltaPct: number | null;
  goodWhenDown?: boolean;
}) {
  if (deltaPct === null) return null;
  const isUp = deltaPct > 0;
  const isFlat = deltaPct === 0;
  const isPositiveOutcome = isFlat ? true : goodWhenDown ? !isUp : isUp;

  return (
    <span
      className={`inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-bold tabular-nums ${
        isFlat
          ? "bg-secondary text-muted-foreground"
          : isPositiveOutcome
            ? "bg-success/15 text-success"
            : "bg-destructive/15 text-destructive"
      }`}
    >
      {!isFlat && (isUp ? <TrendingUp className="h-2.5 w-2.5" /> : <TrendingDown className="h-2.5 w-2.5" />)}
      {deltaPct > 0 ? "+" : ""}
      {deltaPct}%
    </span>
  );
}

export function FinanceAnalyticsPanel({
  analytics,
  activeCategoryId,
  activeSubcategoryId,
  activeDirection,
  onSelectCategoryFilter,
}: {
  analytics: FinanceAnalyticsPayload;
  activeCategoryId: string;
  activeSubcategoryId: string;
  activeDirection: "all" | "in" | "out" | "transfer";
  onSelectCategoryFilter: (params: {
    direction: "in" | "out";
    categoryId: string;
    subcategoryId: string;
  }) => void;
}) {
  const [breakdownTab, setBreakdownTab] = useState<"expense" | "income">("expense");
  const [expandedParents, setExpandedParents] = useState<Record<string, boolean>>({});

  const list: CategoryBreakdownParent[] =
    breakdownTab === "expense" ? analytics.expenseBreakdown : analytics.incomeBreakdown;
  const hasComparison = Boolean(analytics.comparisonRange);
  const totals = analytics.filteredTotals;

  const seriesMetric: "out" | "in" =
    activeDirection === "in"
      ? "in"
      : activeDirection === "out"
        ? "out"
        : breakdownTab === "income"
          ? "in"
          : "out";

  const maxSeriesVal = Math.max(
    1,
    ...analytics.series.map((s) =>
      Math.max(
        seriesMetric === "out" ? s.currentOutflows : s.currentInflows,
        seriesMetric === "out" ? s.compareOutflows : s.compareInflows,
      ),
    ),
  );

  const toggleParent = (id: string) => {
    setExpandedParents((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <section className="solid-card space-y-4 rounded-2xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="flex items-center gap-2 font-display text-base font-bold">
            <BarChart3 className="h-4 w-4 text-primary" />
            Análisis por Categoría y Comparativo de Fechas
          </h3>
          <p className="text-xs text-muted-foreground">
            Periodo actual: <strong className="text-foreground">{analytics.range.label}</strong>
            {analytics.comparisonRange ? (
              <>
                {" "}
                vs <strong className="text-primary">{analytics.comparisonRange.label}</strong>
              </>
            ) : (
              " · Comparación desactivada"
            )}
          </p>
        </div>

        <div className="flex rounded-xl border border-white/10 bg-secondary/70 p-1">
          <button
            type="button"
            onClick={() => {
              haptics.tap();
              setBreakdownTab("expense");
            }}
            className={`press-response rounded-lg px-3 py-1 text-xs font-bold ${
              breakdownTab === "expense"
                ? "bg-destructive/85 text-white"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Egresos ({analytics.expenseBreakdown.length})
          </button>
          <button
            type="button"
            onClick={() => {
              haptics.tap();
              setBreakdownTab("income");
            }}
            className={`press-response rounded-lg px-3 py-1 text-xs font-bold ${
              breakdownTab === "income"
                ? "bg-success text-primary-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            Ingresos ({analytics.incomeBreakdown.length})
          </button>
        </div>
      </div>

      {/* Comparativa rápida de los filtros activos */}
      <div className="grid gap-2.5 text-xs tabular-nums sm:grid-cols-3">
        <div className="rounded-xl border border-white/10 bg-background/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-muted-foreground">
              Egresos (filtro activo)
            </span>
            {hasComparison && <DeltaBadge deltaPct={totals.outflowsDeltaPct} goodWhenDown />}
          </div>
          <p className="mt-1 font-display text-lg font-bold text-destructive">
            {formatCOP(totals.currentOutflows)}
          </p>
          {hasComparison && (
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Anterior: {formatCOP(totals.compareOutflows)} (
              {totals.currentOutflows - totals.compareOutflows >= 0 ? "+" : "-"}
              {formatCOP(Math.abs(totals.currentOutflows - totals.compareOutflows))})
            </p>
          )}
        </div>

        <div className="rounded-xl border border-white/10 bg-background/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-muted-foreground">
              Ingresos (filtro activo)
            </span>
            {hasComparison && <DeltaBadge deltaPct={totals.inflowsDeltaPct} />}
          </div>
          <p className="mt-1 font-display text-lg font-bold text-success">
            {formatCOP(totals.currentInflows)}
          </p>
          {hasComparison && (
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Anterior: {formatCOP(totals.compareInflows)} (
              {totals.currentInflows - totals.compareInflows >= 0 ? "+" : "-"}
              {formatCOP(Math.abs(totals.currentInflows - totals.compareInflows))})
            </p>
          )}
        </div>

        <div className="rounded-xl border border-white/10 bg-background/60 p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold text-muted-foreground">
              Flujo Neto (filtro activo)
            </span>
            {hasComparison && <DeltaBadge deltaPct={totals.netDeltaPct} />}
          </div>
          <p
            className={`mt-1 font-display text-lg font-bold ${
              totals.currentNet >= 0 ? "text-primary" : "text-destructive"
            }`}
          >
            {totals.currentNet >= 0 ? "+" : "-"}
            {formatCOP(Math.abs(totals.currentNet))}
          </p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">
            {totals.filteredCount} mov. analizados
            {hasComparison ? ` · Anterior: ${formatCOP(totals.compareNet)}` : ""}
          </p>
        </div>
      </div>

      {/* Grid: Desglose Jerárquico + Evolución Temporal */}
      <div className="grid gap-4 lg:grid-cols-12">
        {/* Desglose por Categoría y Subcategoría (con 1-click drill-down) */}
        <div className="space-y-2 lg:col-span-7">
          <div className="flex items-center justify-between text-[11px] text-muted-foreground">
            <span>Toca una categoría o subcategoría para filtrar el libro y la gráfica</span>
          </div>
          {list.length === 0 ? (
            <p className="rounded-xl bg-background/50 p-5 text-center text-xs text-muted-foreground">
              Sin {breakdownTab === "expense" ? "egresos" : "ingresos"} registrados en este periodo.
            </p>
          ) : (
            <div className="space-y-2">
              {list.map((parent) => {
                const colors = getCategoryColorClasses(parent.colorToken);
                const isExpanded =
                  expandedParents[parent.categoryId] ??
                  (parent.subcategories.length > 0 &&
                    (activeCategoryId === parent.categoryId ||
                      parent.subcategories.some((s) => s.categoryId === activeSubcategoryId) ||
                      list.length <= 4));
                const isSelectedParent =
                  activeCategoryId === parent.categoryId && !activeSubcategoryId;

                return (
                  <div
                    key={parent.categoryId}
                    className={`rounded-xl border p-3 transition ${
                      isSelectedParent
                        ? "border-primary bg-primary/10"
                        : "border-white/10 bg-background/55"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 text-xs tabular-nums">
                      <div className="flex min-w-0 items-center gap-1.5">
                        {parent.subcategories.length > 0 ? (
                          <button
                            type="button"
                            onClick={() => toggleParent(parent.categoryId)}
                            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary"
                          >
                            {isExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                          </button>
                        ) : (
                          <span className={`ml-1.5 h-2.5 w-2.5 shrink-0 rounded-full ${colors.dot}`} />
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            haptics.tap();
                            onSelectCategoryFilter({
                              direction: breakdownTab === "expense" ? "out" : "in",
                              categoryId: parent.categoryId,
                              subcategoryId: "",
                            });
                          }}
                          className="flex min-w-0 items-center gap-1.5 text-left hover:text-primary"
                        >
                          <span className="truncate font-bold text-foreground">{parent.name}</span>
                          <span className="text-[10px] text-muted-foreground">
                            ({parent.sharePct}% · {parent.count})
                          </span>
                        </button>
                      </div>

                      <div className="flex shrink-0 items-center gap-2">
                        {hasComparison && (
                          <DeltaBadge
                            deltaPct={parent.deltaPct}
                            goodWhenDown={breakdownTab === "expense"}
                          />
                        )}
                        <span className="font-display text-sm font-bold text-foreground">
                          {formatCOP(parent.currentTotal)}
                        </span>
                      </div>
                    </div>

                    {/* Barra proporcional */}
                    <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-white/8">
                      <div
                        className={`h-full rounded-full ${colors.bar}`}
                        style={{ width: `${Math.min(100, Math.max(2, parent.sharePct))}%` }}
                      />
                    </div>

                    {hasComparison && parent.compareTotal > 0 && (
                      <p className="mt-1 text-[10px] tabular-nums text-muted-foreground">
                        Periodo anterior: {formatCOP(parent.compareTotal)}
                      </p>
                    )}

                    {/* Subcategorías */}
                    {isExpanded && parent.subcategories.length > 0 && (
                      <div className="mt-2.5 space-y-1.5 border-t border-white/8 pt-2 pl-5">
                        {parent.subcategories.map((sub) => {
                          const isSelectedSub = activeSubcategoryId === sub.categoryId;
                          const canFilterSub = !sub.categoryId.startsWith("__");
                          return (
                            <button
                              key={sub.categoryId}
                              type="button"
                              disabled={!canFilterSub}
                              onClick={() => {
                                if (!canFilterSub) return;
                                haptics.tap();
                                onSelectCategoryFilter({
                                  direction: breakdownTab === "expense" ? "out" : "in",
                                  categoryId: parent.categoryId,
                                  subcategoryId: sub.categoryId,
                                });
                              }}
                              className={`flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1 text-left text-[11px] tabular-nums transition ${
                                isSelectedSub
                                  ? "bg-primary/20 font-bold text-primary ring-1 ring-primary/40"
                                  : "hover:bg-secondary/60"
                              }`}
                            >
                              <span className="flex min-w-0 items-center gap-1.5 truncate">
                                <Filter className="h-3 w-3 shrink-0 opacity-60" />
                                <span className="truncate text-foreground">{sub.name}</span>
                                <span className="text-[10px] text-muted-foreground">
                                  ({sub.sharePct}% · {sub.count})
                                </span>
                              </span>
                              <span className="flex shrink-0 items-center gap-1.5">
                                {hasComparison && (
                                  <DeltaBadge
                                    deltaPct={sub.deltaPct}
                                    goodWhenDown={breakdownTab === "expense"}
                                  />
                                )}
                                <span className="font-bold text-foreground">
                                  {formatCOP(sub.currentTotal)}
                                </span>
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Gráfica de evolución temporal (actual vs comparación) */}
        <div className="flex flex-col justify-between rounded-xl border border-white/10 bg-background/55 p-3.5 lg:col-span-5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs font-bold text-foreground">
                Evolución {seriesMetric === "out" ? "Egresos" : "Ingresos"} (
                {analytics.bucketGranularity === "month"
                  ? "Mensual"
                  : analytics.bucketGranularity === "day"
                    ? "Diaria"
                    : "Por hora"}
                )
              </p>
              <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                <span className="flex items-center gap-1">
                  <span
                    className={`h-2 w-2 rounded-sm ${
                      seriesMetric === "out" ? "bg-destructive" : "bg-success"
                    }`}
                  />
                  Actual
                </span>
                {hasComparison && (
                  <span className="flex items-center gap-1">
                    <span className="h-2 w-2 rounded-sm bg-white/30" />
                    Anterior
                  </span>
                )}
              </div>
            </div>

            {analytics.series.length === 0 ? (
              <p className="py-10 text-center text-xs text-muted-foreground">
                Sin datos en el rango seleccionado.
              </p>
            ) : (
              <div className="mt-3 flex h-44 items-end gap-1.5 overflow-x-auto pb-1">
                {analytics.series.map((b) => {
                  const currVal = seriesMetric === "out" ? b.currentOutflows : b.currentInflows;
                  const compVal = seriesMetric === "out" ? b.compareOutflows : b.compareInflows;
                  const currPct = currVal > 0 ? Math.max(6, (currVal / maxSeriesVal) * 100) : 0;
                  const compPct = compVal > 0 ? Math.max(4, (compVal / maxSeriesVal) * 100) : 0;
                  return (
                    <div
                      key={b.bucket}
                      title={`${b.label} · Actual: ${formatCOP(currVal)}${
                        hasComparison ? ` · Anterior: ${formatCOP(compVal)}` : ""
                      }`}
                      className="flex min-w-7 flex-1 flex-col items-center justify-end gap-1"
                    >
                      <div className="flex h-34 w-full items-end justify-center gap-0.5">
                        {hasComparison && (
                          <div
                            className="w-2.5 rounded-t bg-white/25 transition-all"
                            style={{ height: `${compPct}%` }}
                          />
                        )}
                        <div
                          className={`w-3.5 rounded-t transition-all ${
                            seriesMetric === "out" ? "bg-destructive/85" : "bg-success/85"
                          }`}
                          style={{ height: `${currPct}%` }}
                        />
                      </div>
                      <span className="truncate text-[9px] font-semibold text-muted-foreground">
                        {b.label}
                      </span>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <p className="mt-2 border-t border-white/8 pt-2 text-[10px] text-muted-foreground">
            Pasa el cursor o toca cualquier barra para ver el detalle. Ideal para revisar{" "}
            <strong>arriendo mes a mes</strong> o comparar temporadas.
          </p>
        </div>
      </div>
    </section>
  );
}
