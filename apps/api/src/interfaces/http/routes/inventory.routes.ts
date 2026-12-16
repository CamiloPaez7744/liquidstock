import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  convertToBaseUnit,
  generateUuidV7,
  type BaseUnit,
  type DisplayUnit,
} from "@liquistock/domain";
import {
  requireBranchModulePermission,
  requireBranchRole,
} from "../../../infrastructure/auth/auth-guard.js";
import { verifySecret } from "../../../infrastructure/auth/crypto.js";
import { db, withTransaction } from "../../../infrastructure/db/pool.js";
import { uncorkSealedToOpen } from "../../../infrastructure/db/uncork-inventory.js";
import { branchHub } from "../../../infrastructure/realtime/branch-hub.js";
import {
  boundedMoneyNonNegSchema,
  boundedQtyNonNegSchema,
  boundedQtyPositiveSchema,
  isValidUuid,
  requireValidUuid,
  safeImageUrlSchema,
} from "../validation.js";

const presentationGroupEnum = z.enum([
  "vaso",
  "pinta",
  "jarra",
  "jirafa",
  "shot",
  "trago",
  "coctel",
  "botella",
  "lata",
  "combo",
  "comida",
  "otro",
]);

const purchasePresentationInputSchema = z.object({
  name: z.string().min(1).max(80),
  factorToBase: boundedQtyPositiveSchema,
  lastPurchaseCost: boundedMoneyNonNegSchema.optional().nullable(),
  isDefault: z.boolean().optional(),
});

const quickMenuPresentationSchema = z.object({
  name: z.string().min(1).max(100),
  presentationGroup: presentationGroupEnum,
  salePrice: boundedMoneyNonNegSchema,
  displayUnit: z.enum(["ml", "oz", "L", "g", "kg", "unit"]),
  displayQuantity: boundedQtyPositiveSchema,
  pourLossPercent: z.number().finite().min(0).max(100).default(0),
  fixedLossBase: z.number().finite().min(0).max(100_000).default(0),
});

const purchaseFinanceSchema = z.object({
  paymentStatus: z.enum(["none", "paid", "pending", "partial"]).default("none"),
  paymentMethodId: z.string().uuid().optional().nullable(),
  paidAmount: boundedMoneyNonNegSchema.optional(),
  supplierName: z.string().trim().max(120).optional().nullable(),
});

const createInventoryItemSchema = z
  .object({
    name: z.string().min(1).max(120),
    sku: z.string().max(60).optional().nullable(),
    baseUnit: z.enum(["ml", "g", "unit"]),
    initialStockBase: boundedQtyNonNegSchema.default(0),
    initialTotalCost: boundedMoneyNonNegSchema.default(0),
    /** Optional unit cost per 1 base unit (ml/g/unit) so reference cost is saved even when initialStockBase is 0 */
    initialUnitCostBase: boundedMoneyNonNegSchema.optional(),
    minStockBase: boundedQtyNonNegSchema.default(0),
    defaultPourLossPercent: z.number().finite().min(0).max(100).default(0),
    isKeg: z.boolean().default(false),
    userId: z.string().uuid().optional(),
    purchasePresentation: purchasePresentationInputSchema.optional(),
    purchasePresentations: z.array(purchasePresentationInputSchema).optional(),
    /** Optional one-step publish directly to the POS Menu */
    publishToMenu: z
      .object({
        categoryId: z.string().uuid().optional(),
        newCategoryName: z.string().min(1).max(60).optional(),
        productName: z.string().min(1).max(120).optional(),
        imageUrl: safeImageUrlSchema.optional().nullable(),
        editionTag: z.string().max(32).optional().nullable(),
        isAvailable: z.boolean().optional(),
        presentations: z.array(quickMenuPresentationSchema).min(1),
      })
      .optional(),
  })
  .merge(purchaseFinanceSchema);

const movementSchema = z
  .object({
    inventoryItemId: z.string().uuid(),
    movementType: z.enum(["purchase", "waste", "manual_adjustment"]),
    presentationId: z.string().uuid().optional().nullable(),
    presentationUnits: boundedQtyPositiveSchema.optional(),
    quantityBase: z.number().finite().min(-99_999_999).max(99_999_999).optional(),
    totalCost: boundedMoneyNonNegSchema.optional(),
    reason: z.string().min(1).max(200),
    userId: z.string().uuid().optional(),
  })
  .merge(purchaseFinanceSchema);

const composedIngredientSchema = z.object({
  inventoryItemId: z.string().uuid().optional(),
  createIngredient: z
    .object({
      name: z.string().min(1).max(120),
      baseUnit: z.enum(["ml", "g", "unit"]),
      initialStockBase: z.number().min(0).default(0),
      initialTotalCost: z.number().min(0).default(0),
      minStockBase: z.number().min(0).default(0),
      defaultPourLossPercent: z.number().min(0).max(100).default(0),
      purchasePresentations: z.array(purchasePresentationInputSchema).optional(),
    })
    .optional(),
  displayUnit: z.enum(["ml", "oz", "L", "g", "kg", "unit"]),
  displayQuantity: z.number().positive(),
  pourLossPercent: z.number().min(0).max(100).default(0),
  fixedLossBase: z.number().min(0).default(0),
});

const createComposedRecipeSchema = z.object({
  name: z.string().min(1).max(120),
  presentationName: z.string().min(1).max(80).default("Estándar"),
  presentationGroup: presentationGroupEnum.default("coctel"),
  salePrice: z.number().min(0),
  categoryId: z.string().uuid().optional(),
  newCategoryName: z.string().min(1).max(60).optional(),
  imageUrl: z.string().max(500).optional().nullable(),
  ingredients: z.array(composedIngredientSchema).min(1),
});

async function recordPurchaseFinancialImpact(
  client: Parameters<Parameters<typeof withTransaction>[0]>[0],
  params: {
    branchId: string;
    userId: string;
    inventoryItemId: string;
    itemName: string;
    ledgerId: string;
    totalCost: number;
    paymentStatus: "none" | "paid" | "pending" | "partial";
    paymentMethodId?: string | null;
    paidAmount?: number;
    supplierName?: string | null;
    reason?: string;
  },
): Promise<{ cashExpenseId: string | null; supplierPayableId: string | null }> {
  const {
    branchId,
    userId,
    inventoryItemId,
    itemName,
    ledgerId,
    totalCost,
    paymentStatus,
    paymentMethodId,
    paidAmount,
    supplierName,
    reason,
  } = params;
  if (paymentStatus === "none" || totalCost <= 0) {
    return { cashExpenseId: null, supplierPayableId: null };
  }

  const openShiftRes = await client.query<{ id: string }>(
    `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
    [branchId],
  );
  const shiftId = openShiftRes.rows[0]?.id ?? null;

  const actualPaid =
    paymentStatus === "paid"
      ? totalCost
      : paymentStatus === "partial"
        ? Math.min(totalCost, Math.max(0, Number(paidAmount ?? 0)))
        : 0;
  const remainingDebt = Math.max(0, Math.round((totalCost - actualPaid) * 100) / 100);

  let cashExpenseId: string | null = null;
  let supplierPayableId: string | null = null;

  if (actualPaid > 0) {
    if (!paymentMethodId) {
      throw new Error("PAYMENT_METHOD_REQUIRED");
    }
    const pmOk = await client.query(
      `SELECT 1 FROM payment_methods WHERE id = $1 AND branch_id = $2 AND is_active = true`,
      [paymentMethodId, branchId],
    );
    if (pmOk.rows.length === 0) {
      throw new Error("INVALID_PAYMENT_METHOD");
    }
    cashExpenseId = generateUuidV7();
    const desc = supplierName
      ? `Compra stock (${supplierName}): ${itemName}${reason ? ` · ${reason}` : ""}`
      : `Compra stock: ${itemName}${reason ? ` · ${reason}` : ""}`;
    await client.query(
      `INSERT INTO cash_expenses
         (id, branch_id, cash_shift_id, payment_method_id, category, description, amount, reference_type, reference_id, created_by)
       VALUES ($1, $2, $3, $4, 'insumos', $5, $6, 'inventory_purchase', $7, $8)`,
      [cashExpenseId, branchId, shiftId, paymentMethodId, desc.slice(0, 200), actualPaid, ledgerId, userId],
    );
  }

  if (remainingDebt > 0) {
    supplierPayableId = generateUuidV7();
    const cleanSupplier = supplierName?.trim() || "Proveedor sin especificar";
    const desc = `Compra stock: ${itemName}${reason ? ` · ${reason}` : ""}`;
    await client.query(
      `INSERT INTO supplier_payables
         (id, branch_id, supplier_name, description, inventory_item_id, total_amount, paid_amount, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        supplierPayableId,
        branchId,
        cleanSupplier,
        desc.slice(0, 200),
        inventoryItemId,
        totalCost,
        actualPaid,
        actualPaid > 0 ? "partial" : "pending",
        userId,
      ],
    );
    if (actualPaid > 0 && paymentMethodId) {
      await client.query(
        `INSERT INTO supplier_payments
           (id, branch_id, supplier_payable_id, payment_method_id, cash_expense_id, amount, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'Abono inicial al ingresar compra', $7)`,
        [generateUuidV7(), branchId, supplierPayableId, paymentMethodId, cashExpenseId, actualPaid, userId],
      );
    }
  }

  return { cashExpenseId, supplierPayableId };
}

