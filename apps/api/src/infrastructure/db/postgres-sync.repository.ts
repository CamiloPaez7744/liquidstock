import {
  buildComboPresentationForExplosion,
  calculatePaymentMethodFee,
  comboTemplateMatchesPresentation,
  computeComboTemplatePrice,
  DEFAULT_BRANCH_FEATURE_FLAGS,
  evaluateCreditRequest,
  evaluateLinePromotion,
  evaluateSubAccountPromotion,
  explodePresentationSale,
  formatComboDisplayLabel,
  generateUuidV7,
  isComboTemplateScheduledAt,
  isPromotionEligibleAt,
  type BranchFeatureFlags,
  type ComboFixedRecipeItem,
  type ComboTemplate,
  type Customer,
  type OfflineSyncCommand,
  type PaymentFeeType,
  type PresentationGroup,
  type ProductKind,
  type ProductPresentation,
  type PromotionRule,
} from "@liquistock/domain";
import type {
  ISyncRepository,
  SyncActorContext,
  SyncCommandReceipt,
} from "../../domain/ports/sync-repository.port.js";
import { SyncRejectionError } from "../../application/sync/process-sync-batch.use-case.js";
import { isValidUuid, MAX_MONEY } from "../../interfaces/http/validation.js";
import { type DbClient, withTransaction } from "./pool.js";
import { recordPaymentFeeLedgerEntries } from "./finance-categories.js";
import { ensureOpenPoolStockViaAutoUncork } from "./uncork-inventory.js";

const MAX_CLOCK_DRIFT_MS = 24 * 60 * 60 * 1000; // Clamp offline clientHlc to +/-24h of server clock

function requireUuid(value: unknown, fieldName: string): string {
  if (!isValidUuid(value)) {
    throw new SyncRejectionError("INVALID_UUID", `Campo ${fieldName} inválido.`);
  }
  return value;
}

function optionalUuid(value: unknown, fieldName: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (!isValidUuid(value)) {
    throw new SyncRejectionError("INVALID_UUID", `Campo ${fieldName} inválido.`);
  }
  return value;
}

function requirePositiveInt(value: unknown, fieldName: string, max = 1000): number {
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < 1 || num > max) {
    throw new SyncRejectionError("INVALID_QUANTITY", `Campo ${fieldName} debe ser un entero entre 1 y ${max}.`);
  }
  return num;
}

function requireFiniteMoney(value: unknown, fieldName: string, options?: { allowZero?: boolean }): number {
  const num = Number(value);
  const min = options?.allowZero ? 0 : 0.0001;
  if (!Number.isFinite(num) || num < min || num > MAX_MONEY) {
    throw new SyncRejectionError(
      "INVALID_AMOUNT",
      `Campo ${fieldName} debe ser un monto válido ${options?.allowZero ? ">= 0" : "> 0"}.`,
    );
  }
  return Math.round(num * 100) / 100;
}

const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

function getBranchClock(
  clientHlc: string,
  timeZone = "America/Bogota",
): { isoDay: number; hhmm: string; yyyymmdd: string } {
  const nowMs = Date.now();
  const parsed = new Date(clientHlc);
  // Anti-clock-spoofing: if clientHlc drifts more than 24h from server time, enforce server clock!
  const useServerNow =
    Number.isNaN(parsed.getTime()) || Math.abs(parsed.getTime() - nowMs) > MAX_CLOCK_DRIFT_MS;
  const date = useServerNow ? new Date(nowMs) : parsed;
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
    const mm = get("minute").padStart(2, "0");
    const yyyy = get("year");
    const mo = get("month").padStart(2, "0");
    const dd = get("day").padStart(2, "0");
    const isoDay = WEEKDAY_TO_ISO[get("weekday")] ?? 1;

    return { isoDay, hhmm: `${hh}:${mm}`, yyyymmdd: `${yyyy}-${mo}-${dd}` };
  } catch {
    const jsDay = date.getDay();
    const isoDay = jsDay === 0 ? 7 : jsDay;
    const hh = String(date.getHours()).padStart(2, "0");
    const mm = String(date.getMinutes()).padStart(2, "0");
    const yyyy = date.getFullYear();
    const mo = String(date.getMonth() + 1).padStart(2, "0");
    const dd = String(date.getDate()).padStart(2, "0");
    return { isoDay, hhmm: `${hh}:${mm}`, yyyymmdd: `${yyyy}-${mo}-${dd}` };
  }
}

async function loadActiveBranchPromotions(client: DbClient, branchId: string): Promise<PromotionRule[]> {
  const promoRows = await client.query<{
    id: string;
    branch_id: string;
    name: string;
    rule_type: PromotionRule["ruleType"];
    scope_type: PromotionRule["scopeType"];
    application_mode: PromotionRule["applicationMode"];
    target_id: string | null;
    days_of_week: number[] | null;
    start_time: string | null;
    end_time: string | null;
    valid_from: string | null;
    valid_until: string | null;
    config: PromotionRule["config"];
    priority: number;
    is_stackable: boolean;
    is_active: boolean;
  }>(
    `SELECT id, branch_id, name, rule_type, scope_type, application_mode, target_id,
            days_of_week, to_char(start_time, 'HH24:MI') AS start_time,
            to_char(end_time, 'HH24:MI') AS end_time,
            to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
            to_char(valid_until, 'YYYY-MM-DD') AS valid_until,
            config, priority, is_stackable, is_active
     FROM promotion_rules
     WHERE branch_id = $1 AND is_active = true
     ORDER BY priority ASC`,
    [branchId],
  );

  return promoRows.rows.map((r) => ({
    id: r.id,
    branchId: r.branch_id,
    name: r.name,
    ruleType: r.rule_type,
    scopeType: r.scope_type,
    applicationMode: r.application_mode ?? "automatic",
    targetId: r.target_id,
    daysOfWeek: Array.isArray(r.days_of_week) ? r.days_of_week.map(Number) : null,
    startTime: r.start_time,
    endTime: r.end_time,
    validFrom: r.valid_from,
    validUntil: r.valid_until,
    config: r.config ?? {},
    priority: r.priority,
    isStackable: r.is_stackable,
    isActive: r.is_active,
  }));
}

