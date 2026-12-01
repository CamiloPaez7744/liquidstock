import { useMemo, useState } from "react";
import { Eye, EyeOff, ImagePlus, Pencil, Plus, Save, Search, Tag, Trash2, X } from "lucide-react";
import type {
  DisplayUnit,
  MenuProduct,
  PresentationGroup,
  ProductPresentation,
} from "@liquistock/domain";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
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
  inventoryItemId: string;
  displayQuantity: string;
  displayUnit: DisplayUnit;
  pourLossPercent: string;
  fixedLossBase: string;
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
  const [saving, setSaving] = useState(false);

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

  const standardProducts = useMemo(() => {
    const q = search.trim().toLowerCase();
    return store.menuProducts.filter((p) => {
      if (selectedCatId !== "all" && p.categoryId !== selectedCatId) return false;
      if (q && !p.name.toLowerCase().includes(q) && !(p.editionTag ?? "").toLowerCase().includes(q)) {
        return false;
      }
      return true;
    });
  }, [store.menuProducts, search, selectedCatId]);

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
    void runAction(`Presentación "${newPresName.trim()}" añadida`, async () => {
      await apiFetch(`/api/v1/branches/${branchId}/presentations`, {
        method: "POST",
        body: JSON.stringify({
          menuProductId: effectivePresProductId,
          name: newPresName.trim(),
          shortLabel: newPresName.trim().slice(0, 14),
          presentationGroup: newPresGroup,
          salePrice: Number(newPresPrice) || 0,
          recipes: effectivePresInvId
            ? [
                {
                  inventoryItemId: effectivePresInvId,
                  displayUnit: newPresUnit,
                  displayQuantity: Math.max(0.001, Number(newPresQty) || 1),
                  pourLossPercent: selectedPresSupportsFoam ? Number(newPresFoamPct) || 0 : 0,
                  fixedLossBase: selectedPresSupportsFoam ? Number(newPresPurgeMl) || 0 : 0,
                },
              ]
            : [],
        }),
      });
      setShowAddPres(false);
    });
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-display text-base font-bold">Carta, Precios y Fotos del POS</h3>
          <p className="text-xs text-muted-foreground">
            Edita precios al salir del campo, o usa <strong>Editar</strong> (Admin) para cambiar nombre, categoría, recetas o eliminar.
          </p>
        </div>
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
      </div>

      {showAddPres && (
        <div className="solid-card space-y-3 rounded-2xl border-primary/30 p-4">
          <p className="flex items-center gap-1.5 text-sm font-bold text-primary">
            <Plus className="h-4 w-4" />
            Nueva Presentación en Producto Existente (ej. Jarra 1.5L, Jirafa 3L, Shot 2oz)
          </p>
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
            {selectedPresSupportsFoam && (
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
          {store.categories.map((cat) => (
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

      {standardProducts.length === 0 ? (
        <div className="solid-card rounded-2xl p-8 text-center text-xs text-muted-foreground">
          No hay productos que coincidan con este filtro.
        </div>
      ) : (
        <div className="grid gap-3 md:grid-cols-2">
          {standardProducts.map((prod) => {
            const presList = store.presentations.filter((p) => p.menuProductId === prod.id);
            const catName = store.categories.find((c) => c.id === prod.categoryId)?.name ?? "";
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
                        {catName}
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
                          if (f) void handleUploadImage(prod.id, f);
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

                {/* Editor completo en línea para el Administrador */}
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
                          {store.categories.map((c) => (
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
                          className="space-y-1.5 rounded-xl border border-white/10 bg-background/60 p-2.5"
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
                        className="flex items-center justify-between gap-2 rounded-xl bg-background/60 px-2.5 py-2 text-xs"
                      >
                        <div className="min-w-0">
                          <span className="font-semibold">{pr.name}</span>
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
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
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
    </div>
  );
}
