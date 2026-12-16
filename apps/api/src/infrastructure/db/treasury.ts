import { generateUuidV7 } from "@liquistock/domain";
import { type DbClient, db } from "./pool.js";

export type BranchVaultAccount = {
  id: string;
  branchId: string;
  name: string;
  code: string;
  countsAsPhysicalCash: boolean;
  isInternalVault: boolean;
  sortOrder: number;
  isActive: boolean;
};

/**
 * Ensures every active branch has a dedicated internal "Bodega" treasury account
 * (hidden from POS customer checkout, available in Cash Closure, Finance Ledger & Stock purchases).
 */
export async function ensureBranchVaultAccount(
  branchId: string,
  client: DbClient = db,
): Promise<BranchVaultAccount> {
  const existing = await client.query<BranchVaultAccount>(
    `SELECT id, branch_id AS "branchId", name, code,
            counts_as_physical_cash AS "countsAsPhysicalCash",
            is_internal_vault AS "isInternalVault",
            sort_order AS "sortOrder",
            is_active AS "isActive"
     FROM payment_methods
     WHERE branch_id = $1 AND (is_internal_vault = true OR code = 'VAULT')
     ORDER BY is_internal_vault DESC
     LIMIT 1`,
    [branchId],
  );
  if (existing.rows[0]) {
    if (!existing.rows[0].isInternalVault || !existing.rows[0].isActive) {
      await client.query(
        `UPDATE payment_methods
         SET is_internal_vault = true, counts_as_physical_cash = false, is_active = true
         WHERE id = $1`,
        [existing.rows[0].id],
      );
    }
    return {
      ...existing.rows[0],
      isInternalVault: true,
      countsAsPhysicalCash: false,
      isActive: true,
    };
  }

  const id = generateUuidV7();
  await client.query(
    `INSERT INTO payment_methods
       (id, branch_id, name, code, counts_as_physical_cash, is_internal_vault, sort_order, is_active)
     VALUES ($1, $2, 'Bodega', 'VAULT', false, true, 999, true)
     ON CONFLICT (branch_id, code) DO UPDATE
       SET is_internal_vault = true, counts_as_physical_cash = false, is_active = true`,
    [id, branchId],
  );

  const created = await client.query<BranchVaultAccount>(
    `SELECT id, branch_id AS "branchId", name, code,
            counts_as_physical_cash AS "countsAsPhysicalCash",
            is_internal_vault AS "isInternalVault",
            sort_order AS "sortOrder",
            is_active AS "isActive"
     FROM payment_methods
     WHERE branch_id = $1 AND code = 'VAULT'
     LIMIT 1`,
    [branchId],
  );
  return created.rows[0]!;
}

export interface BranchAccountLiveBalance {
  id: string;
  name: string;
  code: string;
  countsAsPhysicalCash: boolean;
  isInternalVault: boolean;
  currentBalance: number;
}

/**
 * Computes the exact live treasury balance for every active payment method / account
 * in the branch (Efectivo, Nequi, Datáfono, Bancos, Bodega), matching Libro Financiero.
 */