async function applyPromotionRuleToSubAccount(
  client: DbClient,
  subAccountId: string,
  rule: PromotionRule,
  options?: { skipManualPromoLines?: boolean },
): Promise<void> {
  // Only re-price active items without a manual courtesy/price override
  const linesRes = await client.query<{
    id: string;
    category_id: string;
    menu_product_id: string;
    presentation_id: string;
    presentation_group_snap: string;
    presentation_name_snap: string;
    unit_price_snap: string;
    quantity: number;
    discount_amount: string;
  }>(
    options?.skipManualPromoLines
      ? `SELECT oi.id, mp.category_id, oi.menu_product_id, oi.presentation_id,
                oi.presentation_group_snap, oi.presentation_name_snap, oi.unit_price_snap::text, oi.quantity, oi.discount_amount::text
         FROM order_items oi
         JOIN menu_products mp ON mp.id = oi.menu_product_id
         LEFT JOIN promotion_rules pr ON pr.id = oi.promotion_rule_id
         WHERE oi.sub_account_id = $1
           AND oi.status = 'active'
           AND oi.adjustment_reason IS NULL
           AND (pr.id IS NULL OR pr.application_mode <> 'manual_at_checkout')
         ORDER BY oi.created_at ASC`
      : `SELECT oi.id, mp.category_id, oi.menu_product_id, oi.presentation_id,
                oi.presentation_group_snap, oi.presentation_name_snap, oi.unit_price_snap::text, oi.quantity, oi.discount_amount::text
         FROM order_items oi
         JOIN menu_products mp ON mp.id = oi.menu_product_id
         WHERE oi.sub_account_id = $1 AND oi.status = 'active' AND oi.adjustment_reason IS NULL
         ORDER BY oi.created_at ASC`,
    [subAccountId],
  );

  const lines = linesRes.rows.map((r) => ({
    id: r.id,
    categoryId: r.category_id,
    menuProductId: r.menu_product_id,
    presentationId: r.presentation_id,
    presentationGroup: r.presentation_group_snap as PresentationGroup,
    presentationName: r.presentation_name_snap,
    unitPrice: Number(r.unit_price_snap),
    quantity: r.quantity,
  }));

  const preview = evaluateSubAccountPromotion(rule, lines);
  for (const alloc of preview.allocations) {
    // Only improve discount if greater than existing discount on that line
    await client.query(
      `UPDATE order_items
       SET promotion_rule_id = $2,
           discount_amount = $3,
           line_total = $4
       WHERE id = $1 AND $3 >= discount_amount`,
      [alloc.lineId, alloc.promotionRuleId, alloc.discountAmount, alloc.netTotal],
    );
  }
}

async function recalculateSubAccountTotals(client: DbClient, subAccountId: string): Promise<void> {
  const totals = await client.query<{
    subtotal: string;
    discount: string;
    total: string;
  }>(
    `SELECT
       COALESCE(SUM(unit_price_snap * quantity), 0)::text AS subtotal,
       COALESCE(SUM(discount_amount), 0)::text AS discount,
       COALESCE(SUM(line_total), 0)::text AS total
     FROM order_items
     WHERE sub_account_id = $1 AND status = 'active'`,
    [subAccountId],
  );
  const row = totals.rows[0];
  await client.query(
    `UPDATE sub_accounts
     SET subtotal_amount = $2,
         discount_amount = $3,
         total_amount = $4,
         version = version + 1,
         updated_at = now()
     WHERE id = $1`,
    [subAccountId, row?.subtotal ?? "0", row?.discount ?? "0", row?.total ?? "0"],
  );
}

async function closeSessionIfAllSubAccountsClosed(client: DbClient, subAccountId: string): Promise<void> {
  const sessionRes = await client.query<{ table_session_id: string }>(
    `SELECT table_session_id FROM sub_accounts WHERE id = $1`,
    [subAccountId],
  );
  const sessionId = sessionRes.rows[0]?.table_session_id;
  if (!sessionId) return;

  const openLeft = await client.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM sub_accounts WHERE table_session_id = $1 AND status = 'open'`,
    [sessionId],
  );
  if (Number(openLeft.rows[0]?.cnt ?? "0") === 0) {
    await client.query(
      `UPDATE table_sessions SET status = 'closed', closed_at = now() WHERE id = $1 AND status = 'open'`,
      [sessionId],
    );
  }
}

async function voidOrderItemInTx(
  client: DbClient,
  orderItemId: string,
  reason: string,
  branchId: string,
  userId: string,
  options?: { allowClosedSubAccount?: boolean },
): Promise<string | null> {
  const itemRes = await client.query<{ sub_account_id: string; status: string; sub_status: string }>(
    `SELECT oi.sub_account_id, oi.status, sa.status AS sub_status
     FROM order_items oi
     JOIN sub_accounts sa ON sa.id = oi.sub_account_id
     WHERE oi.id = $1 AND oi.branch_id = $2 AND sa.branch_id = $2
     FOR UPDATE`,
    [orderItemId, branchId],
  );
  const item = itemRes.rows[0];
  if (!item) {
    throw new SyncRejectionError("ORDER_ITEM_NOT_FOUND", "Ítem de orden no encontrado en esta sucursal.");
  }
  if (item.status === "voided") return null;
  if (!options?.allowClosedSubAccount && item.sub_status !== "open") {
    throw new SyncRejectionError(
      "SUB_ACCOUNT_CLOSED",
      "No se puede anular un producto de una cuenta ya pagada o cerrada.",
    );
  }

  await client.query(
    `UPDATE order_items SET status = 'voided', void_reason = $3, voided_by = $4
     WHERE id = $1 AND branch_id = $2`,
    [orderItemId, branchId, reason, userId],
  );

  // Compensating reversal in immutable inventory_ledger
  const origLedger = await client.query<{
    inventory_item_id: string;
    quantity_delta_base: string;
    nominal_qty_base: string;
    pour_loss_qty_base: string;
    unit_cost_base: string;
  }>(
    `SELECT inventory_item_id, quantity_delta_base::text, nominal_qty_base::text,
            pour_loss_qty_base::text, unit_cost_base::text
     FROM inventory_ledger
     WHERE branch_id = $2 AND reference_type = 'order_item' AND reference_id = $1 AND movement_type = 'sale'`,
    [orderItemId, branchId],
  );

  for (const row of origLedger.rows) {
    const restoreDelta = Math.abs(Number(row.quantity_delta_base));
    const inv = await client.query<{ current_stock_base: string }>(
      `SELECT current_stock_base::text FROM inventory_items WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
      [row.inventory_item_id, branchId],
    );
    if (!inv.rows[0]) continue;
    const nextStock =
      Math.round((Number(inv.rows[0].current_stock_base ?? "0") + restoreDelta) * 1000) / 1000;

    await client.query(
      `UPDATE inventory_items SET current_stock_base = $3, updated_at = now() WHERE id = $1 AND branch_id = $2`,
      [row.inventory_item_id, branchId, nextStock],
    );

    await client.query(
      `INSERT INTO inventory_ledger (
         id, branch_id, inventory_item_id, movement_type,
         quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
         stock_after_base, unit_cost_base, reference_type, reference_id,
         reason, created_by, idempotency_key
       ) VALUES (
         $1, $2, $3, 'sale_void_reversal',
         $4, $5, $6,
         $7, $8, 'order_item', $9,
         $10, $11, $12
       )`,
      [
        generateUuidV7(),
        branchId,
        row.inventory_item_id,
        restoreDelta,
        -Number(row.nominal_qty_base),
        -Number(row.pour_loss_qty_base),
        nextStock,
        Number(row.unit_cost_base),
        orderItemId,
        `Reversión anulación: ${reason}`.slice(0, 200),
        userId,
        generateUuidV7(),
      ],
    );
  }

  // Only void PENDING ally settlements — never tamper with already SETTLED payouts!
  await client.query(
    `UPDATE ally_settlement_entries
     SET status = 'voided'
     WHERE order_item_id = $1 AND branch_id = $2 AND status = 'pending'`,
    [orderItemId, branchId],
  );

  return item.sub_account_id;
}

