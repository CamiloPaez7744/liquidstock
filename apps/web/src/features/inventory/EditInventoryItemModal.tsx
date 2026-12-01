import { useState } from "react";
import { Pencil, Save, Trash2, X } from "lucide-react";
import type { InventoryItem, PurchasePresentation } from "@liquistock/domain";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import { haptics } from "../../shared/lib/haptics.js";

export function EditInventoryItemModal({
  branchId,
  item,
  purchasePresentations,
  onClose,
  onSaved,
}: {
  branchId: string;
  item: InventoryItem;
  purchasePresentations: PurchasePresentation[];
  onClose: () => void;
  onSaved: (message: string) => Promise<void>;
}) {
  const [name, setName] = useState(item.name);
  const [sku, setSku] = useState(item.sku ?? "");
  const [minStockBase, setMinStockBase] = useState(String(item.minStockBase));
  const [defaultPourLossPercent, setDefaultPourLossPercent] = useState(
    String(item.defaultPourLossPercent),
  );
  const [isKeg, setIsKeg] = useState(item.isKeg);
  const [avgUnitCostBase, setAvgUnitCostBase] = useState(
    String(Math.round(item.avgUnitCostBase * 10000) / 10000),
  );
  const [syncLinkedProductName, setSyncLinkedProductName] = useState(true);

  const [formatDrafts, setFormatDrafts] = useState(
    purchasePresentations.map((pp) => ({
      id: pp.id,
      name: pp.name,
      factorToBase: String(pp.factorToBase),
      lastPurchaseCost: pp.lastPurchaseCost != null ? String(pp.lastPurchaseCost) : "",
    })),
  );

  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSaveItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || saving) return;
    setError(null);
    setSaving(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/inventory/items/${item.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: name.trim(),
          sku: sku.trim() || null,
          minStockBase: Math.max(0, Number(minStockBase) || 0),
          defaultPourLossPercent: Math.max(0, Math.min(100, Number(defaultPourLossPercent) || 0)),
          isKeg: item.baseUnit === "ml" ? isKeg : false,
          avgUnitCostBase: Math.max(0, Number(avgUnitCostBase) || 0),
          syncLinkedProductName,
        }),
      });

      // Save modified purchase formats too
      for (const draft of formatDrafts) {
        const orig = purchasePresentations.find((p) => p.id === draft.id);
        if (!orig) continue;
        const nextFactor = Number(draft.factorToBase);
        const nextCost = draft.lastPurchaseCost.trim() === "" ? null : Number(draft.lastPurchaseCost);
        if (
          draft.name.trim() &&
          nextFactor > 0 &&
          (draft.name.trim() !== orig.name ||
            nextFactor !== orig.factorToBase ||
            nextCost !== (orig.lastPurchaseCost ?? null))
        ) {
          await apiFetch(
            `/api/v1/branches/${branchId}/inventory/items/${item.id}/purchase-presentations/${draft.id}`,
            {
              method: "PATCH",
              body: JSON.stringify({
                name: draft.name.trim(),
                factorToBase: nextFactor,
                lastPurchaseCost: nextCost,
              }),
            },
          );
        }
      }

      haptics.success();
      await onSaved(`Insumo "${name.trim()}" actualizado`);
      onClose();
    } catch (err) {
      haptics.blocked();
      setError(err instanceof Error ? err.message : "No se pudieron guardar los cambios.");
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteFormat = async (ppId: string) => {
    setError(null);
    setSaving(true);
    try {
      await apiFetch(
        `/api/v1/branches/${branchId}/inventory/items/${item.id}/purchase-presentations/${ppId}`,
        { method: "DELETE" },
      );
      setFormatDrafts((prev) => prev.filter((p) => p.id !== ppId));
      haptics.success();
      await onSaved("Formato de compra eliminado");
    } catch (err) {
      haptics.blocked();
      setError(err instanceof Error ? err.message : "No se pudo eliminar el formato.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="solid-card flex max-h-[90dvh] w-full max-w-lg flex-col overflow-hidden rounded-3xl border-primary/35 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-primary/15 text-primary">
              <Pencil className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold">Editar Insumo / Stock</h3>
              <p className="text-xs text-muted-foreground">
                Unidad base: <strong>{item.baseUnit}</strong>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="press-response flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-muted-foreground hover:text-foreground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={(e) => void handleSaveItem(e)} className="flex-1 space-y-4 overflow-y-auto p-5 text-xs">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="sm:col-span-2">
              <label className="mb-1 block font-semibold text-foreground">Nombre *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full rounded-xl border border-white/15 bg-background px-3 py-2 text-sm font-bold"
              />
              <label className="mt-1.5 inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-muted-foreground">
                <input
                  type="checkbox"
                  checked={syncLinkedProductName}
                  onChange={(e) => setSyncLinkedProductName(e.target.checked)}
                  className="h-3.5 w-3.5 accent-primary"
                />
                Actualizar también el nombre del producto vinculado en Carta POS
              </label>
            </div>

            <div>
              <label className="mb-1 block text-muted-foreground">SKU / Código (opcional)</label>
              <input
                type="text"
                value={sku}
                onChange={(e) => setSku(e.target.value)}
                placeholder="Ej. CERV-IPA-01"
                className="w-full rounded-xl border border-white/15 bg-background px-3 py-2"
              />
            </div>

            <div>
              <label className="mb-1 block text-muted-foreground">
                Stock mínimo alerta ({item.baseUnit})
              </label>
              <input
                type="number"
                min={0}
                step="any"
                value={minStockBase}
                onChange={(e) => setMinStockBase(e.target.value)}
                className="w-full rounded-xl border border-white/15 bg-background px-3 py-2 font-bold tabular-nums"
              />
            </div>

            <div>
              <label className="mb-1 block text-muted-foreground">% Merma / espuma por defecto</label>
              <input
                type="number"
                min={0}
                max={100}
                step="0.5"
                value={defaultPourLossPercent}
                onChange={(e) => setDefaultPourLossPercent(e.target.value)}
                className="w-full rounded-xl border border-white/15 bg-background px-3 py-2 tabular-nums"
              />
            </div>

            <div>
              <label className="mb-1 block text-muted-foreground">
                Costo promedio por 1 {item.baseUnit} (COP)
              </label>
              <input
                type="number"
                min={0}
                step="any"
                value={avgUnitCostBase}
                onChange={(e) => setAvgUnitCostBase(e.target.value)}
                className="w-full rounded-xl border border-white/15 bg-background px-3 py-2 tabular-nums"
              />
            </div>
          </div>

          {item.baseUnit === "ml" && (
            <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-white/10 bg-background/60 px-3 py-2.5 font-semibold">
              <input
                type="checkbox"
                checked={isKeg}
                onChange={(e) => setIsKeg(e.target.checked)}
                className="h-4 w-4 accent-primary"
              />
              Es barril de cerveza artesanal (muestra pintas estimadas y control de espuma)
            </label>
          )}

          {formatDrafts.length > 0 && (
            <div className="space-y-2 rounded-xl border border-white/10 bg-background/50 p-3">
              <p className="font-bold text-foreground">Formatos de compra</p>
              <div className="space-y-2">
                {formatDrafts.map((f, idx) => (
                  <div key={f.id} className="grid grid-cols-12 items-center gap-1.5">
                    <input
                      type="text"
                      value={f.name}
                      onChange={(e) =>
                        setFormatDrafts((prev) =>
                          prev.map((row, i) => (i === idx ? { ...row, name: e.target.value } : row)),
                        )
                      }
                      placeholder="Nombre"
                      className="col-span-5 rounded-lg border border-white/15 bg-card px-2 py-1.5"
                    />
                    <input
                      type="number"
                      min={0.1}
                      step="any"
                      value={f.factorToBase}
                      onChange={(e) =>
                        setFormatDrafts((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, factorToBase: e.target.value } : row,
                          ),
                        )
                      }
                      title={`Equivalencia en ${item.baseUnit}`}
                      className="col-span-3 rounded-lg border border-white/15 bg-card px-2 py-1.5 text-right tabular-nums"
                    />
                    <input
                      type="number"
                      min={0}
                      value={f.lastPurchaseCost}
                      onChange={(e) =>
                        setFormatDrafts((prev) =>
                          prev.map((row, i) =>
                            i === idx ? { ...row, lastPurchaseCost: e.target.value } : row,
                          ),
                        )
                      }
                      placeholder="Costo"
                      className="col-span-3 rounded-lg border border-white/15 bg-card px-2 py-1.5 text-right tabular-nums"
                    />
                    <button
                      type="button"
                      disabled={saving}
                      title="Eliminar formato"
                      onClick={() => void handleDeleteFormat(f.id)}
                      className="col-span-1 flex h-8 items-center justify-center rounded-lg bg-destructive/15 text-destructive"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
              <p className="text-[10px] text-muted-foreground">
                Columnas: Nombre del empaque · Factor en {item.baseUnit} · Último costo (COP)
              </p>
            </div>
          )}

          {error && (
            <p className="rounded-xl border border-destructive/40 bg-destructive/15 px-3 py-2 font-semibold text-destructive">
              {error}
            </p>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="press-response rounded-xl bg-secondary px-4 py-2.5 font-bold text-muted-foreground"
            >
              Cancelar
            </button>
            <button
              type="submit"
              disabled={saving || !name.trim()}
              className="press-response flex items-center gap-1.5 rounded-xl bg-primary px-5 py-2.5 font-bold text-primary-foreground disabled:opacity-50"
            >
              <Save className="h-4 w-4" />
              {saving ? "Guardando..." : "Guardar Cambios"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