export async function computeBranchAccountBalances(
  branchId: string,
  client: DbClient = db,
): Promise<{
  accounts: BranchAccountLiveBalance[];
  hadPreviousShifts: boolean;
}> {
  await ensureBranchVaultAccount(branchId, client);

  const [
    accountsRes,
    payRes,
    extRes,
    expRes,
    trOutRes,
    trInRes,
    firstShiftRes,
  ] = await Promise.all([
    client.query<{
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
       ORDER BY is_internal_vault ASC, counts_as_physical_cash DESC, sort_order ASC`,
      [branchId],
    ),
    client.query<{ pm_id: string; total: string }>(
      `SELECT payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
       FROM payments WHERE branch_id = $1 GROUP BY payment_method_id`,
      [branchId],
    ),
    client.query<{ pm_id: string; total: string }>(
      `SELECT payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
       FROM cash_extras WHERE branch_id = $1 GROUP BY payment_method_id`,
      [branchId],
    ),
    client.query<{ pm_id: string; total: string }>(
      `SELECT payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
       FROM cash_expenses WHERE branch_id = $1 GROUP BY payment_method_id`,
      [branchId],
    ),
    client.query<{ pm_id: string; total: string }>(
      `SELECT from_payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
       FROM cash_transfers WHERE branch_id = $1 GROUP BY from_payment_method_id`,
      [branchId],
    ),
    client.query<{ pm_id: string; total: string }>(
      `SELECT to_payment_method_id AS pm_id, COALESCE(SUM(amount), 0)::text AS total
       FROM cash_transfers WHERE branch_id = $1 GROUP BY to_payment_method_id`,
      [branchId],
    ),
    client.query<{ opening_float: string }>(
      `SELECT opening_float::text FROM cash_shifts
       WHERE branch_id = $1 ORDER BY opened_at ASC LIMIT 1`,
      [branchId],
    ),
  ]);

  const toMap = (rows: Array<{ pm_id: string; total: string }>) =>
    new Map(rows.map((r) => [r.pm_id, Number(r.total)]));
  const payMap = toMap(payRes.rows);
  const extMap = toMap(extRes.rows);
  const expMap = toMap(expRes.rows);
  const trOutMap = toMap(trOutRes.rows);
  const trInMap = toMap(trInRes.rows);
  const hadPreviousShifts = firstShiftRes.rows.length > 0;
  const initialCashFloat = Number(firstShiftRes.rows[0]?.opening_float ?? "0");
  let assignedInitialFloat = false;

  const accounts: BranchAccountLiveBalance[] = accountsRes.rows.map((acc) => {
    const seedFloat = acc.countsAsPhysicalCash && !assignedInitialFloat ? initialCashFloat : 0;
    if (acc.countsAsPhysicalCash && !assignedInitialFloat) assignedInitialFloat = true;
    const totalIn =
      seedFloat +
      (payMap.get(acc.id) ?? 0) +
      (extMap.get(acc.id) ?? 0) +
      (trInMap.get(acc.id) ?? 0);
    const totalOut = (expMap.get(acc.id) ?? 0) + (trOutMap.get(acc.id) ?? 0);
    return {
      ...acc,
      currentBalance: Math.round((totalIn - totalOut) * 100) / 100,
    };
  });

  return { accounts, hadPreviousShifts };
}

export interface OpenShiftStatus {
  shift: {
    id: string;
    branchId: string;
    status: string;
    openedAt: string;
    openingFloat: number;
    expectedOpeningFloat: number;
    openingDiscrepancy: number;
    openingByMethod: Record<string, unknown>;
    openingDiscrepancyAlert: boolean;
  } | null;
  hoursOpen: number;
  isExpired24h: boolean;
  lastClosedCashLeft: number;
}

export async function getBranchOpenShiftStatus(
  branchId: string,
  client: DbClient = db,
): Promise<OpenShiftStatus> {
  const [openRes, lastClosedRes] = await Promise.all([
    client.query<{
      id: string;
      branchId: string;
      status: string;
      openedAt: string;
      openingFloat: number;
      expectedOpeningFloat: number;
      openingDiscrepancy: number;
      openingByMethod: Record<string, unknown>;
      openingDiscrepancyAlert: boolean;
    }>(
      `SELECT id, branch_id AS "branchId", status, opened_at AS "openedAt",
              opening_float::float8 AS "openingFloat",
              COALESCE(expected_opening_float, 0)::float8 AS "expectedOpeningFloat",
              COALESCE(opening_discrepancy, 0)::float8 AS "openingDiscrepancy",
              COALESCE(opening_by_method, '{}'::jsonb) AS "openingByMethod",
              COALESCE(opening_discrepancy_alert, false) AS "openingDiscrepancyAlert"
       FROM cash_shifts
       WHERE branch_id = $1 AND status = 'open'
       LIMIT 1`,
      [branchId],
    ),
    client.query<{ cash_left: number }>(
      `SELECT COALESCE(
                closing_cash_left,
                GREATEST(0, COALESCE(declared_physical_cash, 0) - COALESCE(transfer_to_vault_amount, 0))
              )::float8 AS cash_left
       FROM cash_shifts
       WHERE branch_id = $1 AND status = 'closed'
       ORDER BY closed_at DESC NULLS LAST
       LIMIT 1`,
      [branchId],
    ),
  ]);

  const shift = openRes.rows[0] ?? null;
  const lastClosedCashLeft = Number(lastClosedRes.rows[0]?.cash_left ?? 0);
  if (!shift) {
    return { shift: null, hoursOpen: 0, isExpired24h: false, lastClosedCashLeft };
  }

  const hoursOpen = Math.max(0, (Date.now() - new Date(shift.openedAt).getTime()) / (1000 * 60 * 60));
  const isExpired24h = hoursOpen > 24;

  return {
    shift,
    hoursOpen: Math.round(hoursOpen * 10) / 10,
    isExpired24h,
    lastClosedCashLeft,
  };
}
