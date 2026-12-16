import { useMemo, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Eye,
  EyeOff,
  GripVertical,
  ImagePlus,
  Pencil,
  Plus,
  Save,
  Search,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import type {
  DisplayUnit,
  MenuProduct,
  PresentationGroup,
  ProductPresentation,
} from "@liquistock/domain";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { ImageCropModal } from "../../shared/components/ImageCropModal.js";
import { ProductVisualAvatar } from "../../shared/components/ProductTypeIcon.js";
import { formatCOP } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import { DeleteWithPasswordModal } from "./DeleteWithPasswordModal.js";

type StoreType = ReturnType<typeof useLiquiStock>;

interface PresEditDraft {
  id: string;
  name: string;
  presentationGroup: PresentationGroup;
  salePrice: string;
  isAvailable: boolean;
  inventoryItemId: string;
  displayQuantity: string;
  displayUnit: DisplayUnit;
  pourLossPercent: string;
  fixedLossBase: string;
}

function moveArrayItem<T>(arr: T[], fromIdx: number, toIdx: number): T[] {
  if (fromIdx < 0 || toIdx < 0 || fromIdx >= arr.length || toIdx >= arr.length || fromIdx === toIdx) {
    return arr;
  }
  const copy = [...arr];
  const [moved] = copy.splice(fromIdx, 1);
  copy.splice(toIdx, 0, moved!);
  return copy;
}

export function CatalogPricesTab({
  store,
  branchId,
  isBranchAdmin = false,
}: {
  store: StoreType;
  branchId: string;
  isBranchAdmin?: boolean;
}) {
  const { toast } = useFeedback();
  const [search, setSearch] = useState("");
  const [selectedCatId, setSelectedCatId] = useState<string>("all");
  const [uploadingProductId, setUploadingProductId] = useState<string | null>(null);
  const [pendingCrop, setPendingCrop] = useState<{
    productId: string;
    productName: string;
    file: File;
  } | null>(null);
  const [saving, setSaving] = useState(false);

  // Admin "Organizar Carta" mode (reorders categories, products inside categories, and presentations -> 1:1 in POS)
  const [organizeMode, setOrganizeMode] = useState(false);
  const [catOrderDraft, setCatOrderDraft] = useState<string[]>([]);
  const [prodOrderByCatDraft, setProdOrderByCatDraft] = useState<Record<string, string[]>>({});
  const [presOrderByProdDraft, setPresOrderByProdDraft] = useState<Record<string, string[]>>({});
  const [draggingCatId, setDraggingCatId] = useState<string | null>(null);
  const [draggingProd, setDraggingProd] = useState<{ catId: string; prodId: string } | null>(null);

  // Admin full inline product/presentation editor
  const [editingProdId, setEditingProdId] = useState<string | null>(null);
  const [editProdName, setEditProdName] = useState("");
  const [editProdCatId, setEditProdCatId] = useState("");
  const [editPresDrafts, setEditPresDrafts] = useState<PresEditDraft[]>([]);
  const [deletingProduct, setDeletingProduct] = useState<MenuProduct | null>(null);

  // Collapsible form: add presentation to existing product
  const [showAddPres, setShowAddPres] = useState(false);
  const [newPresProductId, setNewPresProductId] = useState("");
  const [newPresName, setNewPresName] = useState("Jarra 1.5L");
  const [newPresGroup, setNewPresGroup] = useState<PresentationGroup>("jarra");
  const [newPresPrice, setNewPresPrice] = useState("38000");
  const [newPresInvId, setNewPresInvId] = useState("");
  const [newPresUnit, setNewPresUnit] = useState<DisplayUnit>("L");
  const [newPresQty, setNewPresQty] = useState("1.5");
  const [newPresFoamPct, setNewPresFoamPct] = useState("5");
  const [newPresPurgeMl, setNewPresPurgeMl] = useState("20");
  const [newPresIndependentStock, setNewPresIndependentStock] = useState(false);
  const [newPresIndVolumeMl, setNewPresIndVolumeMl] = useState("");
  const [newPresIndInitialUnits, setNewPresIndInitialUnits] = useState("0");
  const [newPresIndInitialCost, setNewPresIndInitialCost] = useState("0");
  const [newPresExtraMixers, setNewPresExtraMixers] = useState<
    Array<{ inventoryItemId: string; displayQuantity: string; displayUnit: DisplayUnit }>
  >([]);

  const sortedCategories = useMemo(
    () =>
      [...store.categories].sort(
        (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name, "es"),
      ),
    [store.categories],
  );

  const productsById = useMemo(
    () => new Map(store.menuProducts.map((p) => [p.id, p])),
    [store.menuProducts],
  );

  const presentationsById = useMemo(
    () => new Map(store.presentations.map((p) => [p.id, p])),
    [store.presentations],
  );

  // Deduplicated presentation names already created in this branch for 1-tap reuse across products
  const existingPresentationSuggestions = useMemo(() => {
    const map = new Map<
      string,
      {
        name: string;
        group: PresentationGroup;
        displayQty?: number;
        displayUnit?: DisplayUnit;
        count: number;
      }
    >();
    for (const pr of store.presentations) {
      const trimmed = pr.name.trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      const existing = map.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        map.set(key, {
          name: trimmed,
          group: pr.presentationGroup,
          displayQty: pr.recipes[0]?.displayQuantity,
          displayUnit: pr.recipes[0]?.displayUnit,
          count: 1,
        });
      }
    }
    return Array.from(map.values()).sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name, "es"),
    );
  }, [store.presentations]);

  const groupedProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = store.menuProducts.filter((p) => {
      if (selectedCatId !== "all" && p.categoryId !== selectedCatId) return false;
      if (q && !p.name.toLowerCase().includes(q) && !(p.editionTag ?? "").toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });

    const byCat = new Map<string, MenuProduct[]>();
    for (const p of filtered) {
      const list = byCat.get(p.categoryId) ?? [];
      list.push(p);
      byCat.set(p.categoryId, list);
    }
    for (const [, list] of byCat) {
      list.sort(
        (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name, "es"),
      );
    }

    const sections: Array<{ categoryId: string; categoryName: string; products: MenuProduct[] }> = [];
    for (const cat of sortedCategories) {
      const list = byCat.get(cat.id);
      if (list && list.length > 0) {
        sections.push({ categoryId: cat.id, categoryName: cat.name, products: list });
        byCat.delete(cat.id);
      }
    }
    for (const [catId, list] of byCat.entries()) {
      if (list.length > 0) {
        sections.push({ categoryId: catId, categoryName: "Otros", products: list });
      }
    }
    return sections;
  }, [store.menuProducts, sortedCategories, search, selectedCatId]);

  const enterOrganizeMode = () => {
    haptics.tap();
    setShowAddPres(false);
    setEditingProdId(null);
    const catIds = sortedCategories.map((c) => c.id);
    const prodMap: Record<string, string[]> = {};
    for (const catId of catIds) {
      prodMap[catId] = store.menuProducts
        .filter((p) => p.categoryId === catId)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.name.localeCompare(b.name, "es"))
        .map((p) => p.id);
    }
    const presMap: Record<string, string[]> = {};
    for (const prod of store.menuProducts) {
      presMap[prod.id] = store.presentations
        .filter((pr) => pr.menuProductId === prod.id)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
        .map((pr) => pr.id);
    }
    setCatOrderDraft(catIds);
    setProdOrderByCatDraft(prodMap);
    setPresOrderByProdDraft(presMap);
    setOrganizeMode(true);
  };

  const handleSaveCatalogOrder = () => {
    const productsPayload: Array<{ id: string; categoryId: string; sortOrder: number }> = [];
    for (const catId of catOrderDraft) {
      const prodIds = prodOrderByCatDraft[catId] ?? [];
      prodIds.forEach((prodId, idx) => {
        productsPayload.push({ id: prodId, categoryId: catId, sortOrder: idx + 1 });
      });
    }
    const presentationsPayload: Array<{ id: string; sortOrder: number }> = [];
    for (const [, presIds] of Object.entries(presOrderByProdDraft)) {
      presIds.forEach((presId, idx) => {
        presentationsPayload.push({ id: presId, sortOrder: idx + 1 });
      });
    }

    void runAction("Orden de la carta guardado · El POS ya muestra este mismo orden por categorías.", async () => {
      await apiFetch(`/api/v1/branches/${branchId}/catalog/order`, {
        method: "PUT",
        body: JSON.stringify({
          categoryIds: catOrderDraft,
          products: productsPayload,
          presentations: presentationsPayload,
        }),
      });
      setOrganizeMode(false);
    });
  };

  const moveProductToCategory = (fromCatId: string, prodId: string, toCatId: string) => {
    if (fromCatId === toCatId) return;
    haptics.tap();
    setProdOrderByCatDraft((prev) => ({
      ...prev,
      [fromCatId]: (prev[fromCatId] ?? []).filter((id) => id !== prodId),
      [toCatId]: [...(prev[toCatId] ?? []), prodId],
    }));
  };

  const effectivePresProductId = newPresProductId || store.menuProducts[0]?.id || "";
  const effectivePresInvId = newPresInvId || store.inventoryItems[0]?.id || "";
  const selectedPresInv = store.inventoryItems.find((i) => i.id === effectivePresInvId);
  const selectedPresSupportsFoam = Boolean(
    selectedPresInv && (selectedPresInv.isKeg || selectedPresInv.baseUnit === "ml"),
  );

  const runAction = async (successMsg: string, fn: () => Promise<void>) => {
    setSaving(true);
    try {
      await fn();
      haptics.success();
      await store.refresh();
      toast({ kind: "success", title: "Carta actualizada", description: successMsg });
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo guardar",
        description: err instanceof Error ? err.message : "Error de conexión",
      });
    } finally {
      setSaving(false);
    }
  };

  const openEditProduct = (prod: MenuProduct, presList: ProductPresentation[]) => {
    haptics.tap();
    if (editingProdId === prod.id) {
      setEditingProdId(null);
      return;
    }
    setEditingProdId(prod.id);
    setEditProdName(prod.name);
    setEditProdCatId(prod.categoryId);
    setEditPresDrafts(
      presList.map((pr) => ({
        id: pr.id,
        name: pr.name,
        presentationGroup: pr.presentationGroup,
        salePrice: String(pr.salePrice),
        isAvailable: pr.isAvailable,
        inventoryItemId: pr.recipes[0]?.inventoryItemId ?? "",
        displayQuantity: String(pr.recipes[0]?.displayQuantity ?? 1),
        displayUnit: pr.recipes[0]?.displayUnit ?? "unit",
        pourLossPercent: String(pr.recipes[0]?.pourLossPercent ?? 0),
        fixedLossBase: String(pr.recipes[0]?.fixedLossBase ?? 0),
      })),
    );
  };

  const handleSaveProductEdits = (prod: MenuProduct, originalPresList: ProductPresentation[]) => {
    if (!editProdName.trim()) return;
    void runAction(`Producto "${editProdName.trim()}" actualizado`, async () => {
      if (editProdName.trim() !== prod.name || editProdCatId !== prod.categoryId) {
        await apiFetch(`/api/v1/branches/${branchId}/products/${prod.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: editProdName.trim(),
            shortLabel: editProdName.trim().slice(0, 14),
            categoryId: editProdCatId,
          }),
        });
      }

      for (const draft of editPresDrafts) {
        const orig = originalPresList.find((p) => p.id === draft.id);
        if (!orig) continue;
        const recipesPayload =
          draft.inventoryItemId && Number(draft.displayQuantity) > 0 && orig.recipes.length <= 1
            ? [
                {
                  inventoryItemId: draft.inventoryItemId,
                  displayUnit: draft.displayUnit,
                  displayQuantity: Number(draft.displayQuantity),
                  pourLossPercent: Math.max(0, Number(draft.pourLossPercent) || 0),
                  fixedLossBase: Math.max(0, Number(draft.fixedLossBase) || 0),
                },
              ]
            : undefined;

        await apiFetch(`/api/v1/branches/${branchId}/presentations/${draft.id}`, {
          method: "PATCH",
          body: JSON.stringify({
            name: draft.name.trim() || orig.name,
            presentationGroup: draft.presentationGroup,
            salePrice: Math.max(0, Number(draft.salePrice) || 0),
            isAvailable: draft.isAvailable,
            ...(recipesPayload ? { recipes: recipesPayload } : {}),
          }),
        });
      }

      setEditingProdId(null);
    });
  };

  const handleDeletePresentation = (presId: string, presName: string) => {
    void runAction(`Presentación "${presName}" eliminada`, async () => {
      await apiFetch(`/api/v1/branches/${branchId}/presentations/${presId}`, {
        method: "DELETE",
      });
      setEditPresDrafts((prev) => prev.filter((p) => p.id !== presId));
    });
  };

  const handleUploadImage = async (productId: string, file: File) => {
    setUploadingProductId(productId);
    try {
      const form = new FormData();
      form.append("file", file);
      const uploaded = await apiFetch<{ imageUrl: string }>("/api/v1/uploads/image", {
        method: "POST",
        body: form,
      });
      await apiFetch(`/api/v1/branches/${branchId}/products/${productId}`, {
        method: "PATCH",
        body: JSON.stringify({ imageUrl: uploaded.imageUrl }),
      });
      haptics.success();
      await store.refresh();
      toast({ kind: "success", title: "Foto actualizada", description: "Visible en POS inmediatamente." });
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "Error subiendo imagen",
        description: err instanceof Error ? err.message : "Intenta con otra imagen",
      });
    } finally {
      setUploadingProductId(null);
    }
  };

  const handleCreatePresentation = () => {
    if (!effectivePresProductId || !newPresName.trim()) return;
    const extraRecipesPayload = newPresExtraMixers
      .filter((m) => m.inventoryItemId && Number(m.displayQuantity) > 0)
      .map((m) => ({
        inventoryItemId: m.inventoryItemId,
        displayUnit: m.displayUnit,
        displayQuantity: Math.max(0.001, Number(m.displayQuantity) || 1),
        pourLossPercent: 0,
        fixedLossBase: 0,
      }));
    const baseRecipes =
      !newPresIndependentStock && effectivePresInvId
        ? [
            {
              inventoryItemId: effectivePresInvId,
              displayUnit: newPresUnit,
              displayQuantity: Math.max(0.001, Number(newPresQty) || 1),
              pourLossPercent: selectedPresSupportsFoam ? Number(newPresFoamPct) || 0 : 0,
              fixedLossBase: selectedPresSupportsFoam ? Number(newPresPurgeMl) || 0 : 0,
            },
          ]
        : [];

    void runAction(`Presentación "${newPresName.trim()}" añadida`, async () => {
      await apiFetch(`/api/v1/branches/${branchId}/presentations`, {
        method: "POST",
        body: JSON.stringify({
          menuProductId: effectivePresProductId,
          name: newPresName.trim(),
          shortLabel: newPresName.trim().slice(0, 14),
          presentationGroup: newPresGroup,
          salePrice: Number(newPresPrice) || 0,
          ...(newPresIndependentStock
            ? {
                createIndependentStock: {
                  containerLabel: newPresName.trim(),
                  containerVolumeMl:
                    Number(newPresIndVolumeMl) > 0 ? Number(newPresIndVolumeMl) : null,
                  initialStockUnits: Math.max(0, Number(newPresIndInitialUnits) || 0),
                  initialTotalCost: Math.max(0, Number(newPresIndInitialCost) || 0),
                  minStockUnits: 1,
                },
              }
            : {}),
          recipes: [...baseRecipes, ...extraRecipesPayload],
        }),
      });
      setShowAddPres(false);
      setNewPresIndependentStock(false);
      setNewPresIndVolumeMl("");
      setNewPresIndInitialUnits("0");
      setNewPresIndInitialCost("0");
      setNewPresExtraMixers([]);
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-base font-bold">Carta, Precios y Fotos del POS</h3>
          <p className="text-xs text-muted-foreground">
            {organizeMode
              ? "Arrastra o usa ↑ ↓ para definir el orden exacto de categorías, productos y presentaciones tal como aparecerá en el POS."
              : "Agrupado por categorías en el mismo orden del POS. Edita precios al instante o usa Organizar Carta."}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {isBranchAdmin && !organizeMode && (
            <button
              type="button"
              onClick={enterOrganizeMode}
              className="press-response flex min-h-10 items-center gap-1.5 rounded-xl border border-primary/40 bg-primary/15 px-3.5 text-xs font-bold text-primary"
            >
              <ArrowUpDown className="h-4 w-4" />
              Organizar Carta
            </button>
          )}
          {organizeMode ? (
            <>
              <button
                type="button"
                disabled={saving}
                onClick={() => setOrganizeMode(false)}
                className="press-response flex min-h-10 items-center gap-1.5 rounded-xl bg-secondary px-3.5 text-xs font-bold text-muted-foreground"
              >
                <X className="h-4 w-4" />
                Cancelar
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={handleSaveCatalogOrder}
                className="press-response flex min-h-10 items-center gap-1.5 rounded-xl bg-success px-4 text-xs font-bold text-primary-foreground disabled:opacity-50"
              >
                <Save className="h-4 w-4" />
                {saving ? "Guardando..." : "Guardar Orden en POS"}
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={() => {
                haptics.tap();
                setShowAddPres((v) => !v);
              }}
              className="press-response flex min-h-10 items-center gap-1.5 rounded-xl bg-primary px-3.5 text-xs font-bold text-primary-foreground"
            >
              {showAddPres ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {showAddPres ? "Cerrar formulario" : "Añadir Presentación"}
            </button>
          )}
        </div>
      </div>

      {/* MODO ORGANIZAR CARTA (solo Administrador) */}
      {organizeMode && isBranchAdmin ? (
        <div className="space-y-4">
          {catOrderDraft.map((catId, catIdx) => {
            const cat = store.categories.find((c) => c.id === catId);
            if (!cat) return null;
            const prodIds = prodOrderByCatDraft[catId] ?? [];
            return (
              <section
                key={catId}
                draggable
                onDragStart={() => setDraggingCatId(catId)}
                onDragOver={(e) => {
                  if (draggingCatId && draggingCatId !== catId) e.preventDefault();
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (!draggingCatId || draggingCatId === catId) return;
                  const fromIdx = catOrderDraft.indexOf(draggingCatId);
                  const toIdx = catOrderDraft.indexOf(catId);
                  setCatOrderDraft((prev) => moveArrayItem(prev, fromIdx, toIdx));
                  setDraggingCatId(null);
                  haptics.tap();
                }}
                onDragEnd={() => setDraggingCatId(null)}
                className={`solid-card space-y-2.5 rounded-2xl border-primary/30 p-4 ${
                  draggingCatId === catId ? "opacity-60 ring-2 ring-primary" : ""
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/10 pb-2.5">
                  <div className="flex items-center gap-2">
                    <GripVertical className="h-4 w-4 cursor-grab text-muted-foreground" />
                    <span className="flex h-6 min-w-6 items-center justify-center rounded-lg bg-primary/20 px-1.5 text-[11px] font-bold tabular-nums text-primary">
                      #{catIdx + 1}
                    </span>
                    <h4 className="font-display text-sm font-bold text-foreground">{cat.name}</h4>
                    <span className="text-[11px] text-muted-foreground">
                      ({prodIds.length} producto{prodIds.length === 1 ? "" : "s"})
                    </span>
                  </div>
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={catIdx === 0}
                      title="Subir categoría"
                      onClick={() => {
                        haptics.tap();
                        setCatOrderDraft((prev) => moveArrayItem(prev, catIdx, catIdx - 1));
                      }}
                      className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground disabled:opacity-30"
                    >
                      <ArrowUp className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      disabled={catIdx === catOrderDraft.length - 1}
                      title="Bajar categoría"
                      onClick={() => {
                        haptics.tap();
                        setCatOrderDraft((prev) => moveArrayItem(prev, catIdx, catIdx + 1));
                      }}
                      className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground disabled:opacity-30"
                    >
                      <ArrowDown className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                {prodIds.length === 0 ? (
                  <p className="rounded-xl border border-dashed border-white/10 p-3 text-center text-xs text-muted-foreground">
                    Sin productos en esta categoría.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {prodIds.map((prodId, prodIdx) => {
                      const prod = productsById.get(prodId);
                      if (!prod) return null;
                      const presIds = presOrderByProdDraft[prodId] ?? [];
                      return (
                        <div
                          key={prodId}
                          draggable
                          onDragStart={(e) => {
                            e.stopPropagation();
                            setDraggingProd({ catId, prodId });
                          }}
                          onDragOver={(e) => {
                            if (draggingProd && draggingProd.catId === catId && draggingProd.prodId !== prodId) {
                              e.preventDefault();
                              e.stopPropagation();
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            if (!draggingProd || draggingProd.catId !== catId || draggingProd.prodId === prodId) {
                              return;
                            }
                            const fromIdx = prodIds.indexOf(draggingProd.prodId);
                            const toIdx = prodIds.indexOf(prodId);
                            setProdOrderByCatDraft((prev) => ({
                              ...prev,
                              [catId]: moveArrayItem(prev[catId] ?? [], fromIdx, toIdx),
                            }));
                            setDraggingProd(null);
                            haptics.tap();
                          }}
                          onDragEnd={() => setDraggingProd(null)}
                          className={`space-y-2 rounded-xl border border-white/10 bg-background/60 p-3 text-xs ${
                            draggingProd?.prodId === prodId ? "opacity-60 ring-2 ring-primary" : ""
                          }`}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-2">
                              <GripVertical className="h-3.5 w-3.5 shrink-0 cursor-grab text-muted-foreground" />
                              <span className="text-[11px] font-bold tabular-nums text-muted-foreground">
                                {prodIdx + 1}.
                              </span>
                              <span className="truncate font-bold text-foreground">{prod.name}</span>
                              {!prod.isAvailable && (
                                <span className="rounded bg-warning/20 px-1.5 py-0.5 text-[10px] font-bold text-warning">
                                  Oculto
                                </span>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center gap-1.5">
                              <select
                                value={catId}
                                title="Mover a otra categoría"
                                onChange={(e) => moveProductToCategory(catId, prodId, e.target.value)}
                                className="rounded-lg border border-white/10 bg-card px-2 py-1 text-[11px] text-muted-foreground"
                              >
                                {catOrderDraft.map((targetCatId) => {
                                  const targetCat = store.categories.find((c) => c.id === targetCatId);
                                  if (!targetCat) return null;
                                  return (
                                    <option key={targetCatId} value={targetCatId}>
                                      {targetCat.name}
                                    </option>
                                  );
                                })}
                              </select>
                              <button
                                type="button"
                                disabled={prodIdx === 0}
                                title="Subir producto"
                                onClick={() => {
                                  haptics.tap();
                                  setProdOrderByCatDraft((prev) => ({
                                    ...prev,
                                    [catId]: moveArrayItem(prev[catId] ?? [], prodIdx, prodIdx - 1),
                                  }));
                                }}
                                className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-foreground disabled:opacity-30"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={prodIdx === prodIds.length - 1}
                                title="Bajar producto"
                                onClick={() => {
                                  haptics.tap();
                                  setProdOrderByCatDraft((prev) => ({
                                    ...prev,
                                    [catId]: moveArrayItem(prev[catId] ?? [], prodIdx, prodIdx + 1),
                                  }));
                                }}
                                className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-foreground disabled:opacity-30"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>

                          {/* Orden de presentaciones cuando el producto tiene 2+ */}
                          {presIds.length > 1 && (
                            <div className="flex flex-wrap items-center gap-1.5 pl-5">
                              <span className="text-[10px] text-muted-foreground">Presentaciones:</span>
                              {presIds.map((presId, pIdx) => {
                                const pr = presentationsById.get(presId);
                                if (!pr) return null;
                                return (
                                  <div
                                    key={presId}
                                    className="inline-flex items-center gap-1 rounded-lg border border-white/10 bg-card px-2 py-0.5 text-[11px]"
                                  >
                                    <span className="font-semibold">{pr.shortLabel ?? pr.name}</span>
                                    <button
                                      type="button"
                                      disabled={pIdx === 0}
                                      title="Mover a la izquierda"
                                      onClick={() => {
                                        haptics.tap();
                                        setPresOrderByProdDraft((prev) => ({
                                          ...prev,
                                          [prodId]: moveArrayItem(prev[prodId] ?? [], pIdx, pIdx - 1),
                                        }));
                                      }}
                                      className="text-muted-foreground hover:text-primary disabled:opacity-25"
                                    >
                                      ←
                                    </button>
                                    <button
                                      type="button"
                                      disabled={pIdx === presIds.length - 1}
                                      title="Mover a la derecha"
                                      onClick={() => {
                                        haptics.tap();
                                        setPresOrderByProdDraft((prev) => ({
                                          ...prev,
                                          [prodId]: moveArrayItem(prev[prodId] ?? [], pIdx, pIdx + 1),
                                        }));
                                      }}
                                      className="text-muted-foreground hover:text-primary disabled:opacity-25"
                                    >
                                      →
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      ) : (
        <>
          {showAddPres && (
            <div className="solid-card space-y-3 rounded-2xl border-primary/30 p-4">
              <p className="flex items-center gap-1.5 text-sm font-bold text-primary">
                <Plus className="h-4 w-4" />
                Nueva Presentación en Producto Existente (ej. Jarra 1.5L, Jirafa 3L, Shot 2oz)
              </p>
              {existingPresentationSuggestions.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="text-muted-foreground">Reutilizar nombre existente:</span>
                  {existingPresentationSuggestions.slice(0, 10).map((sug) => {
                    const active = newPresName.trim().toLowerCase() === sug.name.toLowerCase();
                    return (
                      <button
                        key={sug.name.toLowerCase()}
                        type="button"
                        onClick={() => {
                          haptics.tap();
                          setNewPresName(sug.name);
                          setNewPresGroup(sug.group);
                          if (sug.displayQty) setNewPresQty(String(sug.displayQty));
                          if (sug.displayUnit) setNewPresUnit(sug.displayUnit);
                        }}
                        className={`press-response rounded-lg border px-2 py-0.5 font-semibold transition ${
                          active
                            ? "border-primary bg-primary/20 text-primary"
                            : "border-white/10 bg-secondary/70 text-foreground hover:border-primary/40"
                        }`}
                      >
                        {sug.name}
                      </button>
                    );
                  })}
                </div>
              )}
              <div className="grid gap-2.5 sm:grid-cols-3 lg:grid-cols-6">
                <select
                  value={effectivePresProductId}
                  onChange={(e) => setNewPresProductId(e.target.value)}
                  className="rounded-xl border border-white/15 bg-background px-2.5 py-2 text-xs"
                >
                  {store.menuProducts.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </select>
                <input
                  type="text"
                  placeholder="Nombre (ej. Jarra 1.5L)"
                  value={newPresName}
                  onChange={(e) => setNewPresName(e.target.value)}
                  className="rounded-xl border border-white/15 bg-background px-2.5 py-2 text-xs"
                />
                <select
                  value={newPresGroup}
                  onChange={(e) => setNewPresGroup(e.target.value as PresentationGroup)}
                  className="rounded-xl border border-white/15 bg-background px-2.5 py-2 text-xs"
                >
                  <option value="vaso">vaso</option>
                  <option value="pinta">pinta</option>
                  <option value="jarra">jarra</option>
                  <option value="jirafa">jirafa</option>
                  <option value="shot">shot</option>
                  <option value="trago">trago</option>
                  <option value="coctel">coctel</option>
                  <option value="botella">botella</option>
                  <option value="lata">lata</option>
                  <option value="comida">comida</option>
                  <option value="otro">otro</option>
                </select>
                <input
                  type="number"
                  min={0}
                  placeholder="Precio COP"
                  value={newPresPrice}
                  onChange={(e) => setNewPresPrice(e.target.value)}
                  className="rounded-xl border border-white/15 bg-background px-2.5 py-2 text-xs font-bold tabular-nums"
                />
                <select
                  value={effectivePresInvId}
                  onChange={(e) => setNewPresInvId(e.target.value)}
                  className="rounded-xl border border-white/15 bg-background px-2.5 py-2 text-xs"
                >
                  {store.inventoryItems.map((i) => (
                    <option key={i.id} value={i.id}>
                      Insumo: {i.name}
                    </option>
                  ))}
                </select>
                <div className="flex gap-1.5">
                  <input
                    type="number"
                    step="0.5"
                    value={newPresQty}
                    onChange={(e) => setNewPresQty(e.target.value)}
                    className="w-16 rounded-xl border border-white/15 bg-background px-2 py-2 text-xs tabular-nums"
                  />
                  <select
                    value={newPresUnit}
                    onChange={(e) => setNewPresUnit(e.target.value as DisplayUnit)}
                    className="flex-1 rounded-xl border border-white/15 bg-background px-2 py-2 text-xs"
                  >
                    <option value="ml">ml</option>
                    <option value="L">L</option>
                    <option value="oz">oz</option>
                    <option value="g">g</option>
                    <option value="kg">kg</option>
                    <option value="unit">und</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3 text-xs">
                <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-warning/30 bg-warning/10 px-3 py-1.5 font-semibold text-warning">
                  <input
                    type="checkbox"
                    checked={newPresIndependentStock}
                    onChange={(e) => setNewPresIndependentStock(e.target.checked)}
                    className="h-3.5 w-3.5 accent-warning"
                  />
                  Crear stock independiente para este envase (und)
                </label>
                {store.inventoryItems.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      const first = store.inventoryItems[0];
                      if (!first) return;
                      const u: DisplayUnit =
                        first.baseUnit === "ml" ? "ml" : first.baseUnit === "g" ? "g" : "unit";
                      setNewPresExtraMixers((prev) => [
                        ...prev,
                        { inventoryItemId: first.id, displayQuantity: "1", displayUnit: u },
                      ]);
                    }}
                    className="rounded-xl bg-secondary px-3 py-1.5 font-bold text-primary"
                  >
                    + Incluir mezclador / soda
                  </button>
                )}
              </div>

              {newPresIndependentStock && (
                <div className="grid gap-2 rounded-xl border border-warning/25 bg-warning/5 p-3 text-xs sm:grid-cols-3">
                  <label className="space-y-1">
                    <span className="block text-[11px] text-muted-foreground">
                      Stock inicial (und)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={newPresIndInitialUnits}
                      onChange={(e) => setNewPresIndInitialUnits(e.target.value)}
                      className="w-full rounded-lg border border-white/15 bg-background px-2.5 py-1.5 font-bold tabular-nums"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-[11px] text-muted-foreground">
                      Costo compra total (COP)
                    </span>
                    <input
                      type="number"
                      min={0}
                      value={newPresIndInitialCost}
                      onChange={(e) => setNewPresIndInitialCost(e.target.value)}
                      className="w-full rounded-lg border border-white/15 bg-background px-2.5 py-1.5 tabular-nums"
                    />
                  </label>
                  <label className="space-y-1">
                    <span className="block text-[11px] text-muted-foreground">
                      Contenido ml (opc., para destape)
                    </span>
                    <input
                      type="number"
                      min={0}
                      placeholder="Ej. 750 o 1000"
                      value={newPresIndVolumeMl}
                      onChange={(e) => setNewPresIndVolumeMl(e.target.value)}
                      className="w-full rounded-lg border border-white/15 bg-background px-2.5 py-1.5 tabular-nums"
                    />
                  </label>
                </div>
              )}

              {newPresExtraMixers.length > 0 && (
                <div className="space-y-1.5 rounded-xl border border-primary/25 bg-primary/5 p-3 text-xs">
                  <p className="text-[11px] font-bold text-primary">
                    Mezcladores / insumos adicionales incluidos al vender esta presentación:
                  </p>
                  {newPresExtraMixers.map((mx, idx) => (
                    <div key={idx} className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={mx.inventoryItemId}
                        onChange={(e) => {
                          const inv = store.inventoryItems.find((x) => x.id === e.target.value);
                          const u: DisplayUnit =
                            inv?.baseUnit === "ml" ? "ml" : inv?.baseUnit === "g" ? "g" : "unit";
                          setNewPresExtraMixers((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, inventoryItemId: e.target.value, displayUnit: u } : row,
                            ),
                          );
                        }}
                        className="min-w-44 flex-1 rounded-lg border border-white/15 bg-background px-2 py-1.5 text-xs"
                      >
                        {store.inventoryItems.map((inv) => (
                          <option key={inv.id} value={inv.id}>
                            {inv.name} ({inv.baseUnit})
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        min={0.1}
                        step="any"
                        value={mx.displayQuantity}
                        onChange={(e) =>
                          setNewPresExtraMixers((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, displayQuantity: e.target.value } : row,
                            ),
                          )
                        }
                        className="w-16 rounded-lg border border-white/15 bg-background px-2 py-1.5 text-xs font-bold tabular-nums"
                      />
                      <select
                        value={mx.displayUnit}
                        onChange={(e) =>
                          setNewPresExtraMixers((prev) =>
                            prev.map((row, i) =>
                              i === idx ? { ...row, displayUnit: e.target.value as DisplayUnit } : row,
                            ),
                          )
                        }
                        className="w-16 rounded-lg border border-white/15 bg-background px-1.5 py-1.5 text-xs"
                      >
                        <option value="unit">und</option>
                        <option value="ml">ml</option>
                        <option value="oz">oz</option>
                        <option value="L">L</option>
                        <option value="g">g</option>
                      </select>
                      <button
                        type="button"
                        onClick={() =>
                          setNewPresExtraMixers((prev) => prev.filter((_, i) => i !== idx))
                        }
                        className="rounded-lg bg-destructive/15 p-1.5 text-destructive"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-3 text-xs">
                {!newPresIndependentStock && selectedPresSupportsFoam && (
                  <>
                    <label className="flex items-center gap-1.5">
                      <span className="text-muted-foreground">% Espuma:</span>
                      <input
                        type="number"
                        min={0}
                        max={50}
                        value={newPresFoamPct}
                        onChange={(e) => setNewPresFoamPct(e.target.value)}
                        className="w-16 rounded-lg border border-white/15 bg-background px-2 py-1.5 tabular-nums"
                      />
                    </label>
                    <label className="flex items-center gap-1.5">
                      <span className="text-muted-foreground">Purga fija (ml):</span>
                      <input
                        type="number"
                        min={0}
                        value={newPresPurgeMl}
                        onChange={(e) => setNewPresPurgeMl(e.target.value)}
                        className="w-16 rounded-lg border border-white/15 bg-background px-2 py-1.5 tabular-nums"
                      />
                    </label>
                  </>
                )}
                <button
                  type="button"
                  disabled={saving || !effectivePresProductId || !newPresName.trim()}
                  onClick={handleCreatePresentation}
                  className="press-response ml-auto rounded-xl bg-primary px-4 py-2 font-bold text-primary-foreground disabled:opacity-50"
                >
                  Guardar Presentación
                </button>
              </div>
            </div>
          )}

          {/* Búsqueda y filtro por categoría */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative min-w-52 flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-4 w-4 text-muted-foreground" />
              <input
                type="search"
                placeholder="Buscar producto en carta..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full rounded-xl border border-white/15 bg-card py-2 pl-9 pr-3 text-xs"
              />
            </div>
            <div className="no-scrollbar flex max-w-full gap-1 overflow-x-auto">
              <button
                type="button"
                onClick={() => setSelectedCatId("all")}
                className={`press-response shrink-0 rounded-xl px-2.5 py-1.5 text-[11px] font-bold ${
                  selectedCatId === "all"
                    ? "bg-primary text-primary-foreground"
                    : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                }`}
              >
                Todas ({store.menuProducts.length})
              </button>
              {sortedCategories.map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCatId(cat.id)}
                  className={`press-response shrink-0 rounded-xl px-2.5 py-1.5 text-[11px] font-bold ${
                    selectedCatId === cat.id
                      ? "bg-primary text-primary-foreground"
                      : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                  }`}
                >
                  {cat.name}
                </button>
              ))}
            </div>
          </div>

          {/* Carta agrupada por Categorías en el mismo orden del POS */}
          {groupedProducts.length === 0 ? (
            <div className="solid-card rounded-2xl p-8 text-center text-xs text-muted-foreground">
              No hay productos que coincidan con este filtro.
            </div>
          ) : (
            <div className="space-y-5">
              {groupedProducts.map((section) => (
                <section key={section.categoryId} className="space-y-2.5">
                  <div className="flex items-center gap-2">
                    <h4 className="font-display text-xs font-bold uppercase tracking-wider text-primary">
                      {section.categoryName}
                    </h4>
                    <span className="h-px flex-1 bg-white/10" />
                    <span className="text-[10px] font-semibold tabular-nums text-muted-foreground">
                      {section.products.length}
                    </span>
                  </div>

                  <div className="grid gap-3 md:grid-cols-2">
                    {section.products.map((prod) => {
                      const presList = store.presentations
                        .filter((p) => p.menuProductId === prod.id)
                        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0));
                      const isEditingThis = editingProdId === prod.id;
                      return (
                        <div
                          key={prod.id}
                          className={`solid-card rounded-2xl p-3.5 ${
                            isEditingThis
                              ? "border-primary/45 ring-1 ring-primary/30"
                              : prod.isAvailable
                                ? ""
                                : "border-warning/35 opacity-85"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-3">
                              <ProductVisualAvatar
                                imageUrl={prod.imageUrl}
                                name={prod.name}
                                productKind={prod.productKind}
                                allyId={prod.allyId}
                                presentationGroup={presList[0]?.presentationGroup}
                                size="sm"
                              />
                              <div className="min-w-0">
                                <div className="flex flex-wrap items-center gap-1.5">
                                  <p className="truncate font-bold">{prod.name}</p>
                                  {prod.editionTag && (
                                    <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/20 px-1.5 py-0.5 text-[9px] font-bold text-accent">
                                      <Tag className="h-2.5 w-2.5" />
                                      {prod.editionTag}
                                    </span>
                                  )}
                                </div>
                                <p className="text-[11px] text-muted-foreground">
                                  {section.categoryName}
                                  {prod.productKind !== "standard" ? ` · ${prod.productKind}` : ""}
                                </p>
                              </div>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              {isBranchAdmin && (
                                <button
                                  type="button"
                                  disabled={saving}
                                  title={isEditingThis ? "Cerrar edición" : "Editar producto y presentaciones"}
                                  onClick={() => openEditProduct(prod, presList)}
                                  className={`press-response flex h-8 w-8 items-center justify-center rounded-xl ${
                                    isEditingThis
                                      ? "bg-primary text-primary-foreground"
                                      : "bg-secondary text-foreground hover:text-primary"
                                  }`}
                                >
                                  <Pencil className="h-3.5 w-3.5" />
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={saving}
                                title={prod.isAvailable ? "Ocultar del POS" : "Activar en POS"}
                                onClick={() =>
                                  void runAction(
                                    prod.isAvailable ? `${prod.name} oculto del POS` : `${prod.name} visible en POS`,
                                    async () => {
                                      await apiFetch(`/api/v1/branches/${branchId}/products/${prod.id}`, {
                                        method: "PATCH",
                                        body: JSON.stringify({ isAvailable: !prod.isAvailable }),
                                      });
                                    },
                                  )
                                }
                                className={`press-response flex h-8 w-8 items-center justify-center rounded-xl ${
                                  prod.isAvailable
                                    ? "bg-success/15 text-success"
                                    : "bg-warning/20 text-warning"
                                }`}
                              >
                                {prod.isAvailable ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                              </button>
                              <label className="press-response flex cursor-pointer items-center gap-1 rounded-xl bg-secondary px-2 py-1.5 text-[11px] font-semibold text-primary">
                                <ImagePlus className="h-3.5 w-3.5" />
                                <span className="hidden sm:inline">
                                  {uploadingProductId === prod.id ? "..." : "Foto"}
                                </span>
                                <input
                                  type="file"
                                  accept="image/*"
                                  className="hidden"
                                  onChange={(e) => {
                                    const f = e.target.files?.[0];
                                    e.target.value = "";
                                    if (f) {
                                      setPendingCrop({
                                        productId: prod.id,
                                        productName: prod.name,
                                        file: f,
                                      });
                                    }
                                  }}
                                />
                              </label>
                              {isBranchAdmin && (
                                <button
                                  type="button"
                                  disabled={saving}
                                  title="Eliminar producto (requiere contraseña de Administrador)"
                                  onClick={() => {
                                    haptics.tap();
                                    setDeletingProduct(prod);
                                  }}
                                  className="press-response flex h-8 w-8 items-center justify-center rounded-xl bg-destructive/15 text-destructive"
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </button>
                              )}
                            </div>
                          </div>

                          {isEditingThis && isBranchAdmin ? (
                            <div className="mt-3 space-y-3 border-t border-white/10 pt-3 text-xs">
                              <div className="grid gap-2 sm:grid-cols-2">
                                <div>
                                  <label className="mb-1 block text-[11px] text-muted-foreground">
                                    Nombre en Carta POS
                                  </label>
                                  <input
                                    type="text"
                                    value={editProdName}
                                    onChange={(e) => setEditProdName(e.target.value)}
                                    className="w-full rounded-xl border border-white/15 bg-background px-2.5 py-1.5 font-bold"
                                  />
                                </div>
                                <div>
                                  <label className="mb-1 block text-[11px] text-muted-foreground">
                                    Categoría
                                  </label>
                                  <select
                                    value={editProdCatId}
                                    onChange={(e) => setEditProdCatId(e.target.value)}
                                    className="w-full rounded-xl border border-white/15 bg-background px-2.5 py-1.5"
                                  >
                                    {sortedCategories.map((c) => (
                                      <option key={c.id} value={c.id}>
                                        {c.name}
                                      </option>
                                    ))}
                                  </select>
                                </div>
                              </div>

                              <div className="space-y-2">
                                <p className="text-[11px] font-bold text-primary">
                                  Presentaciones, precios y receta
                                </p>
                                {editPresDrafts.map((d, idx) => (
                                  <div
                                    key={d.id}
                                    className={`space-y-1.5 rounded-xl border p-2.5 ${
                                      d.isAvailable
                                        ? "border-white/10 bg-background/60"
                                        : "border-warning/35 bg-warning/5 opacity-80"
                                    }`}
                                  >
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <input
                                        type="text"
                                        value={d.name}
                                        onChange={(e) =>
                                          setEditPresDrafts((prev) =>
                                            prev.map((row, i) =>
                                              i === idx ? { ...row, name: e.target.value } : row,
                                            ),
                                          )
                                        }
                                        className="min-w-28 flex-1 rounded-lg border border-white/15 bg-card px-2 py-1 font-semibold"
                                      />
                                      <select
                                        value={d.presentationGroup}
                                        onChange={(e) =>
                                          setEditPresDrafts((prev) =>
                                            prev.map((row, i) =>
                                              i === idx
                                                ? { ...row, presentationGroup: e.target.value as PresentationGroup }
                                                : row,
                                            ),
                                          )
                                        }
                                        className="rounded-lg border border-white/15 bg-card px-2 py-1"
                                      >
                                        <option value="vaso">vaso</option>
                                        <option value="pinta">pinta</option>
                                        <option value="jarra">jarra</option>
                                        <option value="jirafa">jirafa</option>
                                        <option value="shot">shot</option>
                                        <option value="trago">trago</option>
                                        <option value="coctel">coctel</option>
                                        <option value="botella">botella</option>
                                        <option value="lata">lata</option>
                                        <option value="combo">combo</option>
                                        <option value="comida">comida</option>
                                        <option value="otro">otro</option>
                                      </select>
                                      <input
                                        type="number"
                                        min={0}
                                        value={d.salePrice}
                                        onChange={(e) =>
                                          setEditPresDrafts((prev) =>
                                            prev.map((row, i) =>
                                              i === idx ? { ...row, salePrice: e.target.value } : row,
                                            ),
                                          )
                                        }
                                        className="w-24 rounded-lg border border-white/15 bg-card px-2 py-1 text-right font-bold tabular-nums text-primary"
                                      />
                                      <button
                                        type="button"
                                        title={
                                          d.isAvailable
                                            ? "Visible en POS (clic para ocultar temporalmente)"
                                            : "Oculta en POS (clic para activar)"
                                        }
                                        onClick={() => {
                                          haptics.tap();
                                          setEditPresDrafts((prev) =>
                                            prev.map((row, i) =>
                                              i === idx ? { ...row, isAvailable: !row.isAvailable } : row,
                                            ),
                                          );
                                        }}
                                        className={`press-response flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] font-bold ${
                                          d.isAvailable
                                            ? "bg-success/15 text-success"
                                            : "bg-warning/20 text-warning"
                                        }`}
                                      >
                                        {d.isAvailable ? (
                                          <>
                                            <Eye className="h-3 w-3" />
                                            <span>Visible</span>
                                          </>
                                        ) : (
                                          <>
                                            <EyeOff className="h-3 w-3" />
                                            <span>Oculta</span>
                                          </>
                                        )}
                                      </button>
                                      {editPresDrafts.length > 1 && (
                                        <button
                                          type="button"
                                          disabled={saving}
                                          title="Eliminar presentación"
                                          onClick={() => handleDeletePresentation(d.id, d.name)}
                                          className="flex h-7 w-7 items-center justify-center rounded-lg bg-destructive/15 text-destructive"
                                        >
                                          <Trash2 className="h-3 w-3" />
                                        </button>
                                      )}
                                    </div>

                                    {d.inventoryItemId && (
                                      <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                        <span className="text-muted-foreground">Descuenta:</span>
                                        <input
                                          type="number"
                                          min={0.01}
                                          step="any"
                                          value={d.displayQuantity}
                                          onChange={(e) =>
                                            setEditPresDrafts((prev) =>
                                              prev.map((row, i) =>
                                                i === idx ? { ...row, displayQuantity: e.target.value } : row,
                                              ),
                                            )
                                          }
                                          className="w-16 rounded-lg border border-white/10 bg-card px-1.5 py-1 tabular-nums"
                                        />
                                        <select
                                          value={d.displayUnit}
                                          onChange={(e) =>
                                            setEditPresDrafts((prev) =>
                                              prev.map((row, i) =>
                                                i === idx
                                                  ? { ...row, displayUnit: e.target.value as DisplayUnit }
                                                  : row,
                                              ),
                                            )
                                          }
                                          className="rounded-lg border border-white/10 bg-card px-1.5 py-1"
                                        >
                                          <option value="ml">ml</option>
                                          <option value="L">L</option>
                                          <option value="oz">oz</option>
                                          <option value="g">g</option>
                                          <option value="kg">kg</option>
                                          <option value="unit">und</option>
                                        </select>
                                        <span className="text-muted-foreground">Espuma%:</span>
                                        <input
                                          type="number"
                                          min={0}
                                          max={50}
                                          value={d.pourLossPercent}
                                          onChange={(e) =>
                                            setEditPresDrafts((prev) =>
                                              prev.map((row, i) =>
                                                i === idx ? { ...row, pourLossPercent: e.target.value } : row,
                                              ),
                                            )
                                          }
                                          className="w-14 rounded-lg border border-white/10 bg-card px-1.5 py-1 tabular-nums"
                                        />
                                        <span className="text-muted-foreground">Purga:</span>
                                        <input
                                          type="number"
                                          min={0}
                                          value={d.fixedLossBase}
                                          onChange={(e) =>
                                            setEditPresDrafts((prev) =>
                                              prev.map((row, i) =>
                                                i === idx ? { ...row, fixedLossBase: e.target.value } : row,
                                              ),
                                            )
                                          }
                                          className="w-14 rounded-lg border border-white/10 bg-card px-1.5 py-1 tabular-nums"
                                        />
                                      </div>
                                    )}
                                  </div>
                                ))}
                              </div>

                              <div className="flex justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={() => setEditingProdId(null)}
                                  className="rounded-xl bg-secondary px-3 py-1.5 font-bold text-muted-foreground"
                                >
                                  Cancelar
                                </button>
                                <button
                                  type="button"
                                  disabled={saving || !editProdName.trim()}
                                  onClick={() => handleSaveProductEdits(prod, presList)}
                                  className="press-response flex items-center gap-1 rounded-xl bg-primary px-4 py-1.5 font-bold text-primary-foreground disabled:opacity-50"
                                >
                                  <Save className="h-3.5 w-3.5" />
                                  Guardar Cambios
                                </button>
                              </div>
                            </div>
                          ) : (
                            <div className="mt-3 space-y-1.5">
                              {presList.map((pr) => (
                                <div
                                  key={pr.id}
                                  className={`flex items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-xs ${
                                    pr.isAvailable
                                      ? "bg-background/60"
                                      : "border border-warning/30 bg-warning/5 opacity-75"
                                  }`}
                                >
                                  <div className="min-w-0">
                                    <span className="font-semibold">{pr.name}</span>
                                    {!pr.isAvailable && (
                                      <span className="ml-1.5 rounded bg-warning/20 px-1.5 py-0.5 text-[10px] font-bold text-warning">
                                        Oculta en POS
                                      </span>
                                    )}
                                    {pr.recipes[0] && (
                                      <span className="ml-1.5 text-[11px] text-muted-foreground">
                                        ({pr.recipes[0].displayQuantity} {pr.recipes[0].displayUnit}
                                        {pr.recipes[0].pourLossPercent > 0 || pr.recipes[0].fixedLossBase > 0
                                          ? ` · espuma ${pr.recipes[0].pourLossPercent}%${pr.recipes[0].fixedLossBase > 0 ? ` + ${pr.recipes[0].fixedLossBase}ml` : ""}`
                                          : ""}
                                        )
                                      </span>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <button
                                      type="button"
                                      disabled={saving}
                                      title={
                                        pr.isAvailable
                                          ? "Ocultar presentación del POS"
                                          : "Activar presentación en POS"
                                      }
                                      onClick={() =>
                                        void runAction(
                                          pr.isAvailable
                                            ? `${prod.name} (${pr.name}) oculta del POS`
                                            : `${prod.name} (${pr.name}) visible en POS`,
                                          async () => {
                                            await apiFetch(
                                              `/api/v1/branches/${branchId}/presentations/${pr.id}`,
                                              {
                                                method: "PATCH",
                                                body: JSON.stringify({ isAvailable: !pr.isAvailable }),
                                              },
                                            );
                                          },
                                        )
                                      }
                                      className={`press-response flex h-7 w-7 items-center justify-center rounded-lg ${
                                        pr.isAvailable
                                          ? "bg-success/15 text-success"
                                          : "bg-warning/20 text-warning"
                                      }`}
                                    >
                                      {pr.isAvailable ? (
                                        <Eye className="h-3.5 w-3.5" />
                                      ) : (
                                        <EyeOff className="h-3.5 w-3.5" />
                                      )}
                                    </button>
                                    <input
                                      key={`${pr.id}:${pr.salePrice}`}
                                      type="number"
                                      min={0}
                                      defaultValue={pr.salePrice}
                                      onBlur={(e) => {
                                        const v = Number(e.target.value);
                                        if (v >= 0 && v !== pr.salePrice) {
                                          void runAction(`Precio actualizado a ${formatCOP(v)}`, async () => {
                                            await apiFetch(
                                              `/api/v1/branches/${branchId}/presentations/${pr.id}`,
                                              {
                                                method: "PATCH",
                                                body: JSON.stringify({ salePrice: v }),
                                              },
                                            );
                                          });
                                        }
                                      }}
                                      className="w-24 rounded-lg border border-white/10 bg-card px-2 py-1 text-right font-bold tabular-nums text-primary"
                                    />
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {deletingProduct && isBranchAdmin && (
        <DeleteWithPasswordModal
          title="Eliminar producto de Carta"
          itemName={deletingProduct.name}
          description="El producto y sus presentaciones dejarán de aparecer en la Carta y en el POS. Las ventas pasadas se conservan intactas."
          endpoint={`/api/v1/branches/${branchId}/products/${deletingProduct.id}/delete`}
          onClose={() => setDeletingProduct(null)}
          onDeleted={async () => {
            const name = deletingProduct.name;
            setEditingProdId(null);
            await store.refresh();
            toast({
              kind: "info",
              title: "Producto eliminado",
              description: `${name} fue retirado de la carta.`,
            });
          }}
        />
      )}
      {pendingCrop && (
        <ImageCropModal
          file={pendingCrop.file}
          title={`Ajustar foto · ${pendingCrop.productName}`}
          defaultAspect="1:1"
          defaultFitMode="cover"
          onCancel={() => setPendingCrop(null)}
          onConfirm={async (cropped) => {
            await handleUploadImage(pendingCrop.productId, cropped);
            setPendingCrop(null);
          }}
        />
      )}
    </div>
  );
}
