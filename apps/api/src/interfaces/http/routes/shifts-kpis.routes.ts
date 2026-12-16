import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  DEFAULT_BRANCH_FEATURE_FLAGS,
  calculateCashShiftClosure,
  generateUuidV7,
  type BranchFeatureFlags,
  type ShiftPaymentRecord,
} from "@liquistock/domain";
import {
  requireBranchAnyModulePermission,
  requireBranchModulePermission,
} from "../../../infrastructure/auth/auth-guard.js";
import { type DbClient, db, withTransaction } from "../../../infrastructure/db/pool.js";
import {
  computeFinanceAnalytics,
  resolveFinanceWindows,
} from "../../../infrastructure/db/finance-analytics.js";
import {
  ensureDefaultFinanceCategories,
  recordShiftDiscrepancyLedgerEntry,
  resolveFinanceCategory,
} from "../../../infrastructure/db/finance-categories.js";
import {
  computeBranchAccountBalances,
  ensureBranchVaultAccount,
  getBranchOpenShiftStatus,
} from "../../../infrastructure/db/treasury.js";
import { branchHub } from "../../../infrastructure/realtime/branch-hub.js";
import {
  boundedMoneyNonNegSchema,
  boundedMoneyPositiveSchema,
  getLocalDateParts,
  requireValidUuid,
  zonedWallClockToUtc,
} from "../validation.js";

