export type FinanceCategoryDirection = "income" | "expense";
export type FinanceCategoryColor = "amber" | "cyan" | "emerald" | "magenta" | "rose" | "slate";
export type FinancePeriod = "daily" | "weekly" | "monthly" | "yearly" | "all" | "date" | "custom";
export type FinanceCompareMode = "auto" | "custom" | "none";

export interface FinanceCategoryNode {
  id: string;
  direction: FinanceCategoryDirection;
  parentId: string | null;
  code: string | null;
  name: string;
  colorToken: FinanceCategoryColor;
  sortOrder: number;
  isSystem: boolean;
  isActive: boolean;
  usageCount: number;
  subcategories: FinanceCategoryNode[];
}

export interface FinanceCategoriesResponse {
  categories: FinanceCategoryNode[];
  expenseCategories: FinanceCategoryNode[];
  incomeCategories: FinanceCategoryNode[];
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

export const CATEGORY_COLOR_META: Array<{
  id: FinanceCategoryColor;
  label: string;
  badge: string;
  bar: string;
  dot: string;
}> = [
  {
    id: "amber",
    label: "Ámbar",
    badge: "bg-warning/15 text-warning border-warning/30",
    bar: "bg-warning",
    dot: "bg-warning",
  },
  {
    id: "cyan",
    label: "Cian",
    badge: "bg-primary/15 text-primary border-primary/30",
    bar: "bg-primary",
    dot: "bg-primary",
  },
  {
    id: "emerald",
    label: "Esmeralda",
    badge: "bg-success/15 text-success border-success/30",
    bar: "bg-success",
    dot: "bg-success",
  },
  {
    id: "magenta",
    label: "Fucsia",
    badge: "bg-accent/15 text-accent border-accent/30",
    bar: "bg-accent",
    dot: "bg-accent",
  },
  {
    id: "rose",
    label: "Rojo",
    badge: "bg-destructive/15 text-destructive border-destructive/30",
    bar: "bg-destructive",
    dot: "bg-destructive",
  },
  {
    id: "slate",
    label: "Neutro",
    badge: "bg-secondary text-muted-foreground border-white/15",
    bar: "bg-muted-foreground",
    dot: "bg-muted-foreground",
  },
];

export function getCategoryColorClasses(color?: string | null) {
  return (
    CATEGORY_COLOR_META.find((c) => c.id === color) ??
    CATEGORY_COLOR_META[CATEGORY_COLOR_META.length - 1]!
  );
}
