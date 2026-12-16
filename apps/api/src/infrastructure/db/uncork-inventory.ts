import { generateUuidV7 } from "@liquistock/domain";
import type { DbClient } from "./pool.js";

export interface UncorkResult {
  sourceItemId: string;
  sourceName: string;
  targetOpenItemId: string;
  targetName: string;
  unitsOpened: number;
  volumeAddedBase: number;
  sourceStockAfter: number;
  targetStockAfter: number;
  targetAvgCostAfter: number;
}

/**
 * Atomically uncorks `units` sealed containers (base_unit = 'unit' with container_volume_base > 0)
 * into an open bar pool (base_unit = 'ml'), blending weighted average cost per ml and recording
 * immutable `transfer_out` + `transfer_in` ledger entries.
 */
export async function uncorkSealedToOpen(
  client: DbClient,
  params: {
    branchId: string;
    sourceItemId: string;
    targetOpenItemId: string;
    units: number;
    createdBy: string;
    reasonPrefix?: string;
    referenceType?: string;
    referenceId?: string | null;
  },
): Promise<UncorkResult> {
  const {
    branchId,
    sourceItemId,
    targetOpenItemId,
    units,
    createdBy,
    reasonPrefix = "Destape a barra",
    referenceType = "uncork",
    referenceId = null,
  } = params;

  if (!Number.isInteger(units) || units <= 0) {
    throw new Error("INVALID_UNCORK_UNITS");
  }
  if (sourceItemId === targetOpenItemId) {
    throw new Error("INVALID_UNCORK_TARGET");
  }

  // Lock in deterministic ID order to avoid deadlocks under concurrent bar traffic
  const orderedIds = [sourceItemId, targetOpenItemId].sort();
  const rowsRes = await client.query<{
    id: string;
    name: string;
    container_label: string | null;
    base_unit: "ml" | "g" | "unit";
    current_stock_base: string;
    avg_unit_cost_base: string;
    container_volume_base: string | null;
    is_active: boolean;
  }>(
    `SELECT id, name, container_label, base_unit, current_stock_base::text,
            avg_unit_cost_base::text, container_volume_base::text, is_active
     FROM inventory_items
     WHERE branch_id = $1 AND id = ANY($2::uuid[])
     ORDER BY id ASC
     FOR UPDATE`,
    [branchId, orderedIds],
  );

  const source = rowsRes.rows.find((r) => r.id === sourceItemId);
  const target = rowsRes.rows.find((r) => r.id === targetOpenItemId);
  if (!source || !source.is_active) throw new Error("UNCORK_SOURCE_NOT_FOUND");
  if (!target || !target.is_active) throw new Error("UNCORK_TARGET_NOT_FOUND");
  if (source.base_unit !== "unit") throw new Error("UNCORK_SOURCE_MUST_BE_UNIT");
  if (target.base_unit !== "ml") throw new Error("UNCORK_TARGET_MUST_BE_ML");

  const volPerUnit = Number(source.container_volume_base ?? "0");
  if (!(volPerUnit > 0)) throw new Error("UNCORK_SOURCE_MISSING_VOLUME");

  const prevSourceStock = Number(source.current_stock_base);
  if (prevSourceStock < units) throw new Error("UNCORK_INSUFFICIENT_SEALED_STOCK");

  const sourceAvgCost = Number(source.avg_unit_cost_base);
  const prevTargetStock = Number(target.current_stock_base);
  const prevTargetAvgCost = Number(target.avg_unit_cost_base);

  const volumeAddedBase = Math.round(units * volPerUnit * 1000) / 1000;
  const nextSourceStock = Math.round((prevSourceStock - units) * 1000) / 1000;
  const nextTargetStock = Math.round((prevTargetStock + volumeAddedBase) * 1000) / 1000;

  // Weighted average cost per ml for the open pool
  const existingPositiveMl = Math.max(0, prevTargetStock);
  const transferredTotalCost = units * sourceAvgCost;
  const nextTargetAvgCost =
    existingPositiveMl + volumeAddedBase > 0
      ? Math.round(
          ((existingPositiveMl * prevTargetAvgCost + transferredTotalCost) /
            (existingPositiveMl + volumeAddedBase)) *
            1_000_000,
        ) / 1_000_000
      : prevTargetAvgCost;

  await client.query(
    `UPDATE inventory_items SET current_stock_base = $2, updated_at = now() WHERE id = $1`,
    [source.id, nextSourceStock],
  );
  await client.query(
    `UPDATE inventory_items
     SET current_stock_base = $2, avg_unit_cost_base = $3, updated_at = now()
     WHERE id = $1`,
    [target.id, nextTargetStock, nextTargetAvgCost],
  );

  const srcLabel = source.container_label?.trim() || source.name;
  const tgtLabel = target.container_label?.trim() || target.name;
  const transferRefId = referenceId ?? generateUuidV7();

  await client.query(
    `INSERT INTO inventory_ledger (
       id, branch_id, inventory_item_id, movement_type,
       quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
       stock_after_base, unit_cost_base, reference_type, reference_id,
       reason, created_by, idempotency_key
     ) VALUES ($1, $2, $3, 'transfer_out', $4, $5, 0, $6, $7, $8, $9, $10, $11, $12)`,
    [
      generateUuidV7(),
      branchId,
      source.id,
      -units,
      units,
      nextSourceStock,
      sourceAvgCost,
      referenceType,
      transferRefId,
      `${reasonPrefix} → ${tgtLabel} (+${volumeAddedBase} ml)`,
      createdBy,
      generateUuidV7(),
    ],
  );

  await client.query(
    `INSERT INTO inventory_ledger (
       id, branch_id, inventory_item_id, movement_type,
       quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
       stock_after_base, unit_cost_base, reference_type, reference_id,
       reason, created_by, idempotency_key
     ) VALUES ($1, $2, $3, 'transfer_in', $4, $5, 0, $6, $7, $8, $9, $10, $11, $12)`,
    [
      generateUuidV7(),
      branchId,
      target.id,
      volumeAddedBase,
      volumeAddedBase,
      nextTargetStock,
      volPerUnit > 0 ? sourceAvgCost / volPerUnit : nextTargetAvgCost,
      referenceType,
      transferRefId,
      `${reasonPrefix} desde ${units}× ${srcLabel}`,
      createdBy,
      generateUuidV7(),
    ],
  );

  return {
    sourceItemId: source.id,
    sourceName: srcLabel,
    targetOpenItemId: target.id,
    targetName: tgtLabel,
    unitsOpened: units,
    volumeAddedBase,
    sourceStockAfter: nextSourceStock,
    targetStockAfter: nextTargetStock,
    targetAvgCostAfter: nextTargetAvgCost,
  };
}

