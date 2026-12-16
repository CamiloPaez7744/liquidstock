import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  buildComboPresentationForExplosion,
  comboTemplateMatchesPresentation,
  computeComboTemplatePrice,
  DEFAULT_BRANCH_FEATURE_FLAGS,
  explodePresentationSale,
  formatComboDisplayLabel,
  generateUuidV7,
  isComboTemplateScheduledAt,
  type BranchFeatureFlags,
  type ComboFixedRecipeItem,
  type ComboTemplate,
  type PresentationGroup,
  type ProductKind,
  type ProductPresentation,
  type StaffEntryType,
  type StaffPricingMode,
  type StaffSettlementMode,
  type UserRole,
} from "@liquistock/domain";
import {
  requireBranchRole,
} from "../../../infrastructure/auth/auth-guard.js";
import { db, type DbClient, withTransaction } from "../../../infrastructure/db/pool.js";
import { ensureOpenPoolStockViaAutoUncork } from "../../../infrastructure/db/uncork-inventory.js";
import { getBranchOpenShiftStatus } from "../../../infrastructure/db/treasury.js";
import { branchHub } from "../../../infrastructure/realtime/branch-hub.js";
import {
  boundedMoneyNonNegSchema,
  boundedMoneyPositiveSchema,
  requireValidUuid,
} from "../validation.js";

const SELF_VOID_WINDOW_SECONDS = 180; // 3 minutes for non-admin self-void

const STAFF_WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function getCurrentBranchClock(timeZone = "America/Bogota"): {
  isoDay: number;
  hhmm: string;
  yyyymmdd: string;
} {
  const date = new Date();
  const tz = timeZone && timeZone.trim() ? timeZone.trim() : "America/Bogota";
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hour12: false,
    }).formatToParts(date);
    const get = (type: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === type)?.value ?? "";
    const rawHour = get("hour");
    const hh = rawHour === "24" ? "00" : rawHour.padStart(2, "0");
    return {
      isoDay: STAFF_WEEKDAY_TO_ISO[get("weekday")] ?? 1,
      hhmm: `${hh}:${get("minute").padStart(2, "0")}`,
      yyyymmdd: `${get("year")}-${get("month").padStart(2, "0")}-${get("day").padStart(2, "0")}`,
    };
  } catch {
    const jsDay = date.getDay();
    return {
      isoDay: jsDay === 0 ? 7 : jsDay,
      hhmm: `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`,
      yyyymmdd: `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`,
    };
  }
}

const consumptionSchema = z.object({
  presentationId: z.string().uuid(),
  comboTemplateId: z.string().uuid().optional().nullable(),
  quantity: z.number().int().min(1).max(50).default(1),
  notes: z.string().trim().max(240).optional().nullable(),
});

const adjustmentSchema = z.object({
  entryType: z.enum(["charge_adjustment", "credit_adjustment", "cash_advance"]),
  amount: boundedMoneyPositiveSchema,
  description: z.string().trim().min(2).max(200),
  reason: z.string().trim().max(240).optional().nullable(),
  paymentMethodId: z.string().uuid().optional().nullable(),
});

const voidEntrySchema = z.object({
  reason: z.string().trim().min(2).max(200).default("Error de digitación"),
});

const settleSchema = z.object({
  settlementMode: z.enum([
    "payroll_deduction",
    "direct_payment",
    "business_absorbed",
    "owner_draw",
  ]),
  entryIds: z.array(z.string().uuid()).max(500).optional(),
  grossPayrollAmount: boundedMoneyNonNegSchema.optional(),
  paymentMethodId: z.string().uuid().optional().nullable(),
  notes: z.string().trim().max(240).optional().nullable(),
});

async function assertPaymentMethodInBranch(
  client: DbClient,
  paymentMethodId: string,
  branchId: string,
): Promise<{ id: string; name: string } | null> {
  const res = await client.query<{ id: string; name: string }>(
    `SELECT id, name
     FROM payment_methods
     WHERE id = $1 AND branch_id = $2 AND is_active = true
     LIMIT 1`,
    [paymentMethodId, branchId],
  );
  return res.rows[0] ?? null;
}

async function isShiftClosed(client: DbClient, cashShiftId: string | null): Promise<boolean> {
  if (!cashShiftId) return false;
  const res = await client.query<{ status: string }>(
    `SELECT status FROM cash_shifts WHERE id = $1`,
    [cashShiftId],
  );
  return res.rows[0]?.status === "closed";
}

function roundMoney(v: number): number {
  return Math.round(v * 100) / 100;
}

function formatCopSimple(amount: number): string {
  return `$${Math.round(amount).toLocaleString("es-CO")}`;
}

type StaffEntryRow = {
  id: string;
  userId: string;
  cashShiftId: string | null;
  entryType: StaffEntryType;
  menuProductId: string | null;
  presentationId: string | null;
  comboTemplateId: string | null;
  quantity: number;
  productNameSnap: string | null;
  presentationNameSnap: string | null;
  catalogUnitPriceSnap: number;
  chargedUnitPriceSnap: number;
  unitCostSnap: number;
  pricingModeSnap: string;
  amount: number;
  description: string;
  reason: string | null;
  status: "pending" | "settled" | "voided";
  settlementId: string | null;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  allyPayoutSnap: number;
  createdBy: string;
  createdByName: string;
  voidedByName: string | null;
  voidReason: string | null;
  voidedAt: string | null;
  createdAt: string;
  ageSeconds: number;
};

type StaffSettlementRow = {
  id: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  cashShiftId: string | null;
  settlementMode: StaffSettlementMode;
  grossPayrollAmount: number;
  settledEntriesTotal: number;
  netCashAmount: number;
  carryoverAmount: number;
  costTotalSnap: number;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  notes: string | null;
  settledByName: string;
  createdAt: string;
};

function enrichEntryWithSelfVoid(entry: StaffEntryRow, viewerUserId: string, viewerIsAdmin: boolean) {
  const remaining = Math.max(0, Math.floor(SELF_VOID_WINDOW_SECONDS - entry.ageSeconds));
  const isOwnRecentConsumption =
    entry.status === "pending" &&
    entry.entryType === "consumption" &&
    entry.userId === viewerUserId &&
    entry.createdBy === viewerUserId &&
    entry.ageSeconds <= SELF_VOID_WINDOW_SECONDS;

  return {
    id: entry.id,
    userId: entry.userId,
    cashShiftId: entry.cashShiftId,
    entryType: entry.entryType,
    menuProductId: entry.menuProductId,
    presentationId: entry.presentationId,
    comboTemplateId: entry.comboTemplateId,
    quantity: entry.quantity,
    productNameSnap: entry.productNameSnap,
    presentationNameSnap: entry.presentationNameSnap,
    catalogUnitPriceSnap: entry.catalogUnitPriceSnap,
    chargedUnitPriceSnap: entry.chargedUnitPriceSnap,
    unitCostSnap: entry.unitCostSnap,
    pricingModeSnap: entry.pricingModeSnap,
    amount: entry.amount,
    description: entry.description,
    reason: entry.reason,
    status: entry.status,
    settlementId: entry.settlementId,
    paymentMethodId: entry.paymentMethodId,
    paymentMethodName: entry.paymentMethodName,
    allyPayoutSnap: entry.allyPayoutSnap,
    createdBy: entry.createdBy,
    createdByName: entry.createdByName,
    voidedByName: entry.voidedByName,
    voidReason: entry.voidReason,
    voidedAt: entry.voidedAt,
    createdAt: entry.createdAt,
    canVoid: entry.status === "pending" && (viewerIsAdmin || isOwnRecentConsumption),
    canSelfVoid: isOwnRecentConsumption,
    selfVoidSecondsLeft: isOwnRecentConsumption ? remaining : 0,
  };
}

