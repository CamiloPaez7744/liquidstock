import { useState } from "react";
import { Lock, ShieldAlert, Trash2, X } from "lucide-react";
import { apiFetch } from "../../infrastructure/api/api-client.js";
import { haptics } from "../../shared/lib/haptics.js";

export function DeleteWithPasswordModal({
  title,
  itemName,
  description,
  endpoint,
  showDeleteLinkedOption = false,
  linkedProductsCount = 0,
  onClose,
  onDeleted,
}: {
  title: string;
  itemName: string;
  description: string;
  endpoint: string;
  showDeleteLinkedOption?: boolean;
  linkedProductsCount?: number;
  onClose: () => void;
  onDeleted: () => Promise<void>;
}) {
  const [adminPassword, setAdminPassword] = useState("");
  const [deleteLinkedProducts, setDeleteLinkedProducts] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adminPassword || submitting) return;
    setError(null);
    setSubmitting(true);
    try {
      await apiFetch(endpoint, {
        method: "POST",
        body: JSON.stringify({
          adminPassword,
          ...(showDeleteLinkedOption ? { deleteLinkedProducts } : {}),
        }),
      });
      haptics.success();
      await onDeleted();
      onClose();
    } catch (err) {
      haptics.blocked();
      setError(err instanceof Error ? err.message : "No se pudo eliminar.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm">
      <div className="solid-card w-full max-w-md overflow-hidden rounded-3xl border-destructive/45 shadow-2xl">
        <div className="flex items-center justify-between border-b border-white/10 px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-destructive/15 text-destructive">
              <Trash2 className="h-5 w-5" />
            </div>
            <div>
              <h3 className="font-display text-base font-bold text-foreground">{title}</h3>
              <p className="text-xs font-semibold text-destructive">{itemName}</p>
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

        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4 p-5 text-xs">
          <p className="leading-relaxed text-muted-foreground">{description}</p>

          {showDeleteLinkedOption && linkedProductsCount > 0 && (
            <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-white/10 bg-background/60 p-3">
              <input
                type="checkbox"
                checked={deleteLinkedProducts}
                onChange={(e) => setDeleteLinkedProducts(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-destructive"
              />
              <span>
                <strong className="text-foreground">
                  Eliminar también de Carta y POS ({linkedProductsCount} producto
                  {linkedProductsCount === 1 ? "" : "s"} vinculado
                  {linkedProductsCount === 1 ? "" : "s"})
                </strong>
                <span className="mt-0.5 block text-[11px] text-muted-foreground">
                  El historial de ventas pasadas y el Kardex se conservan intactos.
                </span>
              </span>
            </label>
          )}

          <div className="space-y-1.5 rounded-xl border border-destructive/35 bg-destructive/5 p-3">
            <label className="flex items-center gap-1.5 font-bold text-destructive">
              <Lock className="h-3.5 w-3.5" />
              Contraseña de Administrador *
            </label>
            <input
              type="password"
              required
              autoFocus
              autoComplete="current-password"
              placeholder="Confirma tu contraseña para eliminar"
              value={adminPassword}
              onChange={(e) => setAdminPassword(e.target.value)}
              className="w-full rounded-xl border border-white/15 bg-background px-3 py-2 text-xs"
            />
          </div>

          {error && (
            <div className="flex items-center gap-2 rounded-xl border border-destructive/40 bg-destructive/15 px-3 py-2 text-xs font-semibold text-destructive">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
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
              disabled={submitting || !adminPassword}
              className="press-response rounded-xl bg-destructive px-5 py-2.5 font-bold text-white disabled:opacity-50"
            >
              {submitting ? "Eliminando..." : "Confirmar Eliminación"}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