async function assertPaymentMethodInBranch(
  client: DbClient,
  paymentMethodId: string,
  branchId: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM payment_methods WHERE id = $1 AND branch_id = $2 AND is_active = true LIMIT 1`,
    [paymentMethodId, branchId],
  );
  return res.rows.length > 0;
}

async function isShiftClosed(client: DbClient, cashShiftId: string | null): Promise<boolean> {
  if (!cashShiftId) return false;
  const res = await client.query<{ status: string }>(
    `SELECT status FROM cash_shifts WHERE id = $1`,
    [cashShiftId],
  );
  return res.rows[0]?.status === "closed";
}

async function getBranchTimezone(branchId: string): Promise<string> {
  const res = await db.query<{ timezone: string | null }>(
    `SELECT timezone FROM branches WHERE id = $1`,
    [branchId],
  );
  return res.rows[0]?.timezone || "America/Bogota";
}

async function computeShiftLiveReport(client: DbClient, branchId: string, shiftId: string, declaredPhysicalCash?: number | null) {
  const shiftRes = await client.query<{
    id: string;
    opening_float: string;
    opened_at: string;
    status: string;
  }>(
    `SELECT id, opening_float::text, opened_at, status FROM cash_shifts WHERE id = $1 AND branch_id = $2`,
    [shiftId, branchId],
  );
  const shift = shiftRes.rows[0];
  if (!shift) return null;

  const [salesRes, creditRes, paymentsRes, alliesRes, openTablesRes] = await Promise.all([
    client.query<{ gross: string; discounts: string }>(
      `SELECT
         COALESCE(SUM(oi.unit_price_snap * oi.quantity), 0)::text AS gross,
         COALESCE(SUM(oi.discount_amount), 0)::text AS discounts
       FROM order_items oi
       JOIN sub_accounts sa ON sa.id = oi.sub_account_id
       JOIN table_sessions ts ON ts.id = sa.table_session_id
       WHERE ts.cash_shift_id = $1 AND oi.status = 'active' AND sa.status <> 'voided'`,
      [shiftId],
    ),
    client.query<{ credit_issued: string }>(
      `SELECT COALESCE(SUM(amount_delta), 0)::text AS credit_issued
       FROM customer_credit_ledger
       WHERE cash_shift_id = $1 AND entry_type = 'charge'`,
      [shiftId],
    ),
    client.query<{
      payment_method_id: string;
      payment_method_name: string;
      counts_as_physical_cash: boolean;
      payment_purpose: "sale_payment" | "credit_repayment";
      amount: string;
      fee_amount: string;
    }>(
      `SELECT p.payment_method_id, pm.name AS payment_method_name,
              pm.counts_as_physical_cash, p.payment_purpose,
              p.amount::text, COALESCE(p.fee_amount, 0)::text AS fee_amount
       FROM payments p
       JOIN payment_methods pm ON pm.id = p.payment_method_id
       WHERE p.cash_shift_id = $1`,
      [shiftId],
    ),
    client.query<{ ally_id: string; ally_name: string; amount: string }>(
      `SELECT ase.ally_id, a.name AS ally_name, COALESCE(SUM(ase.amount_payable), 0)::text AS amount
       FROM ally_settlement_entries ase
       JOIN allies a ON a.id = ase.ally_id
       WHERE ase.cash_shift_id = $1 AND ase.status = 'pending'
       GROUP BY ase.ally_id, a.name`,
      [shiftId],
    ),
    client.query<{ open_count: string; open_amount: string }>(
      `SELECT COUNT(DISTINCT ts.id)::text AS open_count,
              COALESCE(SUM(sa.total_amount - sa.paid_amount - sa.credit_amount), 0)::text AS open_amount
       FROM table_sessions ts
       JOIN sub_accounts sa ON sa.table_session_id = ts.id
       WHERE ts.branch_id = $1 AND ts.status = 'open' AND sa.status = 'open'`,
      [branchId],
    ),
  ]);

  const paymentRecords: ShiftPaymentRecord[] = paymentsRes.rows.map((p) => ({
    paymentMethodId: p.payment_method_id,
    paymentMethodName: p.payment_method_name,
    countsAsPhysicalCash: p.counts_as_physical_cash,
    purpose: p.payment_purpose,
    amount: Number(p.amount),
    feeAmount: Number(p.fee_amount ?? "0"),
  }));

  const closure = calculateCashShiftClosure({
    openingFloat: Number(shift.opening_float),
    grossSales: Number(salesRes.rows[0]?.gross ?? "0"),
    discounts: Number(salesRes.rows[0]?.discounts ?? "0"),
    creditIssued: Number(creditRes.rows[0]?.credit_issued ?? "0"),
    allyPayablesByAlly: alliesRes.rows.map((a) => ({
      allyId: a.ally_id,
      allyName: a.ally_name,
      amount: Number(a.amount),
    })),
    payments: paymentRecords,
    declaredPhysicalCash,
  });

  return {
    shiftId: shift.id,
    status: shift.status,
    openedAt: shift.opened_at,
    openTablesCount: Number(openTablesRes.rows[0]?.open_count ?? "0"),
    openTablesPendingAmount: Number(openTablesRes.rows[0]?.open_amount ?? "0"),
    report: closure,
  };
}

export async function registerShiftsAndKpisRoutes(app: FastifyInstance) {
  app.get("/api/v1/branches/:branchId/shifts/current", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "cash", "view");
    if (!auth) return;

    const [shiftStatus, vaultAccount, liveBalances] = await Promise.all([
      getBranchOpenShiftStatus(branchId),
      ensureBranchVaultAccount(branchId),
      computeBranchAccountBalances(branchId),
    ]);

    if (!shiftStatus.shift) {
      return {
        activeShift: null,
        lastClosedCashLeft: shiftStatus.lastClosedCashLeft,
        expectedAccountBalances: liveBalances.accounts,
        hadPreviousShifts: liveBalances.hadPreviousShifts,
        vaultAccount,
      };
    }

    const shiftId = shiftStatus.shift.id;
    const [data, expRes, extRes, trOutRes, trInRes, emptyOpenRes] = await Promise.all([
      computeShiftLiveReport(db, branchId, shiftId),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        countsAsPhysicalCash: boolean;
        category: string;
        description: string;
        amount: number;
        createdAt: string;
        userName: string;
      }>(
        `SELECT ce.id, ce.payment_method_id AS "paymentMethodId", pm.name AS "paymentMethodName",
                pm.counts_as_physical_cash AS "countsAsPhysicalCash", ce.category, ce.description,
                ce.amount::float8 AS amount, ce.created_at AS "createdAt", u.full_name AS "userName"
         FROM cash_expenses ce
         JOIN payment_methods pm ON pm.id = ce.payment_method_id
         JOIN users u ON u.id = ce.created_by
         WHERE ce.cash_shift_id = $1
         ORDER BY ce.created_at DESC`,
        [shiftId],
      ),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        countsAsPhysicalCash: boolean;
        category: string;
        description: string;
        amount: number;
        createdAt: string;
        userName: string;
      }>(
        `SELECT cx.id, cx.payment_method_id AS "paymentMethodId", pm.name AS "paymentMethodName",
                pm.counts_as_physical_cash AS "countsAsPhysicalCash", cx.category, cx.description,
                cx.amount::float8 AS amount, cx.created_at AS "createdAt", u.full_name AS "userName"
         FROM cash_extras cx
         JOIN payment_methods pm ON pm.id = cx.payment_method_id
         JOIN users u ON u.id = cx.created_by
         WHERE cx.cash_shift_id = $1
         ORDER BY cx.created_at DESC`,
        [shiftId],
      ),
      db.query<{ cash_out: string }>(
        `SELECT COALESCE(SUM(ct.amount), 0)::text AS cash_out
         FROM cash_transfers ct
         JOIN payment_methods pm ON pm.id = ct.from_payment_method_id
         WHERE ct.cash_shift_id = $1 AND pm.counts_as_physical_cash = true`,
        [shiftId],
      ),
      db.query<{ cash_in: string }>(
        `SELECT COALESCE(SUM(ct.amount), 0)::text AS cash_in
         FROM cash_transfers ct
         JOIN payment_methods pm ON pm.id = ct.to_payment_method_id
         WHERE ct.cash_shift_id = $1 AND pm.counts_as_physical_cash = true`,
        [shiftId],
      ),
      db.query<{ empty_count: string }>(
        `SELECT COUNT(*)::text AS empty_count
         FROM sub_accounts sa
         JOIN table_sessions ts ON ts.id = sa.table_session_id
         WHERE ts.branch_id = $1 AND ts.status = 'open' AND sa.status = 'open'
           AND sa.total_amount = 0 AND sa.paid_amount = 0 AND sa.credit_amount = 0`,
        [branchId],
      ),
    ]);

    if (!data) {
      return {
        activeShift: null,
        lastClosedCashLeft: shiftStatus.lastClosedCashLeft,
        expectedAccountBalances: liveBalances.accounts,
        hadPreviousShifts: liveBalances.hadPreviousShifts,
        vaultAccount,
      };
    }

    const physicalExpensesOut = expRes.rows
      .filter((e) => e.countsAsPhysicalCash)
      .reduce((acc, e) => acc + e.amount, 0);
    const physicalExtrasIn = extRes.rows
      .filter((e) => e.countsAsPhysicalCash)
      .reduce((acc, e) => acc + e.amount, 0);
    const physicalTransfersOut = Number(trOutRes.rows[0]?.cash_out ?? "0");
    const physicalTransfersIn = Number(trInRes.rows[0]?.cash_in ?? "0");

    const adjustedExpectedPhysicalCash =
      Math.round(
        (data.report.expectedPhysicalCash +
          physicalExtrasIn +
          physicalTransfersIn -
          physicalExpensesOut -
          physicalTransfersOut) *
          100,
      ) / 100;

    return {
      activeShift: {
        ...data,
        hoursOpen: shiftStatus.hoursOpen,
        isExpired24h: shiftStatus.isExpired24h,
        expectedOpeningFloat: shiftStatus.shift.expectedOpeningFloat,
        openingDiscrepancy: shiftStatus.shift.openingDiscrepancy,
        openingByMethod: shiftStatus.shift.openingByMethod,
        openingDiscrepancyAlert: shiftStatus.shift.openingDiscrepancyAlert,
        emptyOpenAccountsCount: Number(emptyOpenRes.rows[0]?.empty_count ?? "0"),
        shiftExpenses: expRes.rows,
        shiftExtras: extRes.rows,
        report: {
          ...data.report,
          expectedPhysicalCash: adjustedExpectedPhysicalCash,
        },
      },
      lastClosedCashLeft: shiftStatus.lastClosedCashLeft,
      expectedAccountBalances: liveBalances.accounts.map((a) =>
        a.countsAsPhysicalCash ? { ...a, currentBalance: adjustedExpectedPhysicalCash } : a,
      ),
      hadPreviousShifts: liveBalances.hadPreviousShifts,
      vaultAccount,
    };
  });

  app.post("/api/v1/branches/:branchId/shifts/open", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "cash", "edit");
    if (!auth) return;
    const body = z
      .object({
        userId: z.string().uuid().optional(),
        openingFloat: boundedMoneyNonNegSchema.default(0),
        declaredByMethod: z.record(boundedMoneyNonNegSchema).optional(),
        syncDiscrepanciesToLedger: z.boolean().default(false),
        notes: z.string().max(240).optional().nullable(),
      })
      .safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "INVALID_SHIFT_OPEN" });

    const shiftStatus = await getBranchOpenShiftStatus(branchId);
    if (shiftStatus.shift) {
      return reply.status(409).send({
        error: "SHIFT_ALREADY_OPEN",
        message: "Ya existe un turno abierto en esta sucursal.",
      });
    }

    const expectedOpeningFloat = shiftStatus.lastClosedCashLeft;
    const openingDiscrepancy =
      Math.round((body.data.openingFloat - expectedOpeningFloat) * 100) / 100;
    const id = generateUuidV7();

    type MethodAuditEntry = {
      paymentMethodId: string;
      name: string;
      countsAsPhysicalCash: boolean;
      isInternalVault: boolean;
      expected: number;
      declared: number;
      discrepancy: number;
      syncedToLedger: boolean;
    };
    const openingAudit: Record<string, MethodAuditEntry> = {};
    let openingDiscrepancyAlert = false;
    const syncedAdjustments: Array<{
      paymentMethodId: string;
      paymentMethodName: string;
      direction: "in" | "out";
      amount: number;
    }> = [];

    try {
      await withTransaction(async (client) => {
        const liveBalances = await computeBranchAccountBalances(branchId, client);
        const declaredMap = body.data.declaredByMethod ?? {};
        let assignedPrimaryCash = false;

        for (const acc of liveBalances.accounts) {
          const isPrimaryCash = acc.countsAsPhysicalCash && !assignedPrimaryCash;
          if (isPrimaryCash) assignedPrimaryCash = true;

          const hasExplicitDeclared = Object.prototype.hasOwnProperty.call(declaredMap, acc.id);
          if (!isPrimaryCash && !hasExplicitDeclared) continue;

          const expected = isPrimaryCash
            ? liveBalances.hadPreviousShifts
              ? expectedOpeningFloat
              : 0
            : acc.currentBalance;
          const declared = hasExplicitDeclared
            ? Math.round(declaredMap[acc.id]! * 100) / 100
            : Math.round(body.data.openingFloat * 100) / 100;
          const discrepancy = Math.round((declared - expected) * 100) / 100;

          // Flag alert if there is a discrepancy on any returning shift (or digital account mismatch)
          if (Math.abs(discrepancy) >= 1 && liveBalances.hadPreviousShifts) {
            openingDiscrepancyAlert = true;
          }

          // On the very first shift, primary cash opening_float already seeds computeBranchAccountBalances.
          // Every other account (or any shift after the first) gets synced directly to Ingresos / Egresos!
          const shouldSyncRow =
            body.data.syncDiscrepanciesToLedger &&
            Math.abs(discrepancy) >= 0.01 &&
            !(isPrimaryCash && !liveBalances.hadPreviousShifts);

          let syncedToLedger = false;
          if (shouldSyncRow) {
            const adj = await recordShiftDiscrepancyLedgerEntry(client, {
              branchId,
              cashShiftIdForRow: null,
              shiftId: id,
              phase: "open",
              paymentMethodId: acc.id,
              paymentMethodName: acc.name,
              expectedAmount: expected,
              declaredAmount: declared,
              discrepancy,
              userId: auth.userId,
              notes: body.data.notes,
            });
            if (adj) {
              syncedToLedger = true;
              syncedAdjustments.push({
                paymentMethodId: acc.id,
                paymentMethodName: acc.name,
                direction: adj.direction,
                amount: adj.amount,
              });
            }
          }

          openingAudit[acc.id] = {
            paymentMethodId: acc.id,
            name: acc.name,
            countsAsPhysicalCash: acc.countsAsPhysicalCash,
            isInternalVault: acc.isInternalVault,
            expected,
            declared,
            discrepancy,
            syncedToLedger,
          };
        }

        if (Math.abs(openingDiscrepancy) >= 1 && liveBalances.hadPreviousShifts) {
          openingDiscrepancyAlert = true;
        }

        await client.query(
          `INSERT INTO cash_shifts
             (id, branch_id, opened_by, status, opening_float, expected_opening_float,
              opening_discrepancy, opening_by_method, opening_discrepancy_alert, notes)
           VALUES ($1, $2, $3, 'open', $4, $5, $6, $7::jsonb, $8, $9)`,
          [
            id,
            branchId,
            auth.userId,
            body.data.openingFloat,
            expectedOpeningFloat,
            openingDiscrepancy,
            JSON.stringify(openingAudit),
            openingDiscrepancyAlert,
            body.data.notes?.trim() || null,
          ],
        );
        // Seamlessly attach any carried-over active tables to this newly opened shift
        await client.query(
          `UPDATE table_sessions SET cash_shift_id = $2 WHERE branch_id = $1 AND status = 'open'`,
          [branchId, id],
        );
      });
    } catch (err: unknown) {
      const pgCode = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (pgCode === "23505") {
        return reply.status(409).send({
          error: "SHIFT_ALREADY_OPEN",
          message: "Ya existe un turno abierto en esta sucursal.",
        });
      }
      throw err;
    }

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "pos",
      timestamp: new Date().toISOString(),
      payload: { action: "OPENED", shiftId: id, openingDiscrepancy, openingDiscrepancyAlert },
    });

    return reply.status(201).send({
      id,
      expectedOpeningFloat,
      openingDiscrepancy,
      openingByMethod: openingAudit,
      openingDiscrepancyAlert,
      syncedAdjustments,
    });
  });

  // Partial / With-Debts Cash Shift Closure (+ Auto-clean $0 open tables + Optional Vault transfer)
  app.post("/api/v1/branches/:branchId/shifts/close", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "cash", "edit");
    if (!auth) return;
    const body = z
      .object({
        userId: z.string().uuid().optional(),
        declaredPhysicalCash: boundedMoneyNonNegSchema,
        declaredByMethod: z.record(boundedMoneyNonNegSchema).optional(),
        syncDiscrepanciesToLedger: z.boolean().default(false),
        transferToVaultAmount: boundedMoneyNonNegSchema.default(0),
        notes: z.string().max(400).optional().nullable(),
        openNextShiftFloat: boundedMoneyNonNegSchema.optional(),
      })
      .safeParse(request.body);
    if (!body.success) return reply.status(400).send({ error: "INVALID_SHIFT_CLOSE" });

    let closed;
    try {
      closed = await withTransaction(async (client) => {
        const openRes = await client.query<{ id: string }>(
          `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' FOR UPDATE`,
          [branchId],
        );
        const shiftId = openRes.rows[0]?.id;
        if (!shiftId) throw new Error("NO_OPEN_SHIFT");

        // 1) Auto-clean any open $0 tables/sub-accounts (no active items, $0 total, $0 paid, $0 credit)
        const cleanedSubs = await client.query<{ id: string; table_session_id: string }>(
          `UPDATE sub_accounts sa
           SET status = 'voided', closed_at = now(), updated_at = now()
           FROM table_sessions ts
           WHERE sa.table_session_id = ts.id
             AND ts.branch_id = $1
             AND ts.status = 'open'
             AND sa.status = 'open'
             AND sa.total_amount = 0
             AND sa.paid_amount = 0
             AND sa.credit_amount = 0
             AND NOT EXISTS (
               SELECT 1 FROM order_items oi
               WHERE oi.sub_account_id = sa.id AND oi.status = 'active'
             )
           RETURNING sa.id, sa.table_session_id`,
          [branchId],
        );
        const cleanedSessions = await client.query<{ id: string }>(
          `UPDATE table_sessions ts
           SET status = 'closed', closed_at = now()
           WHERE ts.branch_id = $1
             AND ts.status = 'open'
             AND NOT EXISTS (
               SELECT 1 FROM sub_accounts sa
               WHERE sa.table_session_id = ts.id AND sa.status = 'open'
             )
           RETURNING ts.id`,
          [branchId],
        );

        // Enforce allowCloseShiftWithOpenTables branch feature flag
        const flagsRes = await client.query<{ feature_flags: Partial<BranchFeatureFlags> | null }>(
          `SELECT feature_flags FROM branches WHERE id = $1`,
          [branchId],
        );
        const flags: BranchFeatureFlags = {
          ...DEFAULT_BRANCH_FEATURE_FLAGS,
          ...(flagsRes.rows[0]?.feature_flags ?? {}),
        };
        if (!flags.allowCloseShiftWithOpenTables) {
          const openTablesRemaining = await client.query<{ cnt: string }>(
            `SELECT COUNT(DISTINCT ts.id)::text AS cnt
             FROM table_sessions ts
             JOIN sub_accounts sa ON sa.table_session_id = ts.id
             WHERE ts.branch_id = $1 AND ts.status = 'open' AND sa.status = 'open'`,
            [branchId],
          );
          if (Number(openTablesRemaining.rows[0]?.cnt ?? "0") > 0) {
            throw new Error("OPEN_TABLES_EXIST");
          }
        }

        // 2) Compute live shift totals including physical cash extras, expenses, and transfers
        const [live, cashExpRes, cashExtraRes, cashTrOutRes, cashTrInRes, physicalPmRes, vaultAccount] =
          await Promise.all([
            computeShiftLiveReport(client, branchId, shiftId, body.data.declaredPhysicalCash),
            client.query<{ cash_out: string }>(
              `SELECT COALESCE(SUM(ce.amount), 0)::text AS cash_out
               FROM cash_expenses ce
               JOIN payment_methods pm ON pm.id = ce.payment_method_id
               WHERE ce.cash_shift_id = $1 AND pm.counts_as_physical_cash = true`,
              [shiftId],
            ),
            client.query<{ cash_in: string }>(
              `SELECT COALESCE(SUM(cx.amount), 0)::text AS cash_in
               FROM cash_extras cx
               JOIN payment_methods pm ON pm.id = cx.payment_method_id
               WHERE cx.cash_shift_id = $1 AND pm.counts_as_physical_cash = true`,
              [shiftId],
            ),
            client.query<{ cash_out: string }>(
              `SELECT COALESCE(SUM(ct.amount), 0)::text AS cash_out
               FROM cash_transfers ct
               JOIN payment_methods pm ON pm.id = ct.from_payment_method_id
               WHERE ct.cash_shift_id = $1 AND pm.counts_as_physical_cash = true`,
              [shiftId],
            ),
            client.query<{ cash_in: string }>(
              `SELECT COALESCE(SUM(ct.amount), 0)::text AS cash_in
               FROM cash_transfers ct
               JOIN payment_methods pm ON pm.id = ct.to_payment_method_id
               WHERE ct.cash_shift_id = $1 AND pm.counts_as_physical_cash = true`,
              [shiftId],
            ),
            client.query<{ id: string }>(
              `SELECT id FROM payment_methods
               WHERE branch_id = $1 AND counts_as_physical_cash = true AND is_active = true
               ORDER BY sort_order ASC LIMIT 1`,
              [branchId],
            ),
            ensureBranchVaultAccount(branchId, client),
          ]);
        if (!live) throw new Error("NO_OPEN_SHIFT");
        const cashExpensesOut = Number(cashExpRes.rows[0]?.cash_out ?? "0");
        const cashExtrasIn = Number(cashExtraRes.rows[0]?.cash_in ?? "0");
        const cashTrOut = Number(cashTrOutRes.rows[0]?.cash_out ?? "0");
        const cashTrIn = Number(cashTrInRes.rows[0]?.cash_in ?? "0");

        const r = {
          ...live.report,
          expectedPhysicalCash:
            Math.round(
              (live.report.expectedPhysicalCash +
                cashExtrasIn +
                cashTrIn -
                cashExpensesOut -
                cashTrOut) *
                100,
            ) / 100,
        };
        r.cashDiscrepancy =
          Math.round((body.data.declaredPhysicalCash - r.expectedPhysicalCash) * 100) / 100;

        // 2b) Per-payment-method closing validation & optional Ingresos/Egresos discrepancy sync
        const liveBalancesBeforeClose = await computeBranchAccountBalances(branchId, client);
        const declaredMap = body.data.declaredByMethod ?? {};
        type CloseMethodAudit = {
          paymentMethodId: string;
          name: string;
          countsAsPhysicalCash: boolean;
          isInternalVault: boolean;
          expected: number;
          declared: number;
          discrepancy: number;
          syncedToLedger: boolean;
        };
        const closingAudit: Record<string, CloseMethodAudit> = {};
        let closingDiscrepancyAlert = Math.abs(r.cashDiscrepancy) >= 1;
        const syncedAdjustments: Array<{
          paymentMethodId: string;
          paymentMethodName: string;
          direction: "in" | "out";
          amount: number;
        }> = [];
        let assignedPrimaryCash = false;

        for (const acc of liveBalancesBeforeClose.accounts) {
          const isPrimaryCash = acc.countsAsPhysicalCash && !assignedPrimaryCash;
          if (isPrimaryCash) assignedPrimaryCash = true;

          const hasExplicitDeclared = Object.prototype.hasOwnProperty.call(declaredMap, acc.id);
          if (!isPrimaryCash && !hasExplicitDeclared) continue;

          const expected = isPrimaryCash ? r.expectedPhysicalCash : acc.currentBalance;
          const declared = isPrimaryCash
            ? Math.round(body.data.declaredPhysicalCash * 100) / 100
            : Math.round(declaredMap[acc.id]! * 100) / 100;
          const discrepancy = Math.round((declared - expected) * 100) / 100;

          if (Math.abs(discrepancy) >= 1) {
            closingDiscrepancyAlert = true;
          }

          let syncedToLedger = false;
          if (body.data.syncDiscrepanciesToLedger && Math.abs(discrepancy) >= 0.01) {
            const adj = await recordShiftDiscrepancyLedgerEntry(client, {
              branchId,
              cashShiftIdForRow: shiftId,
              shiftId,
              phase: "close",
              paymentMethodId: acc.id,
              paymentMethodName: acc.name,
              expectedAmount: expected,
              declaredAmount: declared,
              discrepancy,
              userId: auth.userId,
              notes: body.data.notes,
            });
            if (adj) {
              syncedToLedger = true;
              syncedAdjustments.push({
                paymentMethodId: acc.id,
                paymentMethodName: acc.name,
                direction: adj.direction,
                amount: adj.amount,
              });
            }
          }

          closingAudit[acc.id] = {
            paymentMethodId: acc.id,
            name: acc.name,
            countsAsPhysicalCash: acc.countsAsPhysicalCash,
            isInternalVault: acc.isInternalVault,
            expected,
            declared,
            discrepancy,
            syncedToLedger,
          };
        }

        // 3) Optional transfer from cash register drawer to internal "Bodega" vault
        const requestedTransfer = Math.min(
          body.data.declaredPhysicalCash,
          Math.max(0, Math.round(body.data.transferToVaultAmount * 100) / 100),
        );
        if (requestedTransfer > 0 && !physicalPmRes.rows[0]?.id) {
          throw new Error("NO_PHYSICAL_CASH_METHOD");
        }
        const transferToVault = requestedTransfer;
        const closingCashLeft =
          Math.round((body.data.declaredPhysicalCash - transferToVault) * 100) / 100;

        if (transferToVault > 0 && physicalPmRes.rows[0]?.id) {
          await client.query(
            `INSERT INTO cash_transfers
               (id, branch_id, cash_shift_id, from_payment_method_id, to_payment_method_id, amount, notes, created_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              generateUuidV7(),
              branchId,
              shiftId,
              physicalPmRes.rows[0].id,
              vaultAccount.id,
              transferToVault,
              "Traslado a Bodega al cierre de turno",
              auth.userId,
            ],
          );
        }

        await client.query(
          `UPDATE cash_shifts
           SET status = 'closed',
               closed_by = $2,
               closed_at = now(),
               total_gross_sales = $3,
               total_discounts = $4,
               total_net_sales = $5,
               total_collected = $6,
               total_credit_issued = $7,
               total_credit_recovered = $8,
               total_ally_payable = $9,
               expected_physical_cash = $10,
               declared_physical_cash = $11,
               cash_discrepancy = $12,
               declared_by_method = $13::jsonb,
               closing_by_method = $14::jsonb,
               closing_discrepancy_alert = $15,
               transfer_to_vault_amount = $16,
               closing_cash_left = $17,
               notes = $18
           WHERE id = $1`,
          [
            shiftId,
            auth.userId,
            r.totalGrossSales,
            r.totalDiscounts,
            r.totalNetSales,
            r.totalCollectedOverall,
            r.totalCreditIssued,
            r.totalCreditRecovered,
            r.totalAllyPayable,
            r.expectedPhysicalCash,
            r.declaredPhysicalCash,
            r.cashDiscrepancy,
            JSON.stringify(body.data.declaredByMethod ?? {}),
            JSON.stringify(closingAudit),
            closingDiscrepancyAlert,
            transferToVault,
            closingCashLeft,
            body.data.notes ?? null,
          ],
        );

        let nextShiftId: string | null = null;
        if (body.data.openNextShiftFloat !== undefined) {
          nextShiftId = generateUuidV7();
          const nextDiscrepancy =
            Math.round((body.data.openNextShiftFloat - closingCashLeft) * 100) / 100;
          await client.query(
            `INSERT INTO cash_shifts
               (id, branch_id, opened_by, status, opening_float, expected_opening_float, opening_discrepancy)
             VALUES ($1, $2, $3, 'open', $4, $5, $6)`,
            [nextShiftId, branchId, auth.userId, body.data.openNextShiftFloat, closingCashLeft, nextDiscrepancy],
          );
          // Transfer any still-open tables with real consumption seamlessly to the newly opened shift
          await client.query(
            `UPDATE table_sessions SET cash_shift_id = $2 WHERE branch_id = $1 AND status = 'open'`,
            [branchId, nextShiftId],
          );
        }

        return {
          closedShiftId: shiftId,
          nextShiftId,
          transferToVaultAmount: transferToVault,
          closingCashLeft,
          cleanedEmptyAccountsCount: cleanedSubs.rowCount ?? 0,
          cleanedEmptyTablesCount: cleanedSessions.rowCount ?? 0,
          closingByMethod: closingAudit,
          closingDiscrepancyAlert,
          syncedAdjustments,
          report: r,
        };
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "NO_OPEN_SHIFT") {
        return reply.status(409).send({
          error: "NO_OPEN_SHIFT",
          message: "No hay un turno de caja abierto para cerrar.",
        });
      }
      if (code === "OPEN_TABLES_EXIST") {
        return reply.status(409).send({
          error: "OPEN_TABLES_EXIST",
          message:
            "Hay mesas abiertas con saldo pendiente y el bar tiene desactivado el cierre con mesas abiertas.",
        });
      }
      if (code === "NO_PHYSICAL_CASH_METHOD") {
        return reply.status(400).send({
          error: "NO_PHYSICAL_CASH_METHOD",
          message: "No hay un medio de pago en efectivo físico activo para trasladar a Bodega.",
        });
      }
      throw err;
    }

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "pos",
      timestamp: new Date().toISOString(),
      payload: { action: "CLOSED", ...closed },
    });

    return closed;
  });

  // Mark pending ally settlements as paid + record editable outflow in cash_expenses (Finance Ledger)
  app.post("/api/v1/branches/:branchId/allies/:allyId/settle", async (request, reply) => {
    const { branchId, allyId } = request.params as { branchId: string; allyId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, allyId, "Aliado")) {
      return;
    }
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "cash", requiredLevel: "edit" },
      { moduleId: "finance", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        paymentMethodId: z.string().uuid().optional().nullable(),
        notes: z.string().trim().max(200).optional().nullable(),
      })
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_ALLY_SETTLEMENT",
        message: "Selecciona un medio de pago válido para liquidar al aliado.",
        issues: parsed.error.issues,
      });
    }

    const result = await withTransaction(async (client) => {
      const allyRes = await client.query<{ name: string }>(
        `SELECT name FROM allies WHERE id = $1 AND branch_id = $2`,
        [allyId, branchId],
      );
      const allyName = allyRes.rows[0]?.name ?? "Aliado";

      let resolvedPm: { id: string; name: string } | null = null;
      if (parsed.data.paymentMethodId) {
        const pmRes = await client.query<{ id: string; name: string }>(
          `SELECT id, name FROM payment_methods WHERE id = $1 AND branch_id = $2 AND is_active = true`,
          [parsed.data.paymentMethodId, branchId],
        );
        if (!pmRes.rows[0]) {
          throw new Error("INVALID_PAYMENT_METHOD");
        }
        resolvedPm = pmRes.rows[0];
      } else {
        const defaultPmRes = await client.query<{ id: string; name: string }>(
          `SELECT id, name
           FROM payment_methods
           WHERE branch_id = $1 AND is_active = true
           ORDER BY counts_as_physical_cash DESC, is_internal_vault ASC, sort_order ASC
           LIMIT 1`,
          [branchId],
        );
        resolvedPm = defaultPmRes.rows[0] ?? null;
      }

      const settledRes = await client.query<{ id: string; amount_payable: string }>(
        `UPDATE ally_settlement_entries
         SET status = 'settled', settled_at = now(), settled_by = $3
         WHERE branch_id = $1 AND ally_id = $2 AND status = 'pending'
         RETURNING id, amount_payable::text`,
        [branchId, allyId, auth.userId],
      );

      const settledCount = settledRes.rows.length;
      const totalSettled =
        Math.round(
          settledRes.rows.reduce((acc, r) => acc + Number(r.amount_payable), 0) * 100,
        ) / 100;

      let cashExpenseId: string | null = null;
      if (settledCount > 0 && totalSettled > 0 && resolvedPm) {
        const openShiftRes = await client.query<{ id: string }>(
          `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
          [branchId],
        );
        const shiftId = openShiftRes.rows[0]?.id ?? null;
        cashExpenseId = generateUuidV7();
        const noteSuffix = parsed.data.notes ? ` · ${parsed.data.notes}` : "";
        const desc = `Liquidación aliado: ${allyName} (${settledCount} ítem${settledCount === 1 ? "" : "s"})${noteSuffix}`.slice(
          0,
          200,
        );
        await client.query(
          `INSERT INTO cash_expenses
             (id, branch_id, cash_shift_id, payment_method_id, category, description, amount, reference_type, reference_id, created_by)
           VALUES ($1, $2, $3, $4, 'insumos', $5, $6, 'ally_settlement', $7, $8)`,
          [cashExpenseId, branchId, shiftId, resolvedPm.id, desc, totalSettled, allyId, auth.userId],
        );
      }

      return {
        settledCount,
        totalSettled,
        allyName,
        paymentMethodId: resolvedPm?.id ?? null,
        paymentMethodName: resolvedPm?.name ?? null,
        cashExpenseId,
      };
    });

    if (result.settledCount > 0) {
      branchHub.broadcast({
        type: "SHIFT_UPDATED",
        branchId,
        originDeviceId: "cash",
        timestamp: new Date().toISOString(),
        payload: { action: "ALLY_SETTLED", ...result },
      });
    }

    return result;
  });

  // ============================================================================
  // BALANCE DE CAJA (DIARIO PARA MESERO/CAJERO · MENSUAL + FILTRO DÍA PARA ADMIN)
  // Agrupa todos los ingresos y egresos por medio de pago (Efectivo, Nequi, etc.)
  // ============================================================================
  app.get("/api/v1/branches/:branchId/cash-flow", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "cash", "view");
    if (!auth) return;

    const isBranchAdmin = auth.memberships.some(
      (m) => m.branchId === branchId && m.role === "admin",
    );
    const query = request.query as { period?: string; date?: string };
    const timeZone = await getBranchTimezone(branchId);

    const now = new Date();
    const nowParts = getLocalDateParts(now, timeZone);
    const todayIsoDate = nowParts.isoDate;
    let startAt: Date;
    let endAt: Date = zonedWallClockToUtc(nowParts.year, nowParts.month, nowParts.day, 23, 59, 59, 999, timeZone);
    let effectivePeriod: "daily" | "weekly" | "monthly" | "all" | "date" = "daily";
    let periodLabel = "Hoy";
    let selectedDate: string | null = null;

    if (!isBranchAdmin) {
      // Non-admin roles (Waiter / Cashier): strictly today's net sales & daily cash flow
      startAt = zonedWallClockToUtc(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0, timeZone);
      effectivePeriod = "daily";
      periodLabel = `Hoy (${todayIsoDate})`;
      selectedDate = todayIsoDate;
    } else if (query.date && /^\d{4}-\d{2}-\d{2}$/.test(query.date)) {
      const [yy, mm, dd] = query.date.split("-").map(Number);
      startAt = zonedWallClockToUtc(yy!, mm!, dd!, 0, 0, 0, 0, timeZone);
      endAt = zonedWallClockToUtc(yy!, mm!, dd!, 23, 59, 59, 999, timeZone);
      effectivePeriod = "date";
      selectedDate = query.date;
      periodLabel = query.date === todayIsoDate ? `Hoy (${query.date})` : `Día ${query.date}`;
    } else {
      // Admin defaults to current month, with quick filters to daily / weekly / all / specific date
      const requested = query.period;
      if (requested === "daily") {
        startAt = zonedWallClockToUtc(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0, timeZone);
        effectivePeriod = "daily";
        periodLabel = `Hoy (${todayIsoDate})`;
        selectedDate = todayIsoDate;
      } else if (requested === "weekly") {
        const startDay = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day - 6));
        startAt = zonedWallClockToUtc(
          startDay.getUTCFullYear(),
          startDay.getUTCMonth() + 1,
          startDay.getUTCDate(),
          0,
          0,
          0,
          0,
          timeZone,
        );
        effectivePeriod = "weekly";
        periodLabel = "Últimos 7 días";
      } else if (requested === "all") {
        startAt = new Date(Date.UTC(2000, 0, 1, 0, 0, 0, 0));
        effectivePeriod = "all";
        periodLabel = "Histórico total";
      } else {
        startAt = zonedWallClockToUtc(nowParts.year, nowParts.month, 1, 0, 0, 0, 0, timeZone);
        effectivePeriod = "monthly";
        periodLabel = "Este mes";
      }
    }

    const startIso = startAt.toISOString();
    const endIso = endAt.toISOString();

    const [
      salesRes,
      pmRes,
      paymentsRes,
      expensesRes,
      extrasRes,
      transfersOutRes,
      transfersInRes,
      paymentsAggRes,
      expensesAggRes,
      extrasAggRes,
      openShiftRes,
      debtsRes,
      alliesPendingRes,
      creditIssuedRes,
    ] = await Promise.all([
      db.query<{ gross: string; discounts: string; net: string; units: string }>(
        `SELECT
           COALESCE(SUM(oi.unit_price_snap * oi.quantity), 0)::text AS gross,
           COALESCE(SUM(oi.discount_amount), 0)::text AS discounts,
           COALESCE(SUM(oi.line_total), 0)::text AS net,
           COALESCE(SUM(oi.quantity), 0)::text AS units
         FROM order_items oi
         JOIN sub_accounts sa ON sa.id = oi.sub_account_id
         WHERE oi.branch_id = $1
           AND oi.status = 'active'
           AND sa.status <> 'voided'
           AND oi.created_at >= $2::timestamptz
           AND oi.created_at <= $3::timestamptz`,
        [branchId, startIso, endIso],
      ),
      db.query<{
        id: string;
        name: string;
        code: string;
        countsAsPhysicalCash: boolean;
      }>(
        `SELECT id, name, code, counts_as_physical_cash AS "countsAsPhysicalCash"
         FROM payment_methods
         WHERE branch_id = $1 AND is_active = true AND is_internal_vault = false
         ORDER BY sort_order ASC, name ASC`,
        [branchId],
      ),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        countsAsPhysicalCash: boolean;
        paymentPurpose: "sale_payment" | "credit_repayment";
        amount: number;
        referenceCode: string | null;
        createdAt: string;
        userName: string;
        customerName: string | null;
        subAccountLabel: string | null;
        tableLabel: string | null;
      }>(
        `SELECT p.id,
                p.payment_method_id AS "paymentMethodId",
                pm.name AS "paymentMethodName",
                pm.counts_as_physical_cash AS "countsAsPhysicalCash",
                p.payment_purpose AS "paymentPurpose",
                p.amount::float8 AS amount,
                p.reference_code AS "referenceCode",
                p.created_at AS "createdAt",
                u.full_name AS "userName",
                c.full_name AS "customerName",
                sa.label AS "subAccountLabel",
                dt.label AS "tableLabel"
         FROM payments p
         JOIN payment_methods pm ON pm.id = p.payment_method_id
         JOIN users u ON u.id = p.received_by
         LEFT JOIN customers c ON c.id = p.customer_id
         LEFT JOIN sub_accounts sa ON sa.id = p.sub_account_id
         LEFT JOIN table_sessions ts ON ts.id = sa.table_session_id
         LEFT JOIN dining_tables dt ON dt.id = ts.dining_table_id
         WHERE p.branch_id = $1
           AND p.created_at >= $2::timestamptz
           AND p.created_at <= $3::timestamptz
         ORDER BY p.created_at DESC
         LIMIT 500`,
        [branchId, startIso, endIso],
      ),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        countsAsPhysicalCash: boolean;
        category: string;
        description: string;
        amount: number;
        createdAt: string;
        userName: string;
      }>(
        `SELECT ce.id,
                ce.payment_method_id AS "paymentMethodId",
                pm.name AS "paymentMethodName",
                pm.counts_as_physical_cash AS "countsAsPhysicalCash",
                ce.category,
                ce.description,
                ce.amount::float8 AS amount,
                ce.created_at AS "createdAt",
                u.full_name AS "userName"
         FROM cash_expenses ce
         JOIN payment_methods pm ON pm.id = ce.payment_method_id
         JOIN users u ON u.id = ce.created_by
         WHERE ce.branch_id = $1
           AND ce.created_at >= $2::timestamptz
           AND ce.created_at <= $3::timestamptz
         ORDER BY ce.created_at DESC
         LIMIT 300`,
        [branchId, startIso, endIso],
      ),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        countsAsPhysicalCash: boolean;
        category: string;
        description: string;
        amount: number;
        createdAt: string;
        userName: string;
      }>(
        `SELECT cx.id,
                cx.payment_method_id AS "paymentMethodId",
                pm.name AS "paymentMethodName",
                pm.counts_as_physical_cash AS "countsAsPhysicalCash",
                cx.category,
                cx.description,
                cx.amount::float8 AS amount,
                cx.created_at AS "createdAt",
                u.full_name AS "userName"
         FROM cash_extras cx
         JOIN payment_methods pm ON pm.id = cx.payment_method_id
         JOIN users u ON u.id = cx.created_by
         WHERE cx.branch_id = $1
           AND cx.created_at >= $2::timestamptz
           AND cx.created_at <= $3::timestamptz
         ORDER BY cx.created_at DESC
         LIMIT 300`,
        [branchId, startIso, endIso],
      ),
      db.query<{ pm_id: string; pm_name: string; is_cash: boolean; total: string }>(
        `SELECT ct.from_payment_method_id AS pm_id, pm.name AS pm_name,
                pm.counts_as_physical_cash AS is_cash, COALESCE(SUM(ct.amount), 0)::text AS total
         FROM cash_transfers ct
         JOIN payment_methods pm ON pm.id = ct.from_payment_method_id
         WHERE ct.branch_id = $1
           AND pm.is_internal_vault = false
           AND ct.created_at >= $2::timestamptz AND ct.created_at <= $3::timestamptz
         GROUP BY ct.from_payment_method_id, pm.name, pm.counts_as_physical_cash`,
        [branchId, startIso, endIso],
      ),
      db.query<{ pm_id: string; pm_name: string; is_cash: boolean; total: string }>(
        `SELECT ct.to_payment_method_id AS pm_id, pm.name AS pm_name,
                pm.counts_as_physical_cash AS is_cash, COALESCE(SUM(ct.amount), 0)::text AS total
         FROM cash_transfers ct
         JOIN payment_methods pm ON pm.id = ct.to_payment_method_id
         WHERE ct.branch_id = $1
           AND pm.is_internal_vault = false
           AND ct.created_at >= $2::timestamptz AND ct.created_at <= $3::timestamptz
         GROUP BY ct.to_payment_method_id, pm.name, pm.counts_as_physical_cash`,
        [branchId, startIso, endIso],
      ),
      // Exact SQL aggregates (never truncated by LIMIT!)
      db.query<{
        pm_id: string;
        pm_name: string;
        is_cash: boolean;
        payment_purpose: "sale_payment" | "credit_repayment";
        total: string;
      }>(
        `SELECT p.payment_method_id AS pm_id, pm.name AS pm_name,
                pm.counts_as_physical_cash AS is_cash, p.payment_purpose,
                COALESCE(SUM(p.amount), 0)::text AS total
         FROM payments p
         JOIN payment_methods pm ON pm.id = p.payment_method_id
         WHERE p.branch_id = $1 AND p.created_at >= $2::timestamptz AND p.created_at <= $3::timestamptz
         GROUP BY p.payment_method_id, pm.name, pm.counts_as_physical_cash, p.payment_purpose`,
        [branchId, startIso, endIso],
      ),
      db.query<{ pm_id: string; pm_name: string; is_cash: boolean; total: string }>(
        `SELECT ce.payment_method_id AS pm_id, pm.name AS pm_name,
                pm.counts_as_physical_cash AS is_cash, COALESCE(SUM(ce.amount), 0)::text AS total
         FROM cash_expenses ce
         JOIN payment_methods pm ON pm.id = ce.payment_method_id
         WHERE ce.branch_id = $1 AND ce.created_at >= $2::timestamptz AND ce.created_at <= $3::timestamptz
         GROUP BY ce.payment_method_id, pm.name, pm.counts_as_physical_cash`,
        [branchId, startIso, endIso],
      ),
      db.query<{ pm_id: string; pm_name: string; is_cash: boolean; total: string }>(
        `SELECT cx.payment_method_id AS pm_id, pm.name AS pm_name,
                pm.counts_as_physical_cash AS is_cash, COALESCE(SUM(cx.amount), 0)::text AS total
         FROM cash_extras cx
         JOIN payment_methods pm ON pm.id = cx.payment_method_id
         WHERE cx.branch_id = $1 AND cx.created_at >= $2::timestamptz AND cx.created_at <= $3::timestamptz
         GROUP BY cx.payment_method_id, pm.name, pm.counts_as_physical_cash`,
        [branchId, startIso, endIso],
      ),
      db.query<{ opening_float: string }>(
        `SELECT opening_float::text FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
        [branchId],
      ),
      db.query<{ total_debt: string; debtors_count: string }>(
        `SELECT COALESCE(SUM(current_debt), 0)::text AS total_debt,
                COUNT(*) FILTER (WHERE current_debt > 0)::text AS debtors_count
         FROM customers WHERE branch_id = $1`,
        [branchId],
      ),
      db.query<{ pending_allies: string }>(
        `SELECT COALESCE(SUM(amount_payable), 0)::text AS pending_allies
         FROM ally_settlement_entries
         WHERE branch_id = $1 AND status = 'pending'`,
        [branchId],
      ),
      db.query<{ credit_issued: string }>(
        `SELECT COALESCE(SUM(amount_delta), 0)::text AS credit_issued
         FROM customer_credit_ledger
         WHERE branch_id = $1
           AND entry_type = 'charge'
           AND created_at >= $2::timestamptz
           AND created_at <= $3::timestamptz`,
        [branchId, startIso, endIso],
      ),
    ]);

    const openingFloat = Number(openShiftRes.rows[0]?.opening_float ?? "0");
    const includeOpeningFloatInCash =
      effectivePeriod === "daily" || (effectivePeriod === "date" && selectedDate === todayIsoDate);

    interface MethodMovement {
      id: string;
      kind: "sale_payment" | "credit_repayment" | "extra_income" | "expense";
      amount: number;
      label: string;
      detail: string | null;
      category: string | null;
      userName: string;
      createdAt: string;
    }

    const methodMap = new Map<
      string,
      {
        paymentMethodId: string;
        name: string;
        countsAsPhysicalCash: boolean;
        salesIn: number;
        repaymentsIn: number;
        extrasIn: number;
        transfersIn: number;
        transfersOut: number;
        totalIn: number;
        expensesOut: number;
        netFlow: number;
        expectedBalance: number;
        movements: MethodMovement[];
      }
    >();

    for (const pm of pmRes.rows) {
      methodMap.set(pm.id, {
        paymentMethodId: pm.id,
        name: pm.name,
        countsAsPhysicalCash: pm.countsAsPhysicalCash,
        salesIn: 0,
        repaymentsIn: 0,
        extrasIn: 0,
        transfersIn: 0,
        transfersOut: 0,
        totalIn: 0,
        expensesOut: 0,
        netFlow: 0,
        expectedBalance: 0,
        movements: [],
      });
    }

    const ensureMethod = (id: string, name: string, countsAsPhysicalCash: boolean) => {
      let bucket = methodMap.get(id);
      if (!bucket) {
        bucket = {
          paymentMethodId: id,
          name,
          countsAsPhysicalCash,
          salesIn: 0,
          repaymentsIn: 0,
          extrasIn: 0,
          transfersIn: 0,
          transfersOut: 0,
          totalIn: 0,
          expensesOut: 0,
          netFlow: 0,
          expectedBalance: 0,
          movements: [],
        };
        methodMap.set(id, bucket);
      }
      return bucket;
    };

    let totalSalesInflows = 0;
    let totalCreditRepayments = 0;
    let totalExtraInflows = 0;
    let totalOutflows = 0;

    // Populate exact SQL-aggregated totals (immune to LIMIT truncation)
    for (const row of paymentsAggRes.rows) {
      const amt = Number(row.total);
      const bucket = ensureMethod(row.pm_id, row.pm_name, row.is_cash);
      if (row.payment_purpose === "credit_repayment") {
        bucket.repaymentsIn += amt;
        totalCreditRepayments += amt;
      } else {
        bucket.salesIn += amt;
        totalSalesInflows += amt;
      }
      bucket.totalIn += amt;
    }
    for (const row of extrasAggRes.rows) {
      const amt = Number(row.total);
      const bucket = ensureMethod(row.pm_id, row.pm_name, row.is_cash);
      bucket.extrasIn += amt;
      bucket.totalIn += amt;
      totalExtraInflows += amt;
    }
    for (const row of expensesAggRes.rows) {
      const amt = Number(row.total);
      const bucket = ensureMethod(row.pm_id, row.pm_name, row.is_cash);
      bucket.expensesOut += amt;
      totalOutflows += amt;
    }
    for (const row of transfersInRes.rows) {
      const amt = Number(row.total);
      const bucket = ensureMethod(row.pm_id, row.pm_name, row.is_cash);
      bucket.transfersIn += amt;
    }
    for (const row of transfersOutRes.rows) {
      const amt = Number(row.total);
      const bucket = ensureMethod(row.pm_id, row.pm_name, row.is_cash);
      bucket.transfersOut += amt;
    }

    // Attach detailed movement feed (capped for UI payload size)
    for (const p of paymentsRes.rows) {
      const bucket = ensureMethod(p.paymentMethodId, p.paymentMethodName, p.countsAsPhysicalCash);
      const label =
        p.paymentPurpose === "credit_repayment"
          ? `Abono cartera · ${p.customerName ?? "Cliente"}`
          : p.tableLabel
            ? `${p.tableLabel}${p.subAccountLabel ? ` · ${p.subAccountLabel}` : ""}`
            : `Barra Rápida${p.subAccountLabel ? ` · ${p.subAccountLabel}` : ""}`;
      bucket.movements.push({
        id: p.id,
        kind: p.paymentPurpose,
        amount: p.amount,
        label,
        detail: p.referenceCode,
        category: null,
        userName: p.userName,
        createdAt: p.createdAt,
      });
    }

    for (const x of extrasRes.rows) {
      const bucket = ensureMethod(x.paymentMethodId, x.paymentMethodName, x.countsAsPhysicalCash);
      bucket.movements.push({
        id: x.id,
        kind: "extra_income",
        amount: x.amount,
        label: x.description,
        detail: null,
        category: x.category,
        userName: x.userName,
        createdAt: x.createdAt,
      });
    }

    for (const e of expensesRes.rows) {
      const bucket = ensureMethod(e.paymentMethodId, e.paymentMethodName, e.countsAsPhysicalCash);
      bucket.movements.push({
        id: e.id,
        kind: "expense",
        amount: -e.amount,
        label: e.description,
        detail: null,
        category: e.category,
        userName: e.userName,
        createdAt: e.createdAt,
      });
    }

    let assignedOpeningFloat = false;
    const byPaymentMethod = Array.from(methodMap.values()).map((m) => {
      const netFlow = Math.round((m.totalIn + m.transfersIn - m.expensesOut - m.transfersOut) * 100) / 100;
      const shouldAddFloat = m.countsAsPhysicalCash && includeOpeningFloatInCash && !assignedOpeningFloat;
      if (shouldAddFloat) assignedOpeningFloat = true;
      const expectedBalance = shouldAddFloat
        ? Math.round((openingFloat + netFlow) * 100) / 100
        : netFlow;
      m.movements.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return {
        ...m,
        salesIn: Math.round(m.salesIn * 100) / 100,
        repaymentsIn: Math.round(m.repaymentsIn * 100) / 100,
        extrasIn: Math.round(m.extrasIn * 100) / 100,
        transfersIn: Math.round(m.transfersIn * 100) / 100,
        transfersOut: Math.round(m.transfersOut * 100) / 100,
        totalIn: Math.round(m.totalIn * 100) / 100,
        expensesOut: Math.round(m.expensesOut * 100) / 100,
        netFlow,
        expectedBalance,
      };
    });

    const totalInflows =
      Math.round((totalSalesInflows + totalCreditRepayments + totalExtraInflows) * 100) / 100;
    const netCashFlow = Math.round((totalInflows - totalOutflows) * 100) / 100;
    const physicalMethods = byPaymentMethod.filter((m) => m.countsAsPhysicalCash);
    const expectedPhysicalCash =
      Math.round(physicalMethods.reduce((acc, m) => acc + m.expectedBalance, 0) * 100) / 100;

    return {
      isAdminScope: isBranchAdmin,
      period: effectivePeriod,
      periodLabel,
      selectedDate,
      startAt: startIso,
      endAt: endIso,
      salesSummary: {
        grossSales: Number(salesRes.rows[0]?.gross ?? "0"),
        discounts: Number(salesRes.rows[0]?.discounts ?? "0"),
        netSales: Number(salesRes.rows[0]?.net ?? "0"),
        unitsSold: Number(salesRes.rows[0]?.units ?? "0"),
      },
      balance: {
        openingFloat: includeOpeningFloatInCash ? openingFloat : 0,
        totalSalesInflows: Math.round(totalSalesInflows * 100) / 100,
        totalCreditRepayments: Math.round(totalCreditRepayments * 100) / 100,
        totalExtraInflows: Math.round(totalExtraInflows * 100) / 100,
        totalInflows,
        totalOutflows: Math.round(totalOutflows * 100) / 100,
        netCashFlow,
        expectedPhysicalCash,
        creditIssuedInPeriod: Number(creditIssuedRes.rows[0]?.credit_issued ?? "0"),
      },
      pendingTotals: {
        customerDebtsTotal: Number(debtsRes.rows[0]?.total_debt ?? "0"),
        debtorsCount: Number(debtsRes.rows[0]?.debtors_count ?? "0"),
        alliesPendingTotal: Number(alliesPendingRes.rows[0]?.pending_allies ?? "0"),
      },
      byPaymentMethod,
      expenses: expensesRes.rows,
      extras: extrasRes.rows,
    };
  });

  // Register operating expense / payment from cash or bank account (e.g. utilities, ice, supplies, staff)
  app.post("/api/v1/branches/:branchId/cash-expenses", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "cash", requiredLevel: "edit" },
      { moduleId: "finance", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        paymentMethodId: z.string().uuid(),
        financeCategoryId: z.string().uuid().optional().nullable(),
        category: z.string().trim().min(1).max(60).default("otro"),
        description: z.string().min(2).max(200),
        amount: boundedMoneyPositiveSchema,
        entryDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .nullable(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_CASH_EXPENSE",
        message: "Ingresa una descripción, monto positivo y medio de pago válido.",
        issues: parsed.error.issues,
      });
    }

    if (!(await assertPaymentMethodInBranch(db, parsed.data.paymentMethodId, branchId))) {
      return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD", message: "Medio de pago no encontrado." });
    }

    let resolvedCat: { id: string | null; legacyCode: string };
    try {
      resolvedCat = await resolveFinanceCategory({
        branchId,
        direction: "expense",
        financeCategoryId: parsed.data.financeCategoryId,
        legacyCategory: parsed.data.category,
      });
    } catch {
      return reply.status(400).send({
        error: "INVALID_FINANCE_CATEGORY",
        message: "La categoría de egreso seleccionada no es válida para esta sucursal.",
      });
    }

    const timeZone = await getBranchTimezone(branchId);
    const todayIso = getLocalDateParts(new Date(), timeZone).isoDate;
    const isBackdated = Boolean(parsed.data.entryDate && parsed.data.entryDate !== todayIso);

    let shiftId: string | null = null;
    let createdAtIso: string | null = null;
    if (isBackdated && parsed.data.entryDate) {
      const [yy, mm, dd] = parsed.data.entryDate.split("-").map(Number);
      createdAtIso = zonedWallClockToUtc(yy!, mm!, dd!, 12, 0, 0, 0, timeZone).toISOString();
    } else {
      const openShiftRes = await db.query<{ id: string }>(
        `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
        [branchId],
      );
      shiftId = openShiftRes.rows[0]?.id ?? null;
    }

    const id = generateUuidV7();
    await db.query(
      `INSERT INTO cash_expenses (
         id, branch_id, cash_shift_id, payment_method_id, category, finance_category_id,
         description, amount, created_by, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, now()))`,
      [
        id,
        branchId,
        shiftId,
        parsed.data.paymentMethodId,
        resolvedCat.legacyCode,
        resolvedCat.id,
        parsed.data.description.trim(),
        parsed.data.amount,
        auth.userId,
        createdAtIso,
      ],
    );

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "cash",
      timestamp: new Date().toISOString(),
      payload: { action: "EXPENSE_RECORDED", expenseId: id },
    });

    return reply.status(201).send({ id, financeCategoryId: resolvedCat.id });
  });

  app.delete("/api/v1/branches/:branchId/cash-expenses/:expenseId", async (request, reply) => {
    const { branchId, expenseId } = request.params as { branchId: string; expenseId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, expenseId, "Gasto")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "cash", "edit");
    if (!auth) return;

    try {
      const deleted = await withTransaction(async (client) => {
        const expRes = await client.query<{ id: string; cash_shift_id: string | null }>(
          `SELECT id, cash_shift_id FROM cash_expenses WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
          [expenseId, branchId],
        );
        const exp = expRes.rows[0];
        if (!exp) return false;
        if (await isShiftClosed(client, exp.cash_shift_id)) {
          throw new Error("SHIFT_ALREADY_CLOSED");
        }

        // If this expense was linked to supplier_payments, atomically revert the supplier payment & recalculate payable!
        const linkedPayments = await client.query<{ id: string; supplier_payable_id: string }>(
          `DELETE FROM supplier_payments
           WHERE cash_expense_id = $1 AND branch_id = $2
           RETURNING id, supplier_payable_id`,
          [expenseId, branchId],
        );
        for (const sp of linkedPayments.rows) {
          const sumRes = await client.query<{ paid_sum: string }>(
            `SELECT COALESCE(SUM(amount), 0)::text AS paid_sum
             FROM supplier_payments WHERE supplier_payable_id = $1`,
            [sp.supplier_payable_id],
          );
          const nextPaid = Math.round(Number(sumRes.rows[0]?.paid_sum ?? "0") * 100) / 100;
          await client.query(
            `UPDATE supplier_payables
             SET paid_amount = $2::numeric,
                 status = CASE
                   WHEN $2::numeric <= 0 THEN 'pending'
                   WHEN total_amount - $2::numeric <= 0.01 THEN 'paid'
                   ELSE 'partial'
                 END,
                 updated_at = now()
             WHERE id = $1 AND branch_id = $3`,
            [sp.supplier_payable_id, nextPaid, branchId],
          );
        }

        await client.query(`DELETE FROM cash_expenses WHERE id = $1 AND branch_id = $2`, [expenseId, branchId]);
        return true;
      });
      if (!deleted) return reply.status(404).send({ error: "EXPENSE_NOT_FOUND" });
    } catch (err) {
      if (err instanceof Error && err.message === "SHIFT_ALREADY_CLOSED") {
        return reply.status(409).send({
          error: "SHIFT_ALREADY_CLOSED",
          message: "No se pueden eliminar egresos de un turno de caja ya cerrado.",
        });
      }
      throw err;
    }

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "cash",
      timestamp: new Date().toISOString(),
      payload: { action: "EXPENSE_DELETED", expenseId },
    });

    return { deleted: true, id: expenseId };
  });

  // Register misc / additional cash or bank inflow (cover, glass breakage, space rental, tips, adjustments)
  app.post("/api/v1/branches/:branchId/cash-extras", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "cash", requiredLevel: "edit" },
      { moduleId: "finance", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        paymentMethodId: z.string().uuid(),
        financeCategoryId: z.string().uuid().optional().nullable(),
        category: z.string().trim().min(1).max(60).default("otro"),
        description: z.string().min(2).max(200),
        amount: boundedMoneyPositiveSchema,
        entryDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .nullable(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_CASH_EXTRA",
        message: "Ingresa un concepto, monto positivo y medio de pago válido.",
        issues: parsed.error.issues,
      });
    }

    if (!(await assertPaymentMethodInBranch(db, parsed.data.paymentMethodId, branchId))) {
      return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD", message: "Medio de pago no encontrado." });
    }

    let resolvedCat: { id: string | null; legacyCode: string };
    try {
      resolvedCat = await resolveFinanceCategory({
        branchId,
        direction: "income",
        financeCategoryId: parsed.data.financeCategoryId,
        legacyCategory: parsed.data.category,
      });
    } catch {
      return reply.status(400).send({
        error: "INVALID_FINANCE_CATEGORY",
        message: "La categoría de ingreso seleccionada no es válida para esta sucursal.",
      });
    }

    const timeZone = await getBranchTimezone(branchId);
    const todayIso = getLocalDateParts(new Date(), timeZone).isoDate;
    const isBackdated = Boolean(parsed.data.entryDate && parsed.data.entryDate !== todayIso);

    let shiftId: string | null = null;
    let createdAtIso: string | null = null;
    if (isBackdated && parsed.data.entryDate) {
      const [yy, mm, dd] = parsed.data.entryDate.split("-").map(Number);
      createdAtIso = zonedWallClockToUtc(yy!, mm!, dd!, 12, 0, 0, 0, timeZone).toISOString();
    } else {
      const openShiftRes = await db.query<{ id: string }>(
        `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
        [branchId],
      );
      shiftId = openShiftRes.rows[0]?.id ?? null;
    }

    const id = generateUuidV7();
    await db.query(
      `INSERT INTO cash_extras (
         id, branch_id, cash_shift_id, payment_method_id, category, finance_category_id,
         description, amount, created_by, created_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, COALESCE($10::timestamptz, now()))`,
      [
        id,
        branchId,
        shiftId,
        parsed.data.paymentMethodId,
        resolvedCat.legacyCode,
        resolvedCat.id,
        parsed.data.description.trim(),
        parsed.data.amount,
        auth.userId,
        createdAtIso,
      ],
    );

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "cash",
      timestamp: new Date().toISOString(),
      payload: { action: "EXTRA_INCOME_RECORDED", extraId: id },
    });

    return reply.status(201).send({ id, financeCategoryId: resolvedCat.id });
  });

  app.delete("/api/v1/branches/:branchId/cash-extras/:extraId", async (request, reply) => {
    const { branchId, extraId } = request.params as { branchId: string; extraId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, extraId, "Ingreso extra")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "cash", "edit");
    if (!auth) return;

    const existing = await db.query<{ id: string; cash_shift_id: string | null }>(
      `SELECT id, cash_shift_id FROM cash_extras WHERE id = $1 AND branch_id = $2`,
      [extraId, branchId],
    );
    if (!existing.rows[0]) return reply.status(404).send({ error: "EXTRA_NOT_FOUND" });
    if (await isShiftClosed(db, existing.rows[0].cash_shift_id)) {
      return reply.status(409).send({
        error: "SHIFT_ALREADY_CLOSED",
        message: "No se pueden eliminar ingresos adicionales de un turno de caja ya cerrado.",
      });
    }

    await db.query(`DELETE FROM cash_extras WHERE id = $1 AND branch_id = $2`, [extraId, branchId]);

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "cash",
      timestamp: new Date().toISOString(),
      payload: { action: "EXTRA_INCOME_DELETED", extraId },
    });

    return { deleted: true, id: extraId };
  });

  // Edit existing cash expense (blocked for closed shifts + validates branch payment method ownership)
  app.patch("/api/v1/branches/:branchId/cash-expenses/:expenseId", async (request, reply) => {
    const { branchId, expenseId } = request.params as { branchId: string; expenseId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, expenseId, "Gasto")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "finance", requiredLevel: "edit" },
      { moduleId: "cash", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        paymentMethodId: z.string().uuid().optional(),
        financeCategoryId: z.string().uuid().optional().nullable(),
        category: z.string().trim().min(1).max(60).optional(),
        description: z.string().trim().min(2).max(200).optional(),
        amount: boundedMoneyPositiveSchema.optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_EXPENSE_PATCH", issues: parsed.error.issues });
    }

    const d = parsed.data;
    if (d.paymentMethodId && !(await assertPaymentMethodInBranch(db, d.paymentMethodId, branchId))) {
      return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD", message: "Medio de pago no pertenece a esta sucursal." });
    }

    const existing = await db.query<{ id: string; cash_shift_id: string | null }>(
      `SELECT id, cash_shift_id FROM cash_expenses WHERE id = $1 AND branch_id = $2`,
      [expenseId, branchId],
    );
    if (!existing.rows[0]) return reply.status(404).send({ error: "EXPENSE_NOT_FOUND" });
    if (await isShiftClosed(db, existing.rows[0].cash_shift_id)) {
      return reply.status(409).send({
        error: "SHIFT_ALREADY_CLOSED",
        message: "No se pueden modificar egresos de un turno de caja ya cerrado.",
      });
    }

    let nextFinCatId: string | null = null;
    let nextLegacyCat: string | null = d.category ?? null;
    if (d.financeCategoryId !== undefined || d.category !== undefined) {
      try {
        const resolved = await resolveFinanceCategory({
          branchId,
          direction: "expense",
          financeCategoryId: d.financeCategoryId,
          legacyCategory: d.category,
        });
        nextFinCatId = resolved.id;
        nextLegacyCat = resolved.legacyCode;
      } catch {
        return reply.status(400).send({
          error: "INVALID_FINANCE_CATEGORY",
          message: "La categoría de egreso no pertenece a esta sucursal.",
        });
      }
    }

    await db.query(
      `UPDATE cash_expenses
       SET payment_method_id = COALESCE($3::uuid, payment_method_id),
           category = COALESCE($4, category),
           finance_category_id = COALESCE($5::uuid, finance_category_id),
           description = COALESCE($6, description),
           amount = COALESCE($7, amount)
       WHERE id = $1 AND branch_id = $2`,
      [
        expenseId,
        branchId,
        d.paymentMethodId ?? null,
        nextLegacyCat,
        nextFinCatId,
        d.description ?? null,
        d.amount ?? null,
      ],
    );

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "EXPENSE_UPDATED", expenseId },
    });
    return { id: expenseId };
  });

  // Edit existing cash extra inflow
  app.patch("/api/v1/branches/:branchId/cash-extras/:extraId", async (request, reply) => {
    const { branchId, extraId } = request.params as { branchId: string; extraId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, extraId, "Ingreso extra")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "finance", requiredLevel: "edit" },
      { moduleId: "cash", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        paymentMethodId: z.string().uuid().optional(),
        financeCategoryId: z.string().uuid().optional().nullable(),
        category: z.string().trim().min(1).max(60).optional(),
        description: z.string().trim().min(2).max(200).optional(),
        amount: boundedMoneyPositiveSchema.optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_EXTRA_PATCH", issues: parsed.error.issues });
    }

    const d = parsed.data;
    if (d.paymentMethodId && !(await assertPaymentMethodInBranch(db, d.paymentMethodId, branchId))) {
      return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD", message: "Medio de pago no pertenece a esta sucursal." });
    }

    const existing = await db.query<{ id: string; cash_shift_id: string | null }>(
      `SELECT id, cash_shift_id FROM cash_extras WHERE id = $1 AND branch_id = $2`,
      [extraId, branchId],
    );
    if (!existing.rows[0]) return reply.status(404).send({ error: "EXTRA_NOT_FOUND" });
    if (await isShiftClosed(db, existing.rows[0].cash_shift_id)) {
      return reply.status(409).send({
        error: "SHIFT_ALREADY_CLOSED",
        message: "No se pueden modificar ingresos adicionales de un turno de caja ya cerrado.",
      });
    }

    let nextFinCatId: string | null = null;
    let nextLegacyCat: string | null = d.category ?? null;
    if (d.financeCategoryId !== undefined || d.category !== undefined) {
      try {
        const resolved = await resolveFinanceCategory({
          branchId,
          direction: "income",
          financeCategoryId: d.financeCategoryId,
          legacyCategory: d.category,
        });
        nextFinCatId = resolved.id;
        nextLegacyCat = resolved.legacyCode;
      } catch {
        return reply.status(400).send({
          error: "INVALID_FINANCE_CATEGORY",
          message: "La categoría de ingreso no pertenece a esta sucursal.",
        });
      }
    }

    await db.query(
      `UPDATE cash_extras
       SET payment_method_id = COALESCE($3::uuid, payment_method_id),
           category = COALESCE($4, category),
           finance_category_id = COALESCE($5::uuid, finance_category_id),
           description = COALESCE($6, description),
           amount = COALESCE($7, amount)
       WHERE id = $1 AND branch_id = $2`,
      [
        extraId,
        branchId,
        d.paymentMethodId ?? null,
        nextLegacyCat,
        nextFinCatId,
        d.description ?? null,
        d.amount ?? null,
      ],
    );

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "EXTRA_UPDATED", extraId },
    });
    return { id: extraId };
  });

  // Internal Treasury Transfers (e.g. Efectivo Caja <-> Bodega <-> Nequi)
  app.post("/api/v1/branches/:branchId/cash-transfers", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "finance", requiredLevel: "edit" },
      { moduleId: "cash", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        fromPaymentMethodId: z.string().uuid(),
        toPaymentMethodId: z.string().uuid(),
        amount: boundedMoneyPositiveSchema,
        notes: z.string().trim().max(200).optional().nullable(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_TRANSFER", issues: parsed.error.issues });
    }
    if (parsed.data.fromPaymentMethodId === parsed.data.toPaymentMethodId) {
      return reply.status(400).send({
        error: "SAME_ACCOUNT_TRANSFER",
        message: "La cuenta origen y la cuenta destino deben ser diferentes.",
      });
    }

    const [fromOk, toOk] = await Promise.all([
      assertPaymentMethodInBranch(db, parsed.data.fromPaymentMethodId, branchId),
      assertPaymentMethodInBranch(db, parsed.data.toPaymentMethodId, branchId),
    ]);
    if (!fromOk || !toOk) {
      return reply.status(400).send({
        error: "INVALID_PAYMENT_METHOD",
        message: "Las cuentas de origen y destino deben pertenecer a esta sucursal.",
      });
    }

    const openShiftRes = await db.query<{ id: string }>(
      `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
      [branchId],
    );
    const id = generateUuidV7();
    await db.query(
      `INSERT INTO cash_transfers
         (id, branch_id, cash_shift_id, from_payment_method_id, to_payment_method_id, amount, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        branchId,
        openShiftRes.rows[0]?.id ?? null,
        parsed.data.fromPaymentMethodId,
        parsed.data.toPaymentMethodId,
        parsed.data.amount,
        parsed.data.notes || "Traslado interno entre cuentas",
        auth.userId,
      ],
    );

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "TRANSFER_RECORDED", transferId: id },
    });
    return reply.status(201).send({ id });
  });

  app.patch("/api/v1/branches/:branchId/cash-transfers/:transferId", async (request, reply) => {
    const { branchId, transferId } = request.params as { branchId: string; transferId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, transferId, "Traslado")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "finance", "edit");
    if (!auth) return;

    const parsed = z
      .object({
        fromPaymentMethodId: z.string().uuid().optional(),
        toPaymentMethodId: z.string().uuid().optional(),
        amount: boundedMoneyPositiveSchema.optional(),
        notes: z.string().trim().max(200).optional().nullable(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_TRANSFER_PATCH", issues: parsed.error.issues });
    }
    const d = parsed.data;
    const existing = await db.query<{
      id: string;
      cash_shift_id: string | null;
      from_payment_method_id: string;
      to_payment_method_id: string;
    }>(
      `SELECT id, cash_shift_id, from_payment_method_id, to_payment_method_id
       FROM cash_transfers WHERE id = $1 AND branch_id = $2`,
      [transferId, branchId],
    );
    const current = existing.rows[0];
    if (!current) return reply.status(404).send({ error: "TRANSFER_NOT_FOUND" });
    if (await isShiftClosed(db, current.cash_shift_id)) {
      return reply.status(409).send({
        error: "SHIFT_ALREADY_CLOSED",
        message: "No se pueden modificar traslados de un turno de caja ya cerrado.",
      });
    }

    const nextFrom = d.fromPaymentMethodId ?? current.from_payment_method_id;
    const nextTo = d.toPaymentMethodId ?? current.to_payment_method_id;
    if (nextFrom === nextTo) {
      return reply.status(400).send({
        error: "SAME_ACCOUNT_TRANSFER",
        message: "La cuenta origen y la cuenta destino deben ser diferentes.",
      });
    }
    if (d.fromPaymentMethodId && !(await assertPaymentMethodInBranch(db, d.fromPaymentMethodId, branchId))) {
      return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD" });
    }
    if (d.toPaymentMethodId && !(await assertPaymentMethodInBranch(db, d.toPaymentMethodId, branchId))) {
      return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD" });
    }

    await db.query(
      `UPDATE cash_transfers
       SET from_payment_method_id = $3::uuid,
           to_payment_method_id = $4::uuid,
           amount = COALESCE($5, amount),
           notes = COALESCE($6, notes)
       WHERE id = $1 AND branch_id = $2`,
      [transferId, branchId, nextFrom, nextTo, d.amount ?? null, d.notes ?? null],
    );

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "TRANSFER_UPDATED", transferId },
    });
    return { id: transferId };
  });

  app.delete("/api/v1/branches/:branchId/cash-transfers/:transferId", async (request, reply) => {
    const { branchId, transferId } = request.params as { branchId: string; transferId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, transferId, "Traslado")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "finance", "edit");
    if (!auth) return;

    const existing = await db.query<{ id: string; cash_shift_id: string | null }>(
      `SELECT id, cash_shift_id FROM cash_transfers WHERE id = $1 AND branch_id = $2`,
      [transferId, branchId],
    );
    if (!existing.rows[0]) return reply.status(404).send({ error: "TRANSFER_NOT_FOUND" });
    if (await isShiftClosed(db, existing.rows[0].cash_shift_id)) {
      return reply.status(409).send({
        error: "SHIFT_ALREADY_CLOSED",
        message: "No se pueden eliminar traslados de un turno de caja ya cerrado.",
      });
    }

    await db.query(`DELETE FROM cash_transfers WHERE id = $1 AND branch_id = $2`, [transferId, branchId]);

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "TRANSFER_DELETED", transferId },
    });
    return { deleted: true, id: transferId };
  });

  // ============================================================================
  // LIBRO FINANCIERO DE INGRESOS Y EGRESOS (MÓDULO "FINANCE" — ADMIN / ENCARGADO)
  // Muestra saldos reales acumulados por cuenta (Efectivo, Bodega, Nequi...) +
  // ventas del periodo + histórico unificado y editable.
  // ============================================================================
  app.get("/api/v1/branches/:branchId/finance/ledger", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "finance", "view");
    if (!auth) return;

    await ensureBranchVaultAccount(branchId);
    await ensureDefaultFinanceCategories(branchId);

    const query = request.query as {
      period?: string;
      date?: string;
      startDate?: string;
      endDate?: string;
      compare?: string;
      compareStartDate?: string;
      compareEndDate?: string;
      accountId?: string;
      direction?: string;
      categoryId?: string;
      subcategoryId?: string;
      search?: string;
    };
    const timeZone = await getBranchTimezone(branchId);
    const windows = resolveFinanceWindows({
      period: query.period,
      date: query.date,
      startDate: query.startDate,
      endDate: query.endDate,
      compare: query.compare,
      compareStartDate: query.compareStartDate,
      compareEndDate: query.compareEndDate,
      timeZone,
    });
    const { effectivePeriod, selectedDate, current: currentWin, comparison: comparisonWin } = windows;
    const periodLabel = currentWin.label;
    const startIso = currentWin.startAt.toISOString();
    const endIso = currentWin.endAt.toISOString();

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const safeAccountId = query.accountId && uuidRe.test(query.accountId) ? query.accountId : null;
    const safeCategoryId =
      query.categoryId === "__pos_sales__" || (query.categoryId && uuidRe.test(query.categoryId))
        ? query.categoryId
        : null;
    const safeSubcategoryId =
      query.subcategoryId && uuidRe.test(query.subcategoryId) ? query.subcategoryId : null;
    const directionFilter: "all" | "in" | "out" | "transfer" =
      query.direction === "in" || query.direction === "out" || query.direction === "transfer"
        ? query.direction
        : "all";
    const safeSearch = query.search?.trim() ? query.search.trim().slice(0, 100) : null;

    const [
      accountsRes,
      salesPeriodRes,
      allTimePaymentsRes,
      allTimeExtrasRes,
      allTimeExpensesRes,
      allTimeTransfersOutRes,
      allTimeTransfersInRes,
      firstShiftFloatRes,
      periodPaymentsRes,
      periodExtrasRes,
      periodExpensesRes,
      periodTransfersRes,
      periodTotalsRes,
      payablesSummaryRes,
      debtsSummaryRes,
      alliesPendingRes,
      staffPendingRes,
      staffPeriodSettlementsRes,
      ownerDrawsByUserRes,
      analytics,
    ] = await Promise.all([
      db.query<{
        id: string;
        name: string;
        code: string;
        countsAsPhysicalCash: boolean;
        isInternalVault: boolean;
      }>(
        `SELECT id, name, code,
                counts_as_physical_cash AS "countsAsPhysicalCash",
                is_internal_vault AS "isInternalVault"
         FROM payment_methods
         WHERE branch_id = $1 AND is_active = true
         ORDER BY is_internal_vault ASC, sort_order ASC, name ASC`,
        [branchId],
      ),
      db.query<{ gross: string; discounts: string; net: string; units: string }>(
        `SELECT COALESCE(SUM(oi.unit_price_snap * oi.quantity), 0)::text AS gross,
                COALESCE(SUM(oi.discount_amount), 0)::text AS discounts,
                COALESCE(SUM(oi.line_total), 0)::text AS net,
                COALESCE(SUM(oi.quantity), 0)::text AS units
         FROM order_items oi
         JOIN sub_accounts sa ON sa.id = oi.sub_account_id
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND sa.status <> 'voided'
           AND oi.created_at >= $2::timestamptz AND oi.created_at <= $3::timestamptz`,
        [branchId, startIso, endIso],
      ),
      db.query<{ pm_id: string; total: string }>(
        `SELECT payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
         FROM payments WHERE branch_id = $1 GROUP BY payment_method_id`,
        [branchId],
      ),
      db.query<{ pm_id: string; total: string }>(
        `SELECT payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
         FROM cash_extras WHERE branch_id = $1 GROUP BY payment_method_id`,
        [branchId],
      ),
      db.query<{ pm_id: string; total: string }>(
        `SELECT payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
         FROM cash_expenses WHERE branch_id = $1 GROUP BY payment_method_id`,
        [branchId],
      ),
      db.query<{ pm_id: string; total: string }>(
        `SELECT from_payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
         FROM cash_transfers WHERE branch_id = $1 GROUP BY from_payment_method_id`,
        [branchId],
      ),
      db.query<{ pm_id: string; total: string }>(
        `SELECT to_payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
         FROM cash_transfers WHERE branch_id = $1 GROUP BY to_payment_method_id`,
        [branchId],
      ),
      db.query<{ opening_float: string }>(
        `SELECT opening_float::text FROM cash_shifts
         WHERE branch_id = $1 ORDER BY opened_at ASC LIMIT 1`,
        [branchId],
      ),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        paymentPurpose: "sale_payment" | "credit_repayment";
        amount: number;
        createdAt: string;
        userName: string;
        customerName: string | null;
        tableLabel: string | null;
      }>(
        `SELECT p.id, p.payment_method_id AS "paymentMethodId", pm.name AS "paymentMethodName",
                p.payment_purpose AS "paymentPurpose", p.amount::float8 AS amount,
                p.created_at AS "createdAt", u.full_name AS "userName",
                c.full_name AS "customerName", dt.label AS "tableLabel"
         FROM payments p
         JOIN payment_methods pm ON pm.id = p.payment_method_id
         JOIN users u ON u.id = p.received_by
         LEFT JOIN customers c ON c.id = p.customer_id
         LEFT JOIN sub_accounts sa ON sa.id = p.sub_account_id
         LEFT JOIN table_sessions ts ON ts.id = sa.table_session_id
         LEFT JOIN dining_tables dt ON dt.id = ts.dining_table_id
         WHERE p.branch_id = $1 AND p.created_at >= $2::timestamptz AND p.created_at <= $3::timestamptz
         ORDER BY p.created_at DESC LIMIT 400`,
        [branchId, startIso, endIso],
      ),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        category: string;
        financeCategoryId: string | null;
        parentCategoryId: string | null;
        parentCategoryName: string | null;
        categoryName: string | null;
        categoryColor: string | null;
        description: string;
        amount: number;
        referenceType: string | null;
        createdAt: string;
        userName: string;
      }>(
        `SELECT cx.id, cx.payment_method_id AS "paymentMethodId", pm.name AS "paymentMethodName",
                cx.category,
                cx.finance_category_id AS "financeCategoryId",
                COALESCE(fcp.id, fc.id) AS "parentCategoryId",
                COALESCE(fcp.name, fc.name) AS "parentCategoryName",
                fc.name AS "categoryName",
                COALESCE(fc.color_token, fcp.color_token) AS "categoryColor",
                cx.description, cx.amount::float8 AS amount,
                cx.reference_type AS "referenceType",
                cx.created_at AS "createdAt", u.full_name AS "userName"
         FROM cash_extras cx
         JOIN payment_methods pm ON pm.id = cx.payment_method_id
         JOIN users u ON u.id = cx.created_by
         LEFT JOIN finance_categories fc ON fc.id = cx.finance_category_id
         LEFT JOIN finance_categories fcp ON fcp.id = fc.parent_id
         WHERE cx.branch_id = $1 AND cx.created_at >= $2::timestamptz AND cx.created_at <= $3::timestamptz
         ORDER BY cx.created_at DESC LIMIT 500`,
        [branchId, startIso, endIso],
      ),
      db.query<{
        id: string;
        paymentMethodId: string;
        paymentMethodName: string;
        category: string;
        financeCategoryId: string | null;
        parentCategoryId: string | null;
        parentCategoryName: string | null;
        categoryName: string | null;
        categoryColor: string | null;
        description: string;
        amount: number;
        referenceType: string | null;
        createdAt: string;
        userName: string;
      }>(
        `SELECT ce.id, ce.payment_method_id AS "paymentMethodId", pm.name AS "paymentMethodName",
                ce.category,
                ce.finance_category_id AS "financeCategoryId",
                COALESCE(fcp.id, fc.id) AS "parentCategoryId",
                COALESCE(fcp.name, fc.name) AS "parentCategoryName",
                fc.name AS "categoryName",
                COALESCE(fc.color_token, fcp.color_token) AS "categoryColor",
                ce.description, ce.amount::float8 AS amount,
                ce.reference_type AS "referenceType",
                ce.created_at AS "createdAt", u.full_name AS "userName"
         FROM cash_expenses ce
         JOIN payment_methods pm ON pm.id = ce.payment_method_id
         JOIN users u ON u.id = ce.created_by
         LEFT JOIN finance_categories fc ON fc.id = ce.finance_category_id
         LEFT JOIN finance_categories fcp ON fcp.id = fc.parent_id
         WHERE ce.branch_id = $1 AND ce.created_at >= $2::timestamptz AND ce.created_at <= $3::timestamptz
         ORDER BY ce.created_at DESC LIMIT 500`,
        [branchId, startIso, endIso],
      ),
      db.query<{
        id: string;
        fromPaymentMethodId: string;
        fromAccountName: string;
        toPaymentMethodId: string;
        toAccountName: string;
        amount: number;
        notes: string | null;
        createdAt: string;
        userName: string;
      }>(
        `SELECT ct.id,
                ct.from_payment_method_id AS "fromPaymentMethodId",
                pmf.name AS "fromAccountName",
                ct.to_payment_method_id AS "toPaymentMethodId",
                pmt.name AS "toAccountName",
                ct.amount::float8 AS amount,
                ct.notes,
                ct.created_at AS "createdAt",
                u.full_name AS "userName"
         FROM cash_transfers ct
         JOIN payment_methods pmf ON pmf.id = ct.from_payment_method_id
         JOIN payment_methods pmt ON pmt.id = ct.to_payment_method_id
         JOIN users u ON u.id = ct.created_by
         WHERE ct.branch_id = $1 AND ct.created_at >= $2::timestamptz AND ct.created_at <= $3::timestamptz
         ORDER BY ct.created_at DESC LIMIT 200`,
        [branchId, startIso, endIso],
      ),
      db.query<{ total_in: string; total_out: string }>(
        `SELECT
           (
             COALESCE((SELECT SUM(amount) FROM payments WHERE branch_id = $1 AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz), 0) +
             COALESCE((SELECT SUM(amount) FROM cash_extras WHERE branch_id = $1 AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz), 0)
           )::text AS total_in,
           COALESCE((SELECT SUM(amount) FROM cash_expenses WHERE branch_id = $1 AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz), 0)::text AS total_out`,
        [branchId, startIso, endIso],
      ),
      db.query<{ pending_suppliers: string; open_count: string }>(
        `SELECT COALESCE(SUM(GREATEST(0, total_amount - paid_amount)), 0)::text AS pending_suppliers,
                COUNT(*) FILTER (WHERE status <> 'paid')::text AS open_count
         FROM supplier_payables WHERE branch_id = $1`,
        [branchId],
      ),
      db.query<{ total_debt: string; debtors_count: string }>(
        `SELECT COALESCE(SUM(current_debt), 0)::text AS total_debt,
                COUNT(*) FILTER (WHERE current_debt > 0)::text AS debtors_count
         FROM customers WHERE branch_id = $1`,
        [branchId],
      ),
      db.query<{ pending_allies: string }>(
        `SELECT COALESCE(SUM(amount_payable), 0)::text AS pending_allies
         FROM ally_settlement_entries WHERE branch_id = $1 AND status = 'pending'`,
        [branchId],
      ),
      db.query<{ pending_balance: string; pending_users: string }>(
        `SELECT COALESCE(SUM(amount), 0)::text AS pending_balance,
                COUNT(DISTINCT user_id)::text AS pending_users
         FROM staff_account_entries
         WHERE branch_id = $1 AND status = 'pending'`,
        [branchId],
      ),
      db.query<{
        absorbed_value: string;
        absorbed_cost: string;
        owner_draw_value: string;
        owner_draw_cost: string;
      }>(
        `SELECT
           COALESCE(SUM(settled_entries_total) FILTER (WHERE settlement_mode = 'business_absorbed'), 0)::text AS absorbed_value,
           COALESCE(SUM(cost_total_snap) FILTER (WHERE settlement_mode = 'business_absorbed'), 0)::text AS absorbed_cost,
           COALESCE(SUM(settled_entries_total) FILTER (WHERE settlement_mode = 'owner_draw'), 0)::text AS owner_draw_value,
           COALESCE(SUM(cost_total_snap) FILTER (WHERE settlement_mode = 'owner_draw'), 0)::text AS owner_draw_cost
         FROM staff_settlements
         WHERE branch_id = $1 AND created_at >= $2::timestamptz AND created_at <= $3::timestamptz`,
        [branchId, startIso, endIso],
      ),
      db.query<{ userId: string; fullName: string; totalValue: number; totalCost: number }>(
        `SELECT s.user_id AS "userId", u.full_name AS "fullName",
                COALESCE(SUM(s.settled_entries_total), 0)::float8 AS "totalValue",
                COALESCE(SUM(s.cost_total_snap), 0)::float8 AS "totalCost"
         FROM staff_settlements s
         JOIN users u ON u.id = s.user_id
         WHERE s.branch_id = $1 AND s.settlement_mode = 'owner_draw'
           AND s.created_at >= $2::timestamptz AND s.created_at <= $3::timestamptz
         GROUP BY s.user_id, u.full_name
         ORDER BY "totalValue" DESC`,
        [branchId, startIso, endIso],
      ),
      computeFinanceAnalytics({
        branchId,
        timeZone,
        effectivePeriod,
        current: currentWin,
        comparison: comparisonWin,
        accountId: safeAccountId,
        directionFilter,
        categoryId: safeCategoryId,
        subcategoryId: safeSubcategoryId,
        search: safeSearch,
      }),
    ]);

    const toMap = (rows: Array<{ pm_id: string; total: string }>) =>
      new Map(rows.map((r) => [r.pm_id, Number(r.total)]));
    const payAllMap = toMap(allTimePaymentsRes.rows);
    const extAllMap = toMap(allTimeExtrasRes.rows);
    const expAllMap = toMap(allTimeExpensesRes.rows);
    const trOutAllMap = toMap(allTimeTransfersOutRes.rows);
    const trInAllMap = toMap(allTimeTransfersInRes.rows);
    const initialCashFloat = Number(firstShiftFloatRes.rows[0]?.opening_float ?? "0");
    let assignedInitialFloat = false;

    const accountBalances = accountsRes.rows.map((acc) => {
      const seedFloat = acc.countsAsPhysicalCash && !assignedInitialFloat ? initialCashFloat : 0;
      if (acc.countsAsPhysicalCash && !assignedInitialFloat) assignedInitialFloat = true;
      const totalIn =
        seedFloat + (payAllMap.get(acc.id) ?? 0) + (extAllMap.get(acc.id) ?? 0) + (trInAllMap.get(acc.id) ?? 0);
      const totalOut = (expAllMap.get(acc.id) ?? 0) + (trOutAllMap.get(acc.id) ?? 0);
      const currentBalance = Math.round((totalIn - totalOut) * 100) / 100;
      return {
        ...acc,
        currentBalance,
      };
    });

    interface FinanceEntry {
      id: string;
      entryType: "sale_payment" | "credit_repayment" | "extra_income" | "expense" | "transfer";
      editable: boolean;
      amount: number;
      direction: "in" | "out" | "transfer";
      paymentMethodId: string;
      paymentMethodName: string;
      toPaymentMethodId?: string | null;
      toPaymentMethodName?: string | null;
      category: string | null;
      financeCategoryId?: string | null;
      parentCategoryId?: string | null;
      parentCategoryName?: string | null;
      categoryName?: string | null;
      categoryColor?: string | null;
      categoryPath?: string | null;
      referenceType?: string | null;
      description: string;
      userName: string;
      createdAt: string;
    }

    const entries: FinanceEntry[] = [];
    const periodInflows = Number(periodTotalsRes.rows[0]?.total_in ?? "0");
    const periodOutflows = Number(periodTotalsRes.rows[0]?.total_out ?? "0");

    for (const p of periodPaymentsRes.rows) {
      entries.push({
        id: p.id,
        entryType: p.paymentPurpose,
        editable: false,
        amount: p.amount,
        direction: "in",
        paymentMethodId: p.paymentMethodId,
        paymentMethodName: p.paymentMethodName,
        category: p.paymentPurpose === "credit_repayment" ? "abono" : "venta",
        parentCategoryId: "__pos_sales__",
        parentCategoryName: "Ventas POS y Cartera",
        categoryName: p.paymentPurpose === "credit_repayment" ? "Abonos de Cartera" : "Ventas POS",
        categoryColor: "emerald",
        categoryPath:
          p.paymentPurpose === "credit_repayment"
            ? "Ventas POS y Cartera / Abonos"
            : "Ventas POS y Cartera / Ventas",
        description:
          p.paymentPurpose === "credit_repayment"
            ? `Abono cartera · ${p.customerName ?? "Cliente"}`
            : `Venta POS · ${p.tableLabel ?? "Barra Rápida"}`,
        userName: p.userName,
        createdAt: p.createdAt,
      });
    }
    for (const x of periodExtrasRes.rows) {
      const catPath =
        x.parentCategoryName && x.categoryName && x.parentCategoryName !== x.categoryName
          ? `${x.parentCategoryName} / ${x.categoryName}`
          : (x.categoryName ?? x.parentCategoryName ?? null);
      entries.push({
        id: x.id,
        entryType: "extra_income",
        editable: true,
        amount: x.amount,
        direction: "in",
        paymentMethodId: x.paymentMethodId,
        paymentMethodName: x.paymentMethodName,
        category: x.category,
        financeCategoryId: x.financeCategoryId,
        parentCategoryId: x.parentCategoryId,
        parentCategoryName: x.parentCategoryName,
        categoryName: x.categoryName,
        categoryColor: x.categoryColor,
        categoryPath: catPath,
        referenceType: x.referenceType,
        description: x.description,
        userName: x.userName,
        createdAt: x.createdAt,
      });
    }
    for (const e of periodExpensesRes.rows) {
      const catPath =
        e.parentCategoryName && e.categoryName && e.parentCategoryName !== e.categoryName
          ? `${e.parentCategoryName} / ${e.categoryName}`
          : (e.categoryName ?? e.parentCategoryName ?? null);
      entries.push({
        id: e.id,
        entryType: "expense",
        editable: true,
        amount: e.amount,
        direction: "out",
        paymentMethodId: e.paymentMethodId,
        paymentMethodName: e.paymentMethodName,
        category: e.category,
        financeCategoryId: e.financeCategoryId,
        parentCategoryId: e.parentCategoryId,
        parentCategoryName: e.parentCategoryName,
        categoryName: e.categoryName,
        categoryColor: e.categoryColor,
        categoryPath: catPath,
        referenceType: e.referenceType,
        description: e.description,
        userName: e.userName,
        createdAt: e.createdAt,
      });
    }
    for (const t of periodTransfersRes.rows) {
      entries.push({
        id: t.id,
        entryType: "transfer",
        editable: true,
        amount: t.amount,
        direction: "transfer",
        paymentMethodId: t.fromPaymentMethodId,
        paymentMethodName: t.fromAccountName,
        toPaymentMethodId: t.toPaymentMethodId,
        toPaymentMethodName: t.toAccountName,
        category: "traslado",
        categoryPath: "Traslado Interno",
        description: t.notes || `${t.fromAccountName} → ${t.toAccountName}`,
        userName: t.userName,
        createdAt: t.createdAt,
      });
    }

    entries.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
    const searchLower = safeSearch?.toLowerCase() ?? null;
    const filteredEntries = entries.filter((e) => {
      if (
        safeAccountId &&
        e.paymentMethodId !== safeAccountId &&
        e.toPaymentMethodId !== safeAccountId
      ) {
        return false;
      }
      if (directionFilter !== "all" && e.direction !== directionFilter) {
        return false;
      }
      if (safeSubcategoryId) {
        if (e.financeCategoryId !== safeSubcategoryId) return false;
      } else if (safeCategoryId) {
        if (safeCategoryId === "__pos_sales__") {
          if (e.parentCategoryId !== "__pos_sales__") return false;
        } else if (e.parentCategoryId !== safeCategoryId && e.financeCategoryId !== safeCategoryId) {
          return false;
        }
      }
      if (searchLower) {
        const hay = `${e.description} ${e.categoryPath ?? ""} ${e.paymentMethodName} ${e.userName}`.toLowerCase();
        if (!hay.includes(searchLower)) return false;
      }
      return true;
    });

    return {
      period: effectivePeriod,
      periodLabel,
      selectedDate,
      salesSummary: {
        grossSales: Number(salesPeriodRes.rows[0]?.gross ?? "0"),
        discounts: Number(salesPeriodRes.rows[0]?.discounts ?? "0"),
        netSales: Number(salesPeriodRes.rows[0]?.net ?? "0"),
        unitsSold: Number(salesPeriodRes.rows[0]?.units ?? "0"),
      },
      periodBalance: {
        totalInflows: Math.round(periodInflows * 100) / 100,
        totalOutflows: Math.round(periodOutflows * 100) / 100,
        netFlow: Math.round((periodInflows - periodOutflows) * 100) / 100,
      },
      accountBalances,
      totalTreasuryBalance:
        Math.round(accountBalances.reduce((acc, a) => acc + a.currentBalance, 0) * 100) / 100,
      dualCreditSummary: {
        receivablesFromCustomers: Number(debtsSummaryRes.rows[0]?.total_debt ?? "0"),
        debtorsCount: Number(debtsSummaryRes.rows[0]?.debtors_count ?? "0"),
        payablesToSuppliers: Number(payablesSummaryRes.rows[0]?.pending_suppliers ?? "0"),
        openSuppliersCount: Number(payablesSummaryRes.rows[0]?.open_count ?? "0"),
        payablesToAllies: Number(alliesPendingRes.rows[0]?.pending_allies ?? "0"),
      },
      staffSummary: {
        pendingBalance: Number(staffPendingRes.rows[0]?.pending_balance ?? "0"),
        pendingUsersCount: Number(staffPendingRes.rows[0]?.pending_users ?? "0"),
        periodBusinessAbsorbedValue: Number(staffPeriodSettlementsRes.rows[0]?.absorbed_value ?? "0"),
        periodBusinessAbsorbedCost: Number(staffPeriodSettlementsRes.rows[0]?.absorbed_cost ?? "0"),
        periodOwnerDrawValue: Number(staffPeriodSettlementsRes.rows[0]?.owner_draw_value ?? "0"),
        periodOwnerDrawCost: Number(staffPeriodSettlementsRes.rows[0]?.owner_draw_cost ?? "0"),
        ownerDrawsByAdmin: ownerDrawsByUserRes.rows,
      },
      analytics,
      entries: filteredEntries,
    };
  });

  // ============================================================================
  // CUENTAS POR PAGAR A PROVEEDORES ("DEBEMOS" EN CARTERA DUAL)
  // ============================================================================
  app.get("/api/v1/branches/:branchId/supplier-payables", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "cash", requiredLevel: "view" },
      { moduleId: "finance", requiredLevel: "view" },
    ]);
    if (!auth) return;

    const [payablesRes, paymentsRes] = await Promise.all([
      db.query<{
        id: string;
        supplierName: string;
        description: string;
        inventoryItemId: string | null;
        totalAmount: number;
        paidAmount: number;
        remainingAmount: number;
        status: "pending" | "partial" | "paid";
        createdByName: string;
        createdAt: string;
      }>(
        `SELECT sp.id, sp.supplier_name AS "supplierName", sp.description,
                sp.inventory_item_id AS "inventoryItemId",
                sp.total_amount::float8 AS "totalAmount",
                sp.paid_amount::float8 AS "paidAmount",
                GREATEST(0, sp.total_amount - sp.paid_amount)::float8 AS "remainingAmount",
                sp.status,
                u.full_name AS "createdByName",
                sp.created_at AS "createdAt"
         FROM supplier_payables sp
         JOIN users u ON u.id = sp.created_by
         WHERE sp.branch_id = $1
         ORDER BY CASE sp.status WHEN 'paid' THEN 1 ELSE 0 END ASC, sp.created_at DESC
         LIMIT 200`,
        [branchId],
      ),
      db.query<{
        id: string;
        supplierPayableId: string;
        paymentMethodName: string;
        amount: number;
        notes: string | null;
        createdByName: string;
        createdAt: string;
      }>(
        `SELECT spm.id, spm.supplier_payable_id AS "supplierPayableId",
                pm.name AS "paymentMethodName",
                spm.amount::float8 AS amount,
                spm.notes,
                u.full_name AS "createdByName",
                spm.created_at AS "createdAt"
         FROM supplier_payments spm
         JOIN payment_methods pm ON pm.id = spm.payment_method_id
         JOIN users u ON u.id = spm.created_by
         WHERE spm.branch_id = $1
         ORDER BY spm.created_at DESC
         LIMIT 300`,
        [branchId],
      ),
    ]);

    const byPayable = new Map<string, typeof paymentsRes.rows>();
    for (const p of paymentsRes.rows) {
      const list = byPayable.get(p.supplierPayableId) ?? [];
      list.push(p);
      byPayable.set(p.supplierPayableId, list);
    }

    return {
      payables: payablesRes.rows.map((row) => ({
        ...row,
        payments: byPayable.get(row.id) ?? [],
      })),
    };
  });

  app.post("/api/v1/branches/:branchId/supplier-payables", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "finance", requiredLevel: "edit" },
      { moduleId: "cash", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        supplierName: z.string().trim().min(2).max(120),
        description: z.string().trim().min(2).max(200),
        totalAmount: boundedMoneyPositiveSchema,
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_PAYABLE", issues: parsed.error.issues });
    }

    const id = generateUuidV7();
    await db.query(
      `INSERT INTO supplier_payables
         (id, branch_id, supplier_name, description, total_amount, paid_amount, status, created_by)
       VALUES ($1, $2, $3, $4, $5, 0, 'pending', $6)`,
      [id, branchId, parsed.data.supplierName, parsed.data.description, parsed.data.totalAmount, auth.userId],
    );
    return reply.status(201).send({ id });
  });

  app.post("/api/v1/branches/:branchId/supplier-payables/:payableId/payments", async (request, reply) => {
    const { branchId, payableId } = request.params as { branchId: string; payableId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, payableId, "Cuenta por pagar")) {
      return;
    }
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "finance", requiredLevel: "edit" },
      { moduleId: "cash", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        paymentMethodId: z.string().uuid(),
        amount: boundedMoneyPositiveSchema,
        notes: z.string().trim().max(200).optional().nullable(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_SUPPLIER_PAYMENT", issues: parsed.error.issues });
    }

    if (!(await assertPaymentMethodInBranch(db, parsed.data.paymentMethodId, branchId))) {
      return reply.status(400).send({
        error: "INVALID_PAYMENT_METHOD",
        message: "El medio de pago no pertenece a esta sucursal.",
      });
    }

    let result;
    try {
      result = await withTransaction(async (client) => {
        const pRes = await client.query<{
          id: string;
          supplier_name: string;
          description: string;
          total_amount: string;
          paid_amount: string;
        }>(
          `SELECT id, supplier_name, description, total_amount::text, paid_amount::text
           FROM supplier_payables WHERE id = $1 AND branch_id = $2 FOR UPDATE`,
          [payableId, branchId],
        );
        const payable = pRes.rows[0];
        if (!payable) throw new Error("PAYABLE_NOT_FOUND");

        const total = Number(payable.total_amount);
        const alreadyPaid = Number(payable.paid_amount);
        const remainingBefore = Math.max(0, total - alreadyPaid);
        if (remainingBefore <= 0.01) throw new Error("PAYABLE_ALREADY_SETTLED");

        const actualPay = Math.min(remainingBefore, Math.round(parsed.data.amount * 100) / 100);
        const nextPaid = Math.round((alreadyPaid + actualPay) * 100) / 100;
        const nextRemaining = Math.max(0, Math.round((total - nextPaid) * 100) / 100);
        const nextStatus = nextRemaining <= 0.01 ? "paid" : "partial";

        const openShiftRes = await client.query<{ id: string }>(
          `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
          [branchId],
        );

        const expenseId = generateUuidV7();
        await client.query(
          `INSERT INTO cash_expenses
             (id, branch_id, cash_shift_id, payment_method_id, category, description, amount, reference_type, reference_id, created_by)
           VALUES ($1, $2, $3, $4, 'insumos', $5, $6, 'supplier_payment', $7, $8)`,
          [
            expenseId,
            branchId,
            openShiftRes.rows[0]?.id ?? null,
            parsed.data.paymentMethodId,
            `Pago proveedor (${payable.supplier_name}): ${payable.description}`.slice(0, 200),
            actualPay,
            payableId,
            auth.userId,
          ],
        );

        const spId = generateUuidV7();
        await client.query(
          `INSERT INTO supplier_payments
             (id, branch_id, supplier_payable_id, payment_method_id, cash_expense_id, amount, notes, created_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            spId,
            branchId,
            payableId,
            parsed.data.paymentMethodId,
            expenseId,
            actualPay,
            parsed.data.notes || null,
            auth.userId,
          ],
        );

        await client.query(
          `UPDATE supplier_payables
           SET paid_amount = $2, status = $3, updated_at = now()
           WHERE id = $1`,
          [payableId, nextPaid, nextStatus],
        );

        return { id: spId, cashExpenseId: expenseId, amountPaid: actualPay, remainingAmount: nextRemaining, status: nextStatus };
      });
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "PAYABLE_NOT_FOUND") {
        return reply.status(404).send({ error: "PAYABLE_NOT_FOUND", message: "Cuenta por pagar no encontrada." });
      }
      if (code === "PAYABLE_ALREADY_SETTLED") {
        return reply.status(409).send({
          error: "PAYABLE_ALREADY_SETTLED",
          message: "Esta cuenta por pagar ya fue cancelada por completo.",
        });
      }
      throw err;
    }

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "SUPPLIER_PAYMENT_RECORDED", ...result },
    });
    return reply.status(201).send(result);
  });

  app.delete("/api/v1/branches/:branchId/supplier-payables/:payableId", async (request, reply) => {
    const { branchId, payableId } = request.params as { branchId: string; payableId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, payableId, "Cuenta por pagar")) {
      return;
    }
    const auth = await requireBranchModulePermission(request, reply, branchId, "finance", "edit");
    if (!auth) return;

    const existing = await db.query<{ id: string; paid_amount: string }>(
      `SELECT id, paid_amount::text FROM supplier_payables WHERE id = $1 AND branch_id = $2`,
      [payableId, branchId],
    );
    if (!existing.rows[0]) return reply.status(404).send({ error: "PAYABLE_NOT_FOUND" });
    if (Number(existing.rows[0].paid_amount) > 0) {
      return reply.status(409).send({
        error: "PAYABLE_HAS_PAYMENTS",
        message: "Esta cuenta ya tiene abonos registrados en tesorería y no puede eliminarse directamente.",
      });
    }

    await db.query(`DELETE FROM supplier_payables WHERE id = $1 AND branch_id = $2`, [payableId, branchId]);
    return { deleted: true, id: payableId };
  });

  // MVP+ Dashboard KPIs with Daily / Weekly / Monthly / All filters, Previous-Period Comparison & Evolution Time-Series
  app.get("/api/v1/branches/:branchId/kpis", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "kpis", "view");
    if (!auth) return;
    const query = request.query as { period?: string };
    const period = (
      query.period === "daily" ||
      query.period === "weekly" ||
      query.period === "monthly" ||
      query.period === "all"
        ? query.period
        : "monthly"
    ) as "daily" | "weekly" | "monthly" | "all";

    const timeZone = await getBranchTimezone(branchId);
    const now = new Date();
    const nowParts = getLocalDateParts(now, timeZone);
    let currentStart: Date;
    let prevStart: Date;
    let prevEnd: Date;
    let periodLabel: string;
    let comparisonLabel: string;

    if (period === "daily") {
      currentStart = zonedWallClockToUtc(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0, timeZone);
      prevEnd = new Date(currentStart.getTime());
      prevStart = new Date(currentStart.getTime() - 24 * 60 * 60 * 1000);
      periodLabel = "Hoy";
      comparisonLabel = "vs ayer";
    } else if (period === "weekly") {
      const startDay = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day - 6));
      currentStart = zonedWallClockToUtc(
        startDay.getUTCFullYear(),
        startDay.getUTCMonth() + 1,
        startDay.getUTCDate(),
        0,
        0,
        0,
        0,
        timeZone,
      );
      prevEnd = new Date(currentStart.getTime());
      prevStart = new Date(currentStart.getTime() - 7 * 24 * 60 * 60 * 1000);
      periodLabel = "Últimos 7 días";
      comparisonLabel = "vs 7 días previos";
    } else if (period === "monthly") {
      currentStart = zonedWallClockToUtc(nowParts.year, nowParts.month, 1, 0, 0, 0, 0, timeZone);
      prevEnd = new Date(currentStart.getTime());
      const prevMonthDate = new Date(Date.UTC(nowParts.year, nowParts.month - 2, 1));
      prevStart = zonedWallClockToUtc(
        prevMonthDate.getUTCFullYear(),
        prevMonthDate.getUTCMonth() + 1,
        1,
        0,
        0,
        0,
        0,
        timeZone,
      );
      periodLabel = "Este mes";
      comparisonLabel = "vs mes anterior";
    } else {
      currentStart = new Date(Date.UTC(2000, 0, 1));
      prevStart = new Date(Date.UTC(1999, 0, 1));
      prevEnd = new Date(Date.UTC(2000, 0, 1));
      periodLabel = "Histórico total";
      comparisonLabel = "acumulado";
    }

    const currentStartIso = currentStart.toISOString();
    const prevStartIso = prevStart.toISOString();
    const prevEndIso = prevEnd.toISOString();

    // Evolution window: daily -> 24h today; weekly -> last 7 days; monthly/all -> last 6 months
    const evoSixMonthDate = new Date(Date.UTC(nowParts.year, nowParts.month - 6, 1));
    const evolutionStart =
      period === "daily"
        ? currentStart
        : period === "weekly"
          ? currentStart
          : zonedWallClockToUtc(
              evoSixMonthDate.getUTCFullYear(),
              evoSixMonthDate.getUTCMonth() + 1,
              1,
              0,
              0,
              0,
              0,
              timeZone,
            );
    const evolutionBucketFormat =
      period === "daily" ? "HH24:00" : period === "weekly" ? "YYYY-MM-DD" : "YYYY-MM";

    const [
      summaryRes,
      prevSummaryRes,
      topProductsRes,
      topPresentationsRes,
      byCategoryRes,
      kegHealthRes,
      foamRes,
      prevFoamRes,
      portfolioRes,
      debtorsRes,
      salesEvolutionRes,
      foamEvolutionRes,
      cogsAndLossesRes,
      allyAndVoidsRes,
      opExRes,
      staffAbsorbedRes,
      cashDiffRes,
      productProfitRes,
      peakDaysRes,
      inventoryValuationRes,
    ] = await Promise.all([
      db.query<{
        totalNetSales: number;
        totalDiscounts: number;
        totalUnitsSold: number;
        totalTickets: number;
      }>(
        `SELECT
           COALESCE(SUM(oi.line_total), 0)::float8 AS "totalNetSales",
           COALESCE(SUM(oi.discount_amount), 0)::float8 AS "totalDiscounts",
           COALESCE(SUM(oi.quantity), 0)::int AS "totalUnitsSold",
           COUNT(DISTINCT oi.sub_account_id)::int AS "totalTickets"
         FROM order_items oi
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND oi.created_at >= $2::timestamptz`,
        [branchId, currentStartIso],
      ),
      db.query<{
        totalNetSales: number;
        totalDiscounts: number;
        totalUnitsSold: number;
        totalTickets: number;
      }>(
        `SELECT
           COALESCE(SUM(oi.line_total), 0)::float8 AS "totalNetSales",
           COALESCE(SUM(oi.discount_amount), 0)::float8 AS "totalDiscounts",
           COALESCE(SUM(oi.quantity), 0)::int AS "totalUnitsSold",
           COUNT(DISTINCT oi.sub_account_id)::int AS "totalTickets"
         FROM order_items oi
         WHERE oi.branch_id = $1 AND oi.status = 'active'
           AND oi.created_at >= $2::timestamptz AND oi.created_at < $3::timestamptz`,
        [branchId, prevStartIso, prevEndIso],
      ),
      db.query(
        `SELECT
           oi.menu_product_id AS "productId",
           oi.product_name_snap AS "productName",
           SUM(oi.quantity)::int AS "unitsSold",
           SUM(oi.line_total)::float8 AS "revenue"
         FROM order_items oi
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND oi.created_at >= $2::timestamptz
         GROUP BY oi.menu_product_id, oi.product_name_snap
         ORDER BY "revenue" DESC
         LIMIT 15`,
        [branchId, currentStartIso],
      ),
      db.query(
        `SELECT
           oi.presentation_id AS "presentationId",
           oi.product_name_snap AS "productName",
           oi.presentation_name_snap AS "presentationName",
           oi.presentation_group_snap AS "presentationGroup",
           SUM(oi.quantity)::int AS "unitsSold",
           SUM(oi.line_total)::float8 AS "revenue"
         FROM order_items oi
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND oi.created_at >= $2::timestamptz
         GROUP BY oi.presentation_id, oi.product_name_snap, oi.presentation_name_snap, oi.presentation_group_snap
         ORDER BY "unitsSold" DESC, "revenue" DESC
         LIMIT 15`,
        [branchId, currentStartIso],
      ),
      db.query(
        `SELECT
           COALESCE(c.id::text, 'custom-extras') AS "categoryId",
           COALESCE(c.name, 'Cargos adicionales') AS "categoryName",
           SUM(oi.quantity)::int AS "unitsSold",
           SUM(oi.line_total)::float8 AS "revenue"
         FROM order_items oi
         LEFT JOIN menu_products mp ON mp.id = oi.menu_product_id
         LEFT JOIN categories c ON c.id = mp.category_id
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND oi.created_at >= $2::timestamptz
         GROUP BY COALESCE(c.id::text, 'custom-extras'), COALESCE(c.name, 'Cargos adicionales')
         ORDER BY "revenue" DESC`,
        [branchId, currentStartIso],
      ),
      db.query(
        `SELECT
           id, name, base_unit AS "baseUnit", is_keg AS "isKeg",
           current_stock_base::float8 AS "currentStockBase",
           min_stock_base::float8 AS "minStockBase",
           default_pour_loss_pct::float8 AS "defaultPourLossPercent"
         FROM inventory_items
         WHERE branch_id = $1 AND is_active = true
         ORDER BY is_keg DESC, (current_stock_base - min_stock_base) ASC`,
        [branchId],
      ),
      db.query<{ totalNominalSoldBase: number; totalFoamLossBase: number }>(
        `SELECT
           COALESCE(SUM(nominal_qty_base), 0)::float8 AS "totalNominalSoldBase",
           COALESCE(SUM(pour_loss_qty_base), 0)::float8 AS "totalFoamLossBase"
         FROM inventory_ledger
         WHERE branch_id = $1 AND movement_type = 'sale' AND created_at >= $2::timestamptz`,
        [branchId, currentStartIso],
      ),
      db.query<{ totalNominalSoldBase: number; totalFoamLossBase: number }>(
        `SELECT
           COALESCE(SUM(nominal_qty_base), 0)::float8 AS "totalNominalSoldBase",
           COALESCE(SUM(pour_loss_qty_base), 0)::float8 AS "totalFoamLossBase"
         FROM inventory_ledger
         WHERE branch_id = $1 AND movement_type = 'sale'
           AND created_at >= $2::timestamptz AND created_at < $3::timestamptz`,
        [branchId, prevStartIso, prevEndIso],
      ),
      db.query(
        `SELECT
           COALESCE(SUM(current_debt), 0)::float8 AS "totalPendingCredit",
           COUNT(*) FILTER (WHERE current_debt > 0)::int AS "debtorCount",
           COUNT(*) FILTER (WHERE credit_status = 'blacklist_blocked')::int AS "blacklistedCount"
         FROM customers
         WHERE branch_id = $1`,
        [branchId],
      ),
      db.query(
        `SELECT
           id, full_name AS "fullName", nickname,
           credit_status AS "creditStatus",
           credit_limit::float8 AS "creditLimit",
           current_debt::float8 AS "currentDebt"
         FROM customers
         WHERE branch_id = $1 AND current_debt > 0
         ORDER BY current_debt DESC
         LIMIT 20`,
        [branchId],
      ),
      db.query<{
        bucket: string;
        netSales: number;
        discounts: number;
        unitsSold: number;
        tickets: number;
      }>(
        `SELECT
           to_char(oi.created_at AT TIME ZONE $4, $3) AS bucket,
           COALESCE(SUM(oi.line_total), 0)::float8 AS "netSales",
           COALESCE(SUM(oi.discount_amount), 0)::float8 AS "discounts",
           COALESCE(SUM(oi.quantity), 0)::int AS "unitsSold",
           COUNT(DISTINCT oi.sub_account_id)::int AS "tickets"
         FROM order_items oi
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND oi.created_at >= $2::timestamptz
         GROUP BY bucket
         ORDER BY bucket ASC`,
        [branchId, evolutionStart.toISOString(), evolutionBucketFormat, timeZone],
      ),
      db.query<{ bucket: string; foamLossBase: number }>(
        `SELECT
           to_char(il.created_at AT TIME ZONE $4, $3) AS bucket,
           COALESCE(SUM(il.pour_loss_qty_base), 0)::float8 AS "foamLossBase"
         FROM inventory_ledger il
         WHERE il.branch_id = $1 AND il.movement_type = 'sale' AND il.created_at >= $2::timestamptz
         GROUP BY bucket
         ORDER BY bucket ASC`,
        [branchId, evolutionStart.toISOString(), evolutionBucketFormat, timeZone],
      ),
      db.query<{
        inventoryCogs: number;
        foamLossCost: number;
        wasteCost: number;
        shrinkageCost: number;
      }>(
        `SELECT
           COALESCE(SUM(CASE
             WHEN movement_type = 'sale' THEN ABS(quantity_delta_base) * unit_cost_base
             WHEN movement_type = 'sale_void_reversal' THEN -ABS(quantity_delta_base) * unit_cost_base
             ELSE 0
           END), 0)::float8 AS "inventoryCogs",
           COALESCE(SUM(CASE
             WHEN movement_type = 'sale' THEN pour_loss_qty_base * unit_cost_base
             ELSE 0
           END), 0)::float8 AS "foamLossCost",
           COALESCE(SUM(CASE
             WHEN movement_type = 'waste' THEN ABS(quantity_delta_base) * unit_cost_base
             ELSE 0
           END), 0)::float8 AS "wasteCost",
           COALESCE(SUM(CASE
             WHEN movement_type = 'manual_adjustment' AND quantity_delta_base < 0 THEN ABS(quantity_delta_base) * unit_cost_base
             ELSE 0
           END), 0)::float8 AS "shrinkageCost"
         FROM inventory_ledger
         WHERE branch_id = $1 AND created_at >= $2::timestamptz`,
        [branchId, currentStartIso],
      ),
      db.query<{
        allyCogs: number;
        grossSales: number;
        voidCount: number;
        voidAmount: number;
      }>(
        `SELECT
           COALESCE(SUM(CASE WHEN status = 'active' THEN ally_payout_snap * quantity ELSE 0 END), 0)::float8 AS "allyCogs",
           COALESCE(SUM(CASE WHEN status = 'active' THEN unit_price_snap * quantity ELSE 0 END), 0)::float8 AS "grossSales",
           COUNT(*) FILTER (WHERE status = 'voided')::int AS "voidCount",
           COALESCE(SUM(CASE WHEN status = 'voided' THEN unit_price_snap * quantity ELSE 0 END), 0)::float8 AS "voidAmount"
         FROM order_items
         WHERE branch_id = $1 AND created_at >= $2::timestamptz`,
        [branchId, currentStartIso],
      ),
      db.query<{ operatingExpenses: number }>(
        `SELECT COALESCE(SUM(amount), 0)::float8 AS "operatingExpenses"
         FROM cash_expenses
         WHERE branch_id = $1
           AND created_at >= $2::timestamptz
           AND (reference_type IS NULL OR reference_type NOT IN ('inventory_purchase', 'supplier_payment', 'ally_settlement', 'payment_fee', 'shift_open_discrepancy', 'shift_close_discrepancy'))`,
        [branchId, currentStartIso],
      ),
      db.query<{ staffAbsorbedCost: number }>(
        `SELECT COALESCE(SUM(CASE WHEN cost_total_snap > 0 THEN cost_total_snap ELSE settled_entries_total END), 0)::float8 AS "staffAbsorbedCost"
         FROM staff_settlements
         WHERE branch_id = $1
           AND created_at >= $2::timestamptz
           AND settlement_mode = 'business_absorbed'`,
        [branchId, currentStartIso],
      ),
      db.query<{
        netCashDiscrepancy: number;
        cashShortageTotal: number;
        shortageShiftsCount: number;
      }>(
        `SELECT
           COALESCE(SUM(cash_discrepancy), 0)::float8 AS "netCashDiscrepancy",
           COALESCE(SUM(CASE WHEN cash_discrepancy < 0 THEN ABS(cash_discrepancy) ELSE 0 END), 0)::float8 AS "cashShortageTotal",
           COUNT(*) FILTER (WHERE cash_discrepancy < 0)::int AS "shortageShiftsCount"
         FROM cash_shifts
         WHERE branch_id = $1 AND status = 'closed' AND closed_at >= $2::timestamptz`,
        [branchId, currentStartIso],
      ),
      db.query<{
        productId: string | null;
        productName: string;
        unitsSold: number;
        revenue: number;
        cost: number;
      }>(
        `WITH item_costs AS (
           SELECT reference_id AS order_item_id,
                  COALESCE(SUM(ABS(quantity_delta_base) * unit_cost_base), 0) AS inv_cost
           FROM inventory_ledger
           WHERE branch_id = $1 AND movement_type = 'sale' AND reference_type = 'order_item'
             AND created_at >= $2::timestamptz
           GROUP BY reference_id
         )
         SELECT
           oi.menu_product_id AS "productId",
           oi.product_name_snap AS "productName",
           SUM(oi.quantity)::int AS "unitsSold",
           SUM(oi.line_total)::float8 AS "revenue",
           COALESCE(SUM(COALESCE(ic.inv_cost, 0) + (oi.ally_payout_snap * oi.quantity)), 0)::float8 AS "cost"
         FROM order_items oi
         LEFT JOIN item_costs ic ON ic.order_item_id = oi.id
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND oi.created_at >= $2::timestamptz
         GROUP BY oi.menu_product_id, oi.product_name_snap
         ORDER BY "revenue" DESC
         LIMIT 20`,
        [branchId, currentStartIso],
      ),
      db.query<{ isoDay: number; netSales: number; tickets: number }>(
        `SELECT
           EXTRACT(ISODOW FROM (oi.created_at AT TIME ZONE $3))::int AS "isoDay",
           COALESCE(SUM(oi.line_total), 0)::float8 AS "netSales",
           COUNT(DISTINCT oi.sub_account_id)::int AS "tickets"
         FROM order_items oi
         WHERE oi.branch_id = $1 AND oi.status = 'active' AND oi.created_at >= $2::timestamptz
         GROUP BY "isoDay"
         ORDER BY "isoDay" ASC`,
        [branchId, currentStartIso, timeZone],
      ),
      db.query<{
        id: string;
        name: string;
        baseUnit: "ml" | "g" | "unit";
        currentStockBase: number;
        stockValue: number;
        soldBaseInPeriod: number;
      }>(
        `SELECT
           ii.id,
           ii.name,
           ii.base_unit AS "baseUnit",
           ii.current_stock_base::float8 AS "currentStockBase",
           (GREATEST(0, ii.current_stock_base) * ii.avg_unit_cost_base)::float8 AS "stockValue",
           COALESCE((
             SELECT SUM(ABS(il.quantity_delta_base))
             FROM inventory_ledger il
             WHERE il.inventory_item_id = ii.id AND il.movement_type = 'sale' AND il.created_at >= $2::timestamptz
           ), 0)::float8 AS "soldBaseInPeriod"
         FROM inventory_items ii
         WHERE ii.branch_id = $1 AND ii.is_active = true AND ii.current_stock_base > 0
         ORDER BY "stockValue" DESC`,
        [branchId, currentStartIso],
      ),
    ]);

    const summary = summaryRes.rows[0] ?? {
      totalNetSales: 0,
      totalDiscounts: 0,
      totalUnitsSold: 0,
      totalTickets: 0,
    };
    const prevSummary = prevSummaryRes.rows[0] ?? {
      totalNetSales: 0,
      totalDiscounts: 0,
      totalUnitsSold: 0,
      totalTickets: 0,
    };

    const calcDeltaPct = (curr: number, prev: number): number | null => {
      if (period === "all" || prev <= 0) return null;
      return Math.round(((curr - prev) / prev) * 1000) / 10;
    };

    const nominal = foamRes.rows[0]?.totalNominalSoldBase ?? 0;
    const foam = foamRes.rows[0]?.totalFoamLossBase ?? 0;
    const prevFoam = prevFoamRes.rows[0]?.totalFoamLossBase ?? 0;
    const foamRatioPct = nominal > 0 ? Math.round((foam / nominal) * 1000) / 10 : 0;

    // Build complete zero-filled evolution series so monthly/weekly/daily charts always look clean
    const salesByBucket = new Map(salesEvolutionRes.rows.map((r) => [r.bucket, r]));
    const foamByBucket = new Map(foamEvolutionRes.rows.map((r) => [r.bucket, r.foamLossBase]));
    const evolution: Array<{
      bucket: string;
      label: string;
      netSales: number;
      discounts: number;
      unitsSold: number;
      tickets: number;
      foamLossBase: number;
    }> = [];

    if (period === "daily") {
      // Show active bar hours + all hours with data (or last 12h up to current hour in branch TZ)
      const currentHour = nowParts.hour;
      const startHour = Math.max(0, currentHour - 11);
      for (let h = startHour; h <= currentHour; h += 1) {
        const key = `${String(h).padStart(2, "0")}:00`;
        const row = salesByBucket.get(key);
        evolution.push({
          bucket: key,
          label: `${String(h).padStart(2, "0")}h`,
          netSales: row?.netSales ?? 0,
          discounts: row?.discounts ?? 0,
          unitsSold: row?.unitsSold ?? 0,
          tickets: row?.tickets ?? 0,
          foamLossBase: foamByBucket.get(key) ?? 0,
        });
      }
    } else if (period === "weekly") {
      const dayNames = ["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"];
      for (let i = 6; i >= 0; i -= 1) {
        const d = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day - i));
        const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
        const row = salesByBucket.get(key);
        evolution.push({
          bucket: key,
          label: `${dayNames[d.getUTCDay()]} ${d.getUTCDate()}`,
          netSales: row?.netSales ?? 0,
          discounts: row?.discounts ?? 0,
          unitsSold: row?.unitsSold ?? 0,
          tickets: row?.tickets ?? 0,
          foamLossBase: foamByBucket.get(key) ?? 0,
        });
      }
    } else {
      const monthNames = ["Ene", "Feb", "Mar", "Abr", "May", "Jun", "Jul", "Ago", "Sep", "Oct", "Nov", "Dic"];
      for (let i = 5; i >= 0; i -= 1) {
        const d = new Date(Date.UTC(nowParts.year, nowParts.month - 1 - i, 1));
        const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
        const row = salesByBucket.get(key);
        evolution.push({
          bucket: key,
          label: `${monthNames[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(-2)}`,
          netSales: row?.netSales ?? 0,
          discounts: row?.discounts ?? 0,
          unitsSold: row?.unitsSold ?? 0,
          tickets: row?.tickets ?? 0,
          foamLossBase: foamByBucket.get(key) ?? 0,
        });
      }
    }

    // Profitability (P&L) & Loss Radar calculations
    const round2 = (v: number) => Math.round(v * 100) / 100;
    const round1 = (v: number) => Math.round(v * 10) / 10;

    const cogsRow = cogsAndLossesRes.rows[0] ?? {
      inventoryCogs: 0,
      foamLossCost: 0,
      wasteCost: 0,
      shrinkageCost: 0,
    };
    const allyVoidRow = allyAndVoidsRes.rows[0] ?? {
      allyCogs: 0,
      grossSales: 0,
      voidCount: 0,
      voidAmount: 0,
    };
    const operatingExpenses = round2(opExRes.rows[0]?.operatingExpenses ?? 0);
    const staffAbsorbedCost = round2(staffAbsorbedRes.rows[0]?.staffAbsorbedCost ?? 0);
    const cashDiffRow = cashDiffRes.rows[0] ?? {
      netCashDiscrepancy: 0,
      cashShortageTotal: 0,
      shortageShiftsCount: 0,
    };

    const inventoryCogs = round2(Math.max(0, cogsRow.inventoryCogs));
    const allyCogs = round2(Math.max(0, allyVoidRow.allyCogs));
    const totalCogs = round2(inventoryCogs + allyCogs);
    const grossProfit = round2(summary.totalNetSales - totalCogs);
    const grossMarginPct =
      summary.totalNetSales > 0 ? round1((grossProfit / summary.totalNetSales) * 100) : null;

    const foamLossCost = round2(cogsRow.foamLossCost);
    const wasteCost = round2(cogsRow.wasteCost);
    const shrinkageCost = round2(cogsRow.shrinkageCost);
    const cashShortageTotal = round2(cashDiffRow.cashShortageTotal);
    const directOperationalLosses = round2(
      wasteCost + shrinkageCost + cashShortageTotal + staffAbsorbedCost,
    );

    const netProfit = round2(grossProfit - operatingExpenses - directOperationalLosses);
    const netMarginPct =
      summary.totalNetSales > 0 ? round1((netProfit / summary.totalNetSales) * 100) : null;
    const totalCostsAndExpenses = round2(totalCogs + operatingExpenses + directOperationalLosses);
    const roiPct =
      totalCostsAndExpenses > 0 ? round1((netProfit / totalCostsAndExpenses) * 100) : null;

    const fixedAndLosses = round2(operatingExpenses + directOperationalLosses);
    const breakEvenSales =
      grossMarginPct !== null && grossMarginPct > 0
        ? round2(fixedAndLosses / (grossMarginPct / 100))
        : null;
    const breakEvenCoveragePct =
      breakEvenSales !== null && breakEvenSales > 0
        ? round1((summary.totalNetSales / breakEvenSales) * 100)
        : null;

    const totalLeakageAmount = round2(
      foamLossCost +
        wasteCost +
        shrinkageCost +
        summary.totalDiscounts +
        cashShortageTotal +
        staffAbsorbedCost,
    );
    const leakagePctOfGrossSales =
      allyVoidRow.grossSales > 0
        ? round1((totalLeakageAmount / allyVoidRow.grossSales) * 100)
        : 0;

    const productMargins = productProfitRes.rows.map((p) => {
      const revenue = round2(p.revenue);
      const cost = round2(p.cost);
      const profit = round2(revenue - cost);
      const marginPct = revenue > 0 ? round1((profit / revenue) * 100) : 0;
      return {
        productId: p.productId ?? p.productName,
        productName: p.productName,
        unitsSold: p.unitsSold,
        revenue,
        cost,
        profit,
        marginPct,
      };
    });

    const dayLabels = ["", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"];
    const peakMap = new Map(peakDaysRes.rows.map((r) => [r.isoDay, r]));
    const salesByWeekday = [1, 2, 3, 4, 5, 6, 7].map((isoDay) => ({
      isoDay,
      label: dayLabels[isoDay]!,
      netSales: round2(peakMap.get(isoDay)?.netSales ?? 0),
      tickets: peakMap.get(isoDay)?.tickets ?? 0,
    }));

    const totalInventoryValue = round2(
      inventoryValuationRes.rows.reduce((sum, r) => sum + (r.stockValue || 0), 0),
    );
    const idleInventoryItems = inventoryValuationRes.rows
      .filter((r) => r.soldBaseInPeriod <= 0 && r.stockValue > 0)
      .slice(0, 8)
      .map((r) => ({
        id: r.id,
        name: r.name,
        baseUnit: r.baseUnit,
        currentStockBase: r.currentStockBase,
        stockValue: round2(r.stockValue),
      }));

    const avgTicket =
      summary.totalTickets > 0 ? round2(summary.totalNetSales / summary.totalTickets) : 0;
    const avgUnitsPerTicket =
      summary.totalTickets > 0 ? round1(summary.totalUnitsSold / summary.totalTickets) : 0;

    return {
      period,
      periodLabel,
      comparisonLabel,
      summary,
      previousSummary: {
        ...prevSummary,
        totalFoamLossBase: prevFoam,
      },
      deltas: {
        salesPct: calcDeltaPct(summary.totalNetSales, prevSummary.totalNetSales),
        discountsPct: calcDeltaPct(summary.totalDiscounts, prevSummary.totalDiscounts),
        unitsPct: calcDeltaPct(summary.totalUnitsSold, prevSummary.totalUnitsSold),
        ticketsPct: calcDeltaPct(summary.totalTickets, prevSummary.totalTickets),
        foamPct: calcDeltaPct(foam, prevFoam),
      },
      profitability: {
        grossSales: round2(allyVoidRow.grossSales),
        netSales: round2(summary.totalNetSales),
        inventoryCogs,
        allyCogs,
        totalCogs,
        grossProfit,
        grossMarginPct,
        operatingExpenses,
        directOperationalLosses,
        netProfit,
        netMarginPct,
        roiPct,
        breakEvenSales,
        breakEvenCoveragePct,
        avgTicket,
        avgUnitsPerTicket,
      },
      lossRadar: {
        foamLossCost,
        wasteCost,
        shrinkageCost,
        discountsAmount: round2(summary.totalDiscounts),
        voidCount: allyVoidRow.voidCount,
        voidAmount: round2(allyVoidRow.voidAmount),
        cashShortageTotal,
        netCashDiscrepancy: round2(cashDiffRow.netCashDiscrepancy),
        shortageShiftsCount: cashDiffRow.shortageShiftsCount,
        staffAbsorbedCost,
        totalLeakageAmount,
        leakagePctOfGrossSales,
      },
      productMargins,
      salesByWeekday,
      inventoryCapital: {
        totalInventoryValue,
        idleItemsCount: inventoryValuationRes.rows.filter(
          (r) => r.soldBaseInPeriod <= 0 && r.stockValue > 0,
        ).length,
        idleInventoryValue: round2(
          inventoryValuationRes.rows
            .filter((r) => r.soldBaseInPeriod <= 0 && r.stockValue > 0)
            .reduce((sum, r) => sum + (r.stockValue || 0), 0),
        ),
        idleItems: idleInventoryItems,
      },
      evolution,
      salesByCategory: byCategoryRes.rows,
      topProducts: topProductsRes.rows,
      topPresentations: topPresentationsRes.rows,
      inventoryHealth: kegHealthRes.rows,
      foamAnalytics: {
        totalNominalSoldBase: nominal,
        totalFoamLossBase: foam,
        foamRatioPercent: foamRatioPct,
      },
      creditPortfolio: portfolioRes.rows[0],
      debtors: debtorsRes.rows,
    };
  });
}