export async function registerStaffAccountsRoutes(app: FastifyInstance) {
  // ============================================================================
  // 1. MI CUENTA (Cualquier integrante autenticado ve SU PROPIA cuenta personal)
  // ============================================================================
  app.get("/api/v1/branches/:branchId/staff-accounts/me", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchRole(request, reply, branchId, ["admin", "cashier", "waiter"]);
    if (!auth) return;

    const membership = auth.memberships.find((m) => m.branchId === branchId);
    const isAdmin = membership?.role === "admin";

    const [branchRes, shiftStatus, entriesRes, settlementsRes] = await Promise.all([
      db.query<{ staffPricingMode: StaffPricingMode; staffDiscountPct: number }>(
        `SELECT staff_pricing_mode AS "staffPricingMode",
                staff_discount_pct::float8 AS "staffDiscountPct"
         FROM branches WHERE id = $1`,
        [branchId],
      ),
      getBranchOpenShiftStatus(branchId),
      db.query<StaffEntryRow>(
        `SELECT e.id, e.user_id AS "userId", e.cash_shift_id AS "cashShiftId",
                e.entry_type AS "entryType",
                e.menu_product_id AS "menuProductId",
                e.presentation_id AS "presentationId",
                e.combo_template_id AS "comboTemplateId",
                e.quantity,
                e.product_name_snap AS "productNameSnap",
                e.presentation_name_snap AS "presentationNameSnap",
                e.catalog_unit_price_snap::float8 AS "catalogUnitPriceSnap",
                e.charged_unit_price_snap::float8 AS "chargedUnitPriceSnap",
                e.unit_cost_snap::float8 AS "unitCostSnap",
                e.pricing_mode_snap AS "pricingModeSnap",
                e.amount::float8 AS amount,
                e.description, e.reason, e.status,
                e.settlement_id AS "settlementId",
                e.payment_method_id AS "paymentMethodId",
                pm.name AS "paymentMethodName",
                e.ally_payout_snap::float8 AS "allyPayoutSnap",
                e.created_by AS "createdBy",
                uc.full_name AS "createdByName",
                uv.full_name AS "voidedByName",
                e.void_reason AS "voidReason",
                e.voided_at AS "voidedAt",
                e.created_at AS "createdAt",
                EXTRACT(EPOCH FROM (now() - e.created_at))::float8 AS "ageSeconds"
         FROM staff_account_entries e
         JOIN users uc ON uc.id = e.created_by
         LEFT JOIN users uv ON uv.id = e.voided_by
         LEFT JOIN payment_methods pm ON pm.id = e.payment_method_id
         WHERE e.branch_id = $1 AND e.user_id = $2
         ORDER BY CASE WHEN e.status = 'pending' THEN 0 ELSE 1 END ASC, e.created_at DESC
         LIMIT 100`,
        [branchId, auth.userId],
      ),
      db.query<StaffSettlementRow>(
        `SELECT s.id, s.user_id AS "userId", u.full_name AS "userName",
                COALESCE(bm.role, 'waiter') AS "userRole",
                s.cash_shift_id AS "cashShiftId",
                s.settlement_mode AS "settlementMode",
                s.gross_payroll_amount::float8 AS "grossPayrollAmount",
                s.settled_entries_total::float8 AS "settledEntriesTotal",
                s.net_cash_amount::float8 AS "netCashAmount",
                s.carryover_amount::float8 AS "carryoverAmount",
                s.cost_total_snap::float8 AS "costTotalSnap",
                s.payment_method_id AS "paymentMethodId",
                pm.name AS "paymentMethodName",
                s.notes,
                us.full_name AS "settledByName",
                s.created_at AS "createdAt"
         FROM staff_settlements s
         JOIN users u ON u.id = s.user_id
         JOIN users us ON us.id = s.settled_by
         LEFT JOIN branch_memberships bm ON bm.branch_id = s.branch_id AND bm.user_id = s.user_id
         LEFT JOIN payment_methods pm ON pm.id = s.payment_method_id
         WHERE s.branch_id = $1 AND s.user_id = $2
         ORDER BY s.created_at DESC
         LIMIT 20`,
        [branchId, auth.userId],
      ),
    ]);

    const activeShiftId = shiftStatus.shift?.id ?? null;
    const pendingEntries = entriesRes.rows.filter((e) => e.status === "pending");
    const pendingBalance = roundMoney(pendingEntries.reduce((acc, e) => acc + e.amount, 0));
    const currentShiftTotal = activeShiftId
      ? roundMoney(
          pendingEntries
            .filter((e) => e.cashShiftId === activeShiftId)
            .reduce((acc, e) => acc + e.amount, 0),
        )
      : 0;
    const pendingConsumptionTotal = roundMoney(
      pendingEntries.filter((e) => e.entryType === "consumption").reduce((acc, e) => acc + e.amount, 0),
    );
    const pendingAdvancesTotal = roundMoney(
      pendingEntries.filter((e) => e.entryType === "cash_advance").reduce((acc, e) => acc + e.amount, 0),
    );
    const pendingAdjustmentsTotal = roundMoney(
      pendingEntries
        .filter((e) => e.entryType !== "consumption" && e.entryType !== "cash_advance")
        .reduce((acc, e) => acc + e.amount, 0),
    );

    return {
      user: {
        id: auth.userId,
        fullName: auth.fullName,
        role: membership?.role ?? "waiter",
      },
      pricingPolicy: branchRes.rows[0] ?? { staffPricingMode: "catalog", staffDiscountPct: 0 },
      selfVoidWindowSeconds: SELF_VOID_WINDOW_SECONDS,
      hasOpenShift: Boolean(shiftStatus.shift && !shiftStatus.isExpired24h),
      pendingBalance,
      pendingCount: pendingEntries.length,
      currentShiftTotal,
      pendingConsumptionTotal,
      pendingAdvancesTotal,
      pendingAdjustmentsTotal,
      entries: entriesRes.rows.map((e) => enrichEntryWithSelfVoid(e, auth.userId, isAdmin)),
      settlements: settlementsRes.rows,
    };
  });

  // ============================================================================
  // 2. CUENTAS DEL EQUIPO (Solo Admin: resumen y detalle de todo el personal)
  // ============================================================================
  app.get("/api/v1/branches/:branchId/staff-accounts", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const [branchRes, membersRes, entriesRes, settlementsRes, totalsRes] = await Promise.all([
      db.query<{ staffPricingMode: StaffPricingMode; staffDiscountPct: number }>(
        `SELECT staff_pricing_mode AS "staffPricingMode",
                staff_discount_pct::float8 AS "staffDiscountPct"
         FROM branches WHERE id = $1`,
        [branchId],
      ),
      db.query<{ userId: string; fullName: string; role: UserRole; isActive: boolean }>(
        `SELECT u.id AS "userId", u.full_name AS "fullName", bm.role, bm.is_active AS "isActive"
         FROM branch_memberships bm
         JOIN users u ON u.id = bm.user_id
         WHERE bm.branch_id = $1 AND (bm.is_active = true OR EXISTS (
           SELECT 1 FROM staff_account_entries e
           WHERE e.branch_id = $1 AND e.user_id = u.id AND e.status = 'pending'
         ))
         ORDER BY CASE bm.role WHEN 'waiter' THEN 0 WHEN 'cashier' THEN 1 ELSE 2 END ASC, u.full_name ASC`,
        [branchId],
      ),
      db.query<StaffEntryRow>(
        `SELECT e.id, e.user_id AS "userId", e.cash_shift_id AS "cashShiftId",
                e.entry_type AS "entryType",
                e.menu_product_id AS "menuProductId",
                e.presentation_id AS "presentationId",
                e.combo_template_id AS "comboTemplateId",
                e.quantity,
                e.product_name_snap AS "productNameSnap",
                e.presentation_name_snap AS "presentationNameSnap",
                e.catalog_unit_price_snap::float8 AS "catalogUnitPriceSnap",
                e.charged_unit_price_snap::float8 AS "chargedUnitPriceSnap",
                e.unit_cost_snap::float8 AS "unitCostSnap",
                e.pricing_mode_snap AS "pricingModeSnap",
                e.amount::float8 AS amount,
                e.description, e.reason, e.status,
                e.settlement_id AS "settlementId",
                e.payment_method_id AS "paymentMethodId",
                pm.name AS "paymentMethodName",
                e.ally_payout_snap::float8 AS "allyPayoutSnap",
                e.created_by AS "createdBy",
                uc.full_name AS "createdByName",
                uv.full_name AS "voidedByName",
                e.void_reason AS "voidReason",
                e.voided_at AS "voidedAt",
                e.created_at AS "createdAt",
                EXTRACT(EPOCH FROM (now() - e.created_at))::float8 AS "ageSeconds"
         FROM staff_account_entries e
         JOIN users uc ON uc.id = e.created_by
         LEFT JOIN users uv ON uv.id = e.voided_by
         LEFT JOIN payment_methods pm ON pm.id = e.payment_method_id
         WHERE e.branch_id = $1
         ORDER BY CASE WHEN e.status = 'pending' THEN 0 ELSE 1 END ASC, e.created_at DESC
         LIMIT 500`,
        [branchId],
      ),
      db.query<StaffSettlementRow>(
        `SELECT s.id, s.user_id AS "userId", u.full_name AS "userName",
                COALESCE(bm.role, 'waiter') AS "userRole",
                s.cash_shift_id AS "cashShiftId",
                s.settlement_mode AS "settlementMode",
                s.gross_payroll_amount::float8 AS "grossPayrollAmount",
                s.settled_entries_total::float8 AS "settledEntriesTotal",
                s.net_cash_amount::float8 AS "netCashAmount",
                s.carryover_amount::float8 AS "carryoverAmount",
                s.cost_total_snap::float8 AS "costTotalSnap",
                s.payment_method_id AS "paymentMethodId",
                pm.name AS "paymentMethodName",
                s.notes,
                us.full_name AS "settledByName",
                s.created_at AS "createdAt"
         FROM staff_settlements s
         JOIN users u ON u.id = s.user_id
         JOIN users us ON us.id = s.settled_by
         LEFT JOIN branch_memberships bm ON bm.branch_id = s.branch_id AND bm.user_id = s.user_id
         LEFT JOIN payment_methods pm ON pm.id = s.payment_method_id
         WHERE s.branch_id = $1
         ORDER BY s.created_at DESC
         LIMIT 60`,
        [branchId],
      ),
      db.query<{
        absorbedValue: number;
        absorbedCost: number;
        ownerDrawValue: number;
        ownerDrawCost: number;
      }>(
        `SELECT
           COALESCE(SUM(settled_entries_total) FILTER (WHERE settlement_mode = 'business_absorbed'), 0)::float8 AS "absorbedValue",
           COALESCE(SUM(cost_total_snap) FILTER (WHERE settlement_mode = 'business_absorbed'), 0)::float8 AS "absorbedCost",
           COALESCE(SUM(settled_entries_total) FILTER (WHERE settlement_mode = 'owner_draw'), 0)::float8 AS "ownerDrawValue",
           COALESCE(SUM(cost_total_snap) FILTER (WHERE settlement_mode = 'owner_draw'), 0)::float8 AS "ownerDrawCost"
         FROM staff_settlements
         WHERE branch_id = $1`,
        [branchId],
      ),
    ]);

    const entriesByUser = new Map<string, ReturnType<typeof enrichEntryWithSelfVoid>[]>();
    for (const row of entriesRes.rows) {
      const list = entriesByUser.get(row.userId) ?? [];
      list.push(enrichEntryWithSelfVoid(row, auth.userId, true));
      entriesByUser.set(row.userId, list);
    }

    const settlementsByUser = new Map<string, StaffSettlementRow[]>();
    for (const s of settlementsRes.rows) {
      const list = settlementsByUser.get(s.userId) ?? [];
      list.push(s);
      settlementsByUser.set(s.userId, list);
    }

    let totalPendingBalance = 0;
    let totalPendingCount = 0;
    let totalPendingCost = 0;

    const members = membersRes.rows.map((m) => {
      const userEntries = entriesByUser.get(m.userId) ?? [];
      const pending = userEntries.filter((e) => e.status === "pending");
      const pendingBalance = roundMoney(pending.reduce((acc, e) => acc + e.amount, 0));
      const pendingCost = roundMoney(
        pending
          .filter((e) => e.entryType === "consumption")
          .reduce((acc, e) => acc + e.unitCostSnap * e.quantity, 0),
      );
      const pendingConsumptionTotal = roundMoney(
        pending.filter((e) => e.entryType === "consumption").reduce((acc, e) => acc + e.amount, 0),
      );
      const pendingAdvancesTotal = roundMoney(
        pending.filter((e) => e.entryType === "cash_advance").reduce((acc, e) => acc + e.amount, 0),
      );
      const pendingAdjustmentsTotal = roundMoney(
        pending
          .filter((e) => e.entryType !== "consumption" && e.entryType !== "cash_advance")
          .reduce((acc, e) => acc + e.amount, 0),
      );

      totalPendingBalance = roundMoney(totalPendingBalance + pendingBalance);
      totalPendingCount += pending.length;
      totalPendingCost = roundMoney(totalPendingCost + pendingCost);

      return {
        userId: m.userId,
        fullName: m.fullName,
        role: m.role,
        isActive: m.isActive,
        pendingBalance,
        pendingCount: pending.length,
        pendingCost,
        pendingConsumptionTotal,
        pendingAdvancesTotal,
        pendingAdjustmentsTotal,
        entries: userEntries.slice(0, 60),
        settlements: (settlementsByUser.get(m.userId) ?? []).slice(0, 15),
      };
    });

    const totals = totalsRes.rows[0] ?? {
      absorbedValue: 0,
      absorbedCost: 0,
      ownerDrawValue: 0,
      ownerDrawCost: 0,
    };

    return {
      pricingPolicy: branchRes.rows[0] ?? { staffPricingMode: "catalog", staffDiscountPct: 0 },
      selfVoidWindowSeconds: SELF_VOID_WINDOW_SECONDS,
      summary: {
        totalPendingBalance,
        totalPendingCount,
        totalPendingCost,
        totalBusinessAbsorbedValue: totals.absorbedValue,
        totalBusinessAbsorbedCost: totals.absorbedCost,
        totalOwnerDrawValue: totals.ownerDrawValue,
        totalOwnerDrawCost: totals.ownerDrawCost,
      },
      members,
      recentSettlements: settlementsRes.rows,
    };
  });

  // ============================================================================
  // 3. REGISTRAR CONSUMO DEL PERSONAL (con explosión de receta + espuma + aliado)
  // ============================================================================
  app.post("/api/v1/branches/:branchId/staff-accounts/:userId/consumption", async (request, reply) => {
    const { branchId, userId } = request.params as { branchId: string; userId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, userId, "Usuario")) return;
    const auth = await requireBranchRole(request, reply, branchId, ["admin", "cashier", "waiter"]);
    if (!auth) return;

    const actorRole = auth.memberships.find((m) => m.branchId === branchId)?.role ?? "waiter";
    const isAdmin = actorRole === "admin";
    if (!isAdmin && userId !== auth.userId) {
      return reply.status(403).send({
        error: "STAFF_SELF_ONLY",
        message: "Solo puedes registrar consumos en tu propia cuenta personal.",
      });
    }

    const parsed = consumptionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_STAFF_CONSUMPTION",
        message: "Selecciona un producto válido y una cantidad mayor a 0.",
        issues: parsed.error.issues,
      });
    }
    const d = parsed.data;

    // Non-admins require an open non-expired shift to log consumption
    const shiftStatus = await getBranchOpenShiftStatus(branchId);
    if (!isAdmin && !shiftStatus.shift) {
      return reply.status(409).send({
        error: "SHIFT_REQUIRED",
        message: "Debe existir un turno de caja abierto para registrar consumo en tu cuenta.",
      });
    }
    if (!isAdmin && shiftStatus.isExpired24h) {
      return reply.status(409).send({
        error: "SHIFT_EXPIRED_24H",
        message: "El turno actual superó las 24 horas. Cierra y abre turno antes de registrar consumos.",
      });
    }

    try {
      const created = await withTransaction(async (client) => {
        const targetRes = await client.query<{ user_id: string; full_name: string }>(
          `SELECT u.id AS user_id, u.full_name
           FROM branch_memberships bm
           JOIN users u ON u.id = bm.user_id
           WHERE bm.branch_id = $1 AND bm.user_id = $2 AND bm.is_active = true AND u.is_active = true
           LIMIT 1`,
          [branchId, userId],
        );
        const targetUser = targetRes.rows[0];
        if (!targetUser) throw new Error("STAFF_MEMBER_NOT_FOUND");

        const presRes = await client.query<{
          id: string;
          menu_product_id: string;
          name: string;
          presentation_group: PresentationGroup;
          sale_price: string;
          ally_id: string | null;
          ally_payout_amount: string;
          product_name: string;
          product_kind: ProductKind;
          category_id: string;
          timezone: string | null;
          feature_flags: BranchFeatureFlags | null;
          staff_pricing_mode: StaffPricingMode;
          staff_discount_pct: string;
        }>(
          `SELECT
             pp.id, pp.menu_product_id, pp.name, pp.presentation_group, pp.sale_price::text,
             COALESCE(pp.ally_id, mp.ally_id) AS ally_id, pp.ally_payout_amount::text,
             mp.name AS product_name, mp.product_kind, mp.category_id, b.timezone,
             b.feature_flags, b.staff_pricing_mode, b.staff_discount_pct::text
           FROM product_presentations pp
           JOIN menu_products mp ON mp.id = pp.menu_product_id
           JOIN branches b ON b.id = pp.branch_id
           WHERE pp.id = $1 AND pp.branch_id = $2 AND pp.is_active = true AND mp.is_active = true`,
          [d.presentationId, branchId],
        );
        const pres = presRes.rows[0];
        if (!pres) throw new Error("PRESENTATION_NOT_FOUND");

        const recipesRes = await client.query<{
          id: string;
          presentation_id: string;
          inventory_item_id: string;
          display_unit: string;
          display_quantity: string;
          quantity_base: string;
          pour_loss_percent: string;
          fixed_loss_base: string;
        }>(
          `SELECT id, presentation_id, inventory_item_id, display_unit,
                  display_quantity::text, quantity_base::text,
                  pour_loss_percent::text, fixed_loss_base::text
           FROM presentation_recipes
           WHERE presentation_id = $1`,
          [pres.id],
        );

        let comboTemplate: ComboTemplate | null = null;
        if (d.comboTemplateId) {
          const staffClock = getCurrentBranchClock(pres.timezone ?? "America/Bogota");
          const tplRes = await client.query<{
            id: string;
            branch_id: string;
            name: string;
            short_label: string | null;
            scope_type: "category" | "product";
            target_id: string;
            presentation_group: PresentationGroup;
            presentation_name: string | null;
            base_quantity: number;
            companion_type: "ally" | "house" | "both";
            pricing_mode: "fixed_price" | "add_on_price";
            price_value: string;
            ally_id: string | null;
            ally_payout_amount: string;
            fixed_recipes: ComboFixedRecipeItem[] | null;
            event_tag: string | null;
            valid_from: string | null;
            valid_until: string | null;
            days_of_week: number[] | null;
            start_time: string | null;
            end_time: string | null;
            is_active: boolean;
          }>(
            `SELECT id, branch_id, name, short_label, scope_type, target_id, presentation_group,
                    presentation_name, base_quantity, companion_type, pricing_mode, price_value::text,
                    ally_id, ally_payout_amount::text,
                    COALESCE(fixed_recipes, '[]'::jsonb) AS fixed_recipes,
                    event_tag,
                    to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
                    to_char(valid_until, 'YYYY-MM-DD') AS valid_until,
                    days_of_week,
                    to_char(start_time, 'HH24:MI') AS start_time,
                    to_char(end_time, 'HH24:MI') AS end_time,
                    is_active
             FROM combo_templates
             WHERE id = $1 AND branch_id = $2 AND is_active = true`,
            [d.comboTemplateId, branchId],
          );
          const row = tplRes.rows[0];
          if (row) {
            const candidate: ComboTemplate = {
              id: row.id,
              branchId: row.branch_id,
              name: row.name,
              shortLabel: row.short_label,
              scopeType: row.scope_type,
              targetId: row.target_id,
              presentationGroup: row.presentation_group,
              presentationName: row.presentation_name,
              baseQuantity: Math.max(1, Number(row.base_quantity ?? 1)),
              companionType: row.companion_type ?? "ally",
              pricingMode: row.pricing_mode,
              priceValue: Number(row.price_value),
              allyId: row.ally_id,
              allyPayoutAmount: Number(row.ally_payout_amount),
              fixedRecipes: Array.isArray(row.fixed_recipes) ? row.fixed_recipes : [],
              eventTag: row.event_tag,
              validFrom: row.valid_from,
              validUntil: row.valid_until,
              daysOfWeek: Array.isArray(row.days_of_week) ? row.days_of_week.map(Number) : null,
              startTime: row.start_time,
              endTime: row.end_time,
              isActive: row.is_active,
            };
            const matchesPres = comboTemplateMatchesPresentation(
              candidate,
              { id: pres.menu_product_id, categoryId: pres.category_id },
              { name: pres.name, presentationGroup: pres.presentation_group },
            );
            const matchesSchedule = isComboTemplateScheduledAt(candidate, {
              isoDayOfWeek: staffClock.isoDay,
              currentTimeHHMM: staffClock.hhmm,
              currentDateYYYYMMDD: staffClock.yyyymmdd,
            });
            if (matchesPres && matchesSchedule) {
              comboTemplate = candidate;
            }
          }
        }

        const featureFlags: BranchFeatureFlags = {
          ...DEFAULT_BRANCH_FEATURE_FLAGS,
          ...(pres.feature_flags ?? {}),
        };

        const catalogUnitPrice = comboTemplate
          ? computeComboTemplatePrice(comboTemplate, Number(pres.sale_price))
          : Number(pres.sale_price);
        const effectivePresentationName = comboTemplate
          ? formatComboDisplayLabel(comboTemplate, pres.name)
          : pres.name;
        const effectiveProductKind: ProductKind = comboTemplate ? "combo" : pres.product_kind;
        const effectiveAllyId = comboTemplate?.allyId ?? pres.ally_id;
        const effectiveAllyPayout = comboTemplate?.allyId
          ? comboTemplate.allyPayoutAmount
          : Number(pres.ally_payout_amount);

        const domainPresentation: ProductPresentation = {
          id: pres.id,
          branchId,
          menuProductId: pres.menu_product_id,
          name: effectivePresentationName,
          presentationGroup: pres.presentation_group,
          salePrice: catalogUnitPrice,
          allyId: effectiveAllyId,
          allyPayoutAmount: effectiveAllyPayout,
          isAvailable: true,
          sortOrder: 0,
          recipes: recipesRes.rows.map((r) => ({
            id: r.id,
            presentationId: r.presentation_id,
            inventoryItemId: r.inventory_item_id,
            displayUnit: r.display_unit as ProductPresentation["recipes"][number]["displayUnit"],
            displayQuantity: Number(r.display_quantity),
            quantityBase: Number(r.quantity_base),
            pourLossPercent: Number(r.pour_loss_percent),
            fixedLossBase: Number(r.fixed_loss_base),
          })),
        };

        const explosionPresentation = comboTemplate
          ? buildComboPresentationForExplosion(domainPresentation, comboTemplate)
          : domainPresentation;

        const explosion = explodePresentationSale({
          productKind: effectiveProductKind,
          presentation: explosionPresentation,
          quantity: d.quantity,
          applyFoamLossFormula: featureFlags.enableFoamLossFormula,
        });

        const entryId = generateUuidV7();
        const openShiftId = shiftStatus.shift?.id ?? null;

        // Deduct inventory (with auto-uncork if enabled on open bar pools) & sum exact real inventory cost
        let totalInventoryCost = 0;
        for (const deduction of explosion.deductions) {
          const { currentStockBase: prevStock, avgUnitCostBase: avgCost } =
            await ensureOpenPoolStockViaAutoUncork(client, {
              branchId,
              inventoryItemId: deduction.inventoryItemId,
              requiredBase: deduction.totalDeductionBase,
              createdBy: auth.userId,
              referenceType: "staff_consumption",
              referenceId: entryId,
            });
          const nextStock = Math.round((prevStock - deduction.totalDeductionBase) * 1000) / 1000;
          totalInventoryCost += avgCost * deduction.totalDeductionBase;

          await client.query(
            `UPDATE inventory_items SET current_stock_base = $2, updated_at = now() WHERE id = $1`,
            [deduction.inventoryItemId, nextStock],
          );

          await client.query(
            `INSERT INTO inventory_ledger (
               id, branch_id, inventory_item_id, movement_type,
               quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
               stock_after_base, unit_cost_base, reference_type, reference_id,
               reason, created_by, idempotency_key
             ) VALUES (
               $1, $2, $3, 'staff_consumption',
               $4, $5, $6,
               $7, $8, 'staff_consumption', $9,
               $10, $11, $12
             )`,
            [
              generateUuidV7(),
              branchId,
              deduction.inventoryItemId,
              -deduction.totalDeductionBase,
              deduction.nominalQuantityBase,
              deduction.pourLossQuantityBase,
              nextStock,
              avgCost,
              entryId,
              `Consumo personal (${targetUser.full_name}): ${d.quantity}× ${pres.product_name} (${effectivePresentationName})`,
              auth.userId,
              generateUuidV7(),
            ],
          );
        }

        const unitCostSnap = roundMoney(totalInventoryCost / Math.max(1, d.quantity));
        const pricingMode = pres.staff_pricing_mode ?? "catalog";
        const discountPct = Number(pres.staff_discount_pct ?? "0");

        let chargedUnitPrice = catalogUnitPrice;
        if (pricingMode === "discount_pct") {
          chargedUnitPrice = roundMoney(catalogUnitPrice * Math.max(0, 1 - discountPct / 100));
        } else if (pricingMode === "cost") {
          chargedUnitPrice = roundMoney(Math.max(0, unitCostSnap + effectiveAllyPayout));
        }

        const totalAmount = roundMoney(chargedUnitPrice * d.quantity);
        const description = `${d.quantity}× ${pres.product_name} · ${effectivePresentationName}`;

        await client.query(
          `INSERT INTO staff_account_entries (
             id, branch_id, user_id, cash_shift_id, entry_type,
             menu_product_id, presentation_id, combo_template_id, quantity,
             product_name_snap, presentation_name_snap,
             catalog_unit_price_snap, charged_unit_price_snap, unit_cost_snap, pricing_mode_snap,
             amount, description, reason, status,
             ally_id_snap, ally_payout_snap, created_by
           ) VALUES (
             $1, $2, $3, $4, 'consumption',
             $5, $6, $7, $8,
             $9, $10,
             $11, $12, $13, $14,
             $15, $16, $17, 'pending',
             $18, $19, $20
           )`,
          [
            entryId,
            branchId,
            userId,
            openShiftId,
            pres.menu_product_id,
            pres.id,
            comboTemplate?.id ?? null,
            d.quantity,
            pres.product_name,
            effectivePresentationName,
            catalogUnitPrice,
            chargedUnitPrice,
            unitCostSnap,
            pricingMode,
            totalAmount,
            description,
            d.notes?.trim() || null,
            effectiveAllyId,
            effectiveAllyPayout,
            auth.userId,
          ],
        );

        // If item includes a third-party ally payout, record it so the ally still gets paid!
        if (effectiveAllyId && effectiveAllyPayout > 0) {
          await client.query(
            `INSERT INTO ally_settlement_entries (
               id, branch_id, ally_id, cash_shift_id, order_item_id, staff_entry_id, amount_payable, status
             ) VALUES ($1, $2, $3, $4, NULL, $5, $6, 'pending')`,
            [
              generateUuidV7(),
              branchId,
              effectiveAllyId,
              openShiftId,
              entryId,
              roundMoney(effectiveAllyPayout * d.quantity),
            ],
          );
        }

        return {
          id: entryId,
          userId,
          description,
          quantity: d.quantity,
          catalogUnitPrice,
          chargedUnitPrice,
          unitCostSnap,
          pricingMode,
          amount: totalAmount,
        };
      });

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "staff",
        timestamp: new Date().toISOString(),
        payload: { action: "STAFF_CONSUMPTION_ADDED", entryId: created.id, userId },
      });
      branchHub.broadcast({
        type: "SHIFT_UPDATED",
        branchId,
        originDeviceId: "staff",
        timestamp: new Date().toISOString(),
        payload: { action: "STAFF_CONSUMPTION_ADDED", entryId: created.id, userId },
      });

      return reply.status(201).send(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg === "STAFF_MEMBER_NOT_FOUND") {
        return reply.status(404).send({
          error: "STAFF_MEMBER_NOT_FOUND",
          message: "Integrante no encontrado o inactivo en esta sucursal.",
        });
      }
      if (msg === "PRESENTATION_NOT_FOUND") {
        return reply.status(404).send({
          error: "PRESENTATION_NOT_FOUND",
          message: "Presentación no encontrada o archivada.",
        });
      }
      throw err;
    }
  });

  // ============================================================================
  // 4. NOVEDADES / ADELANTOS DE EFECTIVO (Solo Admin)
  // ============================================================================
  app.post("/api/v1/branches/:branchId/staff-accounts/:userId/adjustments", async (request, reply) => {
    const { branchId, userId } = request.params as { branchId: string; userId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, userId, "Usuario")) return;
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = adjustmentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_STAFF_ADJUSTMENT",
        message: "Ingresa un monto positivo y una descripción clara.",
        issues: parsed.error.issues,
      });
    }
    const d = parsed.data;

    if (d.entryType === "cash_advance" && !d.paymentMethodId) {
      return reply.status(400).send({
        error: "PAYMENT_METHOD_REQUIRED",
        message: "Selecciona de qué cuenta/medio de pago sale el adelanto en efectivo.",
      });
    }

    try {
      const created = await withTransaction(async (client) => {
        const targetRes = await client.query<{ user_id: string; full_name: string }>(
          `SELECT u.id AS user_id, u.full_name
           FROM branch_memberships bm
           JOIN users u ON u.id = bm.user_id
           WHERE bm.branch_id = $1 AND bm.user_id = $2
           LIMIT 1`,
          [branchId, userId],
        );
        const targetUser = targetRes.rows[0];
        if (!targetUser) throw new Error("STAFF_MEMBER_NOT_FOUND");

        const openShiftRes = await client.query<{ id: string }>(
          `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
          [branchId],
        );
        const openShiftId = openShiftRes.rows[0]?.id ?? null;

        const entryId = generateUuidV7();
        let cashExpenseId: string | null = null;
        let paymentMethodId: string | null = null;
        let paymentMethodName: string | null = null;

        if (d.entryType === "cash_advance") {
          const pm = await assertPaymentMethodInBranch(client, d.paymentMethodId!, branchId);
          if (!pm) throw new Error("INVALID_PAYMENT_METHOD");
          paymentMethodId = pm.id;
          paymentMethodName = pm.name;
          cashExpenseId = generateUuidV7();

          await client.query(
            `INSERT INTO cash_expenses
               (id, branch_id, cash_shift_id, payment_method_id, category, description, amount, created_by, reference_type, reference_id)
             VALUES ($1, $2, $3, $4, 'nomina', $5, $6, $7, 'staff_advance', $8)`,
            [
              cashExpenseId,
              branchId,
              openShiftId,
              pm.id,
              `Adelanto personal: ${targetUser.full_name} · ${d.description}`,
              d.amount,
              auth.userId,
              entryId,
            ],
          );
        }

        const signedAmount =
          d.entryType === "credit_adjustment" ? -roundMoney(d.amount) : roundMoney(d.amount);

        await client.query(
          `INSERT INTO staff_account_entries (
             id, branch_id, user_id, cash_shift_id, entry_type,
             quantity, amount, description, reason, status,
             cash_expense_id, payment_method_id, created_by
           ) VALUES (
             $1, $2, $3, $4, $5,
             1, $6, $7, $8, 'pending',
             $9, $10, $11
           )`,
          [
            entryId,
            branchId,
            userId,
            openShiftId,
            d.entryType,
            signedAmount,
            d.description,
            d.reason?.trim() || null,
            cashExpenseId,
            paymentMethodId,
            auth.userId,
          ],
        );

        return {
          id: entryId,
          entryType: d.entryType,
          amount: signedAmount,
          cashExpenseId,
          paymentMethodName,
        };
      });

      branchHub.broadcast({
        type: "SHIFT_UPDATED",
        branchId,
        originDeviceId: "staff",
        timestamp: new Date().toISOString(),
        payload: { action: "STAFF_ADJUSTMENT_ADDED", entryId: created.id, userId },
      });

      return reply.status(201).send(created);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg === "STAFF_MEMBER_NOT_FOUND") {
        return reply.status(404).send({ error: "STAFF_MEMBER_NOT_FOUND", message: "Integrante no encontrado." });
      }
      if (msg === "INVALID_PAYMENT_METHOD") {
        return reply.status(400).send({
          error: "INVALID_PAYMENT_METHOD",
          message: "La cuenta seleccionada no pertenece a esta sucursal.",
        });
      }
      throw err;
    }
  });

  // ============================================================================
  // 5. ANULAR MOVIMIENTO (Mesero: solo propio consumo <= 3 min; Admin: cualquiera pendiente)
  // ============================================================================
  app.post("/api/v1/branches/:branchId/staff-accounts/entries/:entryId/void", async (request, reply) => {
    const { branchId, entryId } = request.params as { branchId: string; entryId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, entryId, "Movimiento")) return;
    const auth = await requireBranchRole(request, reply, branchId, ["admin", "cashier", "waiter"]);
    if (!auth) return;

    const actorRole = auth.memberships.find((m) => m.branchId === branchId)?.role ?? "waiter";
    const isAdmin = actorRole === "admin";

    const parsed = voidEntrySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_VOID_REASON", message: "Indica un motivo de anulación." });
    }

    try {
      const result = await withTransaction(async (client) => {
        const entryRes = await client.query<{
          id: string;
          user_id: string;
          entry_type: StaffEntryType;
          status: string;
          cash_expense_id: string | null;
          created_by: string;
          description: string;
          age_seconds: number;
        }>(
          `SELECT id, user_id, entry_type, status, cash_expense_id, created_by, description,
                  EXTRACT(EPOCH FROM (now() - created_at))::float8 AS age_seconds
           FROM staff_account_entries
           WHERE id = $1 AND branch_id = $2
           FOR UPDATE`,
          [entryId, branchId],
        );
        const entry = entryRes.rows[0];
        if (!entry) throw new Error("STAFF_ENTRY_NOT_FOUND");
        if (entry.status !== "pending") throw new Error("STAFF_ENTRY_NOT_PENDING");

        if (!isAdmin) {
          if (entry.user_id !== auth.userId || entry.created_by !== auth.userId) {
            throw new Error("STAFF_VOID_FORBIDDEN");
          }
          if (entry.entry_type !== "consumption") {
            throw new Error("STAFF_VOID_ADMIN_ONLY");
          }
          if (entry.age_seconds > SELF_VOID_WINDOW_SECONDS) {
            throw new Error("STAFF_SELF_VOID_EXPIRED");
          }
        }

        // If this was a cash advance, ensure its cash shift is still open before deleting the linked cash expense
        if (entry.entry_type === "cash_advance" && entry.cash_expense_id) {
          const expRes = await client.query<{ cash_shift_id: string | null }>(
            `SELECT cash_shift_id FROM cash_expenses WHERE id = $1 AND branch_id = $2`,
            [entry.cash_expense_id, branchId],
          );
          if (expRes.rows[0] && (await isShiftClosed(client, expRes.rows[0].cash_shift_id))) {
            throw new Error("SHIFT_ALREADY_CLOSED");
          }
          await client.query(`DELETE FROM cash_expenses WHERE id = $1 AND branch_id = $2`, [
            entry.cash_expense_id,
            branchId,
          ]);
        }

        await client.query(
          `UPDATE staff_account_entries
           SET status = 'voided',
               voided_by = $2,
               void_reason = $3,
               voided_at = now()
           WHERE id = $1`,
          [entryId, auth.userId, parsed.data.reason],
        );

        // Reverse inventory deductions & void pending ally payout if consumption
        if (entry.entry_type === "consumption") {
          const ledgerRows = await client.query<{
            inventory_item_id: string;
            quantity_delta_base: string;
            nominal_qty_base: string;
            pour_loss_qty_base: string;
            unit_cost_base: string;
          }>(
            `SELECT inventory_item_id, quantity_delta_base::text, nominal_qty_base::text,
                    pour_loss_qty_base::text, unit_cost_base::text
             FROM inventory_ledger
             WHERE branch_id = $1 AND reference_type = 'staff_consumption' AND reference_id = $2`,
            [branchId, entryId],
          );

          for (const row of ledgerRows.rows) {
            const reversalDelta = Math.abs(Number(row.quantity_delta_base));
            const invRes = await client.query<{ current_stock_base: string }>(
              `SELECT current_stock_base::text
               FROM inventory_items
               WHERE id = $1 AND branch_id = $2
               FOR UPDATE`,
              [row.inventory_item_id, branchId],
            );
            const prevStock = Number(invRes.rows[0]?.current_stock_base ?? "0");
            const nextStock = Math.round((prevStock + reversalDelta) * 1000) / 1000;

            await client.query(
              `UPDATE inventory_items SET current_stock_base = $2, updated_at = now() WHERE id = $1`,
              [row.inventory_item_id, nextStock],
            );

            await client.query(
              `INSERT INTO inventory_ledger (
                 id, branch_id, inventory_item_id, movement_type,
                 quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
                 stock_after_base, unit_cost_base, reference_type, reference_id,
                 reason, created_by, idempotency_key
               ) VALUES (
                 $1, $2, $3, 'staff_consumption_reversal',
                 $4, $5, $6,
                 $7, $8, 'staff_consumption_void', $9,
                 $10, $11, $12
               )`,
              [
                generateUuidV7(),
                branchId,
                row.inventory_item_id,
                reversalDelta,
                Number(row.nominal_qty_base),
                Number(row.pour_loss_qty_base),
                nextStock,
                Number(row.unit_cost_base),
                entryId,
                `Anulación consumo personal: ${parsed.data.reason}`,
                auth.userId,
                generateUuidV7(),
              ],
            );
          }

          await client.query(
            `UPDATE ally_settlement_entries
             SET status = 'voided'
             WHERE branch_id = $1 AND staff_entry_id = $2 AND status = 'pending'`,
            [branchId, entryId],
          );
        }

        return { id: entryId, userId: entry.user_id, entryType: entry.entry_type };
      });

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "staff",
        timestamp: new Date().toISOString(),
        payload: { action: "STAFF_ENTRY_VOIDED", entryId: result.id, userId: result.userId },
      });
      branchHub.broadcast({
        type: "SHIFT_UPDATED",
        branchId,
        originDeviceId: "staff",
        timestamp: new Date().toISOString(),
        payload: { action: "STAFF_ENTRY_VOIDED", entryId: result.id, userId: result.userId },
      });

      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg === "STAFF_ENTRY_NOT_FOUND") {
        return reply.status(404).send({ error: "STAFF_ENTRY_NOT_FOUND", message: "Movimiento no encontrado." });
      }
      if (msg === "STAFF_ENTRY_NOT_PENDING") {
        return reply.status(409).send({
          error: "STAFF_ENTRY_NOT_PENDING",
          message: "Solo se pueden anular movimientos pendientes.",
        });
      }
      if (msg === "STAFF_SELF_VOID_EXPIRED") {
        return reply.status(403).send({
          error: "STAFF_SELF_VOID_EXPIRED",
          message: "Pasaron más de 3 minutos desde el registro. Solo un administrador puede anular o modificar este consumo.",
        });
      }
      if (msg === "STAFF_VOID_FORBIDDEN" || msg === "STAFF_VOID_ADMIN_ONLY") {
        return reply.status(403).send({
          error: msg,
          message: "Solo un administrador puede anular este movimiento.",
        });
      }
      if (msg === "SHIFT_ALREADY_CLOSED") {
        return reply.status(409).send({
          error: "SHIFT_ALREADY_CLOSED",
          message: "El adelanto pertenece a un turno ya cerrado y no puede eliminarse.",
        });
      }
      throw err;
    }
  });

  // ============================================================================
  // 6. LIQUIDAR CUENTA DE PERSONAL (Solo Admin · 4 modalidades contables)
  // ============================================================================
  app.post("/api/v1/branches/:branchId/staff-accounts/:userId/settle", async (request, reply) => {
    const { branchId, userId } = request.params as { branchId: string; userId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, userId, "Usuario")) return;
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = settleSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_STAFF_SETTLEMENT",
        message: "Verifica los datos de liquidación.",
        issues: parsed.error.issues,
      });
    }
    const d = parsed.data;

    try {
      const receipt = await withTransaction(async (client) => {
        const targetRes = await client.query<{ user_id: string; full_name: string; role: UserRole }>(
          `SELECT u.id AS user_id, u.full_name, bm.role
           FROM branch_memberships bm
           JOIN users u ON u.id = bm.user_id
           WHERE bm.branch_id = $1 AND bm.user_id = $2
           LIMIT 1`,
          [branchId, userId],
        );
        const target = targetRes.rows[0];
        if (!target) throw new Error("STAFF_MEMBER_NOT_FOUND");

        if (d.settlementMode === "owner_draw" && target.role !== "admin") {
          throw new Error("OWNER_DRAW_ADMIN_ONLY");
        }

        const hasSubset = Array.isArray(d.entryIds) && d.entryIds.length > 0;
        const entriesRes = await client.query<{
          id: string;
          entry_type: StaffEntryType;
          amount: string;
          unit_cost_snap: string;
          quantity: number;
        }>(
          hasSubset
            ? `SELECT id, entry_type, amount::text, unit_cost_snap::text, quantity
               FROM staff_account_entries
               WHERE branch_id = $1 AND user_id = $2 AND status = 'pending' AND id = ANY($3::uuid[])
               FOR UPDATE`
            : `SELECT id, entry_type, amount::text, unit_cost_snap::text, quantity
               FROM staff_account_entries
               WHERE branch_id = $1 AND user_id = $2 AND status = 'pending'
               FOR UPDATE`,
          hasSubset ? [branchId, userId, d.entryIds] : [branchId, userId],
        );

        const entries = entriesRes.rows;
        const grossPayroll = d.settlementMode === "payroll_deduction" ? roundMoney(d.grossPayrollAmount ?? 0) : 0;

        if (entries.length === 0 && !(d.settlementMode === "payroll_deduction" && grossPayroll > 0)) {
          throw new Error("NO_PENDING_STAFF_ENTRIES");
        }

        const settledEntriesTotal = roundMoney(entries.reduce((acc, e) => acc + Number(e.amount), 0));
        const costTotalSnap = roundMoney(
          entries
            .filter((e) => e.entry_type === "consumption")
            .reduce((acc, e) => acc + Number(e.unit_cost_snap) * Number(e.quantity), 0),
        );

        const openShiftRes = await client.query<{ id: string }>(
          `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
          [branchId],
        );
        const openShiftId = openShiftRes.rows[0]?.id ?? null;

        const settlementId = generateUuidV7();
        let netCashAmount = 0;
        let carryoverAmount = 0;
        let paymentMethodId: string | null = null;
        let paymentMethodName: string | null = null;
        let cashExpenseId: string | null = null;
        let cashExtraId: string | null = null;

        const cleanNotes = d.notes?.trim() || null;

        if (d.settlementMode === "payroll_deduction") {
          const rawNet = roundMoney(grossPayroll - settledEntriesTotal);
          if (rawNet >= 0) {
            netCashAmount = rawNet;
            carryoverAmount = 0;
          } else {
            netCashAmount = 0;
            carryoverAmount = roundMoney(Math.abs(rawNet));
          }

          if (netCashAmount > 0) {
            if (!d.paymentMethodId) throw new Error("PAYMENT_METHOD_REQUIRED");
            const pm = await assertPaymentMethodInBranch(client, d.paymentMethodId, branchId);
            if (!pm) throw new Error("INVALID_PAYMENT_METHOD");
            paymentMethodId = pm.id;
            paymentMethodName = pm.name;
            cashExpenseId = generateUuidV7();

            const discountLabel =
              settledEntriesTotal > 0
                ? ` − Cuenta ${formatCopSimple(settledEntriesTotal)}`
                : settledEntriesTotal < 0
                  ? ` + Saldo a favor ${formatCopSimple(Math.abs(settledEntriesTotal))}`
                  : "";
            const desc = `Nómina ${target.full_name} · Bruto ${formatCopSimple(grossPayroll)}${discountLabel} = Neto ${formatCopSimple(netCashAmount)}${cleanNotes ? ` · ${cleanNotes}` : ""}`;

            await client.query(
              `INSERT INTO cash_expenses
                 (id, branch_id, cash_shift_id, payment_method_id, category, description, amount, created_by, reference_type, reference_id)
               VALUES ($1, $2, $3, $4, 'nomina', $5, $6, $7, 'staff_payroll', $8)`,
              [
                cashExpenseId,
                branchId,
                openShiftId,
                pm.id,
                desc.slice(0, 240),
                netCashAmount,
                auth.userId,
                settlementId,
              ],
            );
          }
        } else if (d.settlementMode === "direct_payment") {
          if (settledEntriesTotal <= 0) {
            throw new Error("DIRECT_PAYMENT_REQUIRES_POSITIVE_BALANCE");
          }
          if (!d.paymentMethodId) throw new Error("PAYMENT_METHOD_REQUIRED");
          const pm = await assertPaymentMethodInBranch(client, d.paymentMethodId, branchId);
          if (!pm) throw new Error("INVALID_PAYMENT_METHOD");
          paymentMethodId = pm.id;
          paymentMethodName = pm.name;
          netCashAmount = settledEntriesTotal;
          cashExtraId = generateUuidV7();

          const desc = `Pago cuenta personal: ${target.full_name} (${entries.length} ${entries.length === 1 ? "ítem" : "ítems"})${cleanNotes ? ` · ${cleanNotes}` : ""}`;

          await client.query(
            `INSERT INTO cash_extras
               (id, branch_id, cash_shift_id, payment_method_id, category, description, amount, created_by, reference_type, reference_id)
             VALUES ($1, $2, $3, $4, 'personal', $5, $6, $7, 'staff_payment', $8)`,
            [
              cashExtraId,
              branchId,
              openShiftId,
              pm.id,
              desc.slice(0, 240),
              netCashAmount,
              auth.userId,
              settlementId,
            ],
          );
        } else {
          // business_absorbed or owner_draw -> $0 cash movement; fully audited in staff_settlements
          netCashAmount = 0;
        }

        await client.query(
          `INSERT INTO staff_settlements (
             id, branch_id, user_id, cash_shift_id, settlement_mode,
             gross_payroll_amount, settled_entries_total, net_cash_amount, carryover_amount,
             cost_total_snap, payment_method_id, cash_expense_id, cash_extra_id,
             notes, settled_by
           ) VALUES (
             $1, $2, $3, $4, $5,
             $6, $7, $8, $9,
             $10, $11, $12, $13,
             $14, $15
           )`,
          [
            settlementId,
            branchId,
            userId,
            openShiftId,
            d.settlementMode,
            grossPayroll,
            settledEntriesTotal,
            netCashAmount,
            carryoverAmount,
            costTotalSnap,
            paymentMethodId,
            cashExpenseId,
            cashExtraId,
            cleanNotes,
            auth.userId,
          ],
        );

        if (entries.length > 0) {
          await client.query(
            `UPDATE staff_account_entries
             SET status = 'settled', settlement_id = $2
             WHERE id = ANY($1::uuid[])`,
            [entries.map((e) => e.id), settlementId],
          );
        }

        // If deductions exceeded gross payroll, create a transparent pending carryover entry
        if (carryoverAmount > 0) {
          await client.query(
            `INSERT INTO staff_account_entries (
               id, branch_id, user_id, cash_shift_id, entry_type,
               quantity, amount, description, reason, status, created_by
             ) VALUES (
               $1, $2, $3, $4, 'carryover',
               1, $5, $6, $7, 'pending', $8
             )`,
            [
              generateUuidV7(),
              branchId,
              userId,
              openShiftId,
              carryoverAmount,
              `Saldo arrastrado tras cruce de nómina`,
              `Nómina bruta ${formatCopSimple(grossPayroll)} vs cuenta ${formatCopSimple(settledEntriesTotal)}`,
              auth.userId,
            ],
          );
        }

        return {
          settlementId,
          userId,
          userName: target.full_name,
          settlementMode: d.settlementMode,
          settledCount: entries.length,
          grossPayrollAmount: grossPayroll,
          settledEntriesTotal,
          netCashAmount,
          carryoverAmount,
          costTotalSnap,
          paymentMethodId,
          paymentMethodName,
          cashExpenseId,
          cashExtraId,
        };
      });

      branchHub.broadcast({
        type: "SHIFT_UPDATED",
        branchId,
        originDeviceId: "staff",
        timestamp: new Date().toISOString(),
        payload: { action: "STAFF_SETTLED", settlementId: receipt.settlementId, userId },
      });

      return receipt;
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (msg === "STAFF_MEMBER_NOT_FOUND") {
        return reply.status(404).send({ error: "STAFF_MEMBER_NOT_FOUND", message: "Integrante no encontrado." });
      }
      if (msg === "OWNER_DRAW_ADMIN_ONLY") {
        return reply.status(400).send({
          error: "OWNER_DRAW_ADMIN_ONLY",
          message: "Retiro de socio aplica únicamente a cuentas de administradores/socios.",
        });
      }
      if (msg === "NO_PENDING_STAFF_ENTRIES") {
        return reply.status(400).send({
          error: "NO_PENDING_STAFF_ENTRIES",
          message: "No hay movimientos pendientes por liquidar para este integrante.",
        });
      }
      if (msg === "DIRECT_PAYMENT_REQUIRES_POSITIVE_BALANCE") {
        return reply.status(400).send({
          error: "DIRECT_PAYMENT_REQUIRES_POSITIVE_BALANCE",
          message: "El saldo a cobrar directamente debe ser mayor a $0.",
        });
      }
      if (msg === "PAYMENT_METHOD_REQUIRED") {
        return reply.status(400).send({
          error: "PAYMENT_METHOD_REQUIRED",
          message: "Selecciona la cuenta o medio de pago donde se registra el movimiento.",
        });
      }
      if (msg === "INVALID_PAYMENT_METHOD") {
        return reply.status(400).send({
          error: "INVALID_PAYMENT_METHOD",
          message: "La cuenta seleccionada no pertenece a esta sucursal.",
        });
      }
      throw err;
    }
  });
}
