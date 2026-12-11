import { useCallback, useEffect, useState } from "react";
import {
  Archive,
  Check,
  FolderPlus,
  Pencil,
  Plus,
  RotateCcw,
  Tag,
  Trash2,
  X,
} from "lucide-react";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { haptics } from "../../shared/lib/haptics.js";
import {
  CATEGORY_COLOR_META,
  getCategoryColorClasses,
  type FinanceCategoriesResponse,
  type FinanceCategoryColor,
  type FinanceCategoryDirection,
  type FinanceCategoryNode,
} from "./finance.types.js";

export function FinanceCategoriesManager({
  branchId,
  canEdit = true,
  onCategoriesChanged,
}: {
  branchId: string;
  canEdit?: boolean;
  onCategoriesChanged?: () => Promise<void> | void;
}) {
  const { toast } = useFeedback();
  const [direction, setDirection] = useState<FinanceCategoryDirection>("expense");
  const [data, setData] = useState<FinanceCategoriesResponse | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);

  // Create root category
  const [newRootName, setNewRootName] = useState("");
  const [newRootColor, setNewRootColor] = useState<FinanceCategoryColor>("amber");

  // Create subcategory inside a parent
  const [addingSubParentId, setAddingSubParentId] = useState<string | null>(null);
  const [newSubName, setNewSubName] = useState("");

  // Inline rename / color edit
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState("");
  const [editColor, setEditColor] = useState<FinanceCategoryColor>("cyan");

  const loadCategories = useCallback(async () => {
    try {
      const res = await apiFetch<FinanceCategoriesResponse>(
        `/api/v1/branches/${branchId}/finance/categories?includeInactive=${showArchived ? "true" : "false"}`,
      );
      setData(res);
    } catch (err) {
      toast({
        kind: "error",
        title: "No se pudieron cargar las categorías",
        description: err instanceof Error ? err.message : "Error de conexión",
      });
    }
  }, [branchId, showArchived, toast]);

  useEffect(() => {
    void loadCategories();
  }, [loadCategories]);

  const tree: FinanceCategoryNode[] =
    direction === "expense" ? (data?.expenseCategories ?? []) : (data?.incomeCategories ?? []);

  const handleCreateRoot = async () => {
    if (!newRootName.trim()) {
      toast({ kind: "error", title: "Nombre requerido", description: "Escribe el nombre de la categoría." });
      return;
    }
    setBusy(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/finance/categories`, {
        method: "POST",
        body: JSON.stringify({
          direction,
          parentId: null,
          name: newRootName.trim(),
          colorToken: newRootColor,
        }),
      });
      haptics.success();
      setNewRootName("");
      toast({ kind: "success", title: "Categoría creada", description: newRootName.trim() });
      await Promise.all([loadCategories(), onCategoriesChanged?.()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo crear",
        description: err instanceof Error ? err.message : "Error creando la categoría",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSub = async (parent: FinanceCategoryNode) => {
    if (!newSubName.trim()) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/finance/categories`, {
        method: "POST",
        body: JSON.stringify({
          direction,
          parentId: parent.id,
          name: newSubName.trim(),
          colorToken: parent.colorToken,
        }),
      });
      haptics.success();
      setNewSubName("");
      setAddingSubParentId(null);
      toast({
        kind: "success",
        title: "Subcategoría creada",
        description: `${parent.name} / ${newSubName.trim()}`,
      });
      await Promise.all([loadCategories(), onCategoriesChanged?.()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo crear",
        description: err instanceof Error ? err.message : "Error creando subcategoría",
      });
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (node: FinanceCategoryNode) => {
    setEditingId(node.id);
    setEditName(node.name);
    setEditColor(node.colorToken);
  };

  const handleSaveEdit = async (node: FinanceCategoryNode) => {
    if (!editName.trim()) return;
    setBusy(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/finance/categories/${node.id}`, {
        method: "PATCH",
        body: JSON.stringify({
          name: editName.trim(),
          ...(node.parentId === null ? { colorToken: editColor } : {}),
        }),
      });
      haptics.success();
      setEditingId(null);
      toast({ kind: "success", title: "Etiqueta actualizada", description: editName.trim() });
      await Promise.all([loadCategories(), onCategoriesChanged?.()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo actualizar",
        description: err instanceof Error ? err.message : "Error editando etiqueta",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteOrArchive = async (node: FinanceCategoryNode) => {
    setBusy(true);
    try {
      const res = await apiFetch<{ archived: boolean; deleted: boolean }>(
        `/api/v1/branches/${branchId}/finance/categories/${node.id}`,
        { method: "DELETE" },
      );
      haptics.tap();
      toast({
        kind: "success",
        title: res.archived ? "Etiqueta archivada" : "Etiqueta eliminada",
        description: res.archived
          ? `"${node.name}" tiene movimientos históricos; se archivó para conservar los reportes.`
          : `"${node.name}" fue eliminada.`,
      });
      await Promise.all([loadCategories(), onCategoriesChanged?.()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo quitar",
        description: err instanceof Error ? err.message : "Error eliminando categoría",
      });
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async (node: FinanceCategoryNode) => {
    setBusy(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/finance/categories/${node.id}`, {
        method: "PATCH",
        body: JSON.stringify({ isActive: true }),
      });
      haptics.success();
      toast({ kind: "success", title: "Etiqueta reactivada", description: node.name });
      await Promise.all([loadCategories(), onCategoriesChanged?.()]);
    } catch (err) {
      haptics.blocked();
      toast({
        kind: "error",
        title: "No se pudo reactivar",
        description: err instanceof Error ? err.message : "Error reactivando categoría",
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <div className="solid-card flex flex-wrap items-center justify-between gap-3 rounded-2xl p-4">
        <div>
          <h2 className="flex items-center gap-2 font-display text-base font-bold">
            <Tag className="h-4 w-4 text-primary" />
            Categorías y Subcategorías Financieras
          </h2>
          <p className="text-xs text-muted-foreground">
            Organiza tus egresos e ingresos en dos niveles (ej. <strong>Gastos Fijos / Arriendo</strong>,{" "}
            <strong>Gastos Variables / Aseo</strong>) para filtrar y comparar por fechas.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-xl border border-white/10 bg-secondary/70 p-1">
            <button
              type="button"
              onClick={() => {
                setDirection("expense");
                setNewRootColor("amber");
              }}
              className={`press-response rounded-lg px-3 py-1.5 text-xs font-bold ${
                direction === "expense"
                  ? "bg-destructive/85 text-white"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Egresos ({data?.expenseCategories.length ?? 0})
            </button>
            <button
              type="button"
              onClick={() => {
                setDirection("income");
                setNewRootColor("emerald");
              }}
              className={`press-response rounded-lg px-3 py-1.5 text-xs font-bold ${
                direction === "income"
                  ? "bg-success text-primary-foreground"
                  : "text-muted-foreground hover:text-foreground"
              }`}
            >
              Ingresos ({data?.incomeCategories.length ?? 0})
            </button>
          </div>

          <label className="flex cursor-pointer items-center gap-1.5 rounded-xl bg-secondary/70 px-3 py-2 text-[11px] font-semibold text-muted-foreground">
            <input
              type="checkbox"
              checked={showArchived}
              onChange={(e) => setShowArchived(e.target.checked)}
              className="h-3.5 w-3.5 accent-primary"
            />
            Ver archivadas
          </label>
        </div>
      </div>

      {/* Crear nueva Categoría Padre */}
      {canEdit && (
        <div className="solid-card space-y-2.5 rounded-2xl border-primary/25 p-4">
          <p className="flex items-center gap-1.5 text-xs font-bold text-primary">
            <FolderPlus className="h-4 w-4" />
            Nueva categoría principal de {direction === "expense" ? "Egresos" : "Ingresos"}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={newRootName}
              onChange={(e) => setNewRootName(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void handleCreateRoot();
              }}
              placeholder={
                direction === "expense"
                  ? "Ej. Gastos Fijos, Inversiones, Impuestos..."
                  : "Ej. Eventos, Patrocinios, Ingresos Extra..."
              }
              className="min-w-52 flex-1 rounded-xl border border-white/15 bg-card px-3 py-2 text-xs"
            />
            <div className="flex items-center gap-1 rounded-xl border border-white/10 bg-background/60 p-1">
              {CATEGORY_COLOR_META.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  title={c.label}
                  onClick={() => setNewRootColor(c.id)}
                  className={`flex h-7 w-7 items-center justify-center rounded-lg transition ${
                    newRootColor === c.id ? "ring-2 ring-white" : "opacity-65 hover:opacity-100"
                  }`}
                >
                  <span className={`h-4 w-4 rounded-full ${c.dot}`} />
                </button>
              ))}
            </div>
            <button
              type="button"
              disabled={busy || !newRootName.trim()}
              onClick={() => void handleCreateRoot()}
              className="press-response flex min-h-10 items-center gap-1.5 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground disabled:opacity-50"
            >
              <Plus className="h-4 w-4" />
              Crear categoría
            </button>
          </div>
        </div>
      )}

      {/* Árbol de Categorías -> Subcategorías */}
      <div className="grid gap-3 md:grid-cols-2">
        {tree.map((parent) => {
          const colors = getCategoryColorClasses(parent.colorToken);
          const isEditingParent = editingId === parent.id;
          return (
            <div
              key={parent.id}
              className={`solid-card flex flex-col justify-between space-y-3 rounded-2xl border p-4 ${
                parent.isActive ? "border-white/10" : "border-white/5 opacity-60"
              }`}
            >
              <div className="space-y-3">
                {/* Parent header */}
                {isEditingParent ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={editName}
                      onChange={(e) => setEditName(e.target.value)}
                      className="min-w-36 flex-1 rounded-lg border border-primary/50 bg-card px-2.5 py-1.5 text-xs font-bold"
                    />
                    <div className="flex items-center gap-1">
                      {CATEGORY_COLOR_META.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          onClick={() => setEditColor(c.id)}
                          className={`h-5 w-5 rounded-full ${c.dot} ${
                            editColor === c.id ? "ring-2 ring-white" : "opacity-55"
                          }`}
                        />
                      ))}
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void handleSaveEdit(parent)}
                      className="flex h-8 w-8 items-center justify-center rounded-lg bg-success text-primary-foreground"
                    >
                      <Check className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingId(null)}
                      className="flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className={`h-3 w-3 shrink-0 rounded-full ${colors.dot}`} />
                      <h3 className="truncate font-display text-sm font-bold text-foreground">
                        {parent.name}
                      </h3>
                      <span className="rounded-full bg-secondary px-2 py-0.5 text-[10px] font-bold tabular-nums text-muted-foreground">
                        {parent.usageCount} mov.
                      </span>
                      {!parent.isActive && (
                        <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[10px] font-bold text-warning">
                          Archivada
                        </span>
                      )}
                    </div>

                    {canEdit && (
                      <div className="flex items-center gap-1">
                        {parent.isActive ? (
                          <>
                            <button
                              type="button"
                              title="Editar categoría"
                              onClick={() => startEdit(parent)}
                              className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-muted-foreground hover:text-primary"
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              title={parent.usageCount > 0 ? "Archivar categoría" : "Eliminar categoría"}
                              onClick={() => void handleDeleteOrArchive(parent)}
                              className="press-response flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-muted-foreground hover:text-destructive"
                            >
                              {parent.usageCount > 0 ? (
                                <Archive className="h-3.5 w-3.5" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => void handleRestore(parent)}
                            className="press-response flex items-center gap-1 rounded-lg bg-primary/15 px-2 py-1 text-[11px] font-bold text-primary"
                          >
                            <RotateCcw className="h-3 w-3" />
                            Reactivar
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {/* Subcategories list */}
                <div className="space-y-1.5 pl-4">
                  {parent.subcategories.length === 0 ? (
                    <p className="text-[11px] text-muted-foreground">
                      Sin subcategorías (puedes usar esta categoría directamente o agregar subcategorías).
                    </p>
                  ) : (
                    parent.subcategories.map((sub) => {
                      const isEditingSub = editingId === sub.id;
                      return (
                        <div
                          key={sub.id}
                          className={`flex items-center justify-between gap-2 rounded-xl border border-white/8 bg-background/55 px-2.5 py-1.5 text-xs ${
                            sub.isActive ? "" : "opacity-55"
                          }`}
                        >
                          {isEditingSub ? (
                            <div className="flex flex-1 items-center gap-1.5">
                              <input
                                type="text"
                                value={editName}
                                onChange={(e) => setEditName(e.target.value)}
                                className="min-w-0 flex-1 rounded-lg border border-primary/50 bg-card px-2 py-1 text-xs"
                              />
                              <button
                                type="button"
                                disabled={busy}
                                onClick={() => void handleSaveEdit(sub)}
                                className="flex h-7 w-7 items-center justify-center rounded-lg bg-success text-primary-foreground"
                              >
                                <Check className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                onClick={() => setEditingId(null)}
                                className="flex h-7 w-7 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          ) : (
                            <>
                              <div className="flex min-w-0 items-center gap-1.5">
                                <span className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${colors.badge}`}>
                                  {sub.name}
                                </span>
                                <span className="text-[10px] tabular-nums text-muted-foreground">
                                  {sub.usageCount} mov.
                                </span>
                              </div>
                              {canEdit && (
                                <div className="flex items-center gap-1">
                                  {sub.isActive ? (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => startEdit(sub)}
                                        className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-primary"
                                      >
                                        <Pencil className="h-3 w-3" />
                                      </button>
                                      <button
                                        type="button"
                                        disabled={busy}
                                        onClick={() => void handleDeleteOrArchive(sub)}
                                        className="flex h-6 w-6 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-destructive"
                                      >
                                        {sub.usageCount > 0 ? (
                                          <Archive className="h-3 w-3" />
                                        ) : (
                                          <Trash2 className="h-3 w-3" />
                                        )}
                                      </button>
                                    </>
                                  ) : (
                                    <button
                                      type="button"
                                      disabled={busy}
                                      onClick={() => void handleRestore(sub)}
                                      className="rounded-md bg-primary/15 px-1.5 py-0.5 text-[10px] font-bold text-primary"
                                    >
                                      Reactivar
                                    </button>
                                  )}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              {/* Add subcategory inside this parent */}
              {canEdit && parent.isActive && (
                <div className="border-t border-white/8 pt-2.5">
                  {addingSubParentId === parent.id ? (
                    <div className="flex items-center gap-1.5">
                      <input
                        type="text"
                        autoFocus
                        value={newSubName}
                        onChange={(e) => setNewSubName(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") void handleCreateSub(parent);
                        }}
                        placeholder={`Nueva subcategoría en ${parent.name}...`}
                        className="min-w-0 flex-1 rounded-lg border border-primary/40 bg-card px-2.5 py-1.5 text-xs"
                      />
                      <button
                        type="button"
                        disabled={busy || !newSubName.trim()}
                        onClick={() => void handleCreateSub(parent)}
                        className="press-response rounded-lg bg-primary px-3 py-1.5 text-xs font-bold text-primary-foreground disabled:opacity-50"
                      >
                        Agregar
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setAddingSubParentId(null);
                          setNewSubName("");
                        }}
                        className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setAddingSubParentId(parent.id);
                        setNewSubName("");
                      }}
                      className="press-response flex items-center gap-1 text-[11px] font-bold text-primary hover:underline"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      Agregar subcategoría en {parent.name}
                    </button>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