async function reevaluateSubAccountAutomaticPromotions(
  client: DbClient,
  branchId: string,
  subAccountId: string,
  clientHlc: string,
): Promise<void> {
  const branchRes = await client.query<{ feature_flags: BranchFeatureFlags | null; timezone: string | null }>(
    `SELECT feature_flags, timezone FROM branches WHERE id = $1`,
    [branchId],
  );
  const featureFlags: BranchFeatureFlags = {
    ...DEFAULT_BRANCH_FEATURE_FLAGS,
    ...(branchRes.rows[0]?.feature_flags ?? {}),
  };

  // Reset automatic promotion discounts (preserve manual price overrides & manual_at_checkout promos)
  await client.query(
    `UPDATE order_items oi
     SET promotion_rule_id = NULL,
         discount_amount = 0,
         line_total = oi.unit_price_snap * oi.quantity
     WHERE oi.sub_account_id = $1
       AND oi.branch_id = $2
       AND oi.status = 'active'
       AND oi.adjustment_reason IS NULL
       AND (
         oi.promotion_rule_id IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM promotion_rules pr
           WHERE pr.id = oi.promotion_rule_id AND pr.application_mode = 'manual_at_checkout'
         )
       )`,
    [subAccountId, branchId],
  );

  if (!featureFlags.enablePromotions) return;

  const activeRules = await loadActiveBranchPromotions(client, branchId);
  if (activeRules.length === 0) return;

  const clock = getBranchClock(clientHlc, branchRes.rows[0]?.timezone ?? "America/Bogota");
  const eligibleAuto = activeRules.filter(
    (r) =>
      (r.applicationMode ?? "automatic") === "automatic" &&
      isPromotionEligibleAt(r, {
        isoDayOfWeek: clock.isoDay,
        currentTimeHHMM: clock.hhmm,
        currentDateYYYYMMDD: clock.yyyymmdd,
      }),
  );

  for (const rule of eligibleAuto) {
    await applyPromotionRuleToSubAccount(client, subAccountId, rule, {
      skipManualPromoLines: true,
    });
  }
}

