import { useMemo, useState } from "react";
import { Pencil, Plus, Sparkles, Trash2 } from "lucide-react";
import { isPromotionEligibleAt, type PromotionRule } from "@liquistock/domain";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { formatCOP, getCurrentIsoDayAndTime } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import { NewPromotionModal } from "../settings/NewPromotionModal.js";

type StoreType = ReturnType<typeof useLiquiStock>;

export function PromotionsTab({
  store,
  branchId,
  canEdit,
}: {
  store: StoreType;
  branchId: string;
  canEdit: boolean;
}) {
  const { toast } = useFeedback();
  const [saving, setSaving] = useState(false);
  const [showPromoModal, setShowPromoModal] = useState(false);
  const [editingPromo, setEditingPromo] = useState<PromotionRule | null>(null);
  const [confirmDeletePromoId, setConfirmDeletePromoId] = useState<string | null>(null);

  const { isoDay, hhmm, yyyymmdd } = getCurrentIsoDayAndTime();

  const summary = useMemo(() => {
    let activeNow = 0;
    let enabled = 0;
    let paused = 0;
    for (const rule of store.promotionRules) {
      if (rule.isActive) {
        enabled += 1;
        if (
          isPromotionEligibleAt(rule, {
            isoDayOfWeek: isoDay,
            currentTimeHHMM: hhmm,
            currentDateYYYYMMDD: yyyymmdd,
          })
        ) {
          activeNow += 1;
        }
      } else {
        paused += 1;
      }
    }
    return { activeNow, enabled, paused };
  }, [store.promotionRules, isoDay, hhmm, yyyymmdd]);

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setSaving(true);
    try {
      await fn();
      haptics.success();
      await store.refresh();
      toast({ kind: "success", title: "Cambio guardado", description: label });
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "Atención",
        description: err instanceof Error ? err.message : "No se pudo guardar el cambio",
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <section className="solid-card space-y-4 rounded-2xl p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-5 w-5 text-success" />
            <div>
              <h3 className="font-display text-base font-bold">Promociones de la Sucursal</h3>
              <p className="text-xs text-muted-foreground">
                Reglas automáticas (2x1, Happy Hour, descuentos por horario) o manuales al cobrar.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {store.promotionRules.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                <span className="rounded-full bg-success/15 px-2.5 py-1 text-success">
                  Vigentes ahora: {summary.activeNow}
                </span>
                <span className="rounded-full bg-primary/15 px-2.5 py-1 text-primary">
                  Activas: {summary.enabled}
                </span>
                {summary.paused > 0 && (
                  <span className="rounded-full bg-secondary px-2.5 py-1 text-muted-foreground">
                    Pausadas: {summary.paused}
                  </span>
                )}
              </div>
            )}
            {canEdit && (
              <button
                type="button"
                onClick={() => {
                  haptics.tap();
                  setEditingPromo(null);
                  setShowPromoModal(true);
                }}
                className="press-response flex min-h-10 items-center gap-1.5 rounded-xl bg-success px-3.5 text-xs font-bold text-primary-foreground"
              >
                <Plus className="h-4 w-4" />
                Nueva Promo
              </button>
            )}
          </div>
        </div>

        {store.promotionRules.length === 0 ? (
          <p className="rounded-xl border border-dashed border-white/10 p-6 text-center text-xs text-muted-foreground">
            Aún no tienes promociones creadas. Crea una regla 2x1, Happy Hour o descuento especial.
          </p>
        ) : (
          <div className="space-y-2.5">
            {store.promotionRules.map((rule) => {
              const modeLabel =
                rule.applicationMode === "manual_at_checkout" ? "Manual al cobrar" : "Automática";
              const eligibleNow =
                rule.isActive &&
                isPromotionEligibleAt(rule, {
                  isoDayOfWeek: isoDay,
                  currentTimeHHMM: hhmm,
                  currentDateYYYYMMDD: yyyymmdd,
                });
              const mechanic =
                rule.ruleType === "bxgy"
                  ? `Lleva ${rule.config.buyQty ?? 2} · Paga ${rule.config.payQty ?? 1}`
                  : rule.ruleType === "percentage_discount"
                    ? `-${rule.config.percent ?? 0}%${(rule.config.minQuantity ?? 1) > 1 ? ` (desde ${rule.config.minQuantity}+)` : ""}`
                    : rule.ruleType === "fixed_discount"
                      ? `-${formatCOP(rule.config.fixedAmount ?? 0)}/und`
                      : `Precio fijo ${formatCOP(rule.config.fixedUnitPrice ?? 0)}`;
              const scopeTargetLabel =
                rule.scopeType === "category"
                  ? (store.categories.find((c) => c.id === rule.targetId)?.name ?? "Categoría")
                  : rule.scopeType === "product"
                    ? (store.menuProducts.find((p) => p.id === rule.targetId)?.name ?? "Producto")
                    : rule.scopeType === "presentation"
                      ? (() => {
                          const pr = store.presentations.find((x) => x.id === rule.targetId);
                          const prod = pr
                            ? store.menuProducts.find((p) => p.id === pr.menuProductId)
                            : null;
                          return pr ? `${prod?.name ?? ""} · ${pr.name}`.trim() : "Presentación";
                        })()
                      : "Toda la carta";
              const groupFilterLabel =
                rule.config.presentationNames && rule.config.presentationNames.length > 0
                  ? `Solo: ${rule.config.presentationNames.join(", ")}`
                  : rule.config.presentationGroups && rule.config.presentationGroups.length > 0
                    ? `Solo: ${rule.config.presentationGroups.join(", ")}`
                    : null;

              return (
                <div
                  key={rule.id}
                  className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3.5 ${
                    rule.isActive
                      ? "border-white/10 bg-background/50"
                      : "border-white/5 bg-background/30 opacity-75"
                  }`}
                >
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="text-sm font-bold">{rule.name}</p>
                      <span
                        className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                          rule.applicationMode === "manual_at_checkout"
                            ? "bg-accent/20 text-accent"
                            : "bg-primary/15 text-primary"
                        }`}
                      >
                        {modeLabel}
                      </span>
                      {eligibleNow && (
                        <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10px] font-bold text-success">
                          Vigente ahora
                        </span>
                      )}
                      {groupFilterLabel && (
                        <span className="rounded-full bg-success/15 px-2 py-0.5 text-[10px] font-bold capitalize text-success">
                          {groupFilterLabel}
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {scopeTargetLabel} · {mechanic} · {rule.startTime ?? "00:00"}–
                      {rule.endTime ?? "23:59"}
                      {rule.validFrom || rule.validUntil
                        ? ` · ${rule.validFrom ?? "…"} a ${rule.validUntil ?? "…"}`
                        : ""}
                    </p>
                  </div>
                  {canEdit ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() =>
                          void runAction(
                            `Promoción ${!rule.isActive ? "activada" : "desactivada"}`,
                            async () => {
                              await apiFetch(
                                `/api/v1/branches/${branchId}/promotions/${rule.id}`,
                                {
                                  method: "PATCH",
                                  body: JSON.stringify({ isActive: !rule.isActive }),
                                },
                              );
                            },
                          )
                        }
                        className={`press-response rounded-xl px-3 py-1.5 text-xs font-bold ${
                          rule.isActive
                            ? "bg-success/20 text-success"
                            : "bg-secondary text-muted-foreground"
                        }`}
                      >
                        {rule.isActive ? "ACTIVA" : "INACTIVA"}
                      </button>

                      <button
                        type="button"
                        disabled={saving}
                        title="Editar promoción"
                        onClick={() => {
                          haptics.tap();
                          setEditingPromo(rule);
                          setShowPromoModal(true);
                        }}
                        className="press-response flex h-9 w-9 items-center justify-center rounded-xl bg-secondary text-foreground"
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </button>

                      {confirmDeletePromoId === rule.id ? (
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() =>
                            void runAction(`Promoción "${rule.name}" eliminada`, async () => {
                              await apiFetch(
                                `/api/v1/branches/${branchId}/promotions/${rule.id}`,
                                { method: "DELETE" },
                              );
                              setConfirmDeletePromoId(null);
                            })
                          }
                          className="press-response rounded-xl bg-destructive px-2.5 py-1.5 text-xs font-bold text-white"
                        >
                          ¿Eliminar?
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={saving}
                          title="Eliminar promoción"
                          onClick={() => {
                            haptics.tap();
                            setConfirmDeletePromoId(rule.id);
                          }}
                          className="press-response flex h-9 w-9 items-center justify-center rounded-xl bg-destructive/15 text-destructive"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  ) : (
                    <span
                      className={`rounded-xl px-3 py-1.5 text-xs font-bold ${
                        rule.isActive
                          ? "bg-success/15 text-success"
                          : "bg-secondary text-muted-foreground"
                      }`}
                    >
                      {rule.isActive ? "ACTIVA" : "INACTIVA"}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {showPromoModal && canEdit && (
        <NewPromotionModal
          branchId={branchId}
          categories={store.categories}
          products={store.menuProducts}
          presentations={store.presentations}
          editingRule={editingPromo}
          onClose={() => {
            setShowPromoModal(false);
            setEditingPromo(null);
          }}
          onCreated={async () => {
            const wasEditing = Boolean(editingPromo);
            setShowPromoModal(false);
            setEditingPromo(null);
            await store.refresh();
            toast({
              kind: "success",
              title: wasEditing ? "Promoción actualizada" : "Promoción creada",
              description: wasEditing
                ? "Los cambios ya aplican en el POS."
                : "Ya está disponible en el POS.",
            });
          }}
        />
      )}
    </>
  );
}
