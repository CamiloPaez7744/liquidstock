import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowDownCircle,
  ArrowLeftRight,
  ArrowUpCircle,
  Banknote,
  BarChart3,
  BookOpen,
  Calendar,
  Check,
  CreditCard,
  Eye,
  Filter,
  Pencil,
  Plus,
  RefreshCw,
  Scale,
  Search,
  Tag,
  Trash2,
  Users,
  Vault,
  X,
} from "lucide-react";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { formatCOP } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import { TeamStaffAccountsPanel } from "../staff-accounts/TeamStaffAccountsPanel.js";
import { FinanceAnalyticsPanel } from "./FinanceAnalyticsPanel.js";
import { FinanceCategoriesManager } from "./FinanceCategoriesManager.js";
import {
  getCategoryColorClasses,
  type FinanceAnalyticsPayload,
  type FinanceCategoriesResponse,
  type FinanceCategoryNode,
  type FinanceCompareMode,
  type FinancePeriod,
} from "./finance.types.js";

type StoreType = ReturnType<typeof useLiquiStock>;
type ManualMode = "none" | "extra" | "expense" | "transfer";
type FinanceViewTab = "ledger" | "metrics" | "staff" | "categories";

interface AccountBalance {
  id: string;
  name: string;
  code: string;
  countsAsPhysicalCash: boolean;
  isInternalVault: boolean;
  currentBalance: number;
}

interface FinanceEntry {
  id: string;
  entryType: "sale_payment" | "credit_repayment" | "extra_income" | "expense" | "transfer";
  editable: boolean;
  amount: number;
  direction: "in" | "out" | "transfer";
  paymentMethodId: string;
  paymentMethodName: string;
  toPaymentMethodId?: string | null;
  toPaymentMethodName?: string | null;
  category: string | null;
  financeCategoryId?: string | null;
  parentCategoryId?: string | null;
  parentCategoryName?: string | null;
  categoryName?: string | null;
  categoryColor?: string | null;
  categoryPath?: string | null;
  referenceType?: string | null;
  description: string;
  userName: string;
  createdAt: string;
}

interface FinanceLedgerResponse {
  period: FinancePeriod;
  periodLabel: string;
  selectedDate: string | null;
  salesSummary: {
    grossSales: number;
    discounts: number;
    netSales: number;
    unitsSold: number;
  };
  periodBalance: {
    totalInflows: number;
    totalOutflows: number;
    netFlow: number;
  };
  accountBalances: AccountBalance[];
  totalTreasuryBalance: number;
  dualCreditSummary: {
    receivablesFromCustomers: number;
    debtorsCount: number;
    payablesToSuppliers: number;
    openSuppliersCount: number;
    payablesToAllies: number;
  };
  staffSummary?: {
    pendingBalance: number;
    pendingUsersCount: number;
    periodBusinessAbsorbedValue: number;
    periodBusinessAbsorbedCost: number;
    periodOwnerDrawValue: number;
    periodOwnerDrawCost: number;
    ownerDrawsByAdmin: Array<{
      userId: string;
      fullName: string;
      totalValue: number;
      totalCost: number;
    }>;
  };
  analytics?: FinanceAnalyticsPayload;
  entries: FinanceEntry[];
}

function getTodayDateString(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function getMonthStartDateString(): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-01`;
}

function getPrevMonthRange(): { start: string; end: string } {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const end = new Date(now.getFullYear(), now.getMonth(), 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    start: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`,
    end: `${end.getFullYear()}-${pad(end.getMonth() + 1)}-${pad(end.getDate())}`,
  };
}

