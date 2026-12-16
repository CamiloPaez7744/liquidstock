import { useEffect, useState } from "react";
import {
  Ban,
  Check,
  Clock,
  CreditCard,
  Eye,
  Lock,
  Pencil,
  Phone,
  Plus,
  RotateCcw,
  Search,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Store,
  UserPlus,
  Users,
  X,
} from "lucide-react";
import {
  DEFAULT_BRANCH_ROLE_PERMISSIONS,
  resolveBranchRolePermissions,
  type AppModuleId,
  type BranchFeatureFlags,
  type ModuleAccessLevel,
  type OperatingScheduleSlot,
  type StaffPricingMode,
} from "@liquistock/domain";
import {
  ApiError,
  apiFetch,
  type OrganizationProfile,
  type StoredBranchMembership,
} from "../../infrastructure/api/api-client.js";
import type { useLiquiStock } from "../../infrastructure/sync/useLiquiStock.js";
import { useFeedback } from "../../shared/components/FeedbackProvider.js";
import { ScheduleSlotsEditor } from "../../shared/components/ScheduleSlotsEditor.js";
import { formatCOP } from "../../shared/lib/format.js";
import { haptics } from "../../shared/lib/haptics.js";
import { UsersBranchesView } from "../users/UsersBranchesView.js";

type StoreType = ReturnType<typeof useLiquiStock>;
export type ConfigTab = "bar_rules" | "tables_payments" | "team_access" | "customers";

const FLAG_LABELS: Array<{ key: keyof BranchFeatureFlags; label: string; desc: string }> = [
  {
    key: "enableFoamLossFormula",
    label: "Fórmula de merma por espuma y purga",
    desc: "Descuenta automáticamente % de espuma + ml de purga en barriles y shots.",
  },
  {
    key: "autoHideClosedAllies",
    label: "Ocultar combos de aliados al cerrar",
    desc: "Cuando un local aliado pasa su hora de cierre, sus productos desaparecen del POS.",
  },
  {
    key: "hideOutOfStockInPos",
    label: "Ocultar presentaciones agotadas",
    desc: "Activo: las oculta. Desactivado: las muestra bloqueadas como 'Agotado'.",
  },
  {
    key: "enableSplitAccounts",
    label: "División de cuentas en mesas",
    desc: "Permite crear sub-cuentas independientes y mover ítems entre ellas.",
  },
  {
    key: "enableCreditAccounts",
    label: "Control de Fiado (Lista Blanca / Negra)",
    desc: "Activa venta a crédito con cupo máximo y bloqueo de Lista Negra.",
  },
  {
    key: "enablePromotions",
    label: "Motor de promociones automáticas",
    desc: "Aplica reglas 2x1 y Happy Hour configuradas por esta sucursal.",
  },
];

const MODULE_META: Array<{ id: AppModuleId; label: string; desc: string }> = [
  { id: "pos", label: "Mesas & POS", desc: "Tomar pedidos, dividir cuentas y cobrar" },
  {
    id: "inventory",
    label: "Stock y Carta",
    desc: "Inventario, compras, precios, fotos y combos",
  },
  { id: "cash", label: "Caja & Turno", desc: "Abrir/cerrar turno, gastos del turno y cartera" },
  {
    id: "finance",
    label: "Ingresos y Egresos",
    desc: "Libro financiero editable, saldos por cuenta y nómina",
  },
  { id: "kpis", label: "KPIs", desc: "Métricas de ventas, rentabilidad y auditoría" },
  {
    id: "settings",
    label: "Configuración (Reglas, Promos, Aliados, Clientes)",
    desc: "Reglas del bar, horarios, promociones, aliados y lista blanca/negra",
  },
  {
    id: "users",
    label: "Configuración (Bar, Mesas, Pagos y Equipo)",
    desc: "Perfil del bar, sucursales, mesas, medios de pago y equipo",
  },
];

const CONFIGURABLE_ROLES: Array<{ id: "cashier" | "waiter"; label: string; hint: string }> = [
  { id: "cashier", label: "Cajero", hint: "Personal de caja y cobros" },
  { id: "waiter", label: "Mesero", hint: "Personal de salón y barra" },
];

