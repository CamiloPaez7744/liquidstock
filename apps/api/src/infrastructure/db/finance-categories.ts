import { generateUuidV7 } from "@liquistock/domain";
import { db, type DbClient } from "./pool.js";

export type FinanceCategoryDirection = "income" | "expense";
export type FinanceCategoryColor = "amber" | "cyan" | "emerald" | "magenta" | "rose" | "slate";

interface DefaultSubcategoryDef {
  code: string;
  name: string;
}

interface DefaultCategoryDef {
  code: string;
  name: string;
  colorToken: FinanceCategoryColor;
  subcategories: DefaultSubcategoryDef[];
}

export const DEFAULT_EXPENSE_CATEGORIES: DefaultCategoryDef[] = [
  {
    code: "gastos_fijos",
    name: "Gastos Fijos",
    colorToken: "amber",
    subcategories: [
      { code: "arriendo", name: "Arriendo" },
      { code: "servicios", name: "Servicios Públicos" },
      { code: "software", name: "Internet y Software" },
      { code: "impuestos", name: "Impuestos y Contabilidad" },
    ],
  },
  {
    code: "gastos_variables",
    name: "Gastos Variables",
    colorToken: "cyan",
    subcategories: [
      { code: "insumos", name: "Insumos y Stock" },
      { code: "aliados", name: "Pago a Aliados" },
      { code: "aseo", name: "Aseo y Limpieza" },
      { code: "mantenimiento", name: "Mantenimiento y Reparaciones" },
      { code: "hielo", name: "Hielo y Desechables" },
      { code: "transporte", name: "Transporte y Domicilios" },
      { code: "marketing", name: "Marketing y Eventos" },
      { code: "comisiones_pago", name: "Comisiones Medios de Pago" },
    ],
  },
  {
    code: "personal",
    name: "Personal",
    colorToken: "magenta",
    subcategories: [
      { code: "nomina", name: "Turnos y Nómina" },
      { code: "adelantos", name: "Adelantos de Personal" },
      { code: "artistas", name: "DJ / Artistas / Seguridad" },
    ],
  },
  {
    code: "otros_egresos",
    name: "Otros Egresos",
    colorToken: "slate",
    subcategories: [
      { code: "otro", name: "Varios / Imprevistos" },
      { code: "ajuste_cuadre", name: "Ajustes y Cuadre de Caja" },
    ],
  },
];

export const DEFAULT_INCOME_CATEGORIES: DefaultCategoryDef[] = [
  {
    code: "ingresos_operativos",
    name: "Ingresos Operativos",
    colorToken: "emerald",
    subcategories: [
      { code: "cover", name: "Cover / Entradas" },
      { code: "alquiler", name: "Alquiler y Eventos Privados" },
      { code: "personal", name: "Pago Consumo Personal" },
      { code: "comisiones_pago", name: "Recargos Medios de Pago" },
    ],
  },
  {
    code: "ajustes_ingresos",
    name: "Ajustes y Recuperaciones",
    colorToken: "cyan",
    subcategories: [
      { code: "danos", name: "Daños y Reposición" },
      { code: "propina", name: "Propinas" },
      { code: "ajuste", name: "Base / Ajuste de Caja" },
    ],
  },
  {
    code: "otros_ingresos",
    name: "Otros Ingresos",
    colorToken: "slate",
    subcategories: [{ code: "otro", name: "Varios" }],
  },
];