export function FinanceLedgerView({
  store,
  branchId,
  canEdit = true,
  isAdmin = false,
  initialTab = "ledger",
  onTabChange,
  onStaffChanged,
}: {
  store: StoreType;
  branchId: string;
  canEdit?: boolean;
  isAdmin?: boolean;
  initialTab?: "ledger" | "staff";
  onTabChange?: (tab: "ledger" | "staff") => void;
  onStaffChanged?: () => Promise<void> | void;
}) {
  const { toast } = useFeedback();
  const [activeTab, setActiveTab] = useState<FinanceViewTab>(isAdmin ? initialTab : "ledger");

  // Period & Comparison state (used primarily in Métricas, with lightweight selector in Movimientos)
  const [period, setPeriod] = useState<FinancePeriod>("monthly");
  const [selectedDate, setSelectedDate] = useState<string>(getTodayDateString());
  const [customStartDate, setCustomStartDate] = useState<string>(getMonthStartDateString());
  const [customEndDate, setCustomEndDate] = useState<string>(getTodayDateString());
  const [compareMode, setCompareMode] = useState<FinanceCompareMode>("auto");
  const prevMonthDefault = useMemo(() => getPrevMonthRange(), []);
  const [compareStartDate, setCompareStartDate] = useState<string>(prevMonthDefault.start);
  const [compareEndDate, setCompareEndDate] = useState<string>(prevMonthDefault.end);

  // Filters
  const [filterAccountId, setFilterAccountId] = useState<string>("");
  const [filterDirection, setFilterDirection] = useState<"all" | "in" | "out" | "transfer">("all");
  const [filterCategoryId, setFilterCategoryId] = useState<string>("");
  const [filterSubcategoryId, setFilterSubcategoryId] = useState<string>("");
  const [searchText, setSearchText] = useState<string>("");

  const [data, setData] = useState<FinanceLedgerResponse | null>(null);
  const [categoriesData, setCategoriesData] = useState<FinanceCategoriesResponse | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (isAdmin && (initialTab === "ledger" || initialTab === "staff")) {
      setActiveTab(initialTab);
    }
  }, [initialTab, isAdmin]);

  const switchTab = (next: FinanceViewTab) => {
    haptics.tap();
    setActiveTab(next);
    if (next === "ledger" || next === "staff") {
      onTabChange?.(next);
    }
  };

  // Manual entry form (hierarchical category -> subcategory + optional entry date)
  const [manualMode, setManualMode] = useState<ManualMode>("none");
  const [formParentCatId, setFormParentCatId] = useState<string>("");
  const [formSubCatId, setFormSubCatId] = useState<string>("");
  const [formAccountId, setFormAccountId] = useState("");
  const [formToAccountId, setFormToAccountId] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formAmount, setFormAmount] = useState("");
  const [formEntryDate, setFormEntryDate] = useState<string>(getTodayDateString());

  // Inline quick subcategory creation inside manual form
  const [quickNewSubOpen, setQuickNewSubOpen] = useState(false);
  const [quickNewSubName, setQuickNewSubName] = useState("");

  // Inline edit state
  const [editingEntry, setEditingEntry] = useState<FinanceEntry | null>(null);
  const [editDesc, setEditDesc] = useState("");
  const [editAmount, setEditAmount] = useState("");
  const [editAccountId, setEditAccountId] = useState("");
  const [editToAccountId, setEditToAccountId] = useState("");
  const [editParentCatId, setEditParentCatId] = useState("");
  const [editSubCatId, setEditSubCatId] = useState("");

  const accounts = data?.accountBalances ?? store.treasuryAccounts ?? store.paymentMethods;
  const expenseTree = categoriesData?.expenseCategories ?? [];
  const incomeTree = categoriesData?.incomeCategories ?? [];

  const loadCategories = useCallback(async () => {
    try {
      const res = await apiFetch<FinanceCategoriesResponse>(
        `/api/v1/branches/${branchId}/finance/categories`,
      );
      setCategoriesData(res);
    } catch {
      // Offline
    }
  }, [branchId]);

  const loadLedger = useCallback(async () => {
    try {
      const params = new URLSearchParams();
      if (period === "date") {
        params.set("period", "date");
        params.set("date", selectedDate);
      } else if (period === "custom") {
        params.set("period", "custom");
        params.set("startDate", customStartDate);
        params.set("endDate", customEndDate);
      } else {
        params.set("period", period);
      }
      params.set("compare", compareMode);
      if (compareMode === "custom") {
        params.set("compareStartDate", compareStartDate);
        params.set("compareEndDate", compareEndDate);
      }
      if (filterAccountId) params.set("accountId", filterAccountId);
      if (filterDirection !== "all") params.set("direction", filterDirection);
      if (filterCategoryId) params.set("categoryId", filterCategoryId);
      if (filterSubcategoryId) params.set("subcategoryId", filterSubcategoryId);
      if (searchText.trim()) params.set("search", searchText.trim());

      const res = await apiFetch<FinanceLedgerResponse>(
        `/api/v1/branches/${branchId}/finance/ledger?${params.toString()}`,
      );
      setData(res);
    } catch {
      // Offline
    }
  }, [
    branchId,
    period,
    selectedDate,
    customStartDate,
    customEndDate,
    compareMode,
    compareStartDate,
    compareEndDate,
    filterAccountId,
    filterDirection,
    filterCategoryId,
    filterSubcategoryId,
    searchText,
  ]);

  useEffect(() => {
    void loadCategories();
  }, [loadCategories]);

  useEffect(() => {
    void loadLedger();
  }, [loadLedger, store.lastHydratedAt]);

  const notify = (kind: "ok" | "err", text: string) => {
    toast({
      kind: kind === "ok" ? "success" : "error",
      title: kind === "ok" ? "Libro financiero actualizado" : "Atención",
      description: text,
    });
  };

  const getTreeForMode = (mode: "expense" | "extra"): FinanceCategoryNode[] =>
    mode === "expense" ? expenseTree : incomeTree;

  const filterParentOptions = useMemo(() => {
    if (filterDirection === "out") return expenseTree;
    if (filterDirection === "in") return incomeTree;
    return [...expenseTree, ...incomeTree];
  }, [filterDirection, expenseTree, incomeTree]);

  const filterSubOptions = useMemo(() => {
    if (!filterCategoryId) return [];
    const parent = [...expenseTree, ...incomeTree].find((c) => c.id === filterCategoryId);
    return parent?.subcategories ?? [];
  }, [filterCategoryId, expenseTree, incomeTree]);

  const activeFiltersCount =
    (filterAccountId ? 1 : 0) +
    (filterDirection !== "all" ? 1 : 0) +
    (filterCategoryId ? 1 : 0) +
    (filterSubcategoryId ? 1 : 0) +
    (searchText.trim() ? 1 : 0);

  const clearAllFilters = () => {
    haptics.tap();
    setFilterAccountId("");
    setFilterDirection("all");
    setFilterCategoryId("");
    setFilterSubcategoryId("");
    setSearchText("");
  };

  const openManualForm = (mode: ManualMode) => {
    haptics.tap();
    setQuickNewSubOpen(false);
    setQuickNewSubName("");
    if (manualMode === mode) {
      setManualMode("none");
      return;
    }
    setManualMode(mode);
    setFormDesc("");
    setFormAmount("");
    setFormEntryDate(getTodayDateString());
    const firstAcc = accounts[0]?.id ?? "";
    const vaultAcc = accounts.find((a) => a.isInternalVault)?.id ?? accounts[1]?.id ?? firstAcc;
    setFormAccountId(firstAcc);
    setFormToAccountId(vaultAcc);
    if (mode === "expense" || mode === "extra") {
      const tree = getTreeForMode(mode);
      const firstParent = tree[0];
      setFormParentCatId(firstParent?.id ?? "");
      setFormSubCatId(firstParent?.subcategories[0]?.id ?? "");
    }
  };

  const handleQuickCreateSubcategory = async () => {
    if (!quickNewSubName.trim() || !formParentCatId || manualMode === "none" || manualMode === "transfer") {
      return;
    }
    setBusy(true);
    try {
      const created = await apiFetch<{ id: string; name: string }>(
        `/api/v1/branches/${branchId}/finance/categories`,
        {
          method: "POST",
          body: JSON.stringify({
            direction: manualMode === "expense" ? "expense" : "income",
            parentId: formParentCatId,
            name: quickNewSubName.trim(),
          }),
        },
      );
      haptics.success();
      await loadCategories();
      setFormSubCatId(created.id);
      setQuickNewSubName("");
      setQuickNewSubOpen(false);
      notify("ok", `Subcategoría "${created.name}" creada y seleccionada`);
    } catch (err) {
      haptics.blocked();
      notify("err", err instanceof Error ? err.message : "No se pudo crear la subcategoría");
    } finally {
      setBusy(false);
    }
  };

  const handleSaveManual = async () => {
    const amt = Number(formAmount);
    if (!amt || amt <= 0) {
      notify("err", "Ingresa un monto mayor a $0.");
      return;
    }
    setBusy(true);
    try {
      if (manualMode === "expense") {
        if (!formDesc.trim() || !formAccountId) {
          notify("err", "Completa el concepto y la cuenta de salida.");
          return;
        }
        const financeCategoryId = formSubCatId || formParentCatId || null;
        await apiFetch(`/api/v1/branches/${branchId}/cash-expenses`, {
          method: "POST",
          body: JSON.stringify({
            paymentMethodId: formAccountId,
            financeCategoryId,
            description: formDesc.trim(),
            amount: amt,
            entryDate: formEntryDate || null,
          }),
        });
        notify("ok", `Egreso registrado: -${formatCOP(amt)}`);
      } else if (manualMode === "extra") {
        if (!formDesc.trim() || !formAccountId) {
          notify("err", "Completa el concepto y la cuenta de ingreso.");
          return;
        }
        const financeCategoryId = formSubCatId || formParentCatId || null;
        await apiFetch(`/api/v1/branches/${branchId}/cash-extras`, {
          method: "POST",
          body: JSON.stringify({
            paymentMethodId: formAccountId,
            financeCategoryId,
            description: formDesc.trim(),
            amount: amt,
            entryDate: formEntryDate || null,
          }),
        });
        notify("ok", `Ingreso registrado: +${formatCOP(amt)}`);
      } else if (manualMode === "transfer") {
        if (!formAccountId || !formToAccountId || formAccountId === formToAccountId) {
          notify("err", "Elige dos cuentas diferentes (origen y destino).");
          return;
        }
        await apiFetch(`/api/v1/branches/${branchId}/cash-transfers`, {
          method: "POST",
          body: JSON.stringify({
            fromPaymentMethodId: formAccountId,
            toPaymentMethodId: formToAccountId,
            amount: amt,
            notes: formDesc.trim() || undefined,
          }),
        });
        notify("ok", `Traslado registrado: ${formatCOP(amt)}`);
      }
      haptics.success();
      setManualMode("none");
      await Promise.all([loadLedger(), loadCategories()]);
    } catch (err) {
      haptics.blocked();
      notify("err", err instanceof Error ? err.message : "No se pudo guardar el movimiento");
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (entry: FinanceEntry) => {
    setEditingEntry(entry);
    setEditDesc(entry.description);
    setEditAmount(String(entry.amount));
    setEditAccountId(entry.paymentMethodId);
    setEditToAccountId(entry.toPaymentMethodId ?? "");
    if (entry.entryType === "expense" || entry.entryType === "extra_income") {
      const parentId = entry.parentCategoryId ?? entry.financeCategoryId ?? "";
      const subId =
        entry.financeCategoryId && entry.financeCategoryId !== parentId
          ? entry.financeCategoryId
          : "";
      setEditParentCatId(parentId);
      setEditSubCatId(subId);
    }
  };

  const handleSaveEdit = async () => {
    if (!editingEntry) return;
    const amt = Number(editAmount);
    if (!amt || amt <= 0) {
      notify("err", "Ingresa un monto positivo.");
      return;
    }
    setBusy(true);
    try {
      if (editingEntry.entryType === "expense") {
        await apiFetch(`/api/v1/branches/${branchId}/cash-expenses/${editingEntry.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            paymentMethodId: editAccountId,
            financeCategoryId: editSubCatId || editParentCatId || undefined,
            description: editDesc.trim(),
            amount: amt,
          }),
        });
      } else if (editingEntry.entryType === "extra_income") {
        await apiFetch(`/api/v1/branches/${branchId}/cash-extras/${editingEntry.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            paymentMethodId: editAccountId,
            financeCategoryId: editSubCatId || editParentCatId || undefined,
            description: editDesc.trim(),
            amount: amt,
          }),
        });
      } else if (editingEntry.entryType === "transfer") {
        await apiFetch(`/api/v1/branches/${branchId}/cash-transfers/${editingEntry.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            fromPaymentMethodId: editAccountId,
            toPaymentMethodId: editToAccountId,
            amount: amt,
            notes: editDesc.trim(),
          }),
        });
      }
      haptics.success();
      setEditingEntry(null);
      await Promise.all([loadLedger(), loadCategories()]);
      notify("ok", "Movimiento corregido y saldos recalculados");
    } catch (err) {
      haptics.blocked();
      notify("err", err instanceof Error ? err.message : "No se pudo editar el movimiento");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteEntry = async (entry: FinanceEntry) => {
    setBusy(true);
    try {
      const path =
        entry.entryType === "expense"
          ? `cash-expenses/${entry.id}`
          : entry.entryType === "extra_income"
            ? `cash-extras/${entry.id}`
            : `cash-transfers/${entry.id}`;
      await apiFetch(`/api/v1/branches/${branchId}/${path}`, { method: "DELETE" });
      haptics.tap();
      if (editingEntry?.id === entry.id) setEditingEntry(null);
      await Promise.all([loadLedger(), loadCategories()]);
      notify("ok", "Movimiento eliminado");
    } catch (err) {
      haptics.blocked();
      notify("err", err instanceof Error ? err.message : "No se pudo eliminar");
    } finally {
      setBusy(false);
    }
  };

  const manualFormTree = manualMode === "expense" ? expenseTree : incomeTree;
  const manualFormSubs =
    manualFormTree.find((p) => p.id === formParentCatId)?.subcategories ?? [];

  // Shared editable movements history section (used in both Movimientos and Métricas)
  const renderMovementsHistory = (compactHeader: boolean) => (
    <section className="solid-card space-y-3 rounded-2xl p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-base font-bold">
            Histórico de Movimientos ({data?.entries.length ?? 0})
          </h3>
          <p className="text-xs text-muted-foreground">
            {compactHeader
              ? "Toca el lápiz para corregir o reclasificar cualquier registro manual."
              : `Movimientos filtrados · ${data?.periodLabel ?? ""}`}
          </p>
        </div>

        {compactHeader ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: "daily", label: "Hoy" },
                { id: "weekly", label: "7 días" },
                { id: "monthly", label: "Este mes" },
              ] as const
            ).map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => {
                  haptics.tap();
                  setPeriod(p.id);
                }}
                className={`press-response rounded-lg px-2.5 py-1 text-[11px] font-bold ${
                  period === p.id
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary text-muted-foreground hover:text-foreground"
                }`}
              >
                {p.label}
              </button>
            ))}
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
              <input
                type="text"
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
                placeholder="Buscar..."
                className="w-36 rounded-lg border border-white/15 bg-card py-1 pl-7 pr-2 text-xs sm:w-44"
              />
            </div>
            <button
              type="button"
              onClick={() => switchTab("metrics")}
              className="press-response flex items-center gap-1 rounded-lg bg-accent/15 px-2.5 py-1 text-[11px] font-bold text-accent ring-1 ring-accent/30"
            >
              <BarChart3 className="h-3 w-3" />
              Métricas y filtros
            </button>
          </div>
        ) : (
          activeFiltersCount > 0 && (
            <button
              type="button"
              onClick={clearAllFilters}
              className="text-xs font-bold text-primary hover:underline"
            >
              Limpiar {activeFiltersCount} filtro(s)
            </button>
          )
        )}
      </div>

      {/* Indicator pill if an account/category filter is active while in Movimientos */}
      {compactHeader && activeFiltersCount > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-primary/25 bg-primary/10 px-3 py-1.5 text-xs">
          <span className="font-semibold text-primary">
            Filtro activo ({activeFiltersCount}) — mostrando solo movimientos coincidentes
          </span>
          <button
            type="button"
            onClick={clearAllFilters}
            className="font-bold text-primary hover:underline"
          >
            Ver todos
          </button>
        </div>
      )}

      {!data || data.entries.length === 0 ? (
        <p className="rounded-xl bg-background/50 p-6 text-center text-xs text-muted-foreground">
          Sin movimientos registrados en este periodo.
        </p>
      ) : (
        <div className="divide-y divide-white/10 rounded-xl bg-background/50 px-3 text-xs tabular-nums">
          {data.entries.map((entry) => {
            const isEditing = editingEntry?.id === entry.id;
            const editTree = entry.entryType === "expense" ? expenseTree : incomeTree;
            const editSubs =
              editTree.find((p) => p.id === editParentCatId)?.subcategories ?? [];
            const catColors = getCategoryColorClasses(entry.categoryColor);

            return (
              <div key={`${entry.entryType}-${entry.id}`} className="py-3">
                {isEditing ? (
                  <div className="space-y-2">
                    {entry.entryType !== "transfer" && (
                      <div className="grid gap-2 sm:grid-cols-2">
                        <select
                          value={editParentCatId}
                          onChange={(e) => {
                            const nextP = e.target.value;
                            setEditParentCatId(nextP);
                            const nextSubs =
                              editTree.find((p) => p.id === nextP)?.subcategories ?? [];
                            setEditSubCatId(nextSubs[0]?.id ?? "");
                          }}
                          className="rounded-lg border border-white/15 bg-card px-2.5 py-2 text-xs font-bold"
                        >
                          {editTree.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                        <select
                          value={editSubCatId}
                          onChange={(e) => setEditSubCatId(e.target.value)}
                          className="rounded-lg border border-white/15 bg-card px-2.5 py-2 text-xs"
                        >
                          <option value="">General (sin subcategoría)</option>
                          {editSubs.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                    <div className="grid gap-2 sm:grid-cols-12">
                      <input
                        type="text"
                        value={editDesc}
                        onChange={(e) => setEditDesc(e.target.value)}
                        className="rounded-lg border border-primary/50 bg-card px-2.5 py-2 text-xs sm:col-span-5"
                      />
                      <select
                        value={editAccountId}
                        onChange={(e) => setEditAccountId(e.target.value)}
                        className="rounded-lg border border-white/15 bg-card px-2 py-2 text-xs sm:col-span-2"
                      >
                        {accounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </select>
                      {entry.entryType === "transfer" && (
                        <select
                          value={editToAccountId}
                          onChange={(e) => setEditToAccountId(e.target.value)}
                          className="rounded-lg border border-white/15 bg-card px-2 py-2 text-xs sm:col-span-2"
                        >
                          {accounts.map((a) => (
                            <option key={a.id} value={a.id}>
                              → {a.name}
                            </option>
                          ))}
                        </select>
                      )}
                      <input
                        type="number"
                        min={1}
                        value={editAmount}
                        onChange={(e) => setEditAmount(e.target.value)}
                        className="rounded-lg border border-white/15 bg-card px-2.5 py-2 font-bold tabular-nums sm:col-span-2"
                      />
                      <div className="flex items-center justify-end gap-1.5 sm:col-span-3">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSaveEdit()}
                          className="press-response flex h-9 flex-1 items-center justify-center rounded-lg bg-success text-primary-foreground"
                        >
                          <Check className="h-4 w-4" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingEntry(null)}
                          className="press-response flex h-9 w-9 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
                        >
                          <X className="h-4 w-4" />
                        </button>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                            entry.direction === "in"
                              ? "bg-success/15 text-success"
                              : entry.direction === "out"
                                ? "bg-destructive/15 text-destructive"
                                : "bg-warning/15 text-warning"
                          }`}
                        >
                          {entry.entryType === "sale_payment"
                            ? "Venta POS"
                            : entry.entryType === "credit_repayment"
                              ? "Abono Cartera"
                              : entry.entryType === "extra_income"
                                ? entry.referenceType === "staff_payment"
                                  ? "Pago Personal"
                                  : "Ingreso"
                                : entry.entryType === "transfer"
                                  ? "Traslado"
                                  : entry.referenceType === "inventory_purchase"
                                    ? "Compra Stock"
                                    : entry.referenceType === "supplier_payment"
                                      ? "Pago Proveedor"
                                      : entry.referenceType === "ally_settlement"
                                        ? "Pago Aliado"
                                        : entry.referenceType === "staff_payroll"
                                          ? "Pago Nómina"
                                          : entry.referenceType === "staff_advance"
                                            ? "Adelanto Personal"
                                            : "Egreso"}
                        </span>
                        {entry.categoryPath && entry.entryType !== "transfer" && (
                          <span
                            className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${catColors.badge}`}
                          >
                            {entry.categoryPath}
                          </span>
                        )}
                        <span className="truncate font-semibold text-foreground">
                          {entry.description}
                        </span>
                      </div>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">
                        <strong className="text-foreground/85">
                          {entry.paymentMethodName}
                        </strong>
                        {entry.toPaymentMethodName ? ` → ${entry.toPaymentMethodName}` : ""} ·{" "}
                        {entry.userName} ·{" "}
                        {new Date(entry.createdAt).toLocaleString("es-CO", {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </p>
                    </div>

                    <div className="flex items-center gap-2">
                      <span
                        className={`text-sm font-bold ${
                          entry.direction === "in"
                            ? "text-success"
                            : entry.direction === "out"
                              ? "text-destructive"
                              : "text-warning"
                        }`}
                      >
                        {entry.direction === "in"
                          ? `+${formatCOP(entry.amount)}`
                          : entry.direction === "out"
                            ? `-${formatCOP(entry.amount)}`
                            : formatCOP(entry.amount)}
                      </span>

                      {canEdit && entry.editable && (
                        <>
                          <button
                            type="button"
                            title="Editar / reclasificar movimiento"
                            onClick={() => startEdit(entry)}
                            className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-muted-foreground hover:text-primary"
                          >
                            <Pencil className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            title="Eliminar movimiento"
                            onClick={() => void handleDeleteEntry(entry)}
                            className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-muted-foreground hover:text-destructive"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );

  return (
    <div className="space-y-5 pb-10">
      {/* Cabecera limpia con 4 vistas bien separadas */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="font-display text-xl font-bold tracking-tight sm:text-2xl">
            Ingresos, Egresos y Bodega
          </h1>
          <p className="text-xs text-muted-foreground">
            {activeTab === "ledger"
              ? "Vista operativa: saldos reales, registro rápido e histórico"
              : activeTab === "metrics"
                ? "Análisis por categorías, subcategorías y comparativo de fechas"
                : activeTab === "staff"
                  ? "Consumo del personal, adelantos y cruces de nómina"
                  : "Configura tus categorías y subcategorías de ingresos y egresos"}
          </p>
        </div>

        <div className="no-scrollbar flex max-w-full items-center gap-1.5 overflow-x-auto">
          <div className="flex rounded-2xl border border-white/10 bg-secondary/60 p-1">
            <button
              type="button"
              onClick={() => switchTab("ledger")}
              className={`press-response flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl px-3 text-xs font-bold ${
                activeTab === "ledger"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <BookOpen className="h-3.5 w-3.5" />
              Movimientos
            </button>
            <button
              type="button"
              onClick={() => switchTab("metrics")}
              className={`press-response flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl px-3 text-xs font-bold ${
                activeTab === "metrics"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <BarChart3 className="h-3.5 w-3.5" />
              Métricas
            </button>
            {isAdmin && (
              <button
                type="button"
                onClick={() => switchTab("staff")}
                className={`press-response flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl px-3 text-xs font-bold ${
                  activeTab === "staff"
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <Users className="h-3.5 w-3.5" />
                Personal
                {(data?.staffSummary?.pendingBalance ?? 0) !== 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${
                      activeTab === "staff"
                        ? "bg-black/20 text-primary-foreground"
                        : "bg-warning/20 text-warning"
                    }`}
                  >
                    {formatCOP(data?.staffSummary?.pendingBalance ?? 0)}
                  </span>
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => switchTab("categories")}
              className={`press-response flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl px-3 text-xs font-bold ${
                activeTab === "categories"
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              <Tag className="h-3.5 w-3.5" />
              Categorías
            </button>
          </div>
          <button
            type="button"
            onClick={() => void loadLedger()}
            title="Actualizar"
            className="press-response flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-secondary text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
        </div>
      </div>

      {!canEdit && activeTab !== "staff" && (
        <div className="flex items-center gap-2 rounded-2xl border border-warning/35 bg-warning/10 px-4 py-2.5 text-xs font-semibold text-warning">
          <Eye className="h-4 w-4 shrink-0" />
          <span>Modo solo vista: puedes consultar saldos y métricas sin crear ni editar.</span>
        </div>
      )}

      {/* ================================================================= */}
      {/* TAB 1 (POR DEFECTO): MOVIMIENTOS — LIMPIO Y ENFOCADO EN OPERAR    */}
      {/* Saldo Disponible + Registrar Movimiento Manual + Histórico        */}
      {/* ================================================================= */}
      {activeTab === "ledger" && (
        <>
          {/* 1. Saldos Disponibles por Cuenta + Total Tesorería */}
          {data && (
            <section className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="font-display text-sm font-bold uppercase tracking-wider text-muted-foreground">
                    Saldo Disponible por Cuenta
                  </h2>
                  <span className="rounded-full bg-primary/15 px-2.5 py-0.5 text-xs font-bold tabular-nums text-primary ring-1 ring-primary/30">
                    Total Tesorería: {formatCOP(data.totalTreasuryBalance)}
                  </span>
                </div>
                {filterAccountId && (
                  <button
                    type="button"
                    onClick={() => setFilterAccountId("")}
                    className="text-xs font-bold text-primary hover:underline"
                  >
                    Ver todas las cuentas
                  </button>
                )}
              </div>

              <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
                {data.accountBalances.map((acc) => {
                  const active = filterAccountId === acc.id;
                  return (
                    <button
                      key={acc.id}
                      type="button"
                      onClick={() => {
                        haptics.tap();
                        setFilterAccountId(active ? "" : acc.id);
                      }}
                      className={`press-response solid-card flex items-center justify-between gap-3 rounded-2xl p-3.5 text-left transition ${
                        active
                          ? "border-primary bg-primary/15 ring-1 ring-primary/40"
                          : acc.isInternalVault
                            ? "border-warning/35 bg-warning/5"
                            : ""
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <div
                          className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                            acc.isInternalVault
                              ? "bg-warning/20 text-warning"
                              : acc.countsAsPhysicalCash
                                ? "bg-success/15 text-success"
                                : "bg-primary/15 text-primary"
                          }`}
                        >
                          {acc.isInternalVault ? (
                            <Vault className="h-4 w-4" />
                          ) : acc.countsAsPhysicalCash ? (
                            <Banknote className="h-4 w-4" />
                          ) : (
                            <CreditCard className="h-4 w-4" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <p className="truncate text-sm font-bold text-foreground">{acc.name}</p>
                          <p className="text-[10px] text-muted-foreground">
                            {acc.isInternalVault
                              ? "Caja fuerte / Ahorro"
                              : acc.countsAsPhysicalCash
                                ? "Efectivo en caja"
                                : "Cuenta / Banco"}
                          </p>
                        </div>
                      </div>
                      <p
                        className={`shrink-0 font-display text-base font-bold tabular-nums ${
                          acc.currentBalance >= 0 ? "text-foreground" : "text-destructive"
                        }`}
                      >
                        {formatCOP(acc.currentBalance)}
                      </p>
                    </button>
                  );
                })}
              </div>
            </section>
          )}

          {/* 2. Registrar Movimiento Manual */}
          {canEdit && (
            <section className="solid-card space-y-3 rounded-2xl p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-base font-bold">Registrar Movimiento Manual</h3>
                  <p className="text-xs text-muted-foreground">
                    Registra un ingreso, gasto o traslado entre cuentas en segundos.
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => openManualForm("extra")}
                    className={`press-response flex min-h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold ${
                      manualMode === "extra"
                        ? "bg-success text-primary-foreground"
                        : "bg-success/15 text-success ring-1 ring-success/35"
                    }`}
                  >
                    <Plus className="h-4 w-4" />
                    Ingreso
                  </button>
                  <button
                    type="button"
                    onClick={() => openManualForm("expense")}
                    className={`press-response flex min-h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold ${
                      manualMode === "expense"
                        ? "bg-destructive text-white"
                        : "bg-destructive/15 text-destructive ring-1 ring-destructive/35"
                    }`}
                  >
                    <Plus className="h-4 w-4" />
                    Egreso
                  </button>
                  <button
                    type="button"
                    onClick={() => openManualForm("transfer")}
                    className={`press-response flex min-h-10 items-center gap-1.5 rounded-xl px-3.5 text-xs font-bold ${
                      manualMode === "transfer"
                        ? "bg-warning text-primary-foreground"
                        : "bg-warning/15 text-warning ring-1 ring-warning/35"
                    }`}
                  >
                    <ArrowLeftRight className="h-4 w-4" />
                    Traslado (Bodega / Cuentas)
                  </button>
                </div>
              </div>

              {manualMode !== "none" && (
                <div className="space-y-3 rounded-xl border border-white/15 bg-background/70 p-3.5">
                  {manualMode !== "transfer" && (
                    <div className="grid gap-2 sm:grid-cols-12">
                      <label className="space-y-1 sm:col-span-4">
                        <span className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
                          <span>Categoría de {manualMode === "expense" ? "Egreso" : "Ingreso"}</span>
                          <button
                            type="button"
                            onClick={() => switchTab("categories")}
                            className="text-[10px] font-bold text-primary hover:underline"
                          >
                            Administrar
                          </button>
                        </span>
                        <select
                          value={formParentCatId}
                          onChange={(e) => {
                            const nextParent = e.target.value;
                            setFormParentCatId(nextParent);
                            const subs =
                              manualFormTree.find((p) => p.id === nextParent)?.subcategories ?? [];
                            setFormSubCatId(subs[0]?.id ?? "");
                          }}
                          className="w-full rounded-xl border border-white/15 bg-card px-3 py-2 text-xs font-bold"
                        >
                          {manualFormTree.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>

                      <div className="space-y-1 sm:col-span-5">
                        <span className="flex items-center justify-between text-[11px] font-semibold text-muted-foreground">
                          <span>Subcategoría</span>
                          {formParentCatId && (
                            <button
                              type="button"
                              onClick={() => setQuickNewSubOpen((v) => !v)}
                              className="text-[10px] font-bold text-primary hover:underline"
                            >
                              {quickNewSubOpen ? "Cancelar" : "+ Nueva subcategoría"}
                            </button>
                          )}
                        </span>
                        {quickNewSubOpen ? (
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              autoFocus
                              value={quickNewSubName}
                              onChange={(e) => setQuickNewSubName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") void handleQuickCreateSubcategory();
                              }}
                              placeholder="Ej. Aseo, Gas, Fumigación..."
                              className="min-w-0 flex-1 rounded-xl border border-primary/45 bg-card px-3 py-2 text-xs"
                            />
                            <button
                              type="button"
                              disabled={busy || !quickNewSubName.trim()}
                              onClick={() => void handleQuickCreateSubcategory()}
                              className="press-response rounded-xl bg-primary px-3 py-2 text-xs font-bold text-primary-foreground disabled:opacity-50"
                            >
                              Crear
                            </button>
                          </div>
                        ) : (
                          <select
                            value={formSubCatId}
                            onChange={(e) => setFormSubCatId(e.target.value)}
                            className="w-full rounded-xl border border-white/15 bg-card px-3 py-2 text-xs font-semibold"
                          >
                            <option value="">General (sin subcategoría)</option>
                            {manualFormSubs.map((s) => (
                              <option key={s.id} value={s.id}>
                                {s.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>

                      <label className="space-y-1 sm:col-span-3">
                        <span className="block text-[11px] font-semibold text-muted-foreground">
                          Fecha
                        </span>
                        <input
                          type="date"
                          value={formEntryDate}
                          onChange={(e) => setFormEntryDate(e.target.value)}
                          className="w-full rounded-xl border border-white/15 bg-card px-3 py-2 text-xs font-semibold"
                        />
                      </label>
                    </div>
                  )}

                  <div className="grid gap-2.5 sm:grid-cols-12">
                    <input
                      type="text"
                      placeholder={
                        manualMode === "transfer"
                          ? "Nota (ej. Retiro de caja a Bodega, consignación a Nequi)"
                          : "Concepto (ej. Arriendo diciembre, jabón y cloro) *"
                      }
                      value={formDesc}
                      onChange={(e) => setFormDesc(e.target.value)}
                      className={`rounded-xl border border-white/15 bg-card px-3 py-2.5 text-sm ${
                        manualMode === "transfer" ? "sm:col-span-4" : "sm:col-span-5"
                      }`}
                    />
                    <select
                      value={formAccountId}
                      onChange={(e) => setFormAccountId(e.target.value)}
                      className={`rounded-xl border border-white/15 bg-card px-3 py-2.5 text-sm ${
                        manualMode === "transfer" ? "sm:col-span-2" : "sm:col-span-3"
                      }`}
                    >
                      {accounts.map((acc) => (
                        <option key={acc.id} value={acc.id}>
                          {manualMode === "extra" ? "Entra a: " : "Sale de: "}
                          {acc.name}
                        </option>
                      ))}
                    </select>
                    {manualMode === "transfer" && (
                      <select
                        value={formToAccountId}
                        onChange={(e) => setFormToAccountId(e.target.value)}
                        className="rounded-xl border border-white/15 bg-card px-3 py-2.5 text-sm sm:col-span-2"
                      >
                        {accounts.map((acc) => (
                          <option key={acc.id} value={acc.id}>
                            Hacia: {acc.name}
                          </option>
                        ))}
                      </select>
                    )}
                    <input
                      type="number"
                      min={1}
                      placeholder="Monto COP"
                      value={formAmount}
                      onChange={(e) => setFormAmount(e.target.value)}
                      className="rounded-xl border border-white/15 bg-card px-3 py-2.5 text-sm font-bold tabular-nums sm:col-span-2"
                    />
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSaveManual()}
                      className="press-response min-h-11 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground disabled:opacity-50 sm:col-span-2"
                    >
                      Guardar
                    </button>
                  </div>
                </div>
              )}
            </section>
          )}

          {/* 3. Histórico de Movimientos (limpio y directo) */}
          {renderMovementsHistory(true)}
        </>
      )}

      {/* ================================================================= */}
      {/* TAB 2: MÉTRICAS — PARA SENTARSE A HACER CUENTAS Y COMPARAR        */}
      {/* ================================================================= */}
      {activeTab === "metrics" && (
        <>
          {/* Barra completa de Periodo, Rango A/B, Comparación y Filtros Jerárquicos */}
          <section className="solid-card space-y-3 rounded-2xl p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "daily", label: "Hoy" },
                    { id: "weekly", label: "7 días" },
                    { id: "monthly", label: "Este mes" },
                    { id: "yearly", label: "Este año" },
                    { id: "all", label: "Todo" },
                    { id: "custom", label: "Rango" },
                  ] as const
                ).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      haptics.tap();
                      setPeriod(p.id);
                    }}
                    className={`press-response rounded-xl px-3 py-1.5 text-xs font-bold ${
                      period === p.id
                        ? "bg-primary text-primary-foreground"
                        : "bg-secondary text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {p.label}
                  </button>
                ))}

                <div className="flex items-center gap-1 rounded-xl border border-white/15 bg-card px-2 py-1">
                  <Calendar className="h-3.5 w-3.5 text-muted-foreground" />
                  <input
                    type="date"
                    title="Filtrar un día exacto"
                    value={selectedDate}
                    onChange={(e) => {
                      setSelectedDate(e.target.value);
                      if (e.target.value) setPeriod("date");
                    }}
                    className="border-0 bg-transparent text-xs font-semibold text-foreground focus:outline-none"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-semibold text-muted-foreground">Comparar:</span>
                {(
                  [
                    { id: "auto", label: "Periodo anterior" },
                    { id: "custom", label: "Fechas B" },
                    { id: "none", label: "Off" },
                  ] as const
                ).map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      haptics.tap();
                      setCompareMode(c.id);
                    }}
                    className={`press-response rounded-lg px-2.5 py-1 text-[11px] font-bold ${
                      compareMode === c.id
                        ? "bg-accent/20 text-accent ring-1 ring-accent/40"
                        : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
            </div>

            {(period === "custom" || compareMode === "custom") && (
              <div className="flex flex-wrap items-center gap-3 border-t border-white/10 pt-2.5 text-xs">
                {period === "custom" && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-primary">Rango A:</span>
                    <input
                      type="date"
                      value={customStartDate}
                      onChange={(e) => setCustomStartDate(e.target.value)}
                      className="rounded-lg border border-white/15 bg-card px-2 py-1 text-xs font-semibold"
                    />
                    <span className="text-muted-foreground">a</span>
                    <input
                      type="date"
                      value={customEndDate}
                      onChange={(e) => setCustomEndDate(e.target.value)}
                      className="rounded-lg border border-white/15 bg-card px-2 py-1 text-xs font-semibold"
                    />
                  </div>
                )}
                {compareMode === "custom" && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-accent">Comparar con B:</span>
                    <input
                      type="date"
                      value={compareStartDate}
                      onChange={(e) => setCompareStartDate(e.target.value)}
                      className="rounded-lg border border-accent/30 bg-card px-2 py-1 text-xs font-semibold"
                    />
                    <span className="text-muted-foreground">a</span>
                    <input
                      type="date"
                      value={compareEndDate}
                      onChange={(e) => setCompareEndDate(e.target.value)}
                      className="rounded-lg border border-accent/30 bg-card px-2 py-1 text-xs font-semibold"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Filtros avanzados */}
            <div className="grid gap-2 border-t border-white/10 pt-2.5 sm:grid-cols-12">
              <select
                value={filterDirection}
                onChange={(e) => {
                  const next = e.target.value as "all" | "in" | "out" | "transfer";
                  setFilterDirection(next);
                  setFilterCategoryId("");
                  setFilterSubcategoryId("");
                }}
                className="rounded-xl border border-white/15 bg-card px-2.5 py-2 text-xs font-semibold sm:col-span-2"
              >
                <option value="all">Todos los tipos</option>
                <option value="out">Solo Egresos</option>
                <option value="in">Solo Ingresos</option>
                <option value="transfer">Solo Traslados</option>
              </select>

              <select
                value={filterCategoryId}
                onChange={(e) => {
                  setFilterCategoryId(e.target.value);
                  setFilterSubcategoryId("");
                }}
                className="rounded-xl border border-white/15 bg-card px-2.5 py-2 text-xs font-semibold sm:col-span-3"
              >
                <option value="">Todas las categorías</option>
                {filterDirection !== "out" && filterDirection !== "transfer" && (
                  <option value="__pos_sales__">Ventas POS y Cartera</option>
                )}
                {filterParentOptions.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.direction === "expense" ? "Egreso · " : "Ingreso · "}
                    {c.name}
                  </option>
                ))}
              </select>

              <select
                value={filterSubcategoryId}
                disabled={!filterCategoryId || filterSubOptions.length === 0}
                onChange={(e) => setFilterSubcategoryId(e.target.value)}
                className="rounded-xl border border-white/15 bg-card px-2.5 py-2 text-xs font-semibold disabled:opacity-45 sm:col-span-2"
              >
                <option value="">Todas subcat.</option>
                {filterSubOptions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>

              <select
                value={filterAccountId}
                onChange={(e) => setFilterAccountId(e.target.value)}
                className="rounded-xl border border-white/15 bg-card px-2.5 py-2 text-xs font-semibold sm:col-span-2"
              >
                <option value="">Todas cuentas</option>
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name}
                  </option>
                ))}
              </select>

              <div className="relative sm:col-span-2">
                <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
                <input
                  type="text"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder="Buscar..."
                  className="w-full rounded-xl border border-white/15 bg-card py-2 pl-8 pr-2 text-xs"
                />
              </div>

              <button
                type="button"
                disabled={activeFiltersCount === 0}
                onClick={clearAllFilters}
                className="press-response flex items-center justify-center gap-1 rounded-xl bg-secondary px-2 py-2 text-xs font-bold text-muted-foreground hover:text-foreground disabled:opacity-40 sm:col-span-1"
                title="Limpiar filtros"
              >
                <Filter className="h-3.5 w-3.5" />
                {activeFiltersCount}
              </button>
            </div>
          </section>

          {/* 4 Cards ejecutivos */}
          {data && (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <div className="solid-card rounded-2xl p-4">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                  Ventas Netas ({data.periodLabel})
                </p>
                <p className="mt-1.5 font-display text-2xl font-bold tabular-nums text-foreground">
                  {formatCOP(data.salesSummary.netSales)}
                </p>
                <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                  {data.salesSummary.unitsSold} und · Bruto {formatCOP(data.salesSummary.grossSales)}
                </p>
              </div>

              <div className="solid-card rounded-2xl border-success/30 p-4">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-success">
                  <ArrowUpCircle className="h-3.5 w-3.5" />
                  Ingresos ({data.periodLabel})
                </p>
                <p className="mt-1.5 font-display text-2xl font-bold tabular-nums text-success">
                  +{formatCOP(data.periodBalance.totalInflows)}
                </p>
                <p className="mt-1 text-xs tabular-nums text-muted-foreground">
                  Flujo neto:{" "}
                  <strong
                    className={
                      data.periodBalance.netFlow >= 0 ? "text-success" : "text-destructive"
                    }
                  >
                    {data.periodBalance.netFlow >= 0 ? "+" : "-"}
                    {formatCOP(Math.abs(data.periodBalance.netFlow))}
                  </strong>
                </p>
              </div>

              <div className="solid-card rounded-2xl border-destructive/30 p-4">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-destructive">
                  <ArrowDownCircle className="h-3.5 w-3.5" />
                  Egresos ({data.periodLabel})
                </p>
                <p className="mt-1.5 font-display text-2xl font-bold tabular-nums text-destructive">
                  -{formatCOP(data.periodBalance.totalOutflows)}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  Gastos fijos, variables, nómina y compras
                </p>
              </div>

              <div className="solid-card rounded-2xl border-primary/35 p-4">
                <p className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-primary">
                  <Scale className="h-3.5 w-3.5" />
                  Tesorería y Cartera
                </p>
                <p className="mt-1.5 font-display text-2xl font-bold tabular-nums text-primary">
                  {formatCOP(data.totalTreasuryBalance)}
                </p>
                <p className="mt-1 text-[11px] tabular-nums text-muted-foreground">
                  Nos deben:{" "}
                  <strong className="text-success">
                    {formatCOP(data.dualCreditSummary.receivablesFromCustomers)}
                  </strong>{" "}
                  · Debemos:{" "}
                  <strong className="text-warning">
                    {formatCOP(
                      data.dualCreditSummary.payablesToSuppliers +
                        data.dualCreditSummary.payablesToAllies,
                    )}
                  </strong>
                </p>
              </div>
            </div>
          )}

          {/* Panel de Análisis Jerárquico + Gráfica Temporal Comparativa */}
          {data?.analytics && (
            <FinanceAnalyticsPanel
              analytics={data.analytics}
              activeCategoryId={filterCategoryId}
              activeSubcategoryId={filterSubcategoryId}
              activeDirection={filterDirection}
              onSelectCategoryFilter={({ direction, categoryId, subcategoryId }) => {
                if (
                  filterCategoryId === categoryId &&
                  filterSubcategoryId === subcategoryId
                ) {
                  setFilterCategoryId("");
                  setFilterSubcategoryId("");
                  setFilterDirection("all");
                } else {
                  setFilterDirection(direction);
                  setFilterCategoryId(categoryId);
                  setFilterSubcategoryId(subcategoryId);
                }
              }}
            />
          )}

          {/* Resumen de Consumo Personal, Cortesías y Retiros de Socios */}
          {data?.staffSummary &&
            (data.staffSummary.pendingBalance !== 0 ||
              data.staffSummary.periodBusinessAbsorbedValue > 0 ||
              data.staffSummary.periodOwnerDrawValue > 0) && (
              <section className="solid-card space-y-3 rounded-2xl border-accent/25 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="font-display text-sm font-bold text-foreground">
                      Consumo Personal, Cortesías y Retiros de Socios ({data.periodLabel})
                    </h3>
                    <p className="text-[11px] text-muted-foreground">
                      Movimientos que descontaron inventario sin salida directa de efectivo.
                    </p>
                  </div>
                  {isAdmin && (
                    <button
                      type="button"
                      onClick={() => switchTab("staff")}
                      className="press-response flex items-center gap-1.5 rounded-xl bg-primary/15 px-3 py-1.5 text-xs font-bold text-primary ring-1 ring-primary/30"
                    >
                      <Users className="h-3.5 w-3.5" />
                      Gestionar Personal
                    </button>
                  )}
                </div>
                <div className="grid gap-2.5 text-xs tabular-nums sm:grid-cols-3">
                  <div className="rounded-xl bg-background/60 p-3">
                    <p className="text-[11px] text-muted-foreground">Pendiente por cruzar/cobrar</p>
                    <p className="mt-1 font-display text-base font-bold text-warning">
                      {formatCOP(data.staffSummary.pendingBalance)}
                    </p>
                    <p className="text-[10px] text-muted-foreground">
                      {data.staffSummary.pendingUsersCount} integrante(s) con saldo
                    </p>
                  </div>
                  <div className="rounded-xl bg-background/60 p-3">
                    <p className="text-[11px] text-muted-foreground">Cortesías / Asumido por Bar</p>
                    <p className="mt-1 font-display text-base font-bold text-foreground">
                      {formatCOP(data.staffSummary.periodBusinessAbsorbedValue)}
                    </p>
                    <p className="text-[10px] text-muted-foreground">
                      Costo real stock: {formatCOP(data.staffSummary.periodBusinessAbsorbedCost)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-background/60 p-3">
                    <p className="text-[11px] text-muted-foreground">
                      Retiros de Socios (En especie)
                    </p>
                    <p className="mt-1 font-display text-base font-bold text-accent">
                      {formatCOP(data.staffSummary.periodOwnerDrawValue)}
                    </p>
                    <p className="text-[10px] text-muted-foreground">
                      {data.staffSummary.ownerDrawsByAdmin.length > 0
                        ? data.staffSummary.ownerDrawsByAdmin
                            .map((o) => `${o.fullName}: ${formatCOP(o.totalValue)}`)
                            .join(" · ")
                        : `Costo stock: ${formatCOP(data.staffSummary.periodOwnerDrawCost)}`}
                    </p>
                  </div>
                </div>
              </section>
            )}

          {/* Detalle de los movimientos filtrados por la métrica/categoría */}
          {renderMovementsHistory(false)}
        </>
      )}

      {/* ================================================================= */}
      {/* TAB 3: PERSONAL / NÓMINA (Solo Admin)                             */}
      {/* ================================================================= */}
      {activeTab === "staff" && isAdmin && (
        <TeamStaffAccountsPanel
          store={store}
          branchId={branchId}
          onAfterMutation={async () => {
            await Promise.all([loadLedger(), onStaffChanged?.()]);
          }}
        />
      )}

      {/* ================================================================= */}
      {/* TAB 4: CATEGORÍAS Y SUBCATEGORÍAS                                 */}
      {/* ================================================================= */}
      {activeTab === "categories" && (
        <FinanceCategoriesManager
          branchId={branchId}
          canEdit={canEdit}
          onCategoriesChanged={async () => {
            await Promise.all([loadCategories(), loadLedger()]);
          }}
        />
      )}
    </div>
  );
}