/**
 * Checks if `inventoryItemId` is an open bar pool (`ml`) with `auto_uncork = true` whose stock
 * is lower than `requiredBase`. If so, automatically uncorks the minimum integer sealed containers
 * (preferred `uncork_source_item_id` first, then sibling containers of the same `parent_product_id`
 * from largest to smallest) before returning the refreshed `{ currentStockBase, avgUnitCostBase }`.
 */
export async function ensureOpenPoolStockViaAutoUncork(
  client: DbClient,
  params: {
    branchId: string;
    inventoryItemId: string;
    requiredBase: number;
    createdBy: string;
    referenceType: string;
    referenceId: string;
  },
): Promise<{ currentStockBase: number; avgUnitCostBase: number }> {
  const { branchId, inventoryItemId, requiredBase, createdBy, referenceType, referenceId } = params;

  const itemRes = await client.query<{
    id: string;
    base_unit: "ml" | "g" | "unit";
    current_stock_base: string;
    avg_unit_cost_base: string;
    parent_product_id: string | null;
    uncork_source_item_id: string | null;
    auto_uncork: boolean;
  }>(
    `SELECT id, base_unit, current_stock_base::text, avg_unit_cost_base::text,
            parent_product_id, uncork_source_item_id, auto_uncork
     FROM inventory_items
     WHERE id = $1 AND branch_id = $2
     FOR UPDATE`,
    [inventoryItemId, branchId],
  );

  const item = itemRes.rows[0];
  if (!item) return { currentStockBase: 0, avgUnitCostBase: 0 };

  let currentStockBase = Number(item.current_stock_base);
  let avgUnitCostBase = Number(item.avg_unit_cost_base);

  if (!item.auto_uncork || item.base_unit !== "ml" || currentStockBase >= requiredBase) {
    return { currentStockBase, avgUnitCostBase };
  }

  // Gather candidate sealed containers
  const candRes = await client.query<{
    id: string;
    current_stock_base: string;
    container_volume_base: string;
  }>(
    `SELECT id, current_stock_base::text, container_volume_base::text
     FROM inventory_items
     WHERE branch_id = $1
       AND is_active = true
       AND base_unit = 'unit'
       AND container_volume_base > 0
       AND current_stock_base >= 1
       AND id <> $2
       AND (
         id = $3::uuid
         OR ($4::uuid IS NOT NULL AND parent_product_id = $4::uuid)
       )
     ORDER BY (CASE WHEN id = $3::uuid THEN 0 ELSE 1 END) ASC,
              container_volume_base DESC`,
    [branchId, inventoryItemId, item.uncork_source_item_id, item.parent_product_id],
  );

  let deficit = Math.round((requiredBase - Math.max(0, currentStockBase)) * 1000) / 1000;
  for (const cand of candRes.rows) {
    if (deficit <= 0) break;
    const availUnits = Math.floor(Number(cand.current_stock_base));
    const vol = Number(cand.container_volume_base);
    if (availUnits <= 0 || !(vol > 0)) continue;

    const unitsToOpen = Math.min(availUnits, Math.ceil(deficit / vol));
    if (unitsToOpen <= 0) continue;

    const res = await uncorkSealedToOpen(client, {
      branchId,
      sourceItemId: cand.id,
      targetOpenItemId: inventoryItemId,
      units: unitsToOpen,
      createdBy,
      reasonPrefix: "Auto-destape barra",
      referenceType,
      referenceId,
    });
    currentStockBase = res.targetStockAfter;
    avgUnitCostBase = res.targetAvgCostAfter;
    deficit = Math.round((deficit - res.volumeAddedBase) * 1000) / 1000;
  }

  return { currentStockBase, avgUnitCostBase };
}