export async function registerInventoryRoutes(app: FastifyInstance) {
  app.post("/api/v1/branches/:branchId/inventory/items", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "inventory", "edit");
    if (!auth) return;
    const parsed = createInventoryItemSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_INVENTORY_ITEM", issues: parsed.error.issues });
    }

    const d = parsed.data;
    const itemId = generateUuidV7();
    let createdProductId: string | null = null;
    let createdCategoryId: string | null = null;

    await withTransaction(async (client) => {
      const avgUnitCost =
        d.initialStockBase > 0 && d.initialTotalCost > 0
          ? d.initialTotalCost / d.initialStockBase
          : (d.initialUnitCostBase ?? 0);

      await client.query(
        `INSERT INTO inventory_items
           (id, branch_id, sku, name, base_unit, current_stock_base, min_stock_base, avg_unit_cost_base, default_pour_loss_pct, is_keg)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          itemId,
          branchId,
          d.sku ?? null,
          d.name,
          d.baseUnit,
          d.initialStockBase,
          d.minStockBase,
          avgUnitCost,
          d.defaultPourLossPercent,
          d.isKeg,
        ],
      );

      // Support multiple purchase formats (e.g. Unidad x1, Six-pack x6, Canasta x30)
      const purchaseList =
        d.purchasePresentations && d.purchasePresentations.length > 0
          ? d.purchasePresentations
          : d.purchasePresentation
            ? [d.purchasePresentation]
            : [];

      let defaultPurchasePresId: string | null = null;
      for (let idx = 0; idx < purchaseList.length; idx += 1) {
        const pp = purchaseList[idx]!;
        const ppId = generateUuidV7();
        const isDef = pp.isDefault ?? idx === 0;
        if (isDef || !defaultPurchasePresId) {
          defaultPurchasePresId = ppId;
        }
        const derivedFormatCost =
          pp.lastPurchaseCost !== undefined && pp.lastPurchaseCost !== null && pp.lastPurchaseCost > 0
            ? pp.lastPurchaseCost
            : avgUnitCost > 0
              ? Math.round(avgUnitCost * pp.factorToBase * 100) / 100
              : null;
        await client.query(
          `INSERT INTO purchase_presentations (id, inventory_item_id, name, factor_to_base, last_purchase_cost, is_default)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [
            ppId,
            itemId,
            pp.name.trim(),
            pp.factorToBase,
            derivedFormatCost,
            isDef,
          ],
        );
      }

      // Record opening stock in immutable inventory_ledger
      let financeResult: { cashExpenseId: string | null; supplierPayableId: string | null } = {
        cashExpenseId: null,
        supplierPayableId: null,
      };
      if (d.initialStockBase > 0) {
        const ledgerId = generateUuidV7();
        await client.query(
          `INSERT INTO inventory_ledger (
             id, branch_id, inventory_item_id, movement_type,
             quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
             stock_after_base, unit_cost_base, reference_type,
             presentation_id, reason, created_by, idempotency_key
           ) VALUES (
             $1, $2, $3, 'purchase',
             $4, $4, 0,
             $4, $5, 'item_creation',
             $6, 'Stock inicial al crear insumo', $7, $1
           )`,
          [ledgerId, branchId, itemId, d.initialStockBase, avgUnitCost, defaultPurchasePresId, auth.userId],
        );
        if (d.initialTotalCost > 0 && d.paymentStatus !== "none") {
          financeResult = await recordPurchaseFinancialImpact(client, {
            branchId,
            userId: auth.userId,
            inventoryItemId: itemId,
            itemName: d.name,
            ledgerId,
            totalCost: d.initialTotalCost,
            paymentStatus: d.paymentStatus,
            paymentMethodId: d.paymentMethodId,
            paidAmount: d.paidAmount,
            supplierName: d.supplierName,
          });
        }
      }
      void financeResult;

      // Optional 1-step publish to POS menu (product + sellable presentations + recipes)
      if (d.publishToMenu) {
        let categoryId = d.publishToMenu.categoryId ?? null;
        if (categoryId) {
          const catOwn = await client.query(
            `SELECT 1 FROM categories WHERE id = $1 AND branch_id = $2 AND is_active = true`,
            [categoryId, branchId],
          );
          if (catOwn.rows.length === 0) throw new Error("INVALID_CATEGORY");
        }
        if (!categoryId && d.publishToMenu.newCategoryName) {
          categoryId = generateUuidV7();
          createdCategoryId = categoryId;
          const maxSort = await client.query<{ next_sort: number }>(
            `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort FROM categories WHERE branch_id = $1`,
            [branchId],
          );
          await client.query(
            `INSERT INTO categories (id, branch_id, name, color_token, sort_order)
             VALUES ($1, $2, $3, 'cyan', $4)`,
            [categoryId, branchId, d.publishToMenu.newCategoryName, maxSort.rows[0]?.next_sort ?? 10],
          );
        }

        if (!categoryId) {
          throw new Error("CATEGORY_REQUIRED_FOR_MENU");
        }

        createdProductId = generateUuidV7();
        const productName = d.publishToMenu.productName ?? d.name;
        const cleanEditionTag = d.publishToMenu.editionTag?.trim() || null;
        const nextProdSort = await client.query<{ next_sort: number }>(
          `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort
           FROM menu_products WHERE branch_id = $1 AND category_id = $2`,
          [branchId, categoryId],
        );
        await client.query(
          `INSERT INTO menu_products
             (id, branch_id, category_id, name, short_label, image_url, edition_tag, product_kind, is_available, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'standard', $8, $9)`,
          [
            createdProductId,
            branchId,
            categoryId,
            productName,
            productName.slice(0, 14),
            d.publishToMenu.imageUrl ?? null,
            cleanEditionTag,
            d.publishToMenu.isAvailable ?? true,
            nextProdSort.rows[0]?.next_sort ?? 1,
          ],
        );

        let sortOrder = 1;
        for (const pres of d.publishToMenu.presentations) {
          const presId = generateUuidV7();
          const qtyBase = convertToBaseUnit(
            pres.displayQuantity,
            pres.displayUnit as DisplayUnit,
            d.baseUnit as BaseUnit,
          );

          await client.query(
            `INSERT INTO product_presentations
               (id, branch_id, menu_product_id, name, short_label, presentation_group, sale_price, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              presId,
              branchId,
              createdProductId,
              pres.name,
              pres.name.slice(0, 14),
              pres.presentationGroup,
              pres.salePrice,
              sortOrder++,
            ],
          );

          await client.query(
            `INSERT INTO presentation_recipes
               (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              generateUuidV7(),
              presId,
              itemId,
              pres.displayUnit,
              pres.displayQuantity,
              qtyBase,
              pres.pourLossPercent,
              pres.fixedLossBase,
            ],
          );
        }
      }
    });

    branchHub.broadcast({
      type: "INVENTORY_UPDATED",
      branchId,
      originDeviceId: "admin",
      timestamp: new Date().toISOString(),
      payload: { itemId, createdProductId },
    });
    if (createdProductId) {
      branchHub.broadcast({
        type: "CATALOG_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { createdProductId, createdCategoryId },
      });
    }

    return reply.status(201).send({ id: itemId, createdProductId, createdCategoryId });
  });

  // Add an additional purchase format (e.g. Unidad x1, Six-pack x6, Canasta x30, Libra 500g) to an existing inventory item
  app.post(
    "/api/v1/branches/:branchId/inventory/items/:itemId/purchase-presentations",
    async (request, reply) => {
      const { branchId, itemId } = request.params as { branchId: string; itemId: string };
      if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, itemId, "Insumo")) {
        return;
      }
      const auth = await requireBranchModulePermission(request, reply, branchId, "inventory", "edit");
      if (!auth) return;

      const parsed = purchasePresentationInputSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: "INVALID_PURCHASE_PRESENTATION", issues: parsed.error.issues });
      }

      const itemCheck = await db.query(
        `SELECT 1 FROM inventory_items WHERE id = $1 AND branch_id = $2`,
        [itemId, branchId],
      );
      if (itemCheck.rows.length === 0) {
        return reply.status(404).send({ error: "INVENTORY_ITEM_NOT_FOUND" });
      }

      const id = generateUuidV7();
      const d = parsed.data;
      await db.query(
        `INSERT INTO purchase_presentations (id, inventory_item_id, name, factor_to_base, last_purchase_cost, is_default)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, itemId, d.name.trim(), d.factorToBase, d.lastPurchaseCost ?? null, d.isDefault ?? false],
      );

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { itemId, purchasePresentationId: id },
      });

      return reply.status(201).send({ id });
    },
  );

  // Admin full edit of an inventory item (name, SKU, min stock, pour loss %, keg flag, avg unit cost)
  app.patch("/api/v1/branches/:branchId/inventory/items/:itemId", async (request, reply) => {
    const { branchId, itemId } = request.params as { branchId: string; itemId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, itemId, "Insumo")) {
      return;
    }
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        sku: z.string().trim().max(60).optional().nullable(),
        minStockBase: boundedQtyNonNegSchema.optional(),
        defaultPourLossPercent: z.number().finite().min(0).max(100).optional(),
        isKeg: z.boolean().optional(),
        avgUnitCostBase: boundedMoneyNonNegSchema.optional(),
        containerLabel: z.string().trim().max(60).optional().nullable(),
        containerVolumeBase: boundedQtyPositiveSchema.optional().nullable(),
        uncorkSourceItemId: z.string().uuid().optional().nullable(),
        autoUncork: z.boolean().optional(),
        syncLinkedProductName: z.boolean().optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_INVENTORY_PATCH",
        message: "Verifica los datos del insumo.",
        issues: parsed.error.issues,
      });
    }

    const d = parsed.data;
    const hasSku = Object.prototype.hasOwnProperty.call(d, "sku");
    const hasContainerLabel = Object.prototype.hasOwnProperty.call(d, "containerLabel");
    const hasContainerVol = Object.prototype.hasOwnProperty.call(d, "containerVolumeBase");
    const hasUncorkSource = Object.prototype.hasOwnProperty.call(d, "uncorkSourceItemId");
    try {
      const updated = await withTransaction(async (client) => {
        const res = await client.query<{ id: string; name: string }>(
          `UPDATE inventory_items
           SET name = COALESCE($3, name),
               sku = CASE WHEN $4::boolean THEN $5 ELSE sku END,
               min_stock_base = COALESCE($6, min_stock_base),
               default_pour_loss_pct = COALESCE($7, default_pour_loss_pct),
               is_keg = COALESCE($8, is_keg),
               avg_unit_cost_base = COALESCE($9, avg_unit_cost_base),
               container_label = CASE WHEN $10::boolean THEN $11 ELSE container_label END,
               container_volume_base = CASE WHEN $12::boolean THEN $13 ELSE container_volume_base END,
               uncork_source_item_id = CASE WHEN $14::boolean THEN $15::uuid ELSE uncork_source_item_id END,
               auto_uncork = COALESCE($16, auto_uncork),
               updated_at = now()
           WHERE id = $1 AND branch_id = $2 AND is_active = true
           RETURNING id, name`,
          [
            itemId,
            branchId,
            d.name ?? null,
            hasSku,
            hasSku ? (d.sku?.trim() || null) : null,
            d.minStockBase ?? null,
            d.defaultPourLossPercent ?? null,
            d.isKeg ?? null,
            d.avgUnitCostBase ?? null,
            hasContainerLabel,
            hasContainerLabel ? (d.containerLabel?.trim() || null) : null,
            hasContainerVol,
            hasContainerVol ? (d.containerVolumeBase ?? null) : null,
            hasUncorkSource,
            hasUncorkSource ? (d.uncorkSourceItemId ?? null) : null,
            d.autoUncork ?? null,
          ],
        );
        if (!res.rows[0]) return null;

        if (d.syncLinkedProductName && d.name) {
          await client.query(
            `UPDATE menu_products mp
             SET name = $3, short_label = $4, updated_at = now()
             WHERE mp.branch_id = $2
               AND mp.is_active = true
               AND mp.product_kind = 'standard'
               AND EXISTS (
                 SELECT 1
                 FROM product_presentations pp
                 JOIN presentation_recipes pr ON pr.presentation_id = pp.id
                 WHERE pp.menu_product_id = mp.id AND pr.inventory_item_id = $1
               )
               AND NOT EXISTS (
                 SELECT 1
                 FROM product_presentations pp
                 JOIN presentation_recipes pr ON pr.presentation_id = pp.id
                 WHERE pp.menu_product_id = mp.id AND pr.inventory_item_id <> $1
               )`,
            [itemId, branchId, d.name, d.name.slice(0, 14)],
          );
        }
        return res.rows[0];
      });

      if (!updated) {
        return reply.status(404).send({ error: "INVENTORY_ITEM_NOT_FOUND" });
      }

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { action: "INVENTORY_ITEM_UPDATED", itemId },
      });
      if (d.syncLinkedProductName) {
        branchHub.broadcast({
          type: "CATALOG_UPDATED",
          branchId,
          originDeviceId: "admin",
          timestamp: new Date().toISOString(),
          payload: { action: "PRODUCT_NAME_SYNCED", itemId },
        });
      }
      return updated;
    } catch (err: unknown) {
      const pgCode =
        typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (pgCode === "23505") {
        return reply.status(409).send({
          error: "DUPLICATE_SKU",
          message: "Ya existe otro insumo con ese código SKU en esta sucursal.",
        });
      }
      throw err;
    }
  });

  // Admin edit of a purchase format (e.g. fix Canasta x30 -> x24 or rename)
  app.patch(
    "/api/v1/branches/:branchId/inventory/items/:itemId/purchase-presentations/:ppId",
    async (request, reply) => {
      const { branchId, itemId, ppId } = request.params as {
        branchId: string;
        itemId: string;
        ppId: string;
      };
      if (
        !requireValidUuid(reply, branchId, "Sucursal") ||
        !requireValidUuid(reply, itemId, "Insumo") ||
        !requireValidUuid(reply, ppId, "Formato de compra")
      ) {
        return;
      }
      const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
      if (!auth) return;

      const parsed = purchasePresentationInputSchema.partial().safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({ error: "INVALID_PURCHASE_PRESENTATION_PATCH" });
      }

      const d = parsed.data;
      const res = await db.query(
        `UPDATE purchase_presentations pp
         SET name = COALESCE($4, pp.name),
             factor_to_base = COALESCE($5, pp.factor_to_base),
             last_purchase_cost = CASE WHEN $6::boolean THEN $7 ELSE pp.last_purchase_cost END,
             is_default = COALESCE($8, pp.is_default)
         FROM inventory_items ii
         WHERE pp.id = $1 AND pp.inventory_item_id = $2
           AND ii.id = pp.inventory_item_id AND ii.branch_id = $3
         RETURNING pp.id`,
        [
          ppId,
          itemId,
          branchId,
          d.name?.trim() ?? null,
          d.factorToBase ?? null,
          d.lastPurchaseCost !== undefined,
          d.lastPurchaseCost ?? null,
          d.isDefault ?? null,
        ],
      );
      if (res.rows.length === 0) {
        return reply.status(404).send({ error: "PURCHASE_PRESENTATION_NOT_FOUND" });
      }

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { itemId, purchasePresentationId: ppId },
      });
      return { id: ppId };
    },
  );

  // Admin delete of an unused purchase format
  app.delete(
    "/api/v1/branches/:branchId/inventory/items/:itemId/purchase-presentations/:ppId",
    async (request, reply) => {
      const { branchId, itemId, ppId } = request.params as {
        branchId: string;
        itemId: string;
        ppId: string;
      };
      if (
        !requireValidUuid(reply, branchId, "Sucursal") ||
        !requireValidUuid(reply, itemId, "Insumo") ||
        !requireValidUuid(reply, ppId, "Formato de compra")
      ) {
        return;
      }
      const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
      if (!auth) return;

      const usedInLedger = await db.query(
        `SELECT 1 FROM inventory_ledger WHERE presentation_id = $1 LIMIT 1`,
        [ppId],
      );
      if (usedInLedger.rows.length > 0) {
        return reply.status(409).send({
          error: "PURCHASE_PRESENTATION_IN_USE",
          message:
            "Este formato ya fue usado en compras del Kardex y no se puede borrar; puedes renombrarlo o cambiar su factor.",
        });
      }

      const res = await db.query(
        `DELETE FROM purchase_presentations pp
         USING inventory_items ii
         WHERE pp.id = $1 AND pp.inventory_item_id = $2
           AND ii.id = pp.inventory_item_id AND ii.branch_id = $3
         RETURNING pp.id`,
        [ppId, itemId, branchId],
      );
      if (res.rows.length === 0) {
        return reply.status(404).send({ error: "PURCHASE_PRESENTATION_NOT_FOUND" });
      }

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { itemId, deletedPurchasePresentationId: ppId },
      });
      return { deleted: true, id: ppId };
    },
  );

  // Admin password-protected delete (safe soft-archive preserving historical sales & immutable Kardex!)
  app.post("/api/v1/branches/:branchId/inventory/items/:itemId/delete", async (request, reply) => {
    const { branchId, itemId } = request.params as { branchId: string; itemId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, itemId, "Insumo")) {
      return;
    }
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = z
      .object({
        adminPassword: z.string().min(1, "Ingresa tu contraseña de administrador."),
        deleteLinkedProducts: z.boolean().default(true),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_DELETE_REQUEST",
        message: parsed.error.issues[0]?.message ?? "Ingresa tu contraseña de administrador.",
      });
    }

    const userRes = await db.query<{ password_hash: string | null }>(
      `SELECT password_hash FROM users WHERE id = $1`,
      [auth.userId],
    );
    const passwordOk = await verifySecret(
      parsed.data.adminPassword,
      userRes.rows[0]?.password_hash,
    );
    if (!passwordOk) {
      return reply.status(401).send({
        error: "INVALID_ADMIN_PASSWORD",
        message: "Contraseña de administrador incorrecta.",
      });
    }

    const result = await withTransaction(async (client) => {
      const itemRes = await client.query<{ id: string; name: string }>(
        `SELECT id, name FROM inventory_items WHERE id = $1 AND branch_id = $2 AND is_active = true FOR UPDATE`,
        [itemId, branchId],
      );
      const item = itemRes.rows[0];
      if (!item) return null;

      let archivedProductsCount = 0;
      if (parsed.data.deleteLinkedProducts) {
        // Archive menu products whose presentations depend on this inventory item
        const linkedProds = await client.query<{ id: string }>(
          `SELECT DISTINCT mp.id
           FROM menu_products mp
           JOIN product_presentations pp ON pp.menu_product_id = mp.id
           JOIN presentation_recipes pr ON pr.presentation_id = pp.id
           WHERE mp.branch_id = $2 AND mp.is_active = true AND pr.inventory_item_id = $1`,
          [itemId, branchId],
        );
        const prodIds = linkedProds.rows.map((r) => r.id);
        archivedProductsCount = prodIds.length;

        if (prodIds.length > 0) {
          await client.query(
            `UPDATE product_presentations
             SET is_active = false, is_available = false, updated_at = now()
             WHERE menu_product_id = ANY($1::uuid[]) AND branch_id = $2`,
            [prodIds, branchId],
          );
          await client.query(
            `UPDATE menu_products
             SET is_active = false, is_available = false, updated_at = now()
             WHERE id = ANY($1::uuid[]) AND branch_id = $2`,
            [prodIds, branchId],
          );
          await client.query(
            `UPDATE combo_templates
             SET is_active = false
             WHERE branch_id = $2 AND scope_type = 'product' AND target_id = ANY($1::uuid[])`,
            [prodIds, branchId],
          );
        }
      }

      // Soft-archive the inventory item (preserves immutable inventory_ledger & historical KPIs)
      await client.query(
        `UPDATE inventory_items
         SET is_active = false, sku = NULL, updated_at = now()
         WHERE id = $1 AND branch_id = $2`,
        [itemId, branchId],
      );

      return { id: itemId, name: item.name, archivedProductsCount };
    });

    if (!result) {
      return reply.status(404).send({ error: "INVENTORY_ITEM_NOT_FOUND", message: "Insumo no encontrado." });
    }

    branchHub.broadcast({
      type: "INVENTORY_UPDATED",
      branchId,
      originDeviceId: "admin",
      timestamp: new Date().toISOString(),
      payload: { action: "INVENTORY_ITEM_DELETED", ...result },
    });
    branchHub.broadcast({
      type: "CATALOG_UPDATED",
      branchId,
      originDeviceId: "admin",
      timestamp: new Date().toISOString(),
      payload: { action: "INVENTORY_ITEM_DELETED", ...result },
    });

    return { deleted: true, ...result };
  });

  // Create a composed multi-ingredient product (Cocktails like Margarita/Mojito, Special Coffees like Latte/Carajillo)
  // Supports linking existing inventory items OR creating missing ingredients inline in the same ACID transaction!
  app.post("/api/v1/branches/:branchId/recipes/composed", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "inventory", "edit");
    if (!auth) return;

    const parsed = createComposedRecipeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "INVALID_COMPOSED_RECIPE", issues: parsed.error.issues });
    }

    const d = parsed.data;
    const productId = generateUuidV7();
    const presentationId = generateUuidV7();
    const createdIngredientIds: string[] = [];

    try {
      await withTransaction(async (client) => {
        let categoryId = d.categoryId ?? null;
        if (categoryId) {
          const catOwn = await client.query(
            `SELECT 1 FROM categories WHERE id = $1 AND branch_id = $2 AND is_active = true`,
            [categoryId, branchId],
          );
          if (catOwn.rows.length === 0) throw new Error("INVALID_CATEGORY");
        }
        if (!categoryId && d.newCategoryName) {
          // Reuse existing category with same name if present
          const existingCat = await client.query<{ id: string }>(
            `SELECT id FROM categories WHERE branch_id = $1 AND lower(name) = lower($2) LIMIT 1`,
            [branchId, d.newCategoryName.trim()],
          );
          if (existingCat.rows[0]?.id) {
            categoryId = existingCat.rows[0].id;
          } else {
            categoryId = generateUuidV7();
            const maxSort = await client.query<{ next_sort: number }>(
              `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort FROM categories WHERE branch_id = $1`,
              [branchId],
            );
            await client.query(
              `INSERT INTO categories (id, branch_id, name, color_token, sort_order)
               VALUES ($1, $2, $3, 'cyan', $4)`,
              [categoryId, branchId, d.newCategoryName.trim(), maxSort.rows[0]?.next_sort ?? 10],
            );
          }
        }
        if (!categoryId) throw new Error("CATEGORY_REQUIRED");

        await client.query(
          `INSERT INTO menu_products
             (id, branch_id, category_id, name, short_label, image_url, product_kind, is_available)
           VALUES ($1, $2, $3, $4, $5, $6, 'standard', true)`,
          [
            productId,
            branchId,
            categoryId,
            d.name.trim(),
            d.name.trim().slice(0, 16),
            d.imageUrl ?? null,
          ],
        );

        await client.query(
          `INSERT INTO product_presentations
             (id, branch_id, menu_product_id, name, short_label, presentation_group, sale_price, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
          [
            presentationId,
            branchId,
            productId,
            d.presentationName.trim(),
            d.presentationName.trim().slice(0, 14),
            d.presentationGroup,
            d.salePrice,
          ],
        );

        for (const ing of d.ingredients) {
          let targetInvId = ing.inventoryItemId ?? null;
          let targetBaseUnit: BaseUnit | null = null;

          if (targetInvId) {
            const invRes = await client.query<{ base_unit: BaseUnit }>(
              `SELECT base_unit FROM inventory_items WHERE id = $1 AND branch_id = $2`,
              [targetInvId, branchId],
            );
            targetBaseUnit = invRes.rows[0]?.base_unit ?? null;
            if (!targetBaseUnit) throw new Error("INGREDIENT_NOT_FOUND");
          } else if (ing.createIngredient) {
            const ci = ing.createIngredient;
            targetInvId = generateUuidV7();
            targetBaseUnit = ci.baseUnit;
            createdIngredientIds.push(targetInvId);

            const avgCost =
              ci.initialStockBase > 0 && ci.initialTotalCost > 0
                ? ci.initialTotalCost / ci.initialStockBase
                : 0;

            await client.query(
              `INSERT INTO inventory_items
                 (id, branch_id, name, base_unit, current_stock_base, min_stock_base, avg_unit_cost_base, default_pour_loss_pct, is_keg)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, false)`,
              [
                targetInvId,
                branchId,
                ci.name.trim(),
                ci.baseUnit,
                ci.initialStockBase,
                ci.minStockBase,
                avgCost,
                ci.defaultPourLossPercent,
              ],
            );

            const ppList = ci.purchasePresentations ?? [];
            let firstPpId: string | null = null;
            for (let i = 0; i < ppList.length; i += 1) {
              const pp = ppList[i]!;
              const ppId = generateUuidV7();
              if (i === 0) firstPpId = ppId;
              await client.query(
                `INSERT INTO purchase_presentations (id, inventory_item_id, name, factor_to_base, last_purchase_cost, is_default)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [ppId, targetInvId, pp.name.trim(), pp.factorToBase, pp.lastPurchaseCost ?? null, i === 0],
              );
            }

            if (ci.initialStockBase > 0) {
              const ledgerId = generateUuidV7();
              await client.query(
                `INSERT INTO inventory_ledger (
                   id, branch_id, inventory_item_id, movement_type,
                   quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
                   stock_after_base, unit_cost_base, reference_type,
                   presentation_id, reason, created_by, idempotency_key
                 ) VALUES (
                   $1, $2, $3, 'purchase',
                   $4, $4, 0,
                   $4, $5, 'item_creation',
                   $6, 'Stock inicial al crear receta compuesta', $7, $1
                 )`,
                [ledgerId, branchId, targetInvId, ci.initialStockBase, avgCost, firstPpId, auth.userId],
              );
            }
          } else {
            throw new Error("INGREDIENT_REQUIRED");
          }

          const qtyBase = convertToBaseUnit(
            ing.displayQuantity,
            ing.displayUnit as DisplayUnit,
            targetBaseUnit,
          );

          await client.query(
            `INSERT INTO presentation_recipes
               (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              generateUuidV7(),
              presentationId,
              targetInvId,
              ing.displayUnit,
              ing.displayQuantity,
              qtyBase,
              ing.pourLossPercent,
              ing.fixedLossBase,
            ],
          );
        }
      });
    } catch (err) {
      return reply.status(400).send({
        error: "COMPOSED_RECIPE_FAILED",
        message: err instanceof Error ? err.message : "No se pudo crear la receta compuesta",
      });
    }

    branchHub.broadcast({
      type: "INVENTORY_UPDATED",
      branchId,
      originDeviceId: "admin",
      timestamp: new Date().toISOString(),
      payload: { createdIngredientIds },
    });
    branchHub.broadcast({
      type: "CATALOG_UPDATED",
      branchId,
      originDeviceId: "admin",
      timestamp: new Date().toISOString(),
      payload: { productId, presentationId },
    });

    return reply.status(201).send({ productId, presentationId, createdIngredientIds });
  });

  // Record purchase (by keg/bottle/pack/tray presentation OR free base quantity), waste, or manual stock adjustment
  app.post("/api/v1/branches/:branchId/inventory/movements", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "inventory", "edit");
    if (!auth) return;
    const parsed = movementSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_MOVEMENT", issues: parsed.error.issues });
    }

    const d = parsed.data;
    const result = await withTransaction(async (client) => {
      const invRes = await client.query<{
        name: string;
        current_stock_base: string;
        avg_unit_cost_base: string;
      }>(
        `SELECT name, current_stock_base::text, avg_unit_cost_base::text
         FROM inventory_items
         WHERE id = $1 AND branch_id = $2
         FOR UPDATE`,
        [d.inventoryItemId, branchId],
      );
      const inv = invRes.rows[0];
      if (!inv) throw new Error("INVENTORY_ITEM_NOT_FOUND");

      let deltaBase = 0;
      if (d.presentationId && d.presentationUnits) {
        // Strictly ensure the purchase presentation belongs to THIS inventory item AND THIS branch
        const presRes = await client.query<{ factor_to_base: string }>(
          `SELECT pp.factor_to_base::text
           FROM purchase_presentations pp
           JOIN inventory_items ii ON ii.id = pp.inventory_item_id
           WHERE pp.id = $1 AND pp.inventory_item_id = $2 AND ii.branch_id = $3`,
          [d.presentationId, d.inventoryItemId, branchId],
        );
        const factor = Number(presRes.rows[0]?.factor_to_base ?? "0");
        if (factor <= 0) throw new Error("PRESENTATION_NOT_FOUND");
        deltaBase = Math.round(factor * d.presentationUnits * 1000) / 1000;
      } else if (d.quantityBase !== undefined && d.quantityBase !== 0) {
        deltaBase = Math.round(d.quantityBase * 1000) / 1000;
      } else {
        throw new Error("QUANTITY_REQUIRED");
      }

      if (d.movementType === "purchase" && deltaBase <= 0) {
        throw new Error("PURCHASE_QUANTITY_MUST_BE_POSITIVE");
      }
      if (d.movementType === "waste" && deltaBase > 0) {
        deltaBase = -deltaBase;
      }

      const prevStock = Number(inv.current_stock_base);
      const prevAvgCost = Number(inv.avg_unit_cost_base);
      const nextStock = Math.round((prevStock + deltaBase) * 1000) / 1000;

      let nextAvgCost = prevAvgCost;
      let unitCostThisMovement = prevAvgCost;
      if (d.movementType === "purchase" && deltaBase > 0 && d.totalCost !== undefined) {
        unitCostThisMovement = d.totalCost / deltaBase;
        const totalValue = Math.max(0, prevStock) * prevAvgCost + d.totalCost;
        const totalQty = Math.max(0, prevStock) + deltaBase;
        nextAvgCost = totalQty > 0 ? totalValue / totalQty : unitCostThisMovement;
      }

      await client.query(
        `UPDATE inventory_items
         SET current_stock_base = $2,
             avg_unit_cost_base = $3,
             updated_at = now()
         WHERE id = $1`,
        [d.inventoryItemId, nextStock, nextAvgCost],
      );

      // Remember exact per-pack purchase cost for auto-calculating future restocks!
      if (
        d.movementType === "purchase" &&
        d.presentationId &&
        d.presentationUnits &&
        d.presentationUnits > 0 &&
        d.totalCost !== undefined &&
        d.totalCost > 0
      ) {
        const perPackCost = Math.round((d.totalCost / d.presentationUnits) * 100) / 100;
        await client.query(
          `UPDATE purchase_presentations
           SET last_purchase_cost = $2
           WHERE id = $1 AND inventory_item_id = $3`,
          [d.presentationId, perPackCost, d.inventoryItemId],
        );
      }

      const ledgerId = generateUuidV7();
      await client.query(
        `INSERT INTO inventory_ledger (
           id, branch_id, inventory_item_id, movement_type,
           quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
           stock_after_base, unit_cost_base, reference_type,
           presentation_id, reason, created_by, idempotency_key
         ) VALUES (
           $1, $2, $3, $4,
           $5, $6, $7,
           $8, $9, 'manual_movement',
           $10, $11, $12, $1
         )`,
        [
          ledgerId,
          branchId,
          d.inventoryItemId,
          d.movementType,
          deltaBase,
          d.movementType === "waste" ? 0 : deltaBase,
          d.movementType === "waste" ? Math.abs(deltaBase) : 0,
          nextStock,
          unitCostThisMovement,
          d.presentationId ?? null,
          d.reason,
          auth.userId,
        ],
      );

      let financeImpact: { cashExpenseId: string | null; supplierPayableId: string | null } = {
        cashExpenseId: null,
        supplierPayableId: null,
      };
      if (d.movementType === "purchase" && (d.totalCost ?? 0) > 0 && d.paymentStatus !== "none") {
        financeImpact = await recordPurchaseFinancialImpact(client, {
          branchId,
          userId: auth.userId,
          inventoryItemId: d.inventoryItemId,
          itemName: inv.name,
          ledgerId,
          totalCost: d.totalCost ?? 0,
          paymentStatus: d.paymentStatus,
          paymentMethodId: d.paymentMethodId,
          paidAmount: d.paidAmount,
          supplierName: d.supplierName,
          reason: d.reason,
        });
      }

      return { ledgerId, nextStock, deltaBase, ...financeImpact };
    });

    branchHub.broadcast({
      type: "INVENTORY_UPDATED",
      branchId,
      originDeviceId: "admin",
      timestamp: new Date().toISOString(),
      payload: result,
    });
    if (result.cashExpenseId || result.supplierPayableId) {
      branchHub.broadcast({
        type: "SHIFT_UPDATED",
        branchId,
        originDeviceId: "inventory",
        timestamp: new Date().toISOString(),
        payload: { action: "STOCK_PURCHASE_FINANCE", ...result },
      });
    }

    return reply.status(201).send(result);
  });

  // Strictly Admin-only password-verified physical stock count correction (creates immutable manual_adjustment ledger row)
  app.post("/api/v1/branches/:branchId/inventory/items/:itemId/reconcile", async (request, reply) => {
    const { branchId, itemId } = request.params as { branchId: string; itemId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, itemId, "Insumo")) {
      return;
    }
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = z
      .object({
        targetStockBase: boundedQtyNonNegSchema,
        reason: z.string().trim().min(3, "Escribe el motivo del ajuste (mín. 3 caracteres).").max(200),
        adminPassword: z.string().min(1, "Ingresa tu contraseña de administrador."),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_RECONCILE_INPUT",
        message: parsed.error.issues[0]?.message ?? "Revisa el stock real, el motivo y tu contraseña.",
        issues: parsed.error.issues,
      });
    }

    const userRes = await db.query<{ password_hash: string | null }>(
      `SELECT password_hash FROM users WHERE id = $1`,
      [auth.userId],
    );
    const passwordOk = await verifySecret(
      parsed.data.adminPassword,
      userRes.rows[0]?.password_hash,
    );
    if (!passwordOk) {
      return reply.status(401).send({
        error: "INVALID_ADMIN_PASSWORD",
        message: "Contraseña de administrador incorrecta.",
      });
    }

    const d = parsed.data;
    try {
      const result = await withTransaction(async (client) => {
        const invRes = await client.query<{
          name: string;
          current_stock_base: string;
          avg_unit_cost_base: string;
        }>(
          `SELECT name, current_stock_base::text, avg_unit_cost_base::text
           FROM inventory_items
           WHERE id = $1 AND branch_id = $2 AND is_active = true
           FOR UPDATE`,
          [itemId, branchId],
        );
        const inv = invRes.rows[0];
        if (!inv) {
          throw new Error("INVENTORY_ITEM_NOT_FOUND");
        }

        const previousStockBase = Math.round(Number(inv.current_stock_base) * 1000) / 1000;
        const nextStockBase = Math.round(d.targetStockBase * 1000) / 1000;
        const deltaBase = Math.round((nextStockBase - previousStockBase) * 1000) / 1000;

        if (Math.abs(deltaBase) < 0.001) {
          throw new Error("NO_STOCK_CHANGE");
        }

        await client.query(
          `UPDATE inventory_items
           SET current_stock_base = $2,
               updated_at = now()
           WHERE id = $1`,
          [itemId, nextStockBase],
        );

        const ledgerId = generateUuidV7();
        const reasonText = `[Cuadre físico Admin] ${d.reason}`.slice(0, 200);
        await client.query(
          `INSERT INTO inventory_ledger (
             id, branch_id, inventory_item_id, movement_type,
             quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
             stock_after_base, unit_cost_base, reference_type,
             presentation_id, reason, created_by, idempotency_key
           ) VALUES (
             $1, $2, $3, 'manual_adjustment',
             $4, $4, 0,
             $5, $6, 'admin_stock_reconciliation',
             NULL, $7, $8, $1
           )`,
          [
            ledgerId,
            branchId,
            itemId,
            deltaBase,
            nextStockBase,
            Number(inv.avg_unit_cost_base),
            reasonText,
            auth.userId,
          ],
        );

        return {
          ledgerId,
          inventoryItemId: itemId,
          itemName: inv.name,
          previousStockBase,
          nextStockBase,
          deltaBase,
        };
      });

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { action: "ADMIN_STOCK_RECONCILED", ...result },
      });

      return reply.status(200).send(result);
    } catch (err) {
      const code = err instanceof Error ? err.message : "";
      if (code === "INVENTORY_ITEM_NOT_FOUND") {
        return reply.status(404).send({ error: "INVENTORY_ITEM_NOT_FOUND", message: "Insumo no encontrado." });
      }
      if (code === "NO_STOCK_CHANGE") {
        return reply.status(400).send({
          error: "NO_STOCK_CHANGE",
          message: "La cantidad ingresada es igual al stock actual.",
        });
      }
      throw err;
    }
  });

  app.get("/api/v1/branches/:branchId/inventory/ledger", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "inventory", "edit");
    if (!auth) return;

    const query = request.query as { limit?: string; offset?: string; itemId?: string };
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 10));
    const offset = Math.max(0, Number(query.offset) || 0);
    const itemId = query.itemId?.trim() || null;
    if (itemId && !isValidUuid(itemId)) {
      return reply.status(400).send({ error: "INVALID_UUID", message: "itemId inválido." });
    }

    const [res, countRes] = await Promise.all([
      db.query(
        `SELECT il.id, il.inventory_item_id AS "inventoryItemId", ii.name AS "itemName",
                ii.base_unit AS "baseUnit", il.movement_type AS "movementType",
                il.quantity_delta_base::float8 AS "quantityDeltaBase",
                il.nominal_qty_base::float8 AS "nominalQtyBase",
                il.pour_loss_qty_base::float8 AS "pourLossQtyBase",
                il.stock_after_base::float8 AS "stockAfterBase",
                il.reason, u.full_name AS "createdByName", il.created_at AS "createdAt"
         FROM inventory_ledger il
         JOIN inventory_items ii ON ii.id = il.inventory_item_id
         JOIN users u ON u.id = il.created_by
         WHERE il.branch_id = $1
           AND ($4::uuid IS NULL OR il.inventory_item_id = $4::uuid)
         ORDER BY il.created_at DESC
         LIMIT $2 OFFSET $3`,
        [branchId, limit, offset, itemId],
      ),
      db.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
         FROM inventory_ledger il
         WHERE il.branch_id = $1
           AND ($2::uuid IS NULL OR il.inventory_item_id = $2::uuid)`,
        [branchId, itemId],
      ),
    ]);

    const total = Number(countRes.rows[0]?.cnt ?? "0");
    return {
      entries: res.rows,
      total,
      offset,
      limit,
      hasMore: offset + res.rows.length < total,
    };
  });

  // Create ONE master POS product with independent per-container sub-stocks (e.g. Media / Botella / Litro)
  // plus optional open bar pool (ml) for Shots/Tragos with manual & auto-uncork + optional extra mixers!
  const multiContainerExtraRecipeSchema = z.object({
    inventoryItemId: z.string().uuid(),
    displayUnit: z.enum(["ml", "oz", "L", "g", "kg", "unit"]),
    displayQuantity: boundedQtyPositiveSchema,
    pourLossPercent: z.number().finite().min(0).max(100).default(0),
    fixedLossBase: z.number().finite().min(0).max(100_000).default(0),
  });

  const multiContainerEntrySchema = z.object({
    containerLabel: z.string().trim().min(1).max(80),
    presentationGroup: presentationGroupEnum.default("botella"),
    salePrice: boundedMoneyNonNegSchema,
    containerVolumeMl: boundedQtyPositiveSchema.optional().nullable(),
    initialStockUnits: boundedQtyNonNegSchema.default(0),
    initialTotalCost: boundedMoneyNonNegSchema.default(0),
    unitPurchaseCost: boundedMoneyNonNegSchema.optional(),
    minStockUnits: boundedQtyNonNegSchema.default(0),
    purchaseFormats: z.array(purchasePresentationInputSchema).optional(),
    extraRecipes: z.array(multiContainerExtraRecipeSchema).optional(),
  });

  const multiContainerProductSchema = z
    .object({
      productName: z.string().trim().min(1).max(120),
      categoryId: z.string().uuid().optional(),
      newCategoryName: z.string().trim().min(1).max(60).optional(),
      imageUrl: safeImageUrlSchema.optional().nullable(),
      editionTag: z.string().trim().max(32).optional().nullable(),
      isAvailable: z.boolean().default(true),
      containers: z.array(multiContainerEntrySchema).min(1),
      shotsPool: z
        .object({
          enabled: z.boolean().default(false),
          initialOpenMl: boundedQtyNonNegSchema.default(0),
          minOpenMl: boundedQtyNonNegSchema.default(150),
          defaultPourLossPercent: z.number().finite().min(0).max(100).default(2),
          autoUncork: z.boolean().default(true),
          preferredContainerIndex: z.number().int().min(0).optional(),
          presentations: z.array(quickMenuPresentationSchema).default([]),
        })
        .optional(),
    })
    .merge(purchaseFinanceSchema);

  app.post(
    "/api/v1/branches/:branchId/inventory/multi-container-product",
    async (request, reply) => {
      const { branchId } = request.params as { branchId: string };
      if (!requireValidUuid(reply, branchId, "Sucursal")) return;
      const auth = await requireBranchModulePermission(request, reply, branchId, "inventory", "edit");
      if (!auth) return;

      const parsed = multiContainerProductSchema.safeParse(request.body);
      if (!parsed.success) {
        return reply.status(400).send({
          error: "INVALID_MULTI_CONTAINER_PRODUCT",
          message: "Verifica el nombre, envases y precios del producto.",
          issues: parsed.error.issues,
        });
      }

      const d = parsed.data;
      const productId = generateUuidV7();
      let createdCategoryId: string | null = null;
      const createdContainerItemIds: string[] = [];
      let openPoolItemId: string | null = null;

      try {
        await withTransaction(async (client) => {
          // 1) Resolve or create category
          let catId = d.categoryId;
          if (!catId && d.newCategoryName?.trim()) {
            const existingCat = await client.query<{ id: string }>(
              `SELECT id FROM categories WHERE branch_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
              [branchId, d.newCategoryName.trim()],
            );
            if (existingCat.rows[0]) {
              catId = existingCat.rows[0].id;
            } else {
              catId = generateUuidV7();
              createdCategoryId = catId;
              await client.query(
                `INSERT INTO categories (id, branch_id, name, color_token, sort_order)
                 VALUES ($1, $2, $3, 'amber', (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM categories WHERE branch_id = $2))`,
                [catId, branchId, d.newCategoryName.trim()],
              );
            }
          }
          if (!catId) {
            const firstCat = await client.query<{ id: string }>(
              `SELECT id FROM categories WHERE branch_id = $1 ORDER BY sort_order ASC LIMIT 1`,
              [branchId],
            );
            if (firstCat.rows[0]) {
              catId = firstCat.rows[0].id;
            } else {
              catId = generateUuidV7();
              createdCategoryId = catId;
              await client.query(
                `INSERT INTO categories (id, branch_id, name, color_token, sort_order)
                 VALUES ($1, $2, 'Licores', 'amber', 1)`,
                [catId, branchId],
              );
            }
          }

          // 2) Create ONE master POS product
          await client.query(
            `INSERT INTO menu_products
               (id, branch_id, category_id, name, short_label, image_url, edition_tag, product_kind, is_available, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'standard', $8,
                     (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM menu_products WHERE branch_id = $2))`,
            [
              productId,
              branchId,
              catId,
              d.productName,
              d.productName.slice(0, 18),
              d.imageUrl ?? null,
              d.editionTag?.trim() || null,
              d.isAvailable,
            ],
          );

          let sortOrder = 0;
          const totalInitialPurchaseCost = d.containers.reduce(
            (sum, c) => sum + (c.initialStockUnits > 0 ? c.initialTotalCost : 0),
            0,
          );
          let remainingPaidAllocation =
            d.paymentStatus === "partial" ? Math.max(0, d.paidAmount ?? 0) : 0;

          // 3) Create independent inventory_item + purchase_presentations + menu presentation for each container
          for (const cont of d.containers) {
            const invItemId = generateUuidV7();
            createdContainerItemIds.push(invItemId);
            const avgUnitCost =
              cont.initialStockUnits > 0 && cont.initialTotalCost > 0
                ? cont.initialTotalCost / cont.initialStockUnits
                : (cont.unitPurchaseCost ?? 0);
            const fullInvName = `${d.productName} · ${cont.containerLabel}`;

            await client.query(
              `INSERT INTO inventory_items
                 (id, branch_id, name, base_unit, current_stock_base, min_stock_base,
                  avg_unit_cost_base, default_pour_loss_pct, is_keg,
                  parent_product_id, container_label, container_volume_base, auto_uncork)
               VALUES ($1, $2, $3, 'unit', $4, $5, $6, 0, false, $7, $8, $9, false)`,
              [
                invItemId,
                branchId,
                fullInvName,
                cont.initialStockUnits,
                cont.minStockUnits,
                avgUnitCost,
                productId,
                cont.containerLabel,
                cont.containerVolumeMl ?? null,
              ],
            );

            // Purchase formats (default Unidad x1 + any boxes)
            const formats =
              cont.purchaseFormats && cont.purchaseFormats.length > 0
                ? cont.purchaseFormats
                : [{ name: `Unidad (${cont.containerLabel})`, factorToBase: 1, isDefault: true }];
            for (let i = 0; i < formats.length; i++) {
              const pf = formats[i]!;
              await client.query(
                `INSERT INTO purchase_presentations
                   (id, inventory_item_id, name, factor_to_base, last_purchase_cost, is_default)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [
                  generateUuidV7(),
                  invItemId,
                  pf.name.trim(),
                  pf.factorToBase,
                  pf.lastPurchaseCost ??
                    (avgUnitCost > 0
                      ? Math.round(avgUnitCost * pf.factorToBase * 100) / 100
                      : null),
                  pf.isDefault ?? i === 0,
                ],
              );
            }

            if (cont.initialStockUnits > 0) {
              const ledgerId = generateUuidV7();
              await client.query(
                `INSERT INTO inventory_ledger (
                   id, branch_id, inventory_item_id, movement_type,
                   quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
                   stock_after_base, unit_cost_base, reference_type, reason, created_by, idempotency_key
                 ) VALUES ($1, $2, $3, 'purchase', $4, $4, 0, $4, $5, 'purchase', 'Stock inicial por envase', $6, $7)`,
                [
                  ledgerId,
                  branchId,
                  invItemId,
                  cont.initialStockUnits,
                  avgUnitCost,
                  auth.userId,
                  generateUuidV7(),
                ],
              );

              if (cont.initialTotalCost > 0 && d.paymentStatus !== "none") {
                let paidForThis = d.paidAmount;
                if (d.paymentStatus === "partial" && totalInitialPurchaseCost > 0) {
                  paidForThis = Math.min(cont.initialTotalCost, remainingPaidAllocation);
                  remainingPaidAllocation = Math.max(0, remainingPaidAllocation - paidForThis);
                }
                await recordPurchaseFinancialImpact(client, {
                  branchId,
                  userId: auth.userId,
                  inventoryItemId: invItemId,
                  itemName: fullInvName,
                  ledgerId,
                  totalCost: cont.initialTotalCost,
                  paymentStatus: d.paymentStatus,
                  paymentMethodId: d.paymentMethodId,
                  paidAmount: paidForThis,
                  supplierName: d.supplierName,
                  reason: `Compra inicial: ${fullInvName}`,
                });
              }
            }

            // Create POS presentation linked to THIS container's stock (+ optional mixers!)
            const presId = generateUuidV7();
            await client.query(
              `INSERT INTO product_presentations
                 (id, branch_id, menu_product_id, name, short_label, presentation_group, sale_price, sort_order)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                presId,
                branchId,
                productId,
                cont.containerLabel,
                cont.containerLabel.slice(0, 14),
                cont.presentationGroup,
                cont.salePrice,
                sortOrder++,
              ],
            );

            await client.query(
              `INSERT INTO presentation_recipes
                 (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
               VALUES ($1, $2, $3, 'unit', 1, 1, 0, 0)`,
              [generateUuidV7(), presId, invItemId],
            );

            // Optional extra mixers/companions included in this presentation (e.g. Botella + 2 Sodas)
            for (const extra of cont.extraRecipes ?? []) {
              const extraInvRes = await client.query<{ base_unit: BaseUnit }>(
                `SELECT base_unit FROM inventory_items WHERE id = $1 AND branch_id = $2`,
                [extra.inventoryItemId, branchId],
              );
              const extraUnit = extraInvRes.rows[0]?.base_unit;
              if (!extraUnit) throw new Error("EXTRA_INGREDIENT_NOT_FOUND");
              const qtyBase = convertToBaseUnit(extra.displayQuantity, extra.displayUnit, extraUnit);
              await client.query(
                `INSERT INTO presentation_recipes
                   (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                  generateUuidV7(),
                  presId,
                  extra.inventoryItemId,
                  extra.displayUnit,
                  extra.displayQuantity,
                  qtyBase,
                  extra.pourLossPercent,
                  extra.fixedLossBase,
                ],
              );
            }
          }

          // 4) Optional open bar pool (ml) for Shots / Tragos / Cócteles
          if (d.shotsPool?.enabled) {
            openPoolItemId = generateUuidV7();
            const prefIdx = d.shotsPool.preferredContainerIndex;
            const preferredSourceId =
              prefIdx !== undefined && createdContainerItemIds[prefIdx]
                ? createdContainerItemIds[prefIdx]!
                : (createdContainerItemIds[createdContainerItemIds.length - 1] ?? null);

            // Estimate initial cost per ml from preferred container if available
            const prefCont =
              prefIdx !== undefined ? d.containers[prefIdx] : d.containers[d.containers.length - 1];
            const estUnitCostMl =
              prefCont &&
              prefCont.initialStockUnits > 0 &&
              prefCont.initialTotalCost > 0 &&
              (prefCont.containerVolumeMl ?? 0) > 0
                ? prefCont.initialTotalCost / prefCont.initialStockUnits / prefCont.containerVolumeMl!
                : 0;

            const openName = `${d.productName} · Barra / Abierto`;
            await client.query(
              `INSERT INTO inventory_items
                 (id, branch_id, name, base_unit, current_stock_base, min_stock_base,
                  avg_unit_cost_base, default_pour_loss_pct, is_keg,
                  parent_product_id, container_label, uncork_source_item_id, auto_uncork)
               VALUES ($1, $2, $3, 'ml', $4, $5, $6, $7, false, $8, 'Barra / Abierto', $9, $10)`,
              [
                openPoolItemId,
                branchId,
                openName,
                d.shotsPool.initialOpenMl,
                d.shotsPool.minOpenMl,
                estUnitCostMl,
                d.shotsPool.defaultPourLossPercent,
                productId,
                preferredSourceId,
                d.shotsPool.autoUncork,
              ],
            );

            if (d.shotsPool.initialOpenMl > 0) {
              await client.query(
                `INSERT INTO inventory_ledger (
                   id, branch_id, inventory_item_id, movement_type,
                   quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
                   stock_after_base, unit_cost_base, reference_type, reason, created_by, idempotency_key
                 ) VALUES ($1, $2, $3, 'purchase', $4, $4, 0, $4, $5, 'purchase', 'Saldo inicial abierto en barra', $6, $7)`,
                [
                  generateUuidV7(),
                  branchId,
                  openPoolItemId,
                  d.shotsPool.initialOpenMl,
                  estUnitCostMl,
                  auth.userId,
                  generateUuidV7(),
                ],
              );
            }

            for (const sp of d.shotsPool.presentations) {
              const presId = generateUuidV7();
              const qtyBase = convertToBaseUnit(sp.displayQuantity, sp.displayUnit, "ml");
              await client.query(
                `INSERT INTO product_presentations
                   (id, branch_id, menu_product_id, name, short_label, presentation_group, sale_price, sort_order)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                  presId,
                  branchId,
                  productId,
                  sp.name,
                  sp.name.slice(0, 14),
                  sp.presentationGroup,
                  sp.salePrice,
                  sortOrder++,
                ],
              );
              await client.query(
                `INSERT INTO presentation_recipes
                   (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [
                  generateUuidV7(),
                  presId,
                  openPoolItemId,
                  sp.displayUnit,
                  sp.displayQuantity,
                  qtyBase,
                  sp.pourLossPercent,
                  sp.fixedLossBase,
                ],
              );
            }
          }
        });
      } catch (err) {
        if (err instanceof Error && err.message === "EXTRA_INGREDIENT_NOT_FOUND") {
          return reply.status(400).send({
            error: "EXTRA_INGREDIENT_NOT_FOUND",
            message: "Uno de los mezcladores/acompañamientos seleccionados no existe en inventario.",
          });
        }
        throw err;
      }

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { createdProductId: productId, createdContainerItemIds, openPoolItemId },
      });
      branchHub.broadcast({
        type: "CATALOG_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { createdProductId: productId, createdCategoryId },
      });

      return reply.status(201).send({
        createdProductId: productId,
        createdCategoryId,
        containerItemIds: createdContainerItemIds,
        openPoolItemId,
      });
    },
  );

  // Manual "Destapar a Barra" — converts N sealed containers (unit) into open bar stock (ml)
  app.post("/api/v1/branches/:branchId/inventory/uncork", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "inventory", "edit");
    if (!auth) return;

    const parsed = z
      .object({
        sourceItemId: z.string().uuid(),
        targetOpenItemId: z.string().uuid(),
        units: z.number().int().min(1).max(100).default(1),
        reason: z.string().trim().max(120).optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_UNCORK_REQUEST",
        message: "Selecciona un envase sellado y la cantidad a destapar.",
        issues: parsed.error.issues,
      });
    }

    try {
      const result = await withTransaction(async (client) =>
        uncorkSealedToOpen(client, {
          branchId,
          sourceItemId: parsed.data.sourceItemId,
          targetOpenItemId: parsed.data.targetOpenItemId,
          units: parsed.data.units,
          createdBy: auth.userId,
          reasonPrefix: parsed.data.reason?.trim() || "Destape manual a barra",
        }),
      );

      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { ...result },
      });

      return reply.status(201).send(result);
    } catch (err) {
      const code = err instanceof Error ? err.message : "UNCORK_FAILED";
      const friendly: Record<string, string> = {
        UNCORK_SOURCE_NOT_FOUND: "El envase sellado no existe o está inactivo.",
        UNCORK_TARGET_NOT_FOUND: "El saldo abierto de barra no existe.",
        UNCORK_SOURCE_MUST_BE_UNIT: "El origen del destape debe manejarse por unidades (envases).",
        UNCORK_TARGET_MUST_BE_ML: "El destino del destape debe manejarse en ml (Barra / Abierto).",
        UNCORK_SOURCE_MISSING_VOLUME: "Configura primero el contenido en ml de este envase.",
        UNCORK_INSUFFICIENT_SEALED_STOCK: "No hay suficientes envases sellados en stock para destapar.",
      };
      if (friendly[code]) {
        return reply.status(400).send({ error: code, message: friendly[code] });
      }
      throw err;
    }
  });
}