async function getActiveCashShiftId(client: DbClient, branchId: string, fallbackUserId: string): Promise<string> {
  const res = await client.query<{ id: string }>(
    `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
    [branchId],
  );
  if (res.rows[0]?.id) return res.rows[0].id;

  const newShiftId = generateUuidV7();
  await client.query(
    `INSERT INTO cash_shifts (id, branch_id, opened_by, status, opening_float)
     VALUES ($1, $2, $3, 'open', 0)`,
    [newShiftId, branchId, fallbackUserId],
  );
  return newShiftId;
}

/**
 * Full ACID PostgreSQL adapter for idempotent offline outbox processing.
 * Executes table sessions, split sub-accounts, recipe explosion with foam loss into immutable
 * inventory_ledger, ally settlements, payments, and Lista Blanca/Lista Negra credit guard.
 */
export class PostgresSyncRepository implements ISyncRepository {
  async processCommandIdempotently(
    command: OfflineSyncCommand,
    actor?: SyncActorContext,
  ): Promise<SyncCommandReceipt> {
    return withTransaction(async (client) => {
      const insertCheck = await client.query(
        `INSERT INTO sync_processed_events (idempotency_key, branch_id, device_id, command_type, client_hlc, result_status)
         VALUES ($1, $2, $3, $4, $5, 'applied')
         ON CONFLICT (idempotency_key) DO NOTHING
         RETURNING idempotency_key`,
        [
          command.idempotencyKey,
          command.branchId,
          command.deviceId,
          command.commandType,
          command.clientHlc,
        ],
      );

      if (insertCheck.rowCount === 0) {
        return {
          idempotencyKey: command.idempotencyKey,
          status: "already_processed",
        };
      }

      const payload = command.payload as Record<string, unknown>;

      switch (command.commandType) {
        case "OPEN_TABLE_SESSION": {
          const tableSessionId = payload.tableSessionId
            ? requireUuid(payload.tableSessionId, "tableSessionId")
            : generateUuidV7();
          const diningTableId = optionalUuid(payload.diningTableId, "diningTableId");
          const initialSubAccountId = payload.subAccountId
            ? requireUuid(payload.subAccountId, "subAccountId")
            : generateUuidV7();
          const label = String(payload.label ?? "Cuenta 1").trim().slice(0, 60) || "Cuenta 1";
          const description =
            typeof payload.description === "string" && payload.description.trim()
              ? payload.description.trim().slice(0, 140)
              : null;

          if (diningTableId) {
            const tableOwn = await client.query(
              `SELECT 1 FROM dining_tables WHERE id = $1 AND branch_id = $2 AND is_active = true`,
              [diningTableId, command.branchId],
            );
            if (tableOwn.rows.length === 0) {
              throw new SyncRejectionError("INVALID_TABLE", "La mesa no pertenece a esta sucursal.");
            }
          }

          const shiftId = await getActiveCashShiftId(client, command.branchId, command.userId);

          await client.query(
            `INSERT INTO table_sessions (id, branch_id, dining_table_id, cash_shift_id, opened_by, status, device_id)
             VALUES ($1, $2, $3, $4, $5, 'open', $6)
             ON CONFLICT (id) DO NOTHING`,
            [tableSessionId, command.branchId, diningTableId, shiftId, command.userId, command.deviceId],
          );

          await client.query(
            `INSERT INTO sub_accounts (id, branch_id, table_session_id, label, description, status)
             VALUES ($1, $2, $3, $4, $5, 'open')
             ON CONFLICT (id) DO NOTHING`,
            [initialSubAccountId, command.branchId, tableSessionId, label, description],
          );
          break;
        }

        case "CREATE_SUB_ACCOUNT": {
          const subAccountId = payload.subAccountId
            ? requireUuid(payload.subAccountId, "subAccountId")
            : generateUuidV7();
          const tableSessionId = requireUuid(payload.tableSessionId, "tableSessionId");
          const label = String(payload.label ?? "Cuenta nueva").trim().slice(0, 60) || "Cuenta nueva";
          const description =
            typeof payload.description === "string" && payload.description.trim()
              ? payload.description.trim().slice(0, 140)
              : null;

          const sessOwn = await client.query<{ status: string }>(
            `SELECT status FROM table_sessions WHERE id = $1 AND branch_id = $2`,
            [tableSessionId, command.branchId],
          );
          if (!sessOwn.rows[0] || sessOwn.rows[0].status !== "open") {
            throw new SyncRejectionError(
              "TABLE_SESSION_NOT_OPEN",
              "La sesión de mesa no existe o ya está cerrada en esta sucursal.",
            );
          }

          await client.query(
            `INSERT INTO sub_accounts (id, branch_id, table_session_id, label, description, status)
             VALUES ($1, $2, $3, $4, $5, 'open')
             ON CONFLICT (id) DO NOTHING`,
            [subAccountId, command.branchId, tableSessionId, label, description],
          );
          break;
        }

        case "UPDATE_SUB_ACCOUNT": {
          const subAccountId = requireUuid(payload.subAccountId, "subAccountId");
          const nextLabel =
            typeof payload.label === "string" && payload.label.trim()
              ? payload.label.trim().slice(0, 60)
              : null;
          const hasDescriptionPatch = "description" in payload;
          const nextDescription =
            typeof payload.description === "string" && payload.description.trim()
              ? payload.description.trim().slice(0, 140)
              : null;

          await client.query(
            `UPDATE sub_accounts
             SET label = COALESCE($3, label),
                 description = CASE WHEN $4::boolean THEN $5 ELSE description END,
                 version = version + 1,
                 updated_at = now()
             WHERE id = $1 AND branch_id = $2 AND status = 'open'`,
            [subAccountId, command.branchId, nextLabel, hasDescriptionPatch, nextDescription],
          );
          break;
        }

        case "DELETE_SUB_ACCOUNT": {
          const subAccountId = requireUuid(payload.subAccountId, "subAccountId");
          const mode = (payload.mode as "empty_only" | "move_items" | "void_items" | undefined) ?? "empty_only";
          const targetSubAccountId = optionalUuid(payload.targetSubAccountId, "targetSubAccountId");
          const reason = String(payload.reason ?? "Cuenta eliminada en POS").slice(0, 200);

          const subRes = await client.query<{
            status: string;
            table_session_id: string;
            paid_amount: string;
            credit_amount: string;
          }>(
            `SELECT status, table_session_id, paid_amount::text, credit_amount::text
             FROM sub_accounts
             WHERE id = $1 AND branch_id = $2
             FOR UPDATE`,
            [subAccountId, command.branchId],
          );
          const sub = subRes.rows[0];
          if (!sub || sub.status !== "open") break;

          if (Number(sub.paid_amount) > 0 || Number(sub.credit_amount) > 0) {
            await client.query(
              `UPDATE sync_processed_events SET result_status = 'conflict_flagged' WHERE idempotency_key = $1`,
              [command.idempotencyKey],
            );
            return {
              idempotencyKey: command.idempotencyKey,
              status: "conflict_flagged",
              detail: "No se puede eliminar una sub-cuenta que ya tiene abonos o fiado registrados.",
            };
          }

          const activeItemsRes = await client.query<{ id: string }>(
            `SELECT id FROM order_items WHERE sub_account_id = $1 AND status = 'active'`,
            [subAccountId],
          );

          if (activeItemsRes.rows.length > 0) {
            if (mode === "move_items" && targetSubAccountId && targetSubAccountId !== subAccountId) {
              const targetCheck = await client.query<{ id: string }>(
                `SELECT id FROM sub_accounts
                 WHERE id = $1 AND table_session_id = $2 AND status = 'open'`,
                [targetSubAccountId, sub.table_session_id],
              );
              if (targetCheck.rows.length === 0) {
                await client.query(
                  `UPDATE sync_processed_events SET result_status = 'conflict_flagged' WHERE idempotency_key = $1`,
                  [command.idempotencyKey],
                );
                return {
                  idempotencyKey: command.idempotencyKey,
                  status: "conflict_flagged",
                  detail: "La sub-cuenta destino no está abierta en esta mesa.",
                };
              }
              for (const row of activeItemsRes.rows) {
                await client.query(`UPDATE order_items SET sub_account_id = $2 WHERE id = $1`, [
                  row.id,
                  targetSubAccountId,
                ]);
                await client.query(
                  `INSERT INTO order_item_transfers (id, order_item_id, from_sub_account_id, to_sub_account_id, moved_by, idempotency_key)
                   VALUES ($1, $2, $3, $4, $5, $6)`,
                  [generateUuidV7(), row.id, subAccountId, targetSubAccountId, command.userId, generateUuidV7()],
                );
              }
              await recalculateSubAccountTotals(client, targetSubAccountId);
            } else if (mode === "void_items") {
              for (const row of activeItemsRes.rows) {
                await voidOrderItemInTx(client, row.id, reason, command.branchId, command.userId);
              }
            } else {
              await client.query(
                `UPDATE sync_processed_events SET result_status = 'conflict_flagged' WHERE idempotency_key = $1`,
                [command.idempotencyKey],
              );
              return {
                idempotencyKey: command.idempotencyKey,
                status: "conflict_flagged",
                detail: "La sub-cuenta aún tiene productos activos.",
              };
            }
          }

          await client.query(
            `UPDATE sub_accounts
             SET status = 'voided',
                 subtotal_amount = 0,
                 discount_amount = 0,
                 total_amount = 0,
                 version = version + 1,
                 updated_at = now()
             WHERE id = $1`,
            [subAccountId],
          );

          await closeSessionIfAllSubAccountsClosed(client, subAccountId);
          break;
        }

        case "ADD_ORDER_ITEM": {
          const orderItemId = payload.orderItemId
            ? requireUuid(payload.orderItemId, "orderItemId")
            : generateUuidV7();
          let subAccountId = requireUuid(payload.subAccountId, "subAccountId");
          const presentationId = requireUuid(payload.presentationId, "presentationId");
          const quantity = requirePositiveInt(payload.quantity ?? 1, "quantity", 500);
          const forcedPromotionRuleId = optionalUuid(payload.forcedPromotionRuleId, "forcedPromotionRuleId");
          const comboTemplateId = optionalUuid(payload.comboTemplateId, "comboTemplateId");

          // Strictly verify sub-account belongs to THIS branch!
          const subRes = await client.query<{ status: string; table_session_id: string }>(
            `SELECT status, table_session_id FROM sub_accounts WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
            [subAccountId, command.branchId],
          );
          if (!subRes.rows[0]) {
            throw new SyncRejectionError("SUB_ACCOUNT_NOT_FOUND", "Sub-cuenta no encontrada en esta sucursal.");
          }

          let conflictFlagged = false;
          if (subRes.rows[0].status !== "open") {
            // Conflict recovery: another tablet already closed this sub-account while offline.
            // Never lose the drink — create a recovery sub-account AND reopen the table session so it is visible in POS!
            const recoveryId = generateUuidV7();
            await client.query(
              `INSERT INTO sub_accounts (id, branch_id, table_session_id, label, status)
               VALUES ($1, $2, $3, 'Ajuste Offline (Conflicto)', 'open')`,
              [recoveryId, command.branchId, subRes.rows[0].table_session_id],
            );
            await client.query(
              `UPDATE table_sessions SET status = 'open', closed_at = NULL WHERE id = $1 AND branch_id = $2`,
              [subRes.rows[0].table_session_id, command.branchId],
            );
            subAccountId = recoveryId;
            conflictFlagged = true;
            await client.query(
              `UPDATE sync_processed_events SET result_status = 'conflict_flagged' WHERE idempotency_key = $1`,
              [command.idempotencyKey],
            );
          }

          // Load presentation + parent product + branch flags + recipes
          const presRes = await client.query<{
            id: string;
            menu_product_id: string;
            name: string;
            presentation_group: string;
            sale_price: string;
            ally_id: string | null;
            ally_payout_amount: string;
            product_name: string;
            product_kind: ProductKind;
            category_id: string;
            feature_flags: BranchFeatureFlags | null;
            timezone: string | null;
          }>(
            `SELECT
               pp.id, pp.menu_product_id, pp.name, pp.presentation_group, pp.sale_price::text,
               COALESCE(pp.ally_id, mp.ally_id) AS ally_id, pp.ally_payout_amount::text,
               mp.name AS product_name, mp.product_kind, mp.category_id, b.feature_flags, b.timezone
             FROM product_presentations pp
             JOIN menu_products mp ON mp.id = pp.menu_product_id
             JOIN branches b ON b.id = pp.branch_id
             WHERE pp.id = $1 AND pp.branch_id = $2 AND pp.is_active = true AND mp.is_active = true`,
            [presentationId, command.branchId],
          );

          const pres = presRes.rows[0];
          if (!pres) {
            throw new SyncRejectionError(
              "PRESENTATION_NOT_FOUND",
              `Presentación ${presentationId} no encontrada o archivada en esta sucursal.`,
            );
          }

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
            [presentationId],
          );

          const featureFlags: BranchFeatureFlags = {
            ...DEFAULT_BRANCH_FEATURE_FLAGS,
            ...(pres.feature_flags ?? {}),
          };

          const clock = getBranchClock(command.clientHlc, pres.timezone ?? "America/Bogota");

          // Optional unified Combo Template (dynamic category or specific product + ally and/or house stock food)
          let comboTemplate: ComboTemplate | null = null;
          if (comboTemplateId) {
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
              [comboTemplateId, command.branchId],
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
                { name: pres.name, presentationGroup: pres.presentation_group as PresentationGroup },
              );
              const matchesSchedule = isComboTemplateScheduledAt(candidate, {
                isoDayOfWeek: clock.isoDay,
                currentTimeHHMM: clock.hhmm,
                currentDateYYYYMMDD: clock.yyyymmdd,
              });
              if (matchesPres && matchesSchedule) {
                comboTemplate = candidate;
              }
            }
          }

          // Evaluate active promotions (skipped when sold as a Combo Template)
          let promotionRuleId: string | null = null;
          let discountAmount = 0;
          const unitPrice = comboTemplate
            ? computeComboTemplatePrice(comboTemplate, Number(pres.sale_price))
            : Number(pres.sale_price);
          let lineTotal = unitPrice * quantity;
          const effectivePresentationName = comboTemplate
            ? formatComboDisplayLabel(comboTemplate, pres.name)
            : pres.name;
          const effectiveProductKind: ProductKind = comboTemplate ? "combo" : pres.product_kind;
          const effectiveAllyId = comboTemplate?.allyId ?? pres.ally_id;
          const effectiveAllyPayout = comboTemplate?.allyId
            ? comboTemplate.allyPayoutAmount
            : Number(pres.ally_payout_amount);

          let activeRules: PromotionRule[] = [];

          if (!comboTemplate && featureFlags.enablePromotions) {
            activeRules = await loadActiveBranchPromotions(client, command.branchId);
            const promoRes = evaluateLinePromotion({
              line: {
                categoryId: pres.category_id,
                menuProductId: pres.menu_product_id,
                presentationId: pres.id,
                presentationGroup: pres.presentation_group as PresentationGroup,
                presentationName: pres.name,
                unitPrice,
                quantity,
              },
              rules: activeRules,
              isoDayOfWeek: clock.isoDay,
              currentTimeHHMM: clock.hhmm,
              currentDateYYYYMMDD: clock.yyyymmdd,
              forcedRuleId: forcedPromotionRuleId,
            });
            promotionRuleId = promoRes.promotionRuleId;
            discountAmount = promoRes.discountAmount;
            lineTotal = promoRes.netTotal;
          }

          await client.query(
            `INSERT INTO order_items (
               id, branch_id, sub_account_id, menu_product_id, presentation_id, added_by,
               quantity, product_name_snap, presentation_name_snap, presentation_group_snap,
               product_kind_snap, unit_price_snap, ally_id_snap, ally_payout_snap,
               promotion_rule_id, discount_amount, line_total, adjustment_reason, status, idempotency_key, device_id
             ) VALUES (
               $1, $2, $3, $4, $5, $6,
               $7, $8, $9, $10,
               $11, $12, $13, $14,
               $15, $16, $17, $18, 'active', $19, $20
             )`,
            [
              orderItemId,
              command.branchId,
              subAccountId,
              pres.menu_product_id,
              pres.id,
              command.userId,
              quantity,
              pres.product_name,
              effectivePresentationName,
              pres.presentation_group,
              effectiveProductKind,
              unitPrice,
              effectiveAllyId,
              effectiveAllyPayout,
              promotionRuleId,
              discountAmount,
              lineTotal,
              comboTemplate ? `Combo: ${comboTemplate.name}` : null,
              command.idempotencyKey,
              command.deviceId,
            ],
          );

          // Explode recipes & write immutable inventory_ledger (with foam loss breakdown!)
          const domainPresentation: ProductPresentation = {
            id: pres.id,
            branchId: command.branchId,
            menuProductId: pres.menu_product_id,
            name: effectivePresentationName,
            presentationGroup: pres.presentation_group as ProductPresentation["presentationGroup"],
            salePrice: unitPrice,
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
            quantity,
            applyFoamLossFormula: featureFlags.enableFoamLossFormula,
          });

          for (const deduction of explosion.deductions) {
            const { currentStockBase: prevStock, avgUnitCostBase: avgCost } =
              await ensureOpenPoolStockViaAutoUncork(client, {
                branchId: command.branchId,
                inventoryItemId: deduction.inventoryItemId,
                requiredBase: deduction.totalDeductionBase,
                createdBy: command.userId,
                referenceType: "order_item",
                referenceId: orderItemId,
              });
            const nextStock = Math.round((prevStock - deduction.totalDeductionBase) * 1000) / 1000;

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
                 $1, $2, $3, 'sale',
                 $4, $5, $6,
                 $7, $8, 'order_item', $9,
                 $10, $11, $12
               )`,
              [
                generateUuidV7(),
                command.branchId,
                deduction.inventoryItemId,
                -deduction.totalDeductionBase,
                deduction.nominalQuantityBase,
                deduction.pourLossQuantityBase,
                nextStock,
                avgCost,
                orderItemId,
                `Venta ${quantity}x ${pres.product_name} (${pres.name})`,
                command.userId,
                generateUuidV7(),
              ],
            );
          }

          // Record third-party ally settlement entry if applicable
          if (explosion.allyId && explosion.totalAllyPayout > 0) {
            const shiftId = await getActiveCashShiftId(client, command.branchId, command.userId);
            await client.query(
              `INSERT INTO ally_settlement_entries (id, branch_id, ally_id, cash_shift_id, order_item_id, amount_payable, status)
               VALUES ($1, $2, $3, $4, $5, $6, 'pending')
               ON CONFLICT (order_item_id) DO NOTHING`,
              [generateUuidV7(), command.branchId, explosion.allyId, shiftId, orderItemId, explosion.totalAllyPayout],
            );
          }

          // Re-evaluate accumulated automatic sub-account promotions (e.g. "Toma 10, la 11 es gratis" or 3x2 across rounds)
          if (featureFlags.enablePromotions && activeRules.length > 0) {
            const eligibleAuto = activeRules.filter(
              (r) =>
                (r.applicationMode ?? "automatic") === "automatic" &&
                (r.ruleType === "bxgy" || (r.config.minQuantity ?? 1) > 1) &&
                isPromotionEligibleAt(r, {
                  isoDayOfWeek: clock.isoDay,
                  currentTimeHHMM: clock.hhmm,
                  currentDateYYYYMMDD: clock.yyyymmdd,
                }),
            );
            for (const rule of eligibleAuto) {
              await applyPromotionRuleToSubAccount(client, subAccountId, rule, {
                skipManualPromoLines: true,
              });
            }
          }

          await recalculateSubAccountTotals(client, subAccountId);

          if (conflictFlagged) {
            return {
              idempotencyKey: command.idempotencyKey,
              status: "conflict_flagged",
              detail: "Sub-cuenta ya cerrada; ítem guardado en sub-cuenta de recuperación.",
            };
          }
          break;
        }

        case "ADD_CUSTOM_CHARGE": {
          const orderItemId = payload.orderItemId
            ? requireUuid(payload.orderItemId, "orderItemId")
            : generateUuidV7();
          let subAccountId = requireUuid(payload.subAccountId, "subAccountId");
          const description = String(payload.description ?? "").trim().slice(0, 140);
          const categoryLabel = (String(payload.categoryLabel ?? "Cargo adicional").trim() || "Cargo adicional").slice(0, 60);
          const quantity = requirePositiveInt(payload.quantity ?? 1, "quantity", 500);
          const unitAmount = requireFiniteMoney(payload.amount, "amount");

          if (!description) {
            throw new SyncRejectionError("INVALID_CUSTOM_CHARGE", "La descripción del cargo adicional es obligatoria.");
          }

          let conflictFlagged = false;
          const subRes = await client.query<{ status: string; table_session_id: string }>(
            `SELECT status, table_session_id FROM sub_accounts WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
            [subAccountId, command.branchId],
          );
          if (!subRes.rows[0]) {
            throw new SyncRejectionError("SUB_ACCOUNT_NOT_FOUND", "Sub-cuenta no encontrada en esta sucursal.");
          }
          if (subRes.rows[0].status !== "open") {
            const recoverySubId = generateUuidV7();
            await client.query(
              `INSERT INTO sub_accounts (id, branch_id, table_session_id, label, status)
               VALUES ($1, $2, $3, 'Cuenta Adicional (Offline)', 'open')`,
              [recoverySubId, command.branchId, subRes.rows[0].table_session_id],
            );
            await client.query(
              `UPDATE table_sessions SET status = 'open', closed_at = NULL WHERE id = $1 AND branch_id = $2`,
              [subRes.rows[0].table_session_id, command.branchId],
            );
            subAccountId = recoverySubId;
            conflictFlagged = true;
            await client.query(
              `UPDATE sync_processed_events SET result_status = 'conflict_flagged' WHERE idempotency_key = $1`,
              [command.idempotencyKey],
            );
          }

          const lineTotal = Math.round(unitAmount * quantity * 100) / 100;

          await client.query(
            `INSERT INTO order_items (
               id, branch_id, sub_account_id, menu_product_id, presentation_id, added_by,
               quantity, product_name_snap, presentation_name_snap, presentation_group_snap,
               product_kind_snap, unit_price_snap, ally_id_snap, ally_payout_snap,
               promotion_rule_id, discount_amount, line_total, adjustment_reason, status, idempotency_key, device_id
             ) VALUES (
               $1, $2, $3, NULL, NULL, $4,
               $5, $6, $7, 'otro',
               'standard', $8, NULL, 0,
               NULL, 0, $9, $10, 'active', $11, $12
             )`,
            [
              orderItemId,
              command.branchId,
              subAccountId,
              command.userId,
              quantity,
              description,
              categoryLabel,
              unitAmount,
              lineTotal,
              categoryLabel,
              command.idempotencyKey,
              command.deviceId,
            ],
          );

          await recalculateSubAccountTotals(client, subAccountId);

          if (conflictFlagged) {
            return {
              idempotencyKey: command.idempotencyKey,
              status: "conflict_flagged",
              detail: "Sub-cuenta ya cerrada; cargo adicional guardado en sub-cuenta de recuperación.",
            };
          }
          break;
        }

        case "VOID_ORDER_ITEM": {
          const orderItemId = requireUuid(payload.orderItemId, "orderItemId");
          const reason = String(payload.reason ?? "Anulación en POS").slice(0, 200);

          const affectedSubAccountId = await voidOrderItemInTx(
            client,
            orderItemId,
            reason,
            command.branchId,
            command.userId,
          );
          if (affectedSubAccountId) {
            // Re-evaluate accumulated promotions so voiding 1 item from a 3x2 bundle removes unearned freebies
            await reevaluateSubAccountAutomaticPromotions(
              client,
              command.branchId,
              affectedSubAccountId,
              command.clientHlc,
            );
            await recalculateSubAccountTotals(client, affectedSubAccountId);
          }
          break;
        }

        case "MOVE_ORDER_ITEM": {
          const orderItemId = requireUuid(payload.orderItemId, "orderItemId");
          const toSubAccountId = requireUuid(payload.toSubAccountId, "toSubAccountId");

          const itemRes = await client.query<{ sub_account_id: string; sub_status: string }>(
            `SELECT oi.sub_account_id, sa.status AS sub_status
             FROM order_items oi
             JOIN sub_accounts sa ON sa.id = oi.sub_account_id
             WHERE oi.id = $1 AND oi.branch_id = $2 AND oi.status = 'active'
             FOR UPDATE`,
            [orderItemId, command.branchId],
          );
          const src = itemRes.rows[0];
          if (!src) {
            throw new SyncRejectionError("ORDER_ITEM_NOT_FOUND", "Ítem no encontrado en esta sucursal.");
          }
          if (src.sub_status !== "open") {
            throw new SyncRejectionError("SUB_ACCOUNT_CLOSED", "No se pueden mover ítems de una cuenta cerrada.");
          }
          const fromSubAccountId = src.sub_account_id;
          if (fromSubAccountId === toSubAccountId) break;

          const destRes = await client.query<{ status: string }>(
            `SELECT status FROM sub_accounts WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
            [toSubAccountId, command.branchId],
          );
          if (!destRes.rows[0] || destRes.rows[0].status !== "open") {
            throw new SyncRejectionError("TARGET_SUB_ACCOUNT_CLOSED", "La sub-cuenta destino no existe o ya está cerrada.");
          }

          await client.query(`UPDATE order_items SET sub_account_id = $2 WHERE id = $1 AND branch_id = $3`, [
            orderItemId,
            toSubAccountId,
            command.branchId,
          ]);
          await client.query(
            `INSERT INTO order_item_transfers (id, order_item_id, from_sub_account_id, to_sub_account_id, moved_by, idempotency_key)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [generateUuidV7(), orderItemId, fromSubAccountId, toSubAccountId, command.userId, command.idempotencyKey],
          );

          await recalculateSubAccountTotals(client, fromSubAccountId);
          await recalculateSubAccountTotals(client, toSubAccountId);
          break;
        }

        case "ADJUST_ORDER_ITEM_PRICE": {
          // Courtesy ($0), 50% off, or custom price override — restricted to Admin/Cashier and OPEN sub-accounts!
          if (actor && actor.role === "waiter") {
            throw new SyncRejectionError(
              "INSUFFICIENT_ROLE_FOR_DISCOUNT",
              "Solo un Administrador o Cajero puede aplicar cortesías o ajustes manuales de precio.",
            );
          }
          const orderItemId = requireUuid(payload.orderItemId, "orderItemId");
          const newLineTotal = requireFiniteMoney(payload.newLineTotal ?? 0, "newLineTotal", { allowZero: true });
          const reason = String(payload.reason ?? "Ajuste de precio / Cortesía").slice(0, 200);

          const itemRes = await client.query<{
            sub_account_id: string;
            unit_price_snap: string;
            quantity: number;
            sub_status: string;
          }>(
            `SELECT oi.sub_account_id, oi.unit_price_snap::text, oi.quantity, sa.status AS sub_status
             FROM order_items oi
             JOIN sub_accounts sa ON sa.id = oi.sub_account_id
             WHERE oi.id = $1 AND oi.branch_id = $2 AND oi.status = 'active'
             FOR UPDATE`,
            [orderItemId, command.branchId],
          );
          const item = itemRes.rows[0];
          if (!item) {
            throw new SyncRejectionError("ORDER_ITEM_NOT_FOUND", "Ítem no encontrado en esta sucursal.");
          }
          if (item.sub_status !== "open") {
            throw new SyncRejectionError(
              "SUB_ACCOUNT_CLOSED",
              "No se puede modificar el precio de un ítem en una cuenta ya cerrada.",
            );
          }

          const gross = Number(item.unit_price_snap) * item.quantity;
          const clampedNet = Math.min(gross, Math.round(newLineTotal * 100) / 100);
          const discount = Math.max(0, Math.round((gross - clampedNet) * 100) / 100);

          await client.query(
            `UPDATE order_items
             SET discount_amount = $2,
                 line_total = $3,
                 adjustment_reason = $4,
                 adjusted_by = $5
             WHERE id = $1 AND branch_id = $6`,
            [orderItemId, discount, clampedNet, reason, command.userId, command.branchId],
          );
          await recalculateSubAccountTotals(client, item.sub_account_id);
          break;
        }

        case "APPLY_PROMOTION_TO_SUB_ACCOUNT": {
          // Applies a conditional/manual promotion at checkout (e.g. Women's Month 3x2 for tables with women)
          const subAccountId = requireUuid(payload.subAccountId, "subAccountId");
          const promotionRuleId = requireUuid(payload.promotionRuleId, "promotionRuleId");

          const subCheck = await client.query<{ status: string }>(
            `SELECT status FROM sub_accounts WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
            [subAccountId, command.branchId],
          );
          if (!subCheck.rows[0] || subCheck.rows[0].status !== "open") {
            throw new SyncRejectionError("SUB_ACCOUNT_CLOSED", "La sub-cuenta no existe o ya está cerrada.");
          }

          const rules = await loadActiveBranchPromotions(client, command.branchId);
          const rule = rules.find((r) => r.id === promotionRuleId);
          if (!rule) {
            throw new SyncRejectionError("PROMOTION_NOT_FOUND", "Promoción no encontrada o inactiva.");
          }

          await applyPromotionRuleToSubAccount(client, subAccountId, rule);
          await recalculateSubAccountTotals(client, subAccountId);
          break;
        }

        case "RECORD_PAYMENT": {
          const paymentId = payload.paymentId
            ? requireUuid(payload.paymentId, "paymentId")
            : generateUuidV7();
          const subAccountId = optionalUuid(payload.subAccountId, "subAccountId");
          const customerId = optionalUuid(payload.customerId, "customerId");
          const paymentMethodId = requireUuid(payload.paymentMethodId, "paymentMethodId");
          const purpose = (payload.paymentPurpose === "credit_repayment"
            ? "credit_repayment"
            : "sale_payment") as "sale_payment" | "credit_repayment";
          const amount = requireFiniteMoney(payload.amount, "amount", {
            allowZero: purpose === "sale_payment",
          });
          const referenceCode = payload.referenceCode ? String(payload.referenceCode).slice(0, 120) : null;

          // Strictly verify payment method belongs to THIS branch and is active
          const pmCheck = await client.query<{
            name: string;
            fee_type: PaymentFeeType;
            fee_percent: string;
            fee_fixed_amount: string;
          }>(
            `SELECT name,
                    COALESCE(fee_type, 'none') AS fee_type,
                    COALESCE(fee_percent, 0)::text AS fee_percent,
                    COALESCE(fee_fixed_amount, 0)::text AS fee_fixed_amount
             FROM payment_methods
             WHERE id = $1 AND branch_id = $2 AND is_active = true`,
            [paymentMethodId, command.branchId],
          );
          const pmRow = pmCheck.rows[0];
          if (!pmRow) {
            throw new SyncRejectionError("INVALID_PAYMENT_METHOD", "Medio de pago no pertenece a esta sucursal.");
          }
          const pmFeeConfig = {
            feeType: pmRow.fee_type,
            feePercent: Number(pmRow.fee_percent ?? "0"),
            feeFixedAmount: Number(pmRow.fee_fixed_amount ?? "0"),
          };

          const shiftId = await getActiveCashShiftId(client, command.branchId, command.userId);

          if (purpose === "sale_payment") {
            if (!subAccountId) {
              throw new SyncRejectionError("SUB_ACCOUNT_REQUIRED", "subAccountId es requerido para pagos de venta.");
            }
            const sub = await client.query<{
              status: string;
              label: string | null;
              total_amount: string;
              paid_amount: string;
              credit_amount: string;
            }>(
              `SELECT status, label, total_amount::text, paid_amount::text, credit_amount::text
               FROM sub_accounts WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
              [subAccountId, command.branchId],
            );
            const subRow = sub.rows[0];
            if (!subRow) {
              throw new SyncRejectionError("SUB_ACCOUNT_NOT_FOUND", "Sub-cuenta no encontrada en esta sucursal.");
            }
            if (subRow.status !== "open") {
              throw new SyncRejectionError(
                "SUB_ACCOUNT_ALREADY_CLOSED",
                "Esta sub-cuenta ya fue cobrada o cerrada; pago duplicado prevenido.",
              );
            }

            const total = Number(subRow.total_amount ?? "0");
            const prevPaid = Number(subRow.paid_amount ?? "0");
            const credit = Number(subRow.credit_amount ?? "0");
            const remaining = Math.max(0, Math.round((total - prevPaid - credit) * 100) / 100);

            if (remaining > 0.01 && amount <= 0) {
              throw new SyncRejectionError("INVALID_AMOUNT", "El monto de pago debe ser mayor a $0.");
            }
            if (amount > remaining + 0.01) {
              throw new SyncRejectionError(
                "AMOUNT_EXCEEDS_BALANCE",
                `El pago ($${amount}) supera el saldo pendiente de la cuenta ($${remaining}).`,
              );
            }

            const appliedAmount = Math.min(amount, remaining);
            if (appliedAmount > 0) {
              const feeCalc = calculatePaymentMethodFee(appliedAmount, pmFeeConfig);
              await client.query(
                `INSERT INTO payments (
                   id, branch_id, cash_shift_id, sub_account_id, customer_id,
                   payment_method_id, payment_purpose, amount, fee_amount, received_by, reference_code, idempotency_key
                 ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
                [
                  paymentId,
                  command.branchId,
                  shiftId,
                  subAccountId,
                  customerId,
                  paymentMethodId,
                  purpose,
                  appliedAmount,
                  feeCalc.feeAmount,
                  command.userId,
                  referenceCode,
                  command.idempotencyKey,
                ],
              );
              if (feeCalc.feeAmount > 0) {
                await recordPaymentFeeLedgerEntries(client, {
                  branchId: command.branchId,
                  cashShiftId: shiftId,
                  paymentId,
                  paymentMethodId,
                  paymentMethodName: pmRow.name,
                  feeAmount: feeCalc.feeAmount,
                  contextLabel: subRow.label?.trim() || "Venta POS",
                  userId: command.userId,
                });
              }
            }

            const nextPaid = Math.round((prevPaid + appliedAmount) * 100) / 100;
            const settled = nextPaid + credit >= total - 0.01;

            await client.query(
              `UPDATE sub_accounts
               SET paid_amount = $2,
                   status = CASE WHEN $3 THEN (CASE WHEN credit_amount > 0 THEN 'partial_credit' ELSE 'paid' END) ELSE status END,
                   closed_at = CASE WHEN $3 THEN now() ELSE closed_at END,
                   closed_in_shift_id = CASE WHEN $3 THEN $4 ELSE closed_in_shift_id END,
                   version = version + 1,
                   updated_at = now()
               WHERE id = $1 AND branch_id = $5`,
              [subAccountId, nextPaid, settled, shiftId, command.branchId],
            );

            if (settled) {
              await closeSessionIfAllSubAccountsClosed(client, subAccountId);
            }
          } else {
            if (!customerId) {
              throw new SyncRejectionError("CUSTOMER_REQUIRED", "customerId es requerido para abonos a cartera.");
            }
            const custRes = await client.query<{ full_name: string; current_debt: string }>(
              `SELECT full_name, current_debt::text FROM customers WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
              [customerId, command.branchId],
            );
            if (!custRes.rows[0]) {
              throw new SyncRejectionError("CUSTOMER_NOT_FOUND", "Cliente no encontrado en esta sucursal.");
            }
            const prevDebt = Number(custRes.rows[0].current_debt ?? "0");
            if (prevDebt <= 0) {
              throw new SyncRejectionError("NO_PENDING_DEBT", "El cliente no tiene deuda pendiente.");
            }
            if (amount > prevDebt + 0.01) {
              throw new SyncRejectionError("AMOUNT_EXCEEDS_DEBT", "El abono supera la deuda pendiente del cliente.");
            }
            const appliedAmount = Math.min(amount, prevDebt);
            const nextDebt = Math.max(0, Math.round((prevDebt - appliedAmount) * 100) / 100);
            const feeCalc = calculatePaymentMethodFee(appliedAmount, pmFeeConfig);

            await client.query(
              `INSERT INTO payments (
                 id, branch_id, cash_shift_id, sub_account_id, customer_id,
                 payment_method_id, payment_purpose, amount, fee_amount, received_by, reference_code, idempotency_key
               ) VALUES ($1, $2, $3, NULL, $4, $5, 'credit_repayment', $6, $7, $8, $9, $10)`,
              [
                paymentId,
                command.branchId,
                shiftId,
                customerId,
                paymentMethodId,
                appliedAmount,
                feeCalc.feeAmount,
                command.userId,
                referenceCode,
                command.idempotencyKey,
              ],
            );
            if (feeCalc.feeAmount > 0) {
              await recordPaymentFeeLedgerEntries(client, {
                branchId: command.branchId,
                cashShiftId: shiftId,
                paymentId,
                paymentMethodId,
                paymentMethodName: pmRow.name,
                feeAmount: feeCalc.feeAmount,
                contextLabel: `Abono ${custRes.rows[0].full_name}`,
                userId: command.userId,
              });
            }

            await client.query(
              `UPDATE customers SET current_debt = $2, updated_at = now() WHERE id = $1 AND branch_id = $3`,
              [customerId, nextDebt, command.branchId],
            );
            await client.query(
              `INSERT INTO customer_credit_ledger (
                 id, branch_id, customer_id, cash_shift_id, payment_id,
                 entry_type, amount_delta, balance_after, notes, created_by, idempotency_key
               ) VALUES ($1, $2, $3, $4, $5, 'repayment', $6, $7, 'Abono a cartera', $8, $9)`,
              [
                generateUuidV7(),
                command.branchId,
                customerId,
                shiftId,
                paymentId,
                -appliedAmount,
                nextDebt,
                command.userId,
                generateUuidV7(),
              ],
            );
          }
          break;
        }

        case "CHARGE_SUB_ACCOUNT_CREDIT": {
          const subAccountId = requireUuid(payload.subAccountId, "subAccountId");
          const customerId = requireUuid(payload.customerId, "customerId");
          const creditAmount = requireFiniteMoney(payload.amount, "amount");
          // CRITICAL RBAC: Only honor adminOverride when the server-authenticated actor is actually an ADMIN!
          const requestedOverride = Boolean(payload.adminOverride);
          const isRealAdmin = actor ? actor.role === "admin" : false;
          const effectiveAdminOverride = requestedOverride && isRealAdmin;
          const shiftId = await getActiveCashShiftId(client, command.branchId, command.userId);

          const custRes = await client.query<{
            id: string;
            branch_id: string;
            full_name: string;
            credit_status: Customer["creditStatus"];
            credit_limit: string | null;
            current_debt: string;
            status_reason: string | null;
          }>(
            `SELECT id, branch_id, full_name, credit_status, credit_limit::text, current_debt::text, status_reason
             FROM customers WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
            [customerId, command.branchId],
          );
          const row = custRes.rows[0];
          if (!row) {
            throw new SyncRejectionError("CUSTOMER_NOT_FOUND", "Cliente no encontrado en esta sucursal.");
          }

          const customer: Customer = {
            id: row.id,
            branchId: row.branch_id,
            fullName: row.full_name,
            creditStatus: row.credit_status,
            creditLimit: row.credit_limit !== null ? Number(row.credit_limit) : null,
            currentDebt: Number(row.current_debt),
            statusReason: row.status_reason,
          };

          const decision = evaluateCreditRequest(customer, creditAmount);
          if (!decision.allowed && !(effectiveAdminOverride && decision.requiresAdminOverride)) {
            throw new SyncRejectionError(decision.code, decision.message);
          }

          const subRes = await client.query<{
            status: string;
            total_amount: string;
            paid_amount: string;
            credit_amount: string;
          }>(
            `SELECT status, total_amount::text, paid_amount::text, credit_amount::text
             FROM sub_accounts WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
            [subAccountId, command.branchId],
          );
          const subRow = subRes.rows[0];
          if (!subRow) {
            throw new SyncRejectionError("SUB_ACCOUNT_NOT_FOUND", "Sub-cuenta no encontrada en esta sucursal.");
          }
          if (subRow.status !== "open") {
            throw new SyncRejectionError(
              "SUB_ACCOUNT_ALREADY_CLOSED",
              "Esta sub-cuenta ya fue cerrada y no admite cargos a fiado.",
            );
          }
          const subRemaining =
            Math.round(
              (Number(subRow.total_amount ?? "0") -
                Number(subRow.paid_amount ?? "0") -
                Number(subRow.credit_amount ?? "0")) *
                100,
            ) / 100;
          if (creditAmount > subRemaining + 0.01) {
            throw new SyncRejectionError(
              "CREDIT_EXCEEDS_BALANCE",
              `El monto a fiar ($${creditAmount}) supera el saldo pendiente de la cuenta ($${Math.max(0, subRemaining)}).`,
            );
          }

          const nextDebt = Math.round((customer.currentDebt + creditAmount) * 100) / 100;
          await client.query(
            `UPDATE customers SET current_debt = $2, updated_at = now() WHERE id = $1 AND branch_id = $3`,
            [customerId, nextDebt, command.branchId],
          );

          await client.query(
            `INSERT INTO customer_credit_ledger (
               id, branch_id, customer_id, cash_shift_id, sub_account_id,
               entry_type, amount_delta, balance_after, notes, created_by, idempotency_key
             ) VALUES ($1, $2, $3, $4, $5, 'charge', $6, $7, $8, $9, $10)`,
            [
              generateUuidV7(),
              command.branchId,
              customerId,
              shiftId,
              subAccountId,
              creditAmount,
              nextDebt,
              String(payload.notes ?? "Fiado desde POS").slice(0, 200),
              command.userId,
              command.idempotencyKey,
            ],
          );

          const paidAmt = Number(subRow.paid_amount ?? "0");
          const nextStatus = paidAmt > 0 ? "partial_credit" : "credit";

          await client.query(
            `UPDATE sub_accounts
             SET customer_id = $2,
                 credit_amount = credit_amount + $3,
                 status = $4,
                 closed_at = now(),
                 closed_in_shift_id = $5,
                 version = version + 1,
                 updated_at = now()
             WHERE id = $1 AND branch_id = $6`,
            [subAccountId, customerId, creditAmount, nextStatus, shiftId, command.branchId],
          );

          await closeSessionIfAllSubAccountsClosed(client, subAccountId);
          break;
        }

        case "CLOSE_CASH_SHIFT": {
          // Handled via dedicated /shifts/close endpoint or offline replay
          break;
        }
      }

      return {
        idempotencyKey: command.idempotencyKey,
        status: "applied",
      };
    });
  }
}