async function seedDirectionIfEmpty(
  client: DbClient,
  branchId: string,
  direction: FinanceCategoryDirection,
  defs: DefaultCategoryDef[],
): Promise<void> {
  const countRes = await client.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt
     FROM finance_categories
     WHERE branch_id = $1 AND direction = $2`,
    [branchId, direction],
  );
  if (Number(countRes.rows[0]?.cnt ?? "0") > 0) return;

  for (let i = 0; i < defs.length; i += 1) {
    const def = defs[i]!;
    const parentId = generateUuidV7();
    await client.query(
      `INSERT INTO finance_categories
         (id, branch_id, direction, parent_id, code, name, color_token, sort_order, is_system, is_active)
       VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, true, true)
       ON CONFLICT (branch_id, direction, code) WHERE code IS NOT NULL DO NOTHING`,
      [parentId, branchId, direction, def.code, def.name, def.colorToken, (i + 1) * 10],
    );

    const actualParent = await client.query<{ id: string }>(
      `SELECT id FROM finance_categories
       WHERE branch_id = $1 AND direction = $2 AND code = $3
       LIMIT 1`,
      [branchId, direction, def.code],
    );
    const resolvedParentId = actualParent.rows[0]?.id ?? parentId;

    for (let j = 0; j < def.subcategories.length; j += 1) {
      const sub = def.subcategories[j]!;
      await client.query(
        `INSERT INTO finance_categories
           (id, branch_id, direction, parent_id, code, name, color_token, sort_order, is_system, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true)
         ON CONFLICT (branch_id, direction, code) WHERE code IS NOT NULL DO NOTHING`,
        [
          generateUuidV7(),
          branchId,
          direction,
          resolvedParentId,
          sub.code,
          sub.name,
          def.colorToken,
          (j + 1) * 10,
        ],
      );
    }
  }
}

/**
 * Ensures a branch has its default finance category/subcategory taxonomy seeded
 * and lazily backfills any legacy untagged cash_expenses / cash_extras rows.
 */
export async function ensureDefaultFinanceCategories(
  branchId: string,
  client: DbClient = db,
): Promise<void> {
  await seedDirectionIfEmpty(client, branchId, "expense", DEFAULT_EXPENSE_CATEGORIES);
  await seedDirectionIfEmpty(client, branchId, "income", DEFAULT_INCOME_CATEGORIES);

  // Ensure payment-method fee subcategories exist even on branches seeded before migration 018
  await client.query(
    `INSERT INTO finance_categories
       (id, branch_id, direction, parent_id, code, name, color_token, sort_order, is_system, is_active)
     SELECT $1, $2, 'expense', fc.id, 'comisiones_pago', 'Comisiones Medios de Pago', fc.color_token, 80, true, true
     FROM finance_categories fc
     WHERE fc.branch_id = $2 AND fc.direction = 'expense' AND fc.code = 'gastos_variables'
     ON CONFLICT (branch_id, direction, code) WHERE code IS NOT NULL DO NOTHING`,
    [generateUuidV7(), branchId],
  );
  await client.query(
    `INSERT INTO finance_categories
       (id, branch_id, direction, parent_id, code, name, color_token, sort_order, is_system, is_active)
     SELECT $1, $2, 'income', fc.id, 'comisiones_pago', 'Recargos Medios de Pago', fc.color_token, 40, true, true
     FROM finance_categories fc
     WHERE fc.branch_id = $2 AND fc.direction = 'income' AND fc.code = 'ingresos_operativos'
     ON CONFLICT (branch_id, direction, code) WHERE code IS NOT NULL DO NOTHING`,
    [generateUuidV7(), branchId],
  );
  await client.query(
    `INSERT INTO finance_categories
       (id, branch_id, direction, parent_id, code, name, color_token, sort_order, is_system, is_active)
     SELECT $1, $2, 'expense', fc.id, 'ajuste_cuadre', 'Ajustes y Cuadre de Caja', fc.color_token, 20, true, true
     FROM finance_categories fc
     WHERE fc.branch_id = $2 AND fc.direction = 'expense' AND fc.code = 'otros_egresos'
     ON CONFLICT (branch_id, direction, code) WHERE code IS NOT NULL DO NOTHING`,
    [generateUuidV7(), branchId],
  );

  // Lazily backfill any legacy rows that have finance_category_id IS NULL
  await client.query(
    `UPDATE cash_expenses ce
     SET finance_category_id = fc.id
     FROM finance_categories fc
     WHERE ce.branch_id = $1
       AND ce.finance_category_id IS NULL
       AND fc.branch_id = $1
       AND fc.direction = 'expense'
       AND fc.code = CASE
         WHEN ce.reference_type = 'ally_settlement' THEN 'aliados'
         WHEN ce.reference_type = 'staff_advance' THEN 'adelantos'
         WHEN ce.reference_type = 'staff_payroll' THEN 'nomina'
         WHEN ce.reference_type = 'payment_fee' THEN 'comisiones_pago'
         WHEN ce.reference_type IN ('inventory_purchase', 'supplier_payment') THEN 'insumos'
         WHEN ce.category IN ('servicios', 'insumos', 'nomina', 'mantenimiento', 'transporte', 'arriendo', 'aseo', 'hielo', 'marketing', 'software', 'impuestos', 'aliados', 'adelantos', 'artistas', 'comisiones_pago', 'otro') THEN ce.category
         ELSE 'otro'
       END`,
    [branchId],
  );

  await client.query(
    `UPDATE cash_extras cx
     SET finance_category_id = fc.id
     FROM finance_categories fc
     WHERE cx.branch_id = $1
       AND cx.finance_category_id IS NULL
       AND fc.branch_id = $1
       AND fc.direction = 'income'
       AND fc.code = CASE
         WHEN cx.reference_type = 'staff_payment' THEN 'personal'
         WHEN cx.reference_type = 'payment_fee' THEN 'comisiones_pago'
         WHEN cx.category IN ('cover', 'danos', 'propina', 'alquiler', 'ajuste', 'personal', 'comisiones_pago', 'otro') THEN cx.category
         ELSE 'otro'
       END`,
    [branchId],
  );
}

/**
 * Resolves a finance_category_id from either an explicit ID (validated against branch + direction)
 * or a legacy category/referenceType code fallback.
 */
export async function resolveFinanceCategory(params: {
  branchId: string;
  direction: FinanceCategoryDirection;
  financeCategoryId?: string | null;
  legacyCategory?: string | null;
  referenceType?: string | null;
  client?: DbClient;
}): Promise<{ id: string | null; legacyCode: string }> {
  const client = params.client ?? db;
  await ensureDefaultFinanceCategories(params.branchId, client);

  if (params.financeCategoryId) {
    const res = await client.query<{ id: string; code: string | null; name: string }>(
      `SELECT id, code, name
       FROM finance_categories
       WHERE id = $1 AND branch_id = $2 AND direction = $3 AND is_active = true
       LIMIT 1`,
      [params.financeCategoryId, params.branchId, params.direction],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error("INVALID_FINANCE_CATEGORY");
    }
    return { id: row.id, legacyCode: row.code ?? row.name.toLowerCase().slice(0, 40) };
  }

  let lookupCode = (params.legacyCategory ?? "otro").trim().toLowerCase();
  if (params.direction === "expense") {
    if (params.referenceType === "ally_settlement") lookupCode = "aliados";
    else if (params.referenceType === "staff_advance") lookupCode = "adelantos";
    else if (params.referenceType === "staff_payroll") lookupCode = "nomina";
    else if (params.referenceType === "payment_fee") lookupCode = "comisiones_pago";
    else if (
      params.referenceType === "shift_open_discrepancy" ||
      params.referenceType === "shift_close_discrepancy"
    ) {
      lookupCode = "ajuste_cuadre";
    } else if (
      params.referenceType === "inventory_purchase" ||
      params.referenceType === "supplier_payment"
    ) {
      lookupCode = "insumos";
    }
  } else if (params.referenceType === "staff_payment") {
    lookupCode = "personal";
  } else if (params.referenceType === "payment_fee") {
    lookupCode = "comisiones_pago";
  } else if (
    params.referenceType === "shift_open_discrepancy" ||
    params.referenceType === "shift_close_discrepancy"
  ) {
    lookupCode = "ajuste";
  }

  const byCode = await client.query<{ id: string; code: string | null }>(
    `SELECT id, code
     FROM finance_categories
     WHERE branch_id = $1 AND direction = $2 AND is_active = true
       AND (code = $3 OR lower(name) = $3)
     ORDER BY CASE WHEN code = $3 THEN 0 ELSE 1 END ASC
     LIMIT 1`,
    [params.branchId, params.direction, lookupCode],
  );
  if (byCode.rows[0]) {
    return { id: byCode.rows[0].id, legacyCode: byCode.rows[0].code ?? lookupCode };
  }

  const fallback = await client.query<{ id: string; code: string | null }>(
    `SELECT id, code
     FROM finance_categories
     WHERE branch_id = $1 AND direction = $2 AND is_active = true AND code = 'otro'
     LIMIT 1`,
    [params.branchId, params.direction],
  );
  return { id: fallback.rows[0]?.id ?? null, legacyCode: lookupCode || "otro" };
}

/**
 * Records a payment method surcharge (e.g. Datáfono / Bold commission) symmetrically
 * in the Finance Ledger (Ingresos y Egresos):
 *  1) Ingreso (cash_extras): surcharge collected from the customer on top of the sale
 *  2) Egreso (cash_expenses): gateway/datáfono commission deducted by the processor
 * Both are tagged under dedicated subcategories and reference the payment ID so the
 * account's net balance matches the exact net deposit while giving full visibility in
 * Libro Financiero (Ingresos y Egresos).
 */
export async function recordPaymentFeeLedgerEntries(
  client: DbClient,
  params: {
    branchId: string;
    cashShiftId: string | null;
    paymentId: string;
    paymentMethodId: string;
    paymentMethodName: string;
    feeAmount: number;
    contextLabel: string;
    userId: string;
  },
): Promise<void> {
  const safeFee = Math.round(params.feeAmount * 100) / 100;
  if (!(safeFee > 0)) return;

  const [incomeCat, expenseCat] = await Promise.all([
    resolveFinanceCategory({
      branchId: params.branchId,
      direction: "income",
      legacyCategory: "comisiones_pago",
      referenceType: "payment_fee",
      client,
    }),
    resolveFinanceCategory({
      branchId: params.branchId,
      direction: "expense",
      legacyCategory: "comisiones_pago",
      referenceType: "payment_fee",
      client,
    }),
  ]);

  const incomeDesc = `Recargo comisión ${params.paymentMethodName} (${params.contextLabel})`.slice(0, 200);
  const expenseDesc = `Comisión pasarela ${params.paymentMethodName} (${params.contextLabel})`.slice(0, 200);

  await client.query(
    `INSERT INTO cash_extras (
       id, branch_id, cash_shift_id, payment_method_id,
       category, finance_category_id, description, amount,
       reference_type, reference_id, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'payment_fee', $9, $10)`,
    [
      generateUuidV7(),
      params.branchId,
      params.cashShiftId,
      params.paymentMethodId,
      incomeCat.legacyCode,
      incomeCat.id,
      incomeDesc,
      safeFee,
      params.paymentId,
      params.userId,
    ],
  );

  await client.query(
    `INSERT INTO cash_expenses (
       id, branch_id, cash_shift_id, payment_method_id,
       category, finance_category_id, description, amount,
       reference_type, reference_id, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'payment_fee', $9, $10)`,
    [
      generateUuidV7(),
      params.branchId,
      params.cashShiftId,
      params.paymentMethodId,
      expenseCat.legacyCode,
      expenseCat.id,
      expenseDesc,
      safeFee,
      params.paymentId,
      params.userId,
    ],
  );
}

/**
 * Records a shift open or close balance discrepancy (sobrante -> cash_extras Ingreso,
 * faltante -> cash_expenses Egreso) for any payment method so Libro Financiero stays
 * 100% synchronized with the real counted/verified money in every account.
 */
export async function recordShiftDiscrepancyLedgerEntry(
  client: DbClient,
  params: {
    branchId: string;
    /** NULL on shift open so the newly opened shift's own expected cash doesn't double-subtract */
    cashShiftIdForRow: string | null;
    shiftId: string;
    phase: "open" | "close";
    paymentMethodId: string;
    paymentMethodName: string;
    expectedAmount: number;
    declaredAmount: number;
    discrepancy: number;
    userId: string;
    notes?: string | null;
  },
): Promise<{ entryId: string; direction: "in" | "out"; amount: number } | null> {
  const diff = Math.round(params.discrepancy * 100) / 100;
  if (Math.abs(diff) < 0.01) return null;

  const isSurplus = diff > 0;
  const absAmount = Math.abs(diff);
  const referenceType =
    params.phase === "open" ? "shift_open_discrepancy" : "shift_close_discrepancy";
  const phaseLabel = params.phase === "open" ? "apertura" : "cierre";
  const kindLabel = isSurplus ? "sobrante" : "faltante";
  const fmt = (n: number) => `$${Math.round(n).toLocaleString("es-CO")}`;
  const noteSuffix = params.notes?.trim() ? ` · ${params.notes.trim()}` : "";
  const description =
    `Ajuste ${kindLabel} ${phaseLabel} · ${params.paymentMethodName} (esperado ${fmt(params.expectedAmount)}, real ${fmt(params.declaredAmount)})${noteSuffix}`.slice(
      0,
      200,
    );

  const resolvedCat = await resolveFinanceCategory({
    branchId: params.branchId,
    direction: isSurplus ? "income" : "expense",
    legacyCategory: isSurplus ? "ajuste" : "ajuste_cuadre",
    referenceType,
    client,
  });

  const entryId = generateUuidV7();
  if (isSurplus) {
    await client.query(
      `INSERT INTO cash_extras (
         id, branch_id, cash_shift_id, payment_method_id,
         category, finance_category_id, description, amount,
         reference_type, reference_id, created_by
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
      [
        entryId,
        params.branchId,
        params.cashShiftIdForRow,
        params.paymentMethodId,
        resolvedCat.legacyCode,
        resolvedCat.id,
        description,
        absAmount,
        referenceType,
        params.shiftId,
        params.userId,
      ],
    );
    return { entryId, direction: "in", amount: absAmount };
  }

  await client.query(
    `INSERT INTO cash_expenses (
       id, branch_id, cash_shift_id, payment_method_id,
       category, finance_category_id, description, amount,
       reference_type, reference_id, created_by
     ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      entryId,
      params.branchId,
      params.cashShiftIdForRow,
      params.paymentMethodId,
      resolvedCat.legacyCode,
      resolvedCat.id,
      description,
      absAmount,
      referenceType,
      params.shiftId,
      params.userId,
    ],
  );
  return { entryId, direction: "out", amount: absAmount };
}
