import { useMemo, useState } from "react";
import { Minus, Plus, Search, Sparkles, X } from "lucide-react";
import {
  buildComboPresentationForExplosion,
  computeComboTemplatePrice,
  explodePresentationSale,
  formatComboDisplayLabel,
  getMatchingComboTemplatesForPresentation,
  type ComboTemplate,
  type ProductPresentation,
} from "@liquistock/domain";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { formatCOP, getCurrentIsoDayAndTime } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import {
  formatPricingPolicyLabel,
  type StaffPricingPolicy,
} from "./staff-accounts.types.js";

type StoreType = ReturnType<typeof useLiquiStock>;

export function StaffConsumptionPicker({
  store,
  branchId,
  targetUserId,
  targetUserName,
  pricingPolicy,
  onAdded,
  onClose,
}: {
  store: StoreType;
  branchId: string;
  targetUserId: string;
  targetUserName: string;
  pricingPolicy: StaffPricingPolicy;
  onAdded: () => Promise<void> | void;
  onClose: () => void;
}) {
  const { toast } = useFeedback();
  const [search, setSearch] = useState("");
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>("all");
  const [quantity, setQuantity] = useState(1);
  const [notes, setNotes] = useState("");
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);

  const invById = useMemo(
    () => new Map(store.inventoryItems.map((i) => [i.id, i])),
    [store.inventoryItems],
  );
  const alliesById = useMemo(
    () => new Map(store.allies.map((a) => [a.id, a])),
    [store.allies],
  );
  const { isoDay, hhmm, yyyymmdd } = getCurrentIsoDayAndTime(store.branch?.timezone);

  const estimateChargedPrice = (
    pres: ProductPresentation,
    productKind: "standard" | "combo" | "third_party_ally",
    combo?: ComboTemplate,
  ): { catalogPrice: number; chargedPrice: number } => {
    const catalogPrice = combo
      ? computeComboTemplatePrice(combo, pres.salePrice)
      : pres.salePrice;

    if (pricingPolicy.staffPricingMode === "discount_pct") {
      const charged =
        Math.round(catalogPrice * Math.max(0, 1 - pricingPolicy.staffDiscountPct / 100) * 100) /
        100;
      return { catalogPrice, chargedPrice: charged };
    }
    if (pricingPolicy.staffPricingMode === "cost") {
      const explosionPres = combo ? buildComboPresentationForExplosion(pres, combo) : pres;
      const explosion = explodePresentationSale({
        productKind: combo ? "combo" : productKind,
        presentation: explosionPres,
        quantity: 1,
        applyFoamLossFormula: store.featureFlags.enableFoamLossFormula,
      });
      const invCost = explosion.deductions.reduce((sum, d) => {
        const item = invById.get(d.inventoryItemId);
        return sum + (item?.avgUnitCostBase ?? 0) * d.totalDeductionBase;
      }, 0);
      const allyPayout = combo?.allyId ? combo.allyPayoutAmount : pres.allyPayoutAmount;
      return {
        catalogPrice,
        chargedPrice: Math.round(Math.max(0, invCost + allyPayout) * 100) / 100,
      };
    }
    return { catalogPrice, chargedPrice: catalogPrice };
  };

  const categories = useMemo(
    () => [...store.categories].filter((c) => c.isActive).sort((a, b) => a.sortOrder - b.sortOrder),
    [store.categories],
  );

  const presentationsByProduct = useMemo(() => {
    const map = new Map<string, ProductPresentation[]>();
    for (const p of store.presentations) {
      if (!p.isAvailable) continue;
      const list = map.get(p.menuProductId) ?? [];
      list.push(p);
      map.set(p.menuProductId, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.sortOrder - b.sortOrder);
    }
    return map;
  }, [store.presentations]);

  const filteredProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return store.menuProducts
      .filter((p) => p.isAvailable)
      .filter((p) => selectedCategoryId === "all" || p.categoryId === selectedCategoryId)
      .filter((p) => {
        if (!q) return true;
        if (p.name.toLowerCase().includes(q)) return true;
        const presList = presentationsByProduct.get(p.id) ?? [];
        return presList.some((pr) => pr.name.toLowerCase().includes(q));
      })
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  }, [store.menuProducts, selectedCategoryId, search, presentationsByProduct]);

  const handleAdd = async (pres: ProductPresentation, combo?: ComboTemplate) => {
    const key = combo ? `${pres.id}:${combo.id}` : pres.id;
    setSubmittingKey(key);
    try {
      const res = await apiFetch<{ description: string; amount: number }>(
        `/api/v1/branches/${branchId}/staff-accounts/${targetUserId}/consumption`,
        {
          method: "POST",
          body: JSON.stringify({
            presentationId: pres.id,
            comboTemplateId: combo?.id ?? null,
            quantity,
            notes: notes.trim() || null,
          }),
        },
      );
      haptics.success();
      toast({
        kind: "success",
        title: "Consumo registrado",
        description: `${res.description} · ${formatCOP(res.amount)} (stock descontado)`,
      });
      setQuantity(1);
      setNotes("");
      await Promise.all([store.refresh(), onAdded()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo registrar",
        description: err instanceof Error ? err.message : "Error registrando el consumo",
      });
    } finally {
      setSubmittingKey(null);
    }
  };

  return (
    <div className="space-y-3 rounded-2xl border border-primary/30 bg-background/85 p-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="font-display text-sm font-bold text-foreground">
            Agregar consumo · {targetUserName}
          </h4>
          <p className="text-[11px] text-muted-foreground">
            Tarifa activa: <strong className="text-primary">{formatPricingPolicyLabel(pricingPolicy)}</strong> ·
            Descuenta inventario al instante.
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-muted-foreground hover:text-foreground"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Controles de cantidad, búsqueda y nota */}
      <div className="grid gap-2 sm:grid-cols-12">
        <div className="relative sm:col-span-5">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Buscar cerveza, comida, trago..."
            className="w-full rounded-xl border border-white/15 bg-card py-2 pl-8 pr-3 text-xs"
          />
        </div>
        <div className="flex items-center justify-between gap-2 rounded-xl border border-white/15 bg-card px-2.5 py-1.5 sm:col-span-3">
          <span className="text-[11px] font-semibold text-muted-foreground">Cant.</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setQuantity((q) => Math.max(1, q - 1))}
              className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-foreground"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <span className="w-6 text-center text-xs font-bold tabular-nums">{quantity}</span>
            <button
              type="button"
              onClick={() => setQuantity((q) => Math.min(50, q + 1))}
              className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-foreground"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
        <input
          type="text"
          value={notes}
          onChange={(e) => setNotes(e.target.value)}
          placeholder="Nota opcional (ej. almuerzo turno)"
          className="rounded-xl border border-white/15 bg-card px-3 py-2 text-xs sm:col-span-4"
        />
      </div>

      {/* Filtro rápido de categorías */}
      <div className="no-scrollbar flex gap-1.5 overflow-x-auto pb-0.5">
        <button
          type="button"
          onClick={() => setSelectedCategoryId("all")}
          className={`press-response shrink-0 rounded-full px-3 py-1 text-[11px] font-bold ${
            selectedCategoryId === "all"
              ? "bg-primary text-primary-foreground"
              : "bg-secondary text-muted-foreground"
          }`}
        >
          Todos
        </button>
        {categories.map((cat) => (
          <button
            key={cat.id}
            type="button"
            onClick={() => setSelectedCategoryId(cat.id)}
            className={`press-response shrink-0 rounded-full px-3 py-1 text-[11px] font-bold ${
              selectedCategoryId === cat.id
                ? "bg-primary text-primary-foreground"
                : "bg-secondary text-muted-foreground"
            }`}
          >
            {cat.name}
          </button>
        ))}
      </div>

      {/* Catálogo rápido */}
      <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
        {filteredProducts.length === 0 ? (
          <p className="rounded-xl bg-card/60 p-4 text-center text-xs text-muted-foreground">
            No se encontraron productos disponibles.
          </p>
        ) : (
          filteredProducts.map((product) => {
            const presList = presentationsByProduct.get(product.id) ?? [];
            if (presList.length === 0) return null;

            const comboOffers = presList.flatMap((pres) =>
              getMatchingComboTemplatesForPresentation({
                product,
                presentation: pres,
                comboTemplates: store.comboTemplates,
                alliesById,
                inventoryById: invById,
                isoDayOfWeek: isoDay,
                currentTimeHHMM: hhmm,
                currentDateYYYYMMDD: yyyymmdd,
                autoHideClosedAllies: store.featureFlags.autoHideClosedAllies,
              }).map((offer) => ({ basePres: pres, offer })),
            );

            return (
              <div
                key={product.id}
                className="rounded-xl border border-white/10 bg-card/80 p-2.5"
              >
                <p className="mb-2 text-xs font-bold text-foreground">{product.name}</p>
                <div className="flex flex-wrap gap-1.5">
                  {presList.map((pres) => {
                    const price = estimateChargedPrice(pres, product.productKind);
                    const key = pres.id;
                    const busy = submittingKey === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={submittingKey !== null}
                        onClick={() => void handleAdd(pres)}
                        className="press-response flex items-center gap-1.5 rounded-lg border border-white/12 bg-background/70 px-2.5 py-1.5 text-left text-[11px] hover:border-primary/50 disabled:opacity-50"
                      >
                        <span className="font-semibold text-foreground">{pres.name}</span>
                        <span className="font-bold tabular-nums text-primary">
                          {busy ? "..." : formatCOP(price.chargedPrice * quantity)}
                        </span>
                        {price.chargedPrice < price.catalogPrice && (
                          <span className="text-[10px] tabular-nums text-muted-foreground line-through">
                            {formatCOP(price.catalogPrice * quantity)}
                          </span>
                        )}
                      </button>
                    );
                  })}

                  {comboOffers.map(({ basePres, offer }) => {
                    const tpl = offer.template;
                    const price = estimateChargedPrice(basePres, product.productKind, tpl);
                    const key = `${basePres.id}:${tpl.id}`;
                    const busy = submittingKey === key;
                    return (
                      <button
                        key={key}
                        type="button"
                        disabled={submittingKey !== null || !offer.canFulfill}
                        onClick={() => void handleAdd(basePres, tpl)}
                        className="press-response flex items-center gap-1.5 rounded-lg border border-accent/35 bg-accent/10 px-2.5 py-1.5 text-left text-[11px] hover:border-accent disabled:opacity-50"
                      >
                        <Sparkles className="h-3 w-3 shrink-0 text-accent" />
                        {(tpl.eventTag?.trim() || tpl.validFrom || tpl.validUntil) && (
                          <span className="rounded bg-accent/20 px-1 py-0.5 text-[9px] font-bold text-accent">
                            {tpl.eventTag?.trim() || "Evento"}
                          </span>
                        )}
                        <span className="font-semibold text-foreground">
                          {formatComboDisplayLabel(tpl, basePres.shortLabel ?? basePres.name)}
                        </span>
                        <span className="font-bold tabular-nums text-accent">
                          {busy ? "..." : formatCOP(price.chargedPrice * quantity)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