export function BarConfigView({
  store,
  branchId,
  canEdit = true,
  canViewSettings = true,
  canViewUsers = true,
  canEditUsers = true,
  isAdmin = true,
  memberships = [],
  organizations = [],
  currentUserId = "",
  onProfileOrBranchesChanged,
  initialTab = "bar_rules",
  onTabChange,
  onGoToPos,
}: {
  store: StoreType;
  branchId: string;
  canEdit?: boolean;
  canViewSettings?: boolean;
  canViewUsers?: boolean;
  canEditUsers?: boolean;
  isAdmin?: boolean;
  memberships?: StoredBranchMembership[];
  organizations?: OrganizationProfile[];
  currentUserId?: string;
  onProfileOrBranchesChanged?: () => Promise<void>;
  initialTab?: ConfigTab;
  onTabChange?: (tab: ConfigTab) => void;
  onGoToPos?: () => void;
}) {
  const { toast, showAlertModal } = useFeedback();
  const [activeTab, setActiveTab] = useState<ConfigTab>(initialTab);
  const [selectedPermRole, setSelectedPermRole] = useState<"cashier" | "waiter">("cashier");

  useEffect(() => {
    setActiveTab(initialTab);
  }, [initialTab]);

  // Horarios del local (sucursal)
  const [branchSchedulesDraft, setBranchSchedulesDraft] = useState<OperatingScheduleSlot[] | null>(
    null,
  );
  const currentBranchSchedules = branchSchedulesDraft ?? store.branch?.operatingSchedules ?? [];

  // Tarifa de consumo del personal (Mi Cuenta)
  const [staffPricingModeDraft, setStaffPricingModeDraft] = useState<StaffPricingMode | null>(null);
  const [staffDiscountPctDraft, setStaffDiscountPctDraft] = useState<string | null>(null);
  const effectiveStaffPricingMode: StaffPricingMode =
    staffPricingModeDraft ?? store.branch?.staffPricingMode ?? "catalog";
  const effectiveStaffDiscountPct =
    staffDiscountPctDraft ?? String(store.branch?.staffDiscountPct ?? 0);

  // Clientes frecuentes: Lista Blanca / Estándar / Lista Negra (Admin)
  const [custName, setCustName] = useState("");
  const [custNickname, setCustNickname] = useState("");
  const [custPhone, setCustPhone] = useState("");
  const [custStatus, setCustStatus] = useState<
    "whitelist_credit" | "standard" | "blacklist_blocked"
  >("whitelist_credit");
  const [custLimit, setCustLimit] = useState("");
  const [custReason, setCustReason] = useState("");
  const [custFilter, setCustFilter] = useState<
    "all" | "whitelist_credit" | "standard" | "blacklist_blocked"
  >("all");
  const [custSearch, setCustSearch] = useState("");
  const [editingCustId, setEditingCustId] = useState<string | null>(null);
  const [editCustName, setEditCustName] = useState("");
  const [editCustNickname, setEditCustNickname] = useState("");
  const [editCustPhone, setEditCustPhone] = useState("");
  const [editCustLimit, setEditCustLimit] = useState("");
  const [editCustReason, setEditCustReason] = useState("");
  const [editCustStatus, setEditCustStatus] = useState<
    "whitelist_credit" | "standard" | "blacklist_blocked"
  >("whitelist_credit");

  const [saving, setSaving] = useState(false);

  const notify = (kind: "ok" | "err", text: string) => {
    toast({
      kind: kind === "ok" ? "success" : "error",
      title: kind === "ok" ? "Cambio guardado" : "Atención",
      description: text,
    });
  };

  const runAction = async (label: string, fn: () => Promise<void>) => {
    setSaving(true);
    try {
      await fn();
      haptics.success();
      await store.refresh();
      notify("ok", label);
    } catch (err) {
      haptics.blocked();
      notify("err", err instanceof Error ? err.message : "No se pudo guardar el cambio");
    } finally {
      setSaving(false);
    }
  };

  const toggleFlag = async (key: keyof BranchFeatureFlags) => {
    const nextValue = !store.featureFlags[key];
    setSaving(true);
    try {
      await apiFetch(`/api/v1/branches/${branchId}/settings`, {
        method: "PATCH",
        body: JSON.stringify({ [key]: nextValue }),
      });
      haptics.success();
      await store.refresh();
      notify("ok", `Módulo actualizado (${nextValue ? "ACTIVO" : "OFF"})`);
    } catch (err) {
      haptics.blocked();
      if (err instanceof ApiError && err.code === "SPLIT_ACCOUNTS_OPEN") {
        const affected = (err.details?.affectedTables ?? []) as Array<{
          tableLabel: string;
          openSubAccountsCount: number;
          pendingTotal: number;
          secondaryHavePayments: boolean;
        }>;
        const canAutoConsolidate = Boolean(err.details?.canAutoConsolidate);

        showAlertModal({
          tone: "warning",
          title: "Hay mesas con cuentas divididas abiertas",
          description: canAutoConsolidate
            ? "Para cambiar a modo «Solo mesa» (una cuenta por mesa), primero debes cerrar o unificar las sub-cuentas abiertas."
            : "Algunas sub-cuentas secundarias ya tienen abonos o fiado registrados. Debes finalizar su cobro en Mesas & POS antes de cambiar a modo solo mesa.",
          bulletItems: affected.map(
            (t) =>
              `${t.tableLabel}: ${t.openSubAccountsCount} cuentas abiertas · Saldo ${formatCOP(t.pendingTotal)}${t.secondaryHavePayments ? " (con abonos)" : ""}`,
          ),
          actions: [
            ...(canAutoConsolidate
              ? [
                  {
                    label: "Unificar en Cuenta 1 y pasar a solo mesa",
                    variant: "warning" as const,
                    onClick: async () => {
                      await apiFetch(
                        `/api/v1/branches/${branchId}/settings/consolidate-and-disable-splits`,
                        { method: "POST" },
                      );
                      haptics.success();
                      await store.refresh();
                      toast({
                        kind: "success",
                        title: "Modo solo mesa activado",
                        description:
                          "Se unificaron las cuentas divididas en la cuenta principal de cada mesa.",
                      });
                    },
                  },
                ]
              : []),
            ...(onGoToPos
              ? [
                  {
                    label: "Ir a Mesas & POS",
                    variant: "primary" as const,
                    onClick: () => {
                      onGoToPos();
                    },
                  },
                ]
              : []),
            { label: "Cancelar", variant: "secondary" },
          ],
        });
      } else {
        notify("err", err instanceof Error ? err.message : "No se pudo guardar el cambio");
      }
    } finally {
      setSaving(false);
    }
  };

  const normalizeCustomerName = (name: string) =>
    name.trim().replace(/\s+/g, " ").toLowerCase();

  const duplicateCreateCustomer = custName.trim()
    ? store.customers.find(
        (c) => normalizeCustomerName(c.fullName) === normalizeCustomerName(custName),
      ) ?? null
    : null;

  const handleCreateCustomer = () => {
    const cleanName = custName.trim().replace(/\s+/g, " ");
    const cleanPhone = custPhone.trim();
    if (!cleanName) return;
    if (duplicateCreateCustomer) {
      notify(
        "err",
        `Ya existe un cliente registrado con el nombre "${duplicateCreateCustomer.fullName}". Edita el existente o agrega apellido/apodo.`,
      );
      return;
    }
    if (custStatus === "blacklist_blocked" && cleanPhone.replace(/\D/g, "").length < 7) {
      notify("err", "El teléfono es obligatorio (mínimo 7 dígitos) para registrar en Lista Negra.");
      return;
    }
    const parsedLimit =
      custStatus === "whitelist_credit" && custLimit.trim() !== ""
        ? Math.max(0, Number(custLimit) || 0)
        : custStatus === "blacklist_blocked"
          ? 0
          : null;
    void runAction(`Cliente "${cleanName}" registrado`, async () => {
      await apiFetch(`/api/v1/branches/${branchId}/customers`, {
        method: "POST",
        body: JSON.stringify({
          fullName: cleanName,
          nickname: custNickname.trim() || null,
          phone: cleanPhone || null,
          creditStatus: custStatus,
          creditLimit: parsedLimit,
          statusReason: custReason.trim() || null,
        }),
      });
      setCustName("");
      setCustNickname("");
      setCustPhone("");
      setCustLimit("");
      setCustReason("");
    });
  };

  const handleSaveCustomerEdit = (customerId: string) => {
    const cleanName = editCustName.trim().replace(/\s+/g, " ");
    const cleanPhone = editCustPhone.trim();
    if (!cleanName) return;
    const dupEdit = store.customers.find(
      (c) => c.id !== customerId && normalizeCustomerName(c.fullName) === normalizeCustomerName(cleanName),
    );
    if (dupEdit) {
      notify("err", `Ya existe otro cliente con el nombre "${dupEdit.fullName}".`);
      return;
    }
    if (editCustStatus === "blacklist_blocked" && cleanPhone.replace(/\D/g, "").length < 7) {
      notify("err", "El teléfono es obligatorio (mínimo 7 dígitos) para clientes en Lista Negra.");
      return;
    }
    const parsedLimit =
      editCustStatus === "whitelist_credit" && editCustLimit.trim() !== ""
        ? Math.max(0, Number(editCustLimit) || 0)
        : editCustStatus === "blacklist_blocked"
          ? 0
          : null;
    void runAction(`Cliente "${cleanName}" actualizado`, async () => {
      await apiFetch(`/api/v1/branches/${branchId}/customers/${customerId}`, {
        method: "PATCH",
        body: JSON.stringify({
          fullName: cleanName,
          nickname: editCustNickname.trim() || null,
          phone: cleanPhone || null,
          creditStatus: editCustStatus,
          creditLimit: parsedLimit,
          statusReason: editCustReason.trim() || null,
        }),
      });
      setEditingCustId(null);
    });
  };

  const resolvedRolePermissions = resolveBranchRolePermissions(store.branch?.rolePermissions);

  const handleUpdateRolePermission = async (
    roleId: "cashier" | "waiter",
    moduleId: AppModuleId,
    level: ModuleAccessLevel,
  ) => {
    if (!isAdmin || saving) return;
    const roleLabel = roleId === "cashier" ? "Cajero" : "Mesero";
    const modLabel = MODULE_META.find((m) => m.id === moduleId)?.label ?? moduleId;
    const levelLabel =
      level === "edit" ? "Editor" : level === "view" ? "Solo vista" : "Sin acceso";
    await runAction(`${roleLabel} → ${modLabel}: ${levelLabel}`, async () => {
      await apiFetch(`/api/v1/branches/${branchId}/role-permissions`, {
        method: "PATCH",
        body: JSON.stringify({ [roleId]: { [moduleId]: level } }),
      });
    });
  };

  const handleResetRolePermissions = async () => {
    if (!isAdmin || saving) return;
    await runAction("Permisos por rol restablecidos a valores por defecto", async () => {
      await apiFetch(`/api/v1/branches/${branchId}/role-permissions`, {
        method: "PATCH",
        body: JSON.stringify({
          cashier: DEFAULT_BRANCH_ROLE_PERMISSIONS.cashier,
          waiter: DEFAULT_BRANCH_ROLE_PERMISSIONS.waiter,
        }),
      });
    });
  };

  const configTabs = [
    ...(canViewUsers || canViewSettings
      ? [{ id: "bar_rules" as const, label: "Mi Bar y Reglas", icon: Store }]
      : []),
    ...(canViewUsers
      ? [{ id: "tables_payments" as const, label: "Mesas y Pagos", icon: CreditCard }]
      : []),
    ...(canViewUsers || isAdmin
      ? [{ id: "team_access" as const, label: "Equipo y Permisos", icon: Users }]
      : []),
    ...(canViewSettings
      ? [
          {
            id: "customers" as const,
            label: "Clientes",
            icon: ShieldAlert,
            count: store.customers.length,
          },
        ]
      : []),
  ];

  const effectiveTab: ConfigTab = configTabs.some((t) => t.id === activeTab)
    ? activeTab
    : (configTabs[0]?.id ?? "bar_rules");

  const handleSelectTab = (next: ConfigTab) => {
    haptics.tap();
    setActiveTab(next);
    onTabChange?.(next);
  };

  return (
    <div className="space-y-4">
      {/* Cabecera unificada de Configuración con 4 pestañas limpias */}
      <div className="flex flex-wrap items-center justify-between gap-2.5">
        <div>
          <h2 className="font-display text-lg font-bold">Configuración</h2>
          <p className="text-xs text-muted-foreground">
            Identidad del bar, reglas, mesas, medios de pago, equipo y clientes. (Promociones y
            aliados ahora viven en <strong>Stock y Carta</strong>.)
          </p>
        </div>

        <div className="no-scrollbar flex max-w-full overflow-x-auto rounded-2xl border border-white/10 bg-secondary/60 p-1">
          {configTabs.map(({ id, label, icon: TabIcon, count }) => {
            const active = effectiveTab === id;
            return (
              <button
                key={id}
                type="button"
                onClick={() => handleSelectTab(id)}
                className={`press-response flex min-h-9 shrink-0 items-center gap-1.5 rounded-xl px-3 text-xs font-bold transition ${
                  active
                    ? "bg-primary text-primary-foreground"
                    : "text-muted-foreground hover:text-foreground"
                }`}
              >
                <TabIcon className="h-3.5 w-3.5" />
                <span>{label}</span>
                {count !== undefined && (
                  <span
                    className={`rounded-full px-1.5 py-0.5 text-[10px] tabular-nums ${
                      active
                        ? "bg-black/20 text-primary-foreground"
                        : "bg-background/70 text-muted-foreground"
                    }`}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {!canEdit && !canEditUsers && (
        <div className="flex items-center gap-2 rounded-2xl border border-warning/35 bg-warning/10 px-4 py-3 text-xs font-semibold text-warning">
          <Eye className="h-4 w-4 shrink-0" />
          <span>
            Modo solo vista: puedes consultar la configuración del bar pero no realizar cambios.
          </span>
        </div>
      )}

      {/* TAB 1: MI BAR Y REGLAS */}
      {effectiveTab === "bar_rules" && (
        <div className="space-y-5">
          {canViewUsers && onProfileOrBranchesChanged && (
            <UsersBranchesView
              store={store}
              branchId={branchId}
              memberships={memberships}
              organizations={organizations}
              currentUserId={currentUserId}
              canEdit={canEditUsers}
              isAdmin={isAdmin}
              onProfileOrBranchesChanged={onProfileOrBranchesChanged}
              sectionMode="bar_branches"
              embedded
            />
          )}

          {canViewSettings && (
            <fieldset disabled={!canEdit} className="space-y-5">
            <section className="solid-card rounded-2xl p-5">
              <div className="mb-3 flex items-center gap-2">
                <Sliders className="h-5 w-5 text-primary" />
                <div>
                  <h3 className="font-display text-base font-bold">
                    Reglas Activas de Esta Sucursal
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Toca cualquier tarjeta para activar o desactivar esa función en tiempo real.
                  </p>
                </div>
              </div>
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {FLAG_LABELS.map(({ key, label, desc }) => {
                  const enabled = store.featureFlags[key];
                  return (
                    <button
                      key={key}
                      type="button"
                      disabled={saving}
                      onClick={() => void toggleFlag(key)}
                      className={`press-response flex flex-col justify-between rounded-xl border p-3.5 text-left ${
                        enabled
                          ? "border-primary/40 bg-primary/10"
                          : "border-white/10 bg-background/50 opacity-75"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold">{label}</span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            enabled
                              ? "bg-success/20 text-success"
                              : "bg-secondary text-muted-foreground"
                          }`}
                        >
                          {enabled ? "ACTIVO" : "OFF"}
                        </span>
                      </div>
                      <p className="mt-1.5 text-xs text-muted-foreground">{desc}</p>
                    </button>
                  );
                })}
              </div>
            </section>

            {/* Tarifa de Consumo del Personal (Mi Cuenta) */}
            <section className="solid-card space-y-3 rounded-2xl p-5">
              <div>
                <h3 className="font-display text-base font-bold">
                  Tarifa de Consumo del Personal (Mi Cuenta)
                </h3>
                <p className="text-xs text-muted-foreground">
                  Define a qué valor se cargan los consumos que meseros, cajeros y administradores
                  registran en su cuenta personal.
                </p>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-3">
                {(
                  [
                    {
                      id: "catalog" as const,
                      title: "Precio de venta (Carta)",
                      desc: "Por defecto: cobra el mismo precio público del POS.",
                    },
                    {
                      id: "discount_pct" as const,
                      title: "Precio preferencial (%)",
                      desc: "Aplica un porcentaje de descuento fijo sobre el precio carta.",
                    },
                    {
                      id: "cost" as const,
                      title: "Precio de costo (Compra)",
                      desc: "Cobra el costo promedio de los insumos + parte de aliado si aplica.",
                    },
                  ]
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setStaffPricingModeDraft(opt.id)}
                    className={`press-response rounded-xl border p-3 text-left ${
                      effectiveStaffPricingMode === opt.id
                        ? "border-primary bg-primary/15"
                        : "border-white/10 bg-background/50 hover:border-white/25"
                    }`}
                  >
                    <p className="text-xs font-bold text-foreground">{opt.title}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground">{opt.desc}</p>
                  </button>
                ))}
              </div>
              <div className="flex flex-wrap items-end justify-between gap-3">
                {effectiveStaffPricingMode === "discount_pct" ? (
                  <label className="space-y-1">
                    <span className="block text-xs font-semibold text-muted-foreground">
                      Porcentaje de descuento para personal (%)
                    </span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={effectiveStaffDiscountPct}
                      onChange={(e) => setStaffDiscountPctDraft(e.target.value)}
                      className="w-36 rounded-xl border border-white/15 bg-background px-3 py-2 text-sm font-bold tabular-nums"
                    />
                  </label>
                ) : (
                  <span className="text-[11px] text-muted-foreground">
                    Los consumos ya registrados conservan el precio histórico con el que se tomaron.
                  </span>
                )}
                <button
                  type="button"
                  disabled={saving}
                  onClick={() =>
                    void runAction("Tarifa de consumo personal actualizada", async () => {
                      const pct = Math.min(
                        100,
                        Math.max(0, Number(effectiveStaffDiscountPct || "0")),
                      );
                      await apiFetch(`/api/v1/branches/${branchId}/settings`, {
                        method: "PATCH",
                        body: JSON.stringify({
                          staffPricingMode: effectiveStaffPricingMode,
                          staffDiscountPct:
                            effectiveStaffPricingMode === "discount_pct" ? pct : 0,
                        }),
                      });
                      setStaffPricingModeDraft(null);
                      setStaffDiscountPctDraft(null);
                    })
                  }
                  className="press-response min-h-10 rounded-xl bg-primary px-4 text-xs font-bold text-primary-foreground disabled:opacity-50"
                >
                  Guardar tarifa
                </button>
              </div>
            </section>

            <section className="solid-card space-y-4 rounded-2xl p-5">
              <ScheduleSlotsEditor
                slots={currentBranchSchedules}
                onChange={setBranchSchedulesDraft}
                disabled={!canEdit}
                title="Horarios y Fechas de Funcionamiento del Local"
                hint="Configura múltiples franjas (ej. Lunes a Jueves hasta 11:30 p.m., Viernes y Sábado hasta las 3:00 a.m. o fechas especiales)."
              />
              {canEdit && (
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() =>
                      void runAction("Horarios del local guardados", async () => {
                        await apiFetch(`/api/v1/branches/${branchId}/operating-schedules`, {
                          method: "PATCH",
                          body: JSON.stringify({ operatingSchedules: currentBranchSchedules }),
                        });
                        setBranchSchedulesDraft(null);
                      })
                    }
                    className="press-response rounded-xl bg-primary px-4 py-2.5 text-xs font-bold text-primary-foreground"
                  >
                    Guardar Horarios del Local
                  </button>
                </div>
              )}
            </section>
            </fieldset>
          )}
        </div>
      )}

      {/* TAB 2: MESAS Y MEDIOS DE PAGO */}
      {effectiveTab === "tables_payments" && canViewUsers && onProfileOrBranchesChanged && (
        <UsersBranchesView
          store={store}
          branchId={branchId}
          memberships={memberships}
          organizations={organizations}
          currentUserId={currentUserId}
          canEdit={canEditUsers}
          isAdmin={isAdmin}
          onProfileOrBranchesChanged={onProfileOrBranchesChanged}
          sectionMode="tables_payments"
          embedded
        />
      )}

      {/* TAB 3: EQUIPO Y PERMISOS */}
      {effectiveTab === "team_access" && (
        <div className="space-y-5">
          {canViewUsers && onProfileOrBranchesChanged && (
            <UsersBranchesView
              store={store}
              branchId={branchId}
              memberships={memberships}
              organizations={organizations}
              currentUserId={currentUserId}
              canEdit={canEditUsers}
              isAdmin={isAdmin}
              onProfileOrBranchesChanged={onProfileOrBranchesChanged}
              sectionMode="team"
              embedded
            />
          )}

          {isAdmin && (
            <fieldset disabled={!canEdit} className="space-y-5">
            <section className="solid-card space-y-4 rounded-2xl border-primary/25 p-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-center gap-2.5">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-primary/15 text-primary">
                      <Shield className="h-5 w-5" />
                    </div>
                    <div>
                      <h3 className="font-display text-base font-bold">
                        Permisos de Módulos por Rol
                      </h3>
                      <p className="text-xs text-muted-foreground">
                        Define qué módulos puede ver o editar cada rol. El{" "}
                        <strong>Administrador</strong> siempre mantiene acceso total y el cuadre de stock con contraseña.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleResetRolePermissions()}
                    className="press-response flex min-h-9 items-center gap-1.5 rounded-xl bg-secondary px-3 text-xs font-semibold text-muted-foreground hover:text-foreground disabled:opacity-50"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Restablecer
                  </button>
                </div>

                <div className="flex flex-wrap gap-2">
                  {CONFIGURABLE_ROLES.map((r) => {
                    const active = selectedPermRole === r.id;
                    return (
                      <button
                        key={r.id}
                        type="button"
                        onClick={() => {
                          haptics.tap();
                          setSelectedPermRole(r.id);
                        }}
                        className={`press-response flex min-h-11 items-center gap-2 rounded-xl border px-4 text-left text-xs transition ${
                          active
                            ? "border-primary bg-primary/15 text-foreground"
                            : "border-white/10 bg-background/50 text-muted-foreground hover:text-foreground"
                        }`}
                      >
                        <div>
                          <p className="font-bold">{r.label}</p>
                          <p className="text-[10px] opacity-80">{r.hint}</p>
                        </div>
                      </button>
                    );
                  })}
                </div>

                <div className="grid gap-2.5 sm:grid-cols-2">
                  {MODULE_META.map((mod) => {
                    const currentLevel = resolvedRolePermissions[selectedPermRole][mod.id];
                    return (
                      <div
                        key={mod.id}
                        className="flex flex-col justify-between gap-2.5 rounded-xl border border-white/10 bg-background/55 p-3.5"
                      >
                        <div>
                          <p className="text-sm font-bold text-foreground">{mod.label}</p>
                          <p className="text-[11px] text-muted-foreground">{mod.desc}</p>
                        </div>

                        <div className="grid grid-cols-3 gap-1.5">
                          {(
                            [
                              {
                                id: "none",
                                label: "Sin acceso",
                                icon: Lock,
                                activeClass:
                                  "border-destructive/50 bg-destructive/15 text-destructive",
                              },
                              {
                                id: "view",
                                label: "Solo vista",
                                icon: Eye,
                                activeClass: "border-warning/55 bg-warning/15 text-warning",
                              },
                              {
                                id: "edit",
                                label: "Editor",
                                icon: Pencil,
                                activeClass: "border-success/55 bg-success/18 text-success",
                              },
                            ] as const
                          ).map(({ id, label, icon: LevelIcon, activeClass }) => {
                            const active = currentLevel === id;
                            return (
                              <button
                                key={id}
                                type="button"
                                disabled={saving}
                                onClick={() =>
                                  void handleUpdateRolePermission(selectedPermRole, mod.id, id)
                                }
                                className={`press-response flex min-h-9 items-center justify-center gap-1 rounded-lg border px-2 text-[11px] font-bold transition disabled:opacity-50 ${
                                  active
                                    ? activeClass
                                    : "border-white/10 bg-secondary/50 text-muted-foreground hover:text-foreground"
                                }`}
                              >
                                <LevelIcon className="h-3 w-3 shrink-0" />
                                <span className="truncate">{label}</span>
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            </fieldset>
          )}
        </div>
      )}

      {/* TAB 4: CLIENTES (LISTA BLANCA / LISTA NEGRA) */}
      {effectiveTab === "customers" && canViewSettings && (
        <fieldset disabled={!canEdit} className="space-y-5">
            <section className="solid-card space-y-4 rounded-2xl p-5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="flex items-start gap-2.5">
                  <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-accent" />
                  <div>
                    <h3 className="font-display text-base font-bold">
                      Clientes Frecuentes · Lista Blanca y Lista Negra
                    </h3>
                    <p className="text-xs text-muted-foreground">
                      Registra aquí tus clientes frecuentes y autoriza en{" "}
                      <strong className="text-success">Lista Blanca</strong> a quienes se les puede
                      fiar. Si un mesero no encuentra a alguien en Lista Blanca al cobrar, solo
                      podrá registrarlo en <strong className="text-destructive">Lista Negra</strong>{" "}
                      con teléfono obligatorio.
                    </p>
                  </div>
                </div>
              </div>

              {!store.featureFlags.enableCreditAccounts && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-warning/40 bg-warning/10 px-3.5 py-2.5 text-xs text-warning">
                  <span>
                    <strong>Nota:</strong> el interruptor{" "}
                    <em>Control de Fiado (Lista Blanca / Negra)</em> está desactivado arriba.
                    Actívalo si quieres habilitar el módulo completo de fiado en el POS.
                  </span>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void toggleFlag("enableCreditAccounts")}
                    className="press-response shrink-0 rounded-xl bg-warning px-3 py-1.5 text-[11px] font-bold text-primary-foreground"
                  >
                    Activar Control de Fiado
                  </button>
                </div>
              )}

              {/* Formulario completo para registrar cliente frecuente / Lista Blanca / Lista Negra */}
              <div className="space-y-2.5 rounded-2xl border border-accent/25 bg-accent/5 p-3.5">
                <p className="flex items-center gap-1.5 text-xs font-bold text-foreground">
                  <UserPlus className="h-4 w-4 text-accent" />
                  Registrar cliente frecuente o autorizado para fiado
                </p>
                <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  <input
                    type="text"
                    placeholder="Nombre completo *"
                    value={custName}
                    onChange={(e) => setCustName(e.target.value)}
                    className="rounded-xl border border-white/15 bg-background px-3 py-2 text-xs font-medium"
                  />
                  <input
                    type="text"
                    placeholder="Apodo (opcional)"
                    value={custNickname}
                    onChange={(e) => setCustNickname(e.target.value)}
                    className="rounded-xl border border-white/15 bg-background px-3 py-2 text-xs"
                  />
                  <input
                    type="tel"
                    placeholder={
                      custStatus === "blacklist_blocked"
                        ? "Teléfono obligatorio *"
                        : "Teléfono / WhatsApp (opcional)"
                    }
                    value={custPhone}
                    onChange={(e) => setCustPhone(e.target.value)}
                    className={`rounded-xl border bg-background px-3 py-2 text-xs ${
                      custStatus === "blacklist_blocked"
                        ? "border-destructive/50 font-semibold"
                        : "border-white/15"
                    }`}
                  />
                  <select
                    value={custStatus}
                    onChange={(e) =>
                      setCustStatus(
                        e.target.value as "whitelist_credit" | "standard" | "blacklist_blocked",
                      )
                    }
                    className="rounded-xl border border-white/15 bg-background px-3 py-2 text-xs font-semibold"
                  >
                    <option value="whitelist_credit">Lista Blanca (Autorizado para fiar)</option>
                    <option value="standard">Cliente Frecuente (Solo contado)</option>
                    <option value="blacklist_blocked">Lista Negra (Bloqueado)</option>
                  </select>
                  {custStatus === "whitelist_credit" && (
                    <input
                      type="number"
                      min={0}
                      placeholder="Cupo máx. COP (vacío = sin tope)"
                      value={custLimit}
                      onChange={(e) => setCustLimit(e.target.value)}
                      className="rounded-xl border border-white/15 bg-background px-3 py-2 text-xs tabular-nums"
                    />
                  )}
                  <input
                    type="text"
                    placeholder="Nota / motivo (opcional)"
                    value={custReason}
                    onChange={(e) => setCustReason(e.target.value)}
                    className="rounded-xl border border-white/15 bg-background px-3 py-2 text-xs"
                  />
                </div>
                {duplicateCreateCustomer && (
                  <p className="rounded-xl border border-destructive/40 bg-destructive/10 px-3 py-2 text-[11px] font-semibold text-destructive">
                    Ya existe un cliente llamado &ldquo;{duplicateCreateCustomer.fullName}&rdquo; (
                    {duplicateCreateCustomer.creditStatus === "whitelist_credit"
                      ? "Lista Blanca"
                      : duplicateCreateCustomer.creditStatus === "blacklist_blocked"
                        ? "Lista Negra"
                        : "Cliente Frecuente"}
                    ). Edítalo abajo o agrega apellido/apodo para diferenciarlo.
                  </p>
                )}
                <div className="flex justify-end">
                  <button
                    type="button"
                    disabled={saving || !custName.trim() || Boolean(duplicateCreateCustomer)}
                    onClick={handleCreateCustomer}
                    className="press-response flex items-center gap-1.5 rounded-xl bg-accent px-4 py-2 text-xs font-bold text-white disabled:opacity-50"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    Agregar cliente
                  </button>
                </div>
              </div>

              {/* Filtros y buscador de clientes */}
              {(() => {
                const whitelistCount = store.customers.filter(
                  (c) => c.creditStatus === "whitelist_credit",
                ).length;
                const standardCount = store.customers.filter(
                  (c) => c.creditStatus === "standard",
                ).length;
                const blacklistCount = store.customers.filter(
                  (c) => c.creditStatus === "blacklist_blocked",
                ).length;
                const q = custSearch.trim().toLowerCase();
                const visibleCustomers = store.customers
                  .filter((c) => custFilter === "all" || c.creditStatus === custFilter)
                  .filter((c) => {
                    if (!q) return true;
                    return (
                      c.fullName.toLowerCase().includes(q) ||
                      (c.nickname?.toLowerCase().includes(q) ?? false) ||
                      (c.phone?.toLowerCase().includes(q) ?? false)
                    );
                  })
                  .sort((a, b) => {
                    const rank = (s: string) =>
                      s === "whitelist_credit" ? 0 : s === "standard" ? 1 : 2;
                    return rank(a.creditStatus) - rank(b.creditStatus);
                  });

                return (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="flex flex-wrap gap-1.5">
                        {(
                          [
                            { id: "all", label: `Todos (${store.customers.length})`, cls: "bg-primary text-primary-foreground" },
                            { id: "whitelist_credit", label: `Lista Blanca (${whitelistCount})`, cls: "bg-success text-primary-foreground" },
                            { id: "standard", label: `Frecuentes (${standardCount})`, cls: "bg-accent text-white" },
                            { id: "blacklist_blocked", label: `Lista Negra (${blacklistCount})`, cls: "bg-destructive text-white" },
                          ] as const
                        ).map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => setCustFilter(tab.id)}
                            className={`press-response rounded-xl px-3 py-1.5 text-[11px] font-bold ${
                              custFilter === tab.id
                                ? tab.cls
                                : "bg-secondary/70 text-muted-foreground hover:text-foreground"
                            }`}
                          >
                            {tab.label}
                          </button>
                        ))}
                      </div>
                      <div className="relative min-w-44 flex-1">
                        <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-muted-foreground" />
                        <input
                          type="text"
                          placeholder="Buscar por nombre, apodo o teléfono..."
                          value={custSearch}
                          onChange={(e) => setCustSearch(e.target.value)}
                          className="w-full rounded-xl border border-white/15 bg-background py-1.5 pl-8 pr-3 text-xs"
                        />
                      </div>
                    </div>

                    {visibleCustomers.length === 0 ? (
                      <p className="rounded-xl border border-dashed border-white/10 p-4 text-center text-xs text-muted-foreground">
                        {store.customers.length === 0
                          ? "No hay clientes registrados aún."
                          : "Ningún cliente coincide con el filtro actual."}
                      </p>
                    ) : (
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        {visibleCustomers.map((c) => {
                          const isEditing = editingCustId === c.id;
                          return (
                            <div
                              key={c.id}
                              className={`rounded-xl border p-3 ${
                                c.creditStatus === "whitelist_credit"
                                  ? "border-success/30 bg-success/5"
                                  : c.creditStatus === "blacklist_blocked"
                                    ? "border-destructive/35 bg-destructive/10"
                                    : "border-white/10 bg-background/50"
                              }`}
                            >
                              {isEditing ? (
                                <div className="space-y-2">
                                  <div className="grid gap-1.5 sm:grid-cols-2">
                                    <input
                                      type="text"
                                      value={editCustName}
                                      onChange={(e) => setEditCustName(e.target.value)}
                                      placeholder="Nombre completo *"
                                      className="rounded-lg border border-white/15 bg-card px-2.5 py-1.5 text-xs font-semibold"
                                    />
                                    <input
                                      type="text"
                                      value={editCustNickname}
                                      onChange={(e) => setEditCustNickname(e.target.value)}
                                      placeholder="Apodo"
                                      className="rounded-lg border border-white/15 bg-card px-2.5 py-1.5 text-xs"
                                    />
                                    <input
                                      type="tel"
                                      value={editCustPhone}
                                      onChange={(e) => setEditCustPhone(e.target.value)}
                                      placeholder={
                                        editCustStatus === "blacklist_blocked"
                                          ? "Teléfono obligatorio *"
                                          : "Teléfono"
                                      }
                                      className="rounded-lg border border-white/15 bg-card px-2.5 py-1.5 text-xs"
                                    />
                                    <select
                                      value={editCustStatus}
                                      onChange={(e) =>
                                        setEditCustStatus(
                                          e.target.value as
                                            | "whitelist_credit"
                                            | "standard"
                                            | "blacklist_blocked",
                                        )
                                      }
                                      className="rounded-lg border border-white/15 bg-card px-2 py-1.5 text-xs font-bold"
                                    >
                                      <option value="whitelist_credit">Lista Blanca (Fiado)</option>
                                      <option value="standard">Cliente Frecuente</option>
                                      <option value="blacklist_blocked">Lista Negra</option>
                                    </select>
                                  </div>
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    {editCustStatus === "whitelist_credit" && (
                                      <input
                                        type="number"
                                        min={0}
                                        value={editCustLimit}
                                        onChange={(e) => setEditCustLimit(e.target.value)}
                                        placeholder="Cupo máx. (vacío = sin tope)"
                                        className="w-40 rounded-lg border border-white/15 bg-card px-2.5 py-1.5 text-xs tabular-nums"
                                      />
                                    )}
                                    <input
                                      type="text"
                                      value={editCustReason}
                                      onChange={(e) => setEditCustReason(e.target.value)}
                                      placeholder="Nota / motivo"
                                      className="min-w-32 flex-1 rounded-lg border border-white/15 bg-card px-2.5 py-1.5 text-xs"
                                    />
                                    <button
                                      type="button"
                                      disabled={saving || !editCustName.trim()}
                                      onClick={() => handleSaveCustomerEdit(c.id)}
                                      className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-success text-primary-foreground"
                                      title="Guardar"
                                    >
                                      <Check className="h-3.5 w-3.5" />
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setEditingCustId(null)}
                                      className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-muted-foreground"
                                      title="Cancelar"
                                    >
                                      <X className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                </div>
                              ) : (
                                <div className="flex items-start justify-between gap-2">
                                  <div className="min-w-0 space-y-0.5">
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      {c.creditStatus === "whitelist_credit" ? (
                                        <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-success" />
                                      ) : c.creditStatus === "blacklist_blocked" ? (
                                        <Ban className="h-3.5 w-3.5 shrink-0 text-destructive" />
                                      ) : null}
                                      <p className="text-sm font-bold text-foreground">
                                        {c.fullName}
                                        {c.nickname ? (
                                          <span className="ml-1 text-xs font-normal text-muted-foreground">
                                            ({c.nickname})
                                          </span>
                                        ) : null}
                                      </p>
                                    </div>
                                    {c.phone && (
                                      <p className="flex items-center gap-1 text-[11px] font-medium text-foreground/80">
                                        <Phone className="h-3 w-3 text-muted-foreground" />
                                        {c.phone}
                                      </p>
                                    )}
                                    <p className="text-xs tabular-nums text-muted-foreground">
                                      Deuda:{" "}
                                      <span
                                        className={
                                          c.currentDebt > 0
                                            ? "font-bold text-warning"
                                            : "text-foreground/70"
                                        }
                                      >
                                        {formatCOP(c.currentDebt)}
                                      </span>
                                      {c.creditStatus === "whitelist_credit" &&
                                        (c.creditLimit !== null && c.creditLimit !== undefined
                                          ? ` · Cupo: ${formatCOP(c.creditLimit)}`
                                          : " · Cupo: Sin tope")}
                                    </p>
                                    {c.statusReason && (
                                      <p className="text-[11px] italic text-muted-foreground">
                                        {c.statusReason}
                                      </p>
                                    )}
                                  </div>
                                  <div className="flex shrink-0 items-center gap-1.5">
                                    <select
                                      value={c.creditStatus}
                                      onChange={(e) =>
                                        void runAction(
                                          `Estado de ${c.fullName} actualizado`,
                                          async () => {
                                            const nextSt = e.target.value as
                                              | "standard"
                                              | "whitelist_credit"
                                              | "blacklist_blocked";
                                            await apiFetch(
                                              `/api/v1/branches/${branchId}/customers/${c.id}`,
                                              {
                                                method: "PATCH",
                                                body: JSON.stringify({
                                                  creditStatus: nextSt,
                                                  ...(nextSt === "blacklist_blocked"
                                                    ? { creditLimit: 0 }
                                                    : {}),
                                                }),
                                              },
                                            );
                                          },
                                        )
                                      }
                                      className="rounded-xl border border-white/15 bg-card px-2 py-1.5 text-[11px] font-bold"
                                    >
                                      <option value="whitelist_credit">Lista Blanca</option>
                                      <option value="standard">Frecuente</option>
                                      <option value="blacklist_blocked">Lista Negra</option>
                                    </select>
                                    <button
                                      type="button"
                                      title="Editar datos del cliente"
                                      onClick={() => {
                                        haptics.tap();
                                        setEditingCustId(c.id);
                                        setEditCustName(c.fullName);
                                        setEditCustNickname(c.nickname ?? "");
                                        setEditCustPhone(c.phone ?? "");
                                        setEditCustLimit(
                                          c.creditLimit !== null && c.creditLimit !== undefined
                                            ? String(c.creditLimit)
                                            : "",
                                        );
                                        setEditCustReason(c.statusReason ?? "");
                                        setEditCustStatus(c.creditStatus);
                                      }}
                                      className="press-response flex h-8 w-8 items-center justify-center rounded-lg bg-secondary text-foreground"
                                    >
                                      <Pencil className="h-3.5 w-3.5" />
                                    </button>
                                  </div>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })()}
            </section>
        </fieldset>
      )}
    </div>
  );
}
