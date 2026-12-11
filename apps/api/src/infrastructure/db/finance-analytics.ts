import { db } from "./pool.js";
import { getLocalDateParts, zonedWallClockToUtc } from "../../interfaces/http/validation.js";
import type { FinanceCategoryColor, FinanceCategoryDirection } from "./finance-categories.js";

export type FinancePeriodType = "daily" | "weekly" | "monthly" | "yearly" | "all" | "date" | "custom";
export type FinanceCompareMode = "auto" | "custom" | "none";

export interface DateWindow {
  startAt: Date;
  endAt: Date;
  startDate: string; // YYYY-MM-DD
  endDate: string; // YYYY-MM-DD
  label: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseIsoDate(iso: string): [number, number, number] {
  const [y, m, d] = iso.split("-").map(Number);
  return [y!, m!, d!];
}

function formatUtcDate(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function addUtcDays(iso: string, deltaDays: number): string {
  const [y, m, d] = parseIsoDate(iso);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return formatUtcDate(dt);
}

function daysBetweenInclusive(startIso: string, endIso: string): number {
  const [sy, sm, sd] = parseIsoDate(startIso);
  const [ey, em, ed] = parseIsoDate(endIso);
  const ms = Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd);
  return Math.max(1, Math.round(ms / 86_400_000) + 1);
}

export function resolveFinanceWindows(params: {
  period?: string;
  date?: string;
  startDate?: string;
  endDate?: string;
  compare?: string;
  compareStartDate?: string;
  compareEndDate?: string;
  timeZone: string;
}): {
  effectivePeriod: FinancePeriodType;
  selectedDate: string | null;
  current: DateWindow;
  comparison: DateWindow | null;
  compareMode: FinanceCompareMode;
} {
  const nowParts = getLocalDateParts(new Date(), params.timeZone);
  const todayIso = nowParts.isoDate;

  let effectivePeriod: FinancePeriodType = "daily";
  let selectedDate: string | null = todayIso;
  let startDate = todayIso;
  let endDate = todayIso;
  let label = `Hoy (${todayIso})`;

  if (
    params.period === "custom" &&
    params.startDate &&
    params.endDate &&
    ISO_DATE_RE.test(params.startDate) &&
    ISO_DATE_RE.test(params.endDate)
  ) {
    startDate = params.startDate <= params.endDate ? params.startDate : params.endDate;
    endDate = params.startDate <= params.endDate ? params.endDate : params.startDate;
    effectivePeriod = "custom";
    selectedDate = null;
    label = `${startDate} → ${endDate}`;
  } else if (params.date && ISO_DATE_RE.test(params.date) && (params.period === "date" || !params.period)) {
    startDate = params.date;
    endDate = params.date;
    effectivePeriod = "date";
    selectedDate = params.date;
    label = params.date === todayIso ? `Hoy (${params.date})` : `Día ${params.date}`;
  } else if (params.period === "weekly") {
    startDate = addUtcDays(todayIso, -6);
    endDate = todayIso;
    effectivePeriod = "weekly";
    selectedDate = null;
    label = "Últimos 7 días";
  } else if (params.period === "monthly") {
    startDate = `${nowParts.year}-${String(nowParts.month).padStart(2, "0")}-01`;
    endDate = todayIso;
    effectivePeriod = "monthly";
    selectedDate = null;
    label = "Este mes";
  } else if (params.period === "yearly") {
    startDate = `${nowParts.year}-01-01`;
    endDate = todayIso;
    effectivePeriod = "yearly";
    selectedDate = null;
    label = `Año ${nowParts.year}`;
  } else if (params.period === "all") {
    startDate = "2000-01-01";
    endDate = todayIso;
    effectivePeriod = "all";
    selectedDate = null;
    label = "Histórico total";
  }

  const [sy, sm, sd] = parseIsoDate(startDate);
  const [ey, em, ed] = parseIsoDate(endDate);
  const current: DateWindow = {
    startAt: zonedWallClockToUtc(sy, sm, sd, 0, 0, 0, 0, params.timeZone),
    endAt: zonedWallClockToUtc(ey, em, ed, 23, 59, 59, 999, params.timeZone),
    startDate,
    endDate,
    label,
  };

  const compareMode: FinanceCompareMode =
    params.compare === "none"
      ? "none"
      : params.compare === "custom"
        ? "custom"
        : "auto";

  let comparison: DateWindow | null = null;
  if (compareMode === "custom" && params.compareStartDate && params.compareEndDate && ISO_DATE_RE.test(params.compareStartDate) && ISO_DATE_RE.test(params.compareEndDate)) {
    const cStart = params.compareStartDate <= params.compareEndDate ? params.compareStartDate : params.compareEndDate;
    const cEnd = params.compareStartDate <= params.compareEndDate ? params.compareEndDate : params.compareStartDate;
    const [csy, csm, csd] = parseIsoDate(cStart);
    const [cey, cem, ced] = parseIsoDate(cEnd);
    comparison = {
      startAt: zonedWallClockToUtc(csy, csm, csd, 0, 0, 0, 0, params.timeZone),
      endAt: zonedWallClockToUtc(cey, cem, ced, 23, 59, 59, 999, params.timeZone),
      startDate: cStart,
      endDate: cEnd,
      label: `${cStart} → ${cEnd}`,
    };
  } else if (compareMode === "auto" && effectivePeriod !== "all") {
    let cStart: string;
    let cEnd: string;
    let cLabel: string;

    if (effectivePeriod === "monthly") {
      const prevMonthStart = new Date(Date.UTC(nowParts.year, nowParts.month - 2, 1));
      const prevMonthDays = new Date(Date.UTC(prevMonthStart.getUTCFullYear(), prevMonthStart.getUTCMonth() + 1, 0)).getUTCDate();
      const clampedDay = Math.min(nowParts.day, prevMonthDays);
      cStart = formatUtcDate(prevMonthStart);
      cEnd = formatUtcDate(new Date(Date.UTC(prevMonthStart.getUTCFullYear(), prevMonthStart.getUTCMonth(), clampedDay)));
      cLabel = "Mes anterior (mismo corte)";
    } else if (effectivePeriod === "yearly") {
      cStart = `${nowParts.year - 1}-01-01`;
      const prevFebDays = new Date(Date.UTC(nowParts.year - 1, nowParts.month, 0)).getUTCDate();
      const clampedDay = Math.min(nowParts.day, prevFebDays);
      cEnd = `${nowParts.year - 1}-${String(nowParts.month).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
      cLabel = `Año ${nowParts.year - 1} (mismo corte)`;
    } else {
      const span = daysBetweenInclusive(startDate, endDate);
      cEnd = addUtcDays(startDate, -1);
      cStart = addUtcDays(cEnd, -(span - 1));
      cLabel = span === 1 ? `Día ${cStart}` : `${cStart} → ${cEnd}`;
    }

    const [csy, csm, csd] = parseIsoDate(cStart);
    const [cey, cem, ced] = parseIsoDate(cEnd);
    comparison = {
      startAt: zonedWallClockToUtc(csy, csm, csd, 0, 0, 0, 0, params.timeZone),
      endAt: zonedWallClockToUtc(cey, cem, ced, 23, 59, 59, 999, params.timeZone),
      startDate: cStart,
      endDate: cEnd,
      label: cLabel,
    };
  }

  return { effectivePeriod, selectedDate, current, comparison, compareMode };
}

function calcDeltaPct(curr: number, prev: number): number | null {
  if (prev <= 0) return curr > 0 ? 100 : null;
  return Math.round(((curr - prev) / prev) * 1000) / 10;
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface CategoryBreakdownSub {
  categoryId: string;
  name: string;
  currentTotal: number;
  compareTotal: number;
  deltaPct: number | null;
  sharePct: number;
  count: number;
}

export interface CategoryBreakdownParent {
  categoryId: string;
  name: string;
  colorToken: FinanceCategoryColor;
  direction: FinanceCategoryDirection;
  currentTotal: number;
  compareTotal: number;
  deltaPct: number | null;
  sharePct: number;
  count: number;
  subcategories: CategoryBreakdownSub[];
}

export interface FinanceSeriesBucket {
  bucket: string;
  label: string;
  currentInflows: number;
  currentOutflows: number;
  compareInflows: number;
  compareOutflows: number;
}

export interface FinanceAnalyticsPayload {
  range: { startDate: string; endDate: string; label: string };
  comparisonRange: { startDate: string; endDate: string; label: string } | null;
  bucketGranularity: "hour" | "day" | "month";
  filteredTotals: {
    currentInflows: number;
    currentOutflows: number;
    currentNet: number;
    compareInflows: number;
    compareOutflows: number;
    compareNet: number;
    inflowsDeltaPct: number | null;
    outflowsDeltaPct: number | null;
    netDeltaPct: number | null;
    filteredCount: number;
  };
  expenseBreakdown: CategoryBreakdownParent[];
  incomeBreakdown: CategoryBreakdownParent[];
  series: FinanceSeriesBucket[];
}

type CategoryMetaRow = {
  id: string;
  direction: FinanceCategoryDirection;
  parentId: string | null;
  name: string;
  colorToken: FinanceCategoryColor;
  sortOrder: number;
};

type AggRow = {
  catId: string | null;
  total: number;
  cnt: number;
};

type BucketRow = {
  bucket: string;
  total: number;
  cnt: number;
};

export async function computeFinanceAnalytics(params: {
  branchId: string;
  timeZone: string;
  effectivePeriod: FinancePeriodType;
  current: DateWindow;
  comparison: DateWindow | null;
  accountId?: string | null;
  directionFilter?: "all" | "in" | "out" | "transfer";
  categoryId?: string | null;
  subcategoryId?: string | null;
  search?: string | null;
}): Promise<FinanceAnalyticsPayload> {
  const { branchId, timeZone, current, comparison } = params;
  const searchPattern = params.search?.trim() ? `%${params.search.trim().toLowerCase()}%` : null;

  // Load all categories (active + archived so historical movements always resolve cleanly)
  const catRes = await db.query<CategoryMetaRow>(
    `SELECT id, direction, parent_id AS "parentId", name, color_token AS "colorToken", sort_order AS "sortOrder"
     FROM finance_categories
     WHERE branch_id = $1
     ORDER BY sort_order ASC, name ASC`,
    [branchId],
  );
  const catById = new Map(catRes.rows.map((c) => [c.id, c]));

  // Resolve target category ID set when filtering by categoryId or subcategoryId
  let filterCatIds: string[] | null = null;
  if (params.subcategoryId) {
    filterCatIds = [params.subcategoryId];
  } else if (params.categoryId) {
    const children = catRes.rows.filter((c) => c.parentId === params.categoryId).map((c) => c.id);
    filterCatIds = [params.categoryId, ...children];
  }

  const spanDays = daysBetweenInclusive(current.startDate, current.endDate);
  const bucketGranularity: "hour" | "day" | "month" =
    params.effectivePeriod === "daily" || params.effectivePeriod === "date"
      ? "hour"
      : params.effectivePeriod === "yearly" || params.effectivePeriod === "all" || spanDays > 62
        ? "month"
        : "day";

  const pgBucketFmt =
    bucketGranularity === "hour"
      ? "HH24:00"
      : bucketGranularity === "month"
        ? "YYYY-MM"
        : "YYYY-MM-DD";

  const queryBreakdownForWindow = async (win: DateWindow) => {
    const startIso = win.startAt.toISOString();
    const endIso = win.endAt.toISOString();

    const [expRes, extRes, payRes] = await Promise.all([
      db.query<AggRow>(
        `SELECT ce.finance_category_id AS "catId",
                COALESCE(SUM(ce.amount), 0)::float8 AS total,
                COUNT(*)::int AS cnt
         FROM cash_expenses ce
         WHERE ce.branch_id = $1
           AND ce.created_at >= $2::timestamptz
           AND ce.created_at <= $3::timestamptz
           AND ($4::uuid IS NULL OR ce.payment_method_id = $4::uuid)
           AND ($5::text IS NULL OR lower(ce.description) LIKE $5)
         GROUP BY ce.finance_category_id`,
        [branchId, startIso, endIso, params.accountId ?? null, searchPattern],
      ),
      db.query<AggRow>(
        `SELECT cx.finance_category_id AS "catId",
                COALESCE(SUM(cx.amount), 0)::float8 AS total,
                COUNT(*)::int AS cnt
         FROM cash_extras cx
         WHERE cx.branch_id = $1
           AND cx.created_at >= $2::timestamptz
           AND cx.created_at <= $3::timestamptz
           AND ($4::uuid IS NULL OR cx.payment_method_id = $4::uuid)
           AND ($5::text IS NULL OR lower(cx.description) LIKE $5)
         GROUP BY cx.finance_category_id`,
        [branchId, startIso, endIso, params.accountId ?? null, searchPattern],
      ),
      db.query<{ purpose: string; total: number; cnt: number }>(
        `SELECT p.payment_purpose AS purpose,
                COALESCE(SUM(p.amount), 0)::float8 AS total,
                COUNT(*)::int AS cnt
         FROM payments p
         WHERE p.branch_id = $1
           AND p.created_at >= $2::timestamptz
           AND p.created_at <= $3::timestamptz
           AND ($4::uuid IS NULL OR p.payment_method_id = $4::uuid)
         GROUP BY p.payment_purpose`,
        [branchId, startIso, endIso, params.accountId ?? null],
      ),
    ]);

    return { expenses: expRes.rows, extras: extRes.rows, payments: payRes.rows };
  };

  // Query series & filtered totals (applying direction, category/subcategory, account, search filters!)
  const queryFilteredSeriesForWindow = async (win: DateWindow) => {
    const startIso = win.startAt.toISOString();
    const endIso = win.endAt.toISOString();
    const includeExpenses = params.directionFilter !== "in" && params.directionFilter !== "transfer";
    const includeIncomes = params.directionFilter !== "out" && params.directionFilter !== "transfer";
    // Include POS payments only when no custom category/subcategory filter or search filter is active
    // (or if filtering specifically by synthetic POS id)
    const isSyntheticPosFilter = params.categoryId === "__pos_sales__";
    const includePayments =
      includeIncomes &&
      !searchPattern &&
      ((!filterCatIds && !params.categoryId) || isSyntheticPosFilter);

    const effectiveFilterIds = isSyntheticPosFilter ? null : filterCatIds;

    const [expBuckets, extBuckets, payBuckets] = await Promise.all([
      includeExpenses && !isSyntheticPosFilter
        ? db.query<BucketRow>(
            `SELECT to_char(ce.created_at AT TIME ZONE $4, $5) AS bucket,
                    COALESCE(SUM(ce.amount), 0)::float8 AS total,
                    COUNT(*)::int AS cnt
             FROM cash_expenses ce
             WHERE ce.branch_id = $1
               AND ce.created_at >= $2::timestamptz
               AND ce.created_at <= $3::timestamptz
               AND ($6::uuid IS NULL OR ce.payment_method_id = $6::uuid)
               AND ($7::uuid[] IS NULL OR ce.finance_category_id = ANY($7::uuid[]))
               AND ($8::text IS NULL OR lower(ce.description) LIKE $8)
             GROUP BY bucket
             ORDER BY bucket ASC`,
            [
              branchId,
              startIso,
              endIso,
              timeZone,
              pgBucketFmt,
              params.accountId ?? null,
              effectiveFilterIds,
              searchPattern,
            ],
          )
        : Promise.resolve({ rows: [] as BucketRow[] }),
      includeIncomes && !isSyntheticPosFilter
        ? db.query<BucketRow>(
            `SELECT to_char(cx.created_at AT TIME ZONE $4, $5) AS bucket,
                    COALESCE(SUM(cx.amount), 0)::float8 AS total,
                    COUNT(*)::int AS cnt
             FROM cash_extras cx
             WHERE cx.branch_id = $1
               AND cx.created_at >= $2::timestamptz
               AND cx.created_at <= $3::timestamptz
               AND ($6::uuid IS NULL OR cx.payment_method_id = $6::uuid)
               AND ($7::uuid[] IS NULL OR cx.finance_category_id = ANY($7::uuid[]))
               AND ($8::text IS NULL OR lower(cx.description) LIKE $8)
             GROUP BY bucket
             ORDER BY bucket ASC`,
            [
              branchId,
              startIso,
              endIso,
              timeZone,
              pgBucketFmt,
              params.accountId ?? null,
              effectiveFilterIds,
              searchPattern,
            ],
          )
        : Promise.resolve({ rows: [] as BucketRow[] }),
      includePayments
        ? db.query<BucketRow>(
            `SELECT to_char(p.created_at AT TIME ZONE $4, $5) AS bucket,
                    COALESCE(SUM(p.amount), 0)::float8 AS total,
                    COUNT(*)::int AS cnt
             FROM payments p
             WHERE p.branch_id = $1
               AND p.created_at >= $2::timestamptz
               AND p.created_at <= $3::timestamptz
               AND ($6::uuid IS NULL OR p.payment_method_id = $6::uuid)
             GROUP BY bucket
             ORDER BY bucket ASC`,
            [branchId, startIso, endIso, timeZone, pgBucketFmt, params.accountId ?? null],
          )
        : Promise.resolve({ rows: [] as BucketRow[] }),
    ]);

    let totalOut = 0;
    let totalIn = 0;
    let count = 0;
    const outMap = new Map<string, number>();
    const inMap = new Map<string, number>();

    for (const r of expBuckets.rows) {
      totalOut += r.total;
      count += r.cnt;
      outMap.set(r.bucket, (outMap.get(r.bucket) ?? 0) + r.total);
    }
    for (const r of extBuckets.rows) {
      totalIn += r.total;
      count += r.cnt;
      inMap.set(r.bucket, (inMap.get(r.bucket) ?? 0) + r.total);
    }
    for (const r of payBuckets.rows) {
      totalIn += r.total;
      count += r.cnt;
      inMap.set(r.bucket, (inMap.get(r.bucket) ?? 0) + r.total);
    }

    return {
      totalIn: roundMoney(totalIn),
      totalOut: roundMoney(totalOut),
      count,
      inMap,
      outMap,
    };
  };

  const [currBreak, compBreak, currSeries, compSeries] = await Promise.all([
    queryBreakdownForWindow(current),
    comparison ? queryBreakdownForWindow(comparison) : Promise.resolve(null),
    queryFilteredSeriesForWindow(current),
    comparison ? queryFilteredSeriesForWindow(comparison) : Promise.resolve(null),
  ]);

  // Build hierarchical expense & income breakdown
  const buildBreakdown = (
    direction: FinanceCategoryDirection,
    currRows: AggRow[],
    compRows: AggRow[],
    posPaymentsCurr?: Array<{ purpose: string; total: number; cnt: number }>,
    posPaymentsComp?: Array<{ purpose: string; total: number; cnt: number }>,
  ): CategoryBreakdownParent[] => {
    const parentMap = new Map<
      string,
      {
        categoryId: string;
        name: string;
        colorToken: FinanceCategoryColor;
        currentTotal: number;
        compareTotal: number;
        count: number;
        subs: Map<string, { categoryId: string; name: string; currentTotal: number; compareTotal: number; count: number }>;
      }
    >();

    const ensureParent = (id: string, name: string, colorToken: FinanceCategoryColor) => {
      let node = parentMap.get(id);
      if (!node) {
        node = {
          categoryId: id,
          name,
          colorToken,
          currentTotal: 0,
          compareTotal: 0,
          count: 0,
          subs: new Map(),
        };
        parentMap.set(id, node);
      }
      return node;
    };

    const accumulate = (rows: AggRow[], target: "current" | "compare") => {
      for (const row of rows) {
        const meta = row.catId ? catById.get(row.catId) : null;
        if (!meta) {
          const fallback = ensureParent("__uncategorized__", "Sin clasificar", "slate");
          if (target === "current") {
            fallback.currentTotal += row.total;
            fallback.count += row.cnt;
          } else {
            fallback.compareTotal += row.total;
          }
          continue;
        }
        const parentMeta = meta.parentId ? catById.get(meta.parentId) ?? meta : meta;
        const pNode = ensureParent(parentMeta.id, parentMeta.name, parentMeta.colorToken);
        if (target === "current") {
          pNode.currentTotal += row.total;
          pNode.count += row.cnt;
        } else {
          pNode.compareTotal += row.total;
        }
        if (meta.parentId) {
          let sNode = pNode.subs.get(meta.id);
          if (!sNode) {
            sNode = { categoryId: meta.id, name: meta.name, currentTotal: 0, compareTotal: 0, count: 0 };
            pNode.subs.set(meta.id, sNode);
          }
          if (target === "current") {
            sNode.currentTotal += row.total;
            sNode.count += row.cnt;
          } else {
            sNode.compareTotal += row.total;
          }
        }
      }
    };

    accumulate(currRows, "current");
    accumulate(compRows, "compare");

    if (direction === "income" && !searchPattern && (posPaymentsCurr || posPaymentsComp)) {
      const currSale = posPaymentsCurr?.find((p) => p.purpose === "sale_payment");
      const currRepay = posPaymentsCurr?.find((p) => p.purpose === "credit_repayment");
      const compSale = posPaymentsComp?.find((p) => p.purpose === "sale_payment");
      const compRepay = posPaymentsComp?.find((p) => p.purpose === "credit_repayment");

      const totalPosCurr = (currSale?.total ?? 0) + (currRepay?.total ?? 0);
      const totalPosComp = (compSale?.total ?? 0) + (compRepay?.total ?? 0);
      if (totalPosCurr > 0 || totalPosComp > 0) {
        const posNode = ensureParent("__pos_sales__", "Ventas POS y Cartera", "emerald");
        posNode.currentTotal += totalPosCurr;
        posNode.compareTotal += totalPosComp;
        posNode.count += (currSale?.cnt ?? 0) + (currRepay?.cnt ?? 0);
        if ((currSale?.total ?? 0) > 0 || (compSale?.total ?? 0) > 0) {
          posNode.subs.set("__pos_sale__", {
            categoryId: "__pos_sale__",
            name: "Ventas en Mesas / Barra",
            currentTotal: currSale?.total ?? 0,
            compareTotal: compSale?.total ?? 0,
            count: currSale?.cnt ?? 0,
          });
        }
        if ((currRepay?.total ?? 0) > 0 || (compRepay?.total ?? 0) > 0) {
          posNode.subs.set("__pos_repay__", {
            categoryId: "__pos_repay__",
            name: "Abonos de Cartera (Fiados)",
            currentTotal: currRepay?.total ?? 0,
            compareTotal: compRepay?.total ?? 0,
            count: currRepay?.cnt ?? 0,
          });
        }
      }
    }

    const list = Array.from(parentMap.values());
    const grandTotal = list.reduce((acc, n) => acc + n.currentTotal, 0);

    return list
      .sort((a, b) => b.currentTotal - a.currentTotal || b.compareTotal - a.compareTotal)
      .map((p) => ({
        categoryId: p.categoryId,
        name: p.name,
        colorToken: p.colorToken,
        direction,
        currentTotal: roundMoney(p.currentTotal),
        compareTotal: roundMoney(p.compareTotal),
        deltaPct: comparison ? calcDeltaPct(p.currentTotal, p.compareTotal) : null,
        sharePct: grandTotal > 0 ? Math.round((p.currentTotal / grandTotal) * 1000) / 10 : 0,
        count: p.count,
        subcategories: Array.from(p.subs.values())
          .sort((a, b) => b.currentTotal - a.currentTotal || b.compareTotal - a.compareTotal)
          .map((s) => ({
            categoryId: s.categoryId,
            name: s.name,
            currentTotal: roundMoney(s.currentTotal),
            compareTotal: roundMoney(s.compareTotal),
            deltaPct: comparison ? calcDeltaPct(s.currentTotal, s.compareTotal) : null,
            sharePct: p.currentTotal > 0 ? Math.round((s.currentTotal / p.currentTotal) * 1000) / 10 : 0,
            count: s.count,
          })),
      }));
  };

  const expenseBreakdown = buildBreakdown("expense", currBreak.expenses, compBreak?.expenses ?? []);
  const incomeBreakdown = buildBreakdown(
    "income",
    currBreak.extras,
    compBreak?.extras ?? [],
    currBreak.payments,
    compBreak?.payments,
  );

  // Build aligned timeline series (current vs comparison index-aligned)
  const series: FinanceSeriesBucket[] = [];
  const monthNames = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];

  if (bucketGranularity === "hour") {
    for (let h = 0; h < 24; h += 1) {
      const key = `${String(h).padStart(2, "0")}:00`;
      const cIn = currSeries.inMap.get(key) ?? 0;
      const cOut = currSeries.outMap.get(key) ?? 0;
      const pIn = compSeries?.inMap.get(key) ?? 0;
      const pOut = compSeries?.outMap.get(key) ?? 0;
      if (cIn > 0 || cOut > 0 || pIn > 0 || pOut > 0) {
        series.push({
          bucket: key,
          label: `${String(h).padStart(2, "0")}h`,
          currentInflows: roundMoney(cIn),
          currentOutflows: roundMoney(cOut),
          compareInflows: roundMoney(pIn),
          compareOutflows: roundMoney(pOut),
        });
      }
    }
  } else if (bucketGranularity === "month") {
    // Build month keys across current range (if 'all', show last 12 months up to endDate)
    const [ey, em] = parseIsoDate(current.endDate);
    let [sy, sm] = parseIsoDate(current.startDate);
    if (params.effectivePeriod === "all") {
      const d = new Date(Date.UTC(ey, em - 12, 1));
      sy = d.getUTCFullYear();
      sm = d.getUTCMonth() + 1;
    }
    const currMonths: string[] = [];
    let cy = sy;
    let cm = sm;
    while (cy < ey || (cy === ey && cm <= em)) {
      currMonths.push(`${cy}-${String(cm).padStart(2, "0")}`);
      cm += 1;
      if (cm > 12) {
        cm = 1;
        cy += 1;
      }
      if (currMonths.length >= 24) break;
    }

    const compMonths: string[] = [];
    if (comparison) {
      let [py, pm] = parseIsoDate(comparison.startDate);
      for (let i = 0; i < currMonths.length; i += 1) {
        compMonths.push(`${py}-${String(pm).padStart(2, "0")}`);
        pm += 1;
        if (pm > 12) {
          pm = 1;
          py += 1;
        }
      }
    }

    for (let i = 0; i < currMonths.length; i += 1) {
      const mKey = currMonths[i]!;
      const pKey = compMonths[i];
      const [yy, mm] = mKey.split("-").map(Number);
      series.push({
        bucket: mKey,
        label: `${monthNames[(mm! - 1) % 12]} ${String(yy).slice(-2)}`,
        currentInflows: roundMoney(currSeries.inMap.get(mKey) ?? 0),
        currentOutflows: roundMoney(currSeries.outMap.get(mKey) ?? 0),
        compareInflows: roundMoney(pKey ? (compSeries?.inMap.get(pKey) ?? 0) : 0),
        compareOutflows: roundMoney(pKey ? (compSeries?.outMap.get(pKey) ?? 0) : 0),
      });
    }
  } else {
    // Daily buckets across current range
    const totalDays = Math.min(62, spanDays);
    for (let i = 0; i < totalDays; i += 1) {
      const dKey = addUtcDays(current.startDate, i);
      const pKey = comparison ? addUtcDays(comparison.startDate, i) : null;
      const [, mm, dd] = parseIsoDate(dKey);
      series.push({
        bucket: dKey,
        label: `${dd} ${monthNames[(mm - 1) % 12]}`,
        currentInflows: roundMoney(currSeries.inMap.get(dKey) ?? 0),
        currentOutflows: roundMoney(currSeries.outMap.get(dKey) ?? 0),
        compareInflows: roundMoney(pKey ? (compSeries?.inMap.get(pKey) ?? 0) : 0),
        compareOutflows: roundMoney(pKey ? (compSeries?.outMap.get(pKey) ?? 0) : 0),
      });
    }
  }

  const currNet = roundMoney(currSeries.totalIn - currSeries.totalOut);
  const compIn = compSeries?.totalIn ?? 0;
  const compOut = compSeries?.totalOut ?? 0;
  const compNet = roundMoney(compIn - compOut);

  return {
    range: {
      startDate: current.startDate,
      endDate: current.endDate,
      label: current.label,
    },
    comparisonRange: comparison
      ? {
          startDate: comparison.startDate,
          endDate: comparison.endDate,
          label: comparison.label,
        }
      : null,
    bucketGranularity,
    filteredTotals: {
      currentInflows: currSeries.totalIn,
      currentOutflows: currSeries.totalOut,
      currentNet: currNet,
      compareInflows: compIn,
      compareOutflows: compOut,
      compareNet: compNet,
      inflowsDeltaPct: comparison ? calcDeltaPct(currSeries.totalIn, compIn) : null,
      outflowsDeltaPct: comparison ? calcDeltaPct(currSeries.totalOut, compOut) : null,
      netDeltaPct: comparison ? calcDeltaPct(currNet, compNet) : null,
      filteredCount: currSeries.count,
    },
    expenseBreakdown,
    incomeBreakdown,
    series,
  };
}
