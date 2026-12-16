import { useState } from "react";
import { Clock, Store } from "lucide-react";
import type { OperatingScheduleSlot } from "@liquistock/domain";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { ScheduleSlotsEditor } from "../../shared/components/ScheduleSlotsEditor.js";
import { haptics } from "../../shared/lib/haptics.js";

type StoreType = ReturnType<typeof useLiquiStock>;

export function AlliesTab({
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
  const [allyName, setAllyName] = useState("");
  const [allyOpen, setAllyOpen] = useState("12:00");
  const [allyClose, setAllyClose] = useState("23:00");
  const [editingAllySchedulesId, setEditingAllySchedulesId] = useState<string | null>(null);
  const [allyScheduleDraft, setAllyScheduleDraft] = useState<OperatingScheduleSlot[]>([]);

  const openCount = store.allies.filter((a) => !a.isTemporarilyClosed).length;
  const closedCount = store.allies.length - openCount;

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

  const handleCreateAlly = () => {
    if (!allyName.trim() || !canEdit) return;
    void runAction(`Aliado "${allyName.trim()}" creado`, async () => {
      await apiFetch(`/api/v1/branches/${branchId}/allies`, {
        method: "POST",
        body: JSON.stringify({
          name: allyName.trim(),
          openTime: allyOpen,
          closeTime: allyClose,
        }),
      });
      setAllyName("");
    });
  };

  return (
    <section className="solid-card space-y-4 rounded-2xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Store className="h-5 w-5 text-warning" />
          <div>
            <h3 className="font-display text-base font-bold">
              Locales Aliados y Horarios de Atención
            </h3>
            <p className="text-xs text-muted-foreground">
              Cuando un aliado cierra o se marca cerrado, sus combos se ocultan automáticamente del POS.
            </p>
          </div>
        </div>
        {store.allies.length > 0 && (
          <div className="flex items-center gap-1.5 text-[11px] font-bold">
            <span className="rounded-full bg-success/15 px-2.5 py-1 text-success">
              Abiertos: {openCount}
            </span>
            {closedCount > 0 && (
              <span className="rounded-full bg-destructive/15 px-2.5 py-1 text-destructive">
                Cerrados: {closedCount}
              </span>
            )}
          </div>
        )}
      </div>

      <div className="space-y-3">
        {store.allies.length === 0 && (
          <p className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-muted-foreground">
            Aún no has agregado locales aliados. Registra uno abajo si vendes comida de un vecino o
            combos mixtos.
          </p>
        )}
        {store.allies.map((ally) => {
          const isEditingSched = editingAllySchedulesId === ally.id;
          const slotCount = ally.operatingSchedules?.length ?? 0;
          return (
            <div
              key={ally.id}
              className="space-y-2.5 rounded-xl border border-white/10 bg-background/50 p-3.5"
            >
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="font-bold">{ally.name}</p>
                  <p className="text-xs text-muted-foreground">
                    {slotCount > 0
                      ? `${slotCount} franja(s) horaria(s) configurada(s)`
                      : `Horario simple: ${ally.operatingSchedule?.openTime ?? "00:00"} – ${ally.operatingSchedule?.closeTime ?? "23:59"}`}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {canEdit && (
                    <button
                      type="button"
                      onClick={() => {
                        haptics.tap();
                        if (isEditingSched) {
                          setEditingAllySchedulesId(null);
                        } else {
                          setEditingAllySchedulesId(ally.id);
                          setAllyScheduleDraft(
                            ally.operatingSchedules && ally.operatingSchedules.length > 0
                              ? ally.operatingSchedules
                              : [
                                  {
                                    daysOfWeek: ally.operatingSchedule?.daysOfWeek ?? [
                                      1, 2, 3, 4, 5, 6, 7,
                                    ],
                                    openTime: ally.operatingSchedule?.openTime ?? "17:00",
                                    closeTime: ally.operatingSchedule?.closeTime ?? "23:30",
                                    label: "Horario regular",
                                  },
                                ],
                          );
                        }
                      }}
                      className="press-response flex items-center gap-1 rounded-xl bg-secondary px-3 py-2 text-xs font-bold text-primary"
                    >
                      <Clock className="h-3.5 w-3.5" />
                      {isEditingSched ? "Ocultar horarios" : "Horarios / Madrugadas"}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={saving || !canEdit}
                    onClick={() =>
                      void runAction(
                        ally.isTemporarilyClosed
                          ? `${ally.name} ahora está ABIERTO`
                          : `${ally.name} marcado CERRADO (oculto en POS)`,
                        async () => {
                          await apiFetch(`/api/v1/branches/${branchId}/allies/${ally.id}`, {
                            method: "PATCH",
                            body: JSON.stringify({
                              isTemporarilyClosed: !ally.isTemporarilyClosed,
                            }),
                          });
                        },
                      )
                    }
                    className={`press-response rounded-xl px-3.5 py-2 text-xs font-bold disabled:opacity-60 ${
                      ally.isTemporarilyClosed
                        ? "bg-destructive text-white"
                        : "bg-success/20 text-success"
                    }`}
                  >
                    {ally.isTemporarilyClosed ? "CERRADO (Oculto en POS)" : "ABIERTO (Visible)"}
                  </button>
                </div>
              </div>

              {isEditingSched && canEdit && (
                <div className="space-y-2.5 border-t border-white/10 pt-3">
                  <ScheduleSlotsEditor
                    slots={allyScheduleDraft}
                    onChange={setAllyScheduleDraft}
                    disabled={!canEdit}
                    title={`Franjas horarias de ${ally.name}`}
                    hint="Soporta horarios distintos entre semana, madrugadas de fin de semana y fechas especiales."
                  />
                  <div className="flex justify-end">
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() =>
                        void runAction(`Horarios de ${ally.name} guardados`, async () => {
                          await apiFetch(`/api/v1/branches/${branchId}/allies/${ally.id}`, {
                            method: "PATCH",
                            body: JSON.stringify({ operatingSchedules: allyScheduleDraft }),
                          });
                          setEditingAllySchedulesId(null);
                        })
                      }
                      className="press-response rounded-xl bg-primary px-4 py-2 text-xs font-bold text-primary-foreground"
                    >
                      Guardar Horarios del Aliado
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {canEdit && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-warning/20 bg-warning/5 p-3">
          <input
            type="text"
            placeholder="Nuevo aliado (ej. Salchipapas Don Lucho)"
            value={allyName}
            onChange={(e) => setAllyName(e.target.value)}
            className="min-w-52 flex-1 rounded-xl border border-white/15 bg-background px-3 py-2 text-xs"
          />
          <input
            type="time"
            value={allyOpen}
            onChange={(e) => setAllyOpen(e.target.value)}
            className="rounded-xl border border-white/15 bg-background px-2 py-2 text-xs"
          />
          <span className="text-xs text-muted-foreground">a</span>
          <input
            type="time"
            value={allyClose}
            onChange={(e) => setAllyClose(e.target.value)}
            className="rounded-xl border border-white/15 bg-background px-2 py-2 text-xs"
          />
          <button
            type="button"
            disabled={saving || !allyName.trim()}
            onClick={handleCreateAlly}
            className="press-response rounded-xl bg-warning px-4 py-2 text-xs font-bold text-primary-foreground disabled:opacity-50"
          >
            + Agregar Aliado
          </button>
        </div>
      )}
    </section>
  );
}
