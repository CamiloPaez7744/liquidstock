import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  convertToBaseUnit,
  generateUuidV7,
  resolveBranchRolePermissions,
  type BaseUnit,
  type BranchRolePermissions,
  type DisplayUnit,
} from "@liquistock/domain";
import {
  requireAuth,
  requireBranchAnyModulePermission,
  requireBranchModulePermission,
  requireBranchRole,
} from "../../../infrastructure/auth/auth-guard.js";
import { verifySecret } from "../../../infrastructure/auth/crypto.js";
import { db, type DbClient, withTransaction } from "../../../infrastructure/db/pool.js";
import {
  CloudinaryUploadError,
  isCloudinaryConfigured,
  uploadImageToCloudinary,
} from "../../../infrastructure/media/cloudinary.js";
import { branchHub } from "../../../infrastructure/realtime/branch-hub.js";
import {
  boundedMoneyNonNegSchema,
  boundedQtyNonNegSchema,
  boundedQtyPositiveSchema,
  hhmmTimeSchema,
  isoDateOnlySchema,
  matchesImageMagicBytes,
  requireValidUuid,
  safeImageUrlSchema,
} from "../validation.js";

async function assertBelongsToBranch(
  client: DbClient,
  table: "categories" | "allies" | "menu_products" | "product_presentations",
  id: string,
  branchId: string,
): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM ${table} WHERE id = $1 AND branch_id = $2 LIMIT 1`,
    [id, branchId],
  );
  return res.rows.length > 0;
}

const moduleAccessLevelSchema = z.enum(["none", "view", "edit"]);
const roleModulePermissionsPatchSchema = z
  .object({
    pos: moduleAccessLevelSchema.optional(),
    inventory: moduleAccessLevelSchema.optional(),
    cash: moduleAccessLevelSchema.optional(),
    finance: moduleAccessLevelSchema.optional(),
    kpis: moduleAccessLevelSchema.optional(),
    settings: moduleAccessLevelSchema.optional(),
    users: moduleAccessLevelSchema.optional(),
  })
  .optional();

const branchRolePermissionsPatchSchema = z.object({
  cashier: roleModulePermissionsPatchSchema,
  waiter: roleModulePermissionsPatchSchema,
});

const settingsSchema = z.object({
  enableTables: z.boolean().optional(),
  enableSplitAccounts: z.boolean().optional(),
  enableCreditAccounts: z.boolean().optional(),
  enableAllies: z.boolean().optional(),
  enablePromotions: z.boolean().optional(),
  enableFoamLossFormula: z.boolean().optional(),
  hideOutOfStockInPos: z.boolean().optional(),
  autoHideClosedAllies: z.boolean().optional(),
  allowCloseShiftWithOpenTables: z.boolean().optional(),
  staffPricingMode: z.enum(["catalog", "discount_pct", "cost"]).optional(),
  staffDiscountPct: z.number().finite().min(0).max(100).optional(),
});

const productCreateSchema = z.object({
  categoryId: z.string().uuid(),
  name: z.string().min(1).max(120),
  shortLabel: z.string().max(30).optional().nullable(),
  imageUrl: safeImageUrlSchema.optional().nullable(),
  editionTag: z.string().max(32).optional().nullable(),
  productKind: z.enum(["standard", "combo", "third_party_ally"]).default("standard"),
  allyId: z.string().uuid().optional().nullable(),
  availableFrom: hhmmTimeSchema.optional().nullable().or(z.literal("")),
  availableUntil: hhmmTimeSchema.optional().nullable().or(z.literal("")),
  isAvailable: z.boolean().default(true),
});

const recipeInputSchema = z.object({
  inventoryItemId: z.string().uuid(),
  displayUnit: z.enum(["ml", "oz", "L", "g", "kg", "unit"]),
  displayQuantity: boundedQtyPositiveSchema,
  pourLossPercent: z.number().finite().min(0).max(100).default(0),
  fixedLossBase: z.number().finite().min(0).max(100_000).default(0),
});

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

const presentationCreateSchema = z.object({
  menuProductId: z.string().uuid(),
  name: z.string().min(1).max(100),
  shortLabel: z.string().max(24).optional().nullable(),
  presentationGroup: presentationGroupEnum,
  imageUrl: safeImageUrlSchema.optional().nullable(),
  salePrice: boundedMoneyNonNegSchema,
  allyId: z.string().uuid().optional().nullable(),
  allyPayoutAmount: boundedMoneyNonNegSchema.default(0),
  isAvailable: z.boolean().default(true),
  recipes: z.array(recipeInputSchema).default([]),
  /** Optional: automatically create an independent unit-based sub-stock for this container presentation */
  createIndependentStock: z
    .object({
      containerLabel: z.string().trim().min(1).max(80).optional(),
      containerVolumeMl: boundedQtyPositiveSchema.optional().nullable(),
      initialStockUnits: boundedQtyNonNegSchema.default(0),
      initialTotalCost: boundedMoneyNonNegSchema.default(0),
      minStockUnits: boundedQtyNonNegSchema.default(0),
    })
    .optional(),
});

const operatingScheduleSlotSchema = z.object({
  daysOfWeek: z.array(z.number().int().min(1).max(7)).default([1, 2, 3, 4, 5, 6, 7]),
  openTime: hhmmTimeSchema,
  closeTime: hhmmTimeSchema,
  validFrom: isoDateOnlySchema.optional().nullable(),
  validUntil: isoDateOnlySchema.optional().nullable(),
  label: z.string().max(60).optional().nullable(),
});

const allyPatchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  contactPhone: z.string().max(40).optional().nullable(),
  openTime: hhmmTimeSchema.optional().nullable(),
  closeTime: hhmmTimeSchema.optional().nullable(),
  operatingDays: z.array(z.number().int().min(1).max(7)).optional().nullable(),
  operatingSchedules: z.array(operatingScheduleSlotSchema).optional(),
  isTemporarilyClosed: z.boolean().optional(),
});

const promoConfigSchema = z
  .object({
    buyQty: z.number().int().min(2).max(100).optional(),
    payQty: z.number().int().min(0).max(99).optional(),
    percent: z.number().finite().min(0).max(100).optional(),
    fixedAmount: boundedMoneyNonNegSchema.optional(),
    fixedUnitPrice: boundedMoneyNonNegSchema.optional(),
    minQuantity: z.number().int().min(1).max(1000).optional(),
    presentationGroups: z.array(presentationGroupEnum).optional(),
    presentationNames: z.array(z.string().trim().min(1).max(100)).optional(),
  })
  .refine(
    (cfg) => cfg.buyQty === undefined || cfg.payQty === undefined || cfg.payQty < cfg.buyQty,
    "payQty debe ser menor que buyQty.",
  );

const promoCreateSchema = z.object({
  name: z.string().min(1).max(120),
  ruleType: z.enum(["bxgy", "percentage_discount", "fixed_discount", "fixed_price"]),
  scopeType: z.enum(["category", "product", "presentation", "order"]),
  applicationMode: z.enum(["automatic", "manual_at_checkout"]).default("automatic"),
  targetId: z.string().uuid().optional().nullable(),
  daysOfWeek: z.array(z.number().int().min(1).max(7)).optional().nullable(),
  startTime: hhmmTimeSchema.optional().nullable().or(z.literal("")),
  endTime: hhmmTimeSchema.optional().nullable().or(z.literal("")),
  validFrom: isoDateOnlySchema.optional().nullable().or(z.literal("")),
  validUntil: isoDateOnlySchema.optional().nullable().or(z.literal("")),
  config: promoConfigSchema.default({}),
  priority: z.number().int().min(0).max(10_000).default(50),
  isActive: z.boolean().default(true),
});

const customerSchema = z.object({
  fullName: z.string().trim().min(1).max(120),
  nickname: z.string().max(80).optional().nullable(),
  phone: z.string().max(40).optional().nullable(),
  creditStatus: z.enum(["standard", "whitelist_credit", "blacklist_blocked"]).default("standard"),
  creditLimit: boundedMoneyNonNegSchema.optional().nullable(),
  statusReason: z.string().max(240).optional().nullable(),
});

const categoryCreateSchema = z.object({
  name: z.string().min(1).max(60),
  colorToken: z.enum(["cyan", "amber", "magenta", "emerald"]).default("cyan"),
});

const allyCreateSchema = z.object({
  name: z.string().min(1).max(120),
  contactPhone: z.string().max(40).optional().nullable(),
  openTime: hhmmTimeSchema.default("12:00"),
  closeTime: hhmmTimeSchema.default("23:00"),
  operatingDays: z.array(z.number().int().min(1).max(7)).default([1, 2, 3, 4, 5, 6, 7]),
  operatingSchedules: z.array(operatingScheduleSlotSchema).optional(),
});

const comboFixedRecipeInputSchema = z.object({
  inventoryItemId: z.string().uuid(),
  displayUnit: z.enum(["ml", "oz", "L", "g", "kg", "unit"]),
  displayQuantity: boundedQtyPositiveSchema,
});

const comboTemplateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  shortLabel: z.string().trim().max(60).optional().nullable(),
  scopeType: z.enum(["category", "product"]),
  targetId: z.string().uuid(),
  presentationGroup: presentationGroupEnum,
  presentationName: z.string().trim().max(100).optional().nullable(),
  baseQuantity: z.number().int().min(1).max(20).default(1),
  companionType: z.enum(["ally", "house", "both"]).default("ally"),
  pricingMode: z.enum(["fixed_price", "add_on_price"]).default("fixed_price"),
  priceValue: boundedMoneyNonNegSchema,
  allyId: z.string().uuid().optional().nullable(),
  allyPayoutAmount: boundedMoneyNonNegSchema.default(0),
  fixedRecipes: z.array(comboFixedRecipeInputSchema).default([]),
  eventTag: z.string().trim().max(40).optional().nullable(),
  validFrom: isoDateOnlySchema.optional().nullable().or(z.literal("")),
  validUntil: isoDateOnlySchema.optional().nullable().or(z.literal("")),
  daysOfWeek: z.array(z.number().int().min(1).max(7)).optional().nullable(),
  startTime: hhmmTimeSchema.optional().nullable().or(z.literal("")),
  endTime: hhmmTimeSchema.optional().nullable().or(z.literal("")),
  isActive: z.boolean().default(true),
});

const comboCreateSchema = z.object({
  name: z.string().min(1).max(120),
  presentationLabel: z.string().min(1).max(100).optional(),
  categoryId: z.string().uuid().optional(),
  newCategoryName: z.string().min(1).max(60).optional(),
  imageUrl: safeImageUrlSchema.optional().nullable(),
  salePrice: boundedMoneyNonNegSchema,
  allyId: z.string().uuid().optional().nullable(),
  allyPayoutAmount: boundedMoneyNonNegSchema.default(0),
  recipes: z.array(recipeInputSchema).default([]),
});

function broadcastCatalogChange(branchId: string, action: string) {
  branchHub.broadcast({
    type: "CATALOG_UPDATED",
    branchId,
    originDeviceId: "admin",
    timestamp: new Date().toISOString(),
    payload: { action },
  });
}

export async function registerAdminCatalogRoutes(app: FastifyInstance, uploadDir: string) {
  // Upload product/brand image (only admins or users with catalog/inventory/settings edit permission + magic byte check)
  app.post("/api/v1/uploads/image", async (request, reply) => {
    const auth = await requireAuth(request, reply);
    if (!auth) return;

    let canUpload = auth.isSuperAdmin || auth.memberships.some((m) => m.role === "admin");
    if (!canUpload && auth.memberships.length > 0) {
      const branchIds = auth.memberships.map((m) => m.branchId);
      const permRows = await db.query<{ id: string; role_permissions: Partial<BranchRolePermissions> | null }>(
        `SELECT id, role_permissions FROM branches WHERE id = ANY($1::uuid[])`,
        [branchIds],
      );
      for (const m of auth.memberships) {
        const row = permRows.rows.find((r) => r.id === m.branchId);
        const perms = resolveBranchRolePermissions(row?.role_permissions ?? null)[m.role];
        if (perms.inventory === "edit" || perms.settings === "edit" || perms.users === "edit") {
          canUpload = true;
          break;
        }
      }
    }
    if (!canUpload) {
      return reply.status(403).send({
        error: "INSUFFICIENT_UPLOAD_PERMISSION",
        message: "No tienes permisos de edición de catálogo o perfil para subir imágenes.",
      });
    }

    const file = await request.file();
    if (!file) {
      return reply.status(400).send({ error: "NO_FILE_UPLOADED" });
    }
    const allowed = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
    if (!allowed.has(file.mimetype)) {
      return reply.status(400).send({ error: "UNSUPPORTED_IMAGE_TYPE" });
    }

    const buffer = await file.toBuffer();
    if (!matchesImageMagicBytes(buffer, file.mimetype)) {
      return reply.status(400).send({
        error: "INVALID_IMAGE_CONTENT",
        message: "El archivo no corresponde a una imagen válida (PNG, JPG, WebP o GIF).",
      });
    }

    const ext = file.mimetype.split("/")[1]?.replace("jpeg", "jpg") ?? "png";
    const filename = `${generateUuidV7()}.${ext}`;

    if (isCloudinaryConfigured()) {
      try {
        const secureUrl = await uploadImageToCloudinary(buffer, file.mimetype, filename);
        return { imageUrl: secureUrl, storage: "cloudinary" };
      } catch (err) {
        request.log.error({ err }, "Cloudinary upload failed");
        const detail =
          err instanceof CloudinaryUploadError
            ? `Cloudinary (${err.httpStatus}): ${err.cloudinaryReason}`
            : err instanceof Error && err.message
              ? err.message.slice(0, 140)
              : "Error de conexión con Cloudinary";
        return reply.status(502).send({
          error: "IMAGE_UPLOAD_FAILED",
          message: `No se pudo subir la imagen a Cloudinary. ${detail}`,
        });
      }
    }

    const destPath = path.join(uploadDir, filename);
    await fs.writeFile(destPath, buffer);
    return { imageUrl: `/uploads/${filename}`, storage: "local" };
  });

  // Add dining table to branch (Admin only)
  app.post("/api/v1/branches/:branchId/tables", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "users", "edit");
    if (!auth) return;

    const parsed = z
      .object({ label: z.string().trim().min(1).max(40), zone: z.string().trim().min(1).max(40).default("Salón") })
      .safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "INVALID_TABLE" });

    const id = generateUuidV7();
    const maxSort = await db.query<{ next_sort: number }>(
      `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort FROM dining_tables WHERE branch_id = $1`,
      [branchId],
    );
    try {
      await db.query(
        `INSERT INTO dining_tables (id, branch_id, label, zone, sort_order) VALUES ($1, $2, $3, $4, $5)`,
        [id, branchId, parsed.data.label.trim(), parsed.data.zone.trim(), maxSort.rows[0]?.next_sort ?? 1],
      );
    } catch (err: unknown) {
      const pgCode = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (pgCode === "23505") {
        return reply.status(409).send({
          error: "TABLE_LABEL_EXISTS",
          message: "Ya existe una mesa con ese nombre en esta sucursal.",
        });
      }
      throw err;
    }
    broadcastCatalogChange(branchId, "TABLE_CREATED");
    return reply.status(201).send({ id });
  });

  app.patch("/api/v1/branches/:branchId/tables/:tableId", async (request, reply) => {
    const { branchId, tableId } = request.params as { branchId: string; tableId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, tableId, "Mesa")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "pos", requiredLevel: "edit" },
      { moduleId: "users", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        label: z.string().trim().min(1).max(40).optional(),
        zone: z.string().trim().min(1).max(40).optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_TABLE_PATCH",
        message: "Ingresa un nombre válido (1 a 40 caracteres).",
      });
    }

    try {
      const res = await db.query<{ id: string; label: string; zone: string }>(
        `UPDATE dining_tables
         SET label = COALESCE($3, label),
             zone = COALESCE($4, zone)
         WHERE id = $1 AND branch_id = $2 AND is_active = true
         RETURNING id, label, zone`,
        [tableId, branchId, parsed.data.label ?? null, parsed.data.zone ?? null],
      );
      if (res.rows.length === 0) return reply.status(404).send({ error: "TABLE_NOT_FOUND" });

      broadcastCatalogChange(branchId, "TABLE_UPDATED");
      return res.rows[0];
    } catch (err: unknown) {
      const pgCode = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
      if (pgCode === "23505") {
        return reply.status(409).send({
          error: "TABLE_LABEL_EXISTS",
          message: "Ya existe otra mesa con ese nombre en esta sucursal.",
        });
      }
      throw err;
    }
  });

  app.delete("/api/v1/branches/:branchId/tables/:tableId", async (request, reply) => {
    const { branchId, tableId } = request.params as { branchId: string; tableId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, tableId, "Mesa")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "users", "edit");
    if (!auth) return;

    const openCheck = await db.query(
      `SELECT 1 FROM table_sessions WHERE dining_table_id = $1 AND branch_id = $2 AND status = 'open' LIMIT 1`,
      [tableId, branchId],
    );
    if (openCheck.rows.length > 0) {
      return reply.status(409).send({
        error: "TABLE_HAS_OPEN_SESSION",
        message: "Esta mesa tiene una cuenta abierta. Cóbrala o ciérrala antes de eliminarla.",
      });
    }

    const usedBefore = await db.query(
      `SELECT 1 FROM table_sessions WHERE dining_table_id = $1 AND branch_id = $2 LIMIT 1`,
      [tableId, branchId],
    );
    const res =
      usedBefore.rows.length > 0
        ? await db.query(
            `UPDATE dining_tables SET is_active = false WHERE id = $1 AND branch_id = $2 RETURNING id`,
            [tableId, branchId],
          )
        : await db.query(
            `DELETE FROM dining_tables WHERE id = $1 AND branch_id = $2 RETURNING id`,
            [tableId, branchId],
          );

    if (res.rows.length === 0) return reply.status(404).send({ error: "TABLE_NOT_FOUND" });

    broadcastCatalogChange(branchId, "TABLE_DELETED");
    return { deleted: true, id: tableId };
  });

  // Add payment method label to branch (Admin only)
  const paymentFeeTypeSchema = z.enum(["none", "percentage", "fixed", "percentage_plus_fixed"]);
  const normalizePaymentMethodFees = (
    feeType: z.infer<typeof paymentFeeTypeSchema>,
    feePercent: number,
    feeFixedAmount: number,
  ) => ({
    feeType,
    feePercent:
      feeType === "percentage" || feeType === "percentage_plus_fixed"
        ? Math.round(Math.max(0, Math.min(100, feePercent)) * 1000) / 1000
        : 0,
    feeFixedAmount:
      feeType === "fixed" || feeType === "percentage_plus_fixed"
        ? Math.round(Math.max(0, feeFixedAmount) * 100) / 100
        : 0,
  });

  app.post("/api/v1/branches/:branchId/payment-methods", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "users", "edit");
    if (!auth) return;

    const parsed = z
      .object({
        name: z.string().min(1).max(40),
        countsAsPhysicalCash: z.boolean().default(false),
        feeType: paymentFeeTypeSchema.default("none"),
        feePercent: z.number().finite().min(0).max(100).default(0),
        feeFixedAmount: boundedMoneyNonNegSchema.default(0),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD", issues: parsed.error.issues });

    const normalizedFees = normalizePaymentMethodFees(
      parsed.data.feeType,
      parsed.data.feePercent,
      parsed.data.feeFixedAmount,
    );

    const id = generateUuidV7();
    const code = parsed.data.name
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9]+/g, "_")
      .slice(0, 18);
    const maxSort = await db.query<{ next_sort: number }>(
      `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort FROM payment_methods WHERE branch_id = $1`,
      [branchId],
    );
    await db.query(
      `INSERT INTO payment_methods (
         id, branch_id, name, code, counts_as_physical_cash,
         fee_type, fee_percent, fee_fixed_amount, sort_order
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        id,
        branchId,
        parsed.data.name.trim(),
        `${code}_${id.slice(-4).toUpperCase()}`,
        parsed.data.countsAsPhysicalCash,
        normalizedFees.feeType,
        normalizedFees.feePercent,
        normalizedFees.feeFixedAmount,
        maxSort.rows[0]?.next_sort ?? 10,
      ],
    );
    broadcastCatalogChange(branchId, "PAYMENT_METHOD_CREATED");
    return reply.status(201).send({ id, ...normalizedFees });
  });

  app.patch("/api/v1/branches/:branchId/payment-methods/:paymentMethodId", async (request, reply) => {
    const { branchId, paymentMethodId } = request.params as {
      branchId: string;
      paymentMethodId: string;
    };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, paymentMethodId, "Medio de pago")) {
      return;
    }
    const auth = await requireBranchModulePermission(request, reply, branchId, "users", "edit");
    if (!auth) return;

    const parsed = z
      .object({
        name: z.string().trim().min(1).max(40).optional(),
        countsAsPhysicalCash: z.boolean().optional(),
        feeType: paymentFeeTypeSchema.optional(),
        feePercent: z.number().finite().min(0).max(100).optional(),
        feeFixedAmount: boundedMoneyNonNegSchema.optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "INVALID_PAYMENT_METHOD_PATCH", issues: parsed.error.issues });

    const existing = await db.query<{
      is_internal_vault: boolean;
      fee_type: z.infer<typeof paymentFeeTypeSchema>;
      fee_percent: string;
      fee_fixed_amount: string;
    }>(
      `SELECT is_internal_vault,
              COALESCE(fee_type, 'none') AS fee_type,
              COALESCE(fee_percent, 0)::text AS fee_percent,
              COALESCE(fee_fixed_amount, 0)::text AS fee_fixed_amount
       FROM payment_methods WHERE id = $1 AND branch_id = $2 AND is_active = true`,
      [paymentMethodId, branchId],
    );
    const current = existing.rows[0];
    if (!current) return reply.status(404).send({ error: "PAYMENT_METHOD_NOT_FOUND" });
    if (current.is_internal_vault && parsed.data.countsAsPhysicalCash === true) {
      return reply.status(400).send({
        error: "VAULT_CANNOT_BE_CASH_DRAWER",
        message: "La cuenta interna de Bodega no puede marcarse como caja física de ventas.",
      });
    }

    const nextFeeType = parsed.data.feeType ?? current.fee_type;
    const nextFeePercent = parsed.data.feePercent ?? Number(current.fee_percent ?? "0");
    const nextFeeFixed = parsed.data.feeFixedAmount ?? Number(current.fee_fixed_amount ?? "0");
    const normalizedFees = current.is_internal_vault
      ? { feeType: "none" as const, feePercent: 0, feeFixedAmount: 0 }
      : normalizePaymentMethodFees(nextFeeType, nextFeePercent, nextFeeFixed);

    const res = await db.query(
      `UPDATE payment_methods
       SET name = COALESCE($3, name),
           counts_as_physical_cash = COALESCE($4, counts_as_physical_cash),
           fee_type = $5,
           fee_percent = $6,
           fee_fixed_amount = $7
       WHERE id = $1 AND branch_id = $2 AND is_active = true
       RETURNING id`,
      [
        paymentMethodId,
        branchId,
        parsed.data.name?.trim() ?? null,
        parsed.data.countsAsPhysicalCash ?? null,
        normalizedFees.feeType,
        normalizedFees.feePercent,
        normalizedFees.feeFixedAmount,
      ],
    );
    if (res.rows.length === 0) return reply.status(404).send({ error: "PAYMENT_METHOD_NOT_FOUND" });

    broadcastCatalogChange(branchId, "PAYMENT_METHOD_UPDATED");
    return { id: paymentMethodId, ...normalizedFees };
  });

  app.delete("/api/v1/branches/:branchId/payment-methods/:paymentMethodId", async (request, reply) => {
    const { branchId, paymentMethodId } = request.params as {
      branchId: string;
      paymentMethodId: string;
    };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, paymentMethodId, "Medio de pago")) {
      return;
    }
    const auth = await requireBranchModulePermission(request, reply, branchId, "users", "edit");
    if (!auth) return;

    const targetRes = await db.query<{ id: string; is_internal_vault: boolean }>(
      `SELECT id, is_internal_vault FROM payment_methods WHERE id = $1 AND branch_id = $2 AND is_active = true`,
      [paymentMethodId, branchId],
    );
    if (!targetRes.rows[0]) return reply.status(404).send({ error: "PAYMENT_METHOD_NOT_FOUND" });
    if (targetRes.rows[0].is_internal_vault) {
      return reply.status(400).send({
        error: "CANNOT_DELETE_VAULT",
        message: "La cuenta interna de Bodega es obligatoria y no se puede eliminar.",
      });
    }

    const activeCountRes = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM payment_methods
       WHERE branch_id = $1 AND is_active = true AND is_internal_vault = false`,
      [branchId],
    );
    if (Number(activeCountRes.rows[0]?.cnt ?? "0") <= 1) {
      return reply.status(400).send({
        error: "LAST_PAYMENT_METHOD",
        message: "Debe quedar al menos un medio de pago activo en la sucursal.",
      });
    }

    const usedCheck = await db.query<{ used: boolean }>(
      `SELECT (
         EXISTS (SELECT 1 FROM payments WHERE payment_method_id = $1) OR
         EXISTS (SELECT 1 FROM cash_expenses WHERE payment_method_id = $1) OR
         EXISTS (SELECT 1 FROM cash_extras WHERE payment_method_id = $1) OR
         EXISTS (SELECT 1 FROM cash_transfers WHERE from_payment_method_id = $1 OR to_payment_method_id = $1) OR
         EXISTS (SELECT 1 FROM supplier_payments WHERE payment_method_id = $1)
       ) AS used`,
      [paymentMethodId],
    );
    const res = usedCheck.rows[0]?.used
      ? await db.query(
          `UPDATE payment_methods SET is_active = false WHERE id = $1 AND branch_id = $2 RETURNING id`,
          [paymentMethodId, branchId],
        )
      : await db.query(
          `DELETE FROM payment_methods WHERE id = $1 AND branch_id = $2 RETURNING id`,
          [paymentMethodId, branchId],
        );

    if (res.rows.length === 0) return reply.status(404).send({ error: "PAYMENT_METHOD_NOT_FOUND" });

    broadcastCatalogChange(branchId, "PAYMENT_METHOD_DELETED");
    return { deleted: true, id: paymentMethodId };
  });

  // Toggle modular branch feature flags
  app.patch("/api/v1/branches/:branchId/settings", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;
    const parsed = settingsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_SETTINGS", issues: parsed.error.issues });
    }

    // Guard: prevent disabling split accounts while any table has >1 open sub-account!
    if (parsed.data.enableSplitAccounts === false) {
      const openSplitRows = await db.query<{
        table_session_id: string;
        table_label: string;
        sub_account_id: string;
        sub_label: string;
        total_amount: string;
        paid_amount: string;
        credit_amount: string;
        item_count: string;
      }>(
        `SELECT ts.id AS table_session_id,
                COALESCE(dt.label, 'Barra Rápida') AS table_label,
                sa.id AS sub_account_id,
                sa.label AS sub_label,
                sa.total_amount::text,
                sa.paid_amount::text,
                sa.credit_amount::text,
                COALESCE((
                  SELECT COUNT(*)::text FROM order_items oi
                  WHERE oi.sub_account_id = sa.id AND oi.status = 'active'
                ), '0') AS item_count
         FROM table_sessions ts
         LEFT JOIN dining_tables dt ON dt.id = ts.dining_table_id
         JOIN sub_accounts sa ON sa.table_session_id = ts.id AND sa.status = 'open'
         WHERE ts.branch_id = $1 AND ts.status = 'open'
         ORDER BY ts.opened_at ASC, sa.created_at ASC`,
        [branchId],
      );

      const bySession = new Map<
        string,
        {
          tableSessionId: string;
          tableLabel: string;
          subAccounts: Array<{
            id: string;
            label: string;
            itemCount: number;
            totalAmount: number;
            paidAmount: number;
            creditAmount: number;
          }>;
        }
      >();

      for (const row of openSplitRows.rows) {
        const entry = bySession.get(row.table_session_id) ?? {
          tableSessionId: row.table_session_id,
          tableLabel: row.table_label,
          subAccounts: [],
        };
        entry.subAccounts.push({
          id: row.sub_account_id,
          label: row.sub_label,
          itemCount: Number(row.item_count),
          totalAmount: Number(row.total_amount),
          paidAmount: Number(row.paid_amount),
          creditAmount: Number(row.credit_amount),
        });
        bySession.set(row.table_session_id, entry);
      }

      const affectedTables = Array.from(bySession.values())
        .filter((s) => s.subAccounts.length > 1)
        .map((s) => {
          const secondaryHavePayments = s.subAccounts
            .slice(1)
            .some((sa) => sa.paidAmount > 0 || sa.creditAmount > 0);
          return {
            tableSessionId: s.tableSessionId,
            tableLabel: s.tableLabel,
            openSubAccountsCount: s.subAccounts.length,
            pendingTotal: s.subAccounts.reduce(
              (acc, sa) => acc + Math.max(0, sa.totalAmount - sa.paidAmount - sa.creditAmount),
              0,
            ),
            secondaryHavePayments,
            subAccounts: s.subAccounts,
          };
        });

      if (affectedTables.length > 0) {
        const canAutoConsolidate = affectedTables.every((t) => !t.secondaryHavePayments);
        return reply.status(409).send({
          error: "SPLIT_ACCOUNTS_OPEN",
          message:
            "Hay mesas con cuentas divididas abiertas. Ciérralas o unifícalas en la cuenta principal antes de activar el modo solo mesa.",
          canAutoConsolidate,
          affectedTables,
        });
      }
    }

    const { staffPricingMode, staffDiscountPct, ...flagPatch } = parsed.data;
    const res = await db.query(
      `UPDATE branches
       SET feature_flags = COALESCE(feature_flags, '{}'::jsonb) || $2::jsonb,
           staff_pricing_mode = COALESCE($3, staff_pricing_mode),
           staff_discount_pct = COALESCE($4, staff_discount_pct)
       WHERE id = $1
       RETURNING feature_flags AS "featureFlags",
                 staff_pricing_mode AS "staffPricingMode",
                 staff_discount_pct::float8 AS "staffDiscountPct"`,
      [branchId, JSON.stringify(flagPatch), staffPricingMode ?? null, staffDiscountPct ?? null],
    );
    if (!res.rows[0]) return reply.status(404).send({ error: "BRANCH_NOT_FOUND" });

    broadcastCatalogChange(branchId, "SETTINGS_UPDATED");
    return res.rows[0];
  });

  // Atomically consolidate split sub-accounts into each table's primary account and disable split mode
  app.post("/api/v1/branches/:branchId/settings/consolidate-and-disable-splits", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;

    const result = await withTransaction(async (client) => {
      const openSubsRes = await client.query<{
        table_session_id: string;
        sub_account_id: string;
        paid_amount: string;
        credit_amount: string;
      }>(
        `SELECT ts.id AS table_session_id, sa.id AS sub_account_id,
                sa.paid_amount::text, sa.credit_amount::text
         FROM table_sessions ts
         JOIN sub_accounts sa ON sa.table_session_id = ts.id AND sa.status = 'open'
         WHERE ts.branch_id = $1 AND ts.status = 'open'
         ORDER BY ts.opened_at ASC, sa.created_at ASC`,
        [branchId],
      );

      const bySession = new Map<
        string,
        Array<{ id: string; paidAmount: number; creditAmount: number }>
      >();
      for (const r of openSubsRes.rows) {
        const list = bySession.get(r.table_session_id) ?? [];
        list.push({
          id: r.sub_account_id,
          paidAmount: Number(r.paid_amount),
          creditAmount: Number(r.credit_amount),
        });
        bySession.set(r.table_session_id, list);
      }

      let consolidatedSubAccounts = 0;
      for (const [, subs] of bySession) {
        if (subs.length <= 1) continue;
        const primary = subs[0]!;
        const secondaries = subs.slice(1);

        if (secondaries.some((s) => s.paidAmount > 0 || s.creditAmount > 0)) {
          return { blocked: true as const };
        }

        for (const sec of secondaries) {
          const itemsRes = await client.query<{ id: string }>(
            `SELECT id FROM order_items WHERE sub_account_id = $1 AND status = 'active'`,
            [sec.id],
          );
          for (const item of itemsRes.rows) {
            await client.query(`UPDATE order_items SET sub_account_id = $2 WHERE id = $1`, [
              item.id,
              primary.id,
            ]);
            await client.query(
              `INSERT INTO order_item_transfers (id, order_item_id, from_sub_account_id, to_sub_account_id, moved_by, idempotency_key)
               VALUES ($1, $2, $3, $4, $5, $6)`,
              [generateUuidV7(), item.id, sec.id, primary.id, auth.userId, generateUuidV7()],
            );
          }

          await client.query(
            `UPDATE sub_accounts
             SET status = 'voided', subtotal_amount = 0, discount_amount = 0, total_amount = 0,
                 version = version + 1, updated_at = now()
             WHERE id = $1`,
            [sec.id],
          );
          consolidatedSubAccounts += 1;
        }

        const totals = await client.query<{ subtotal: string; discount: string; total: string }>(
          `SELECT COALESCE(SUM(unit_price_snap * quantity), 0)::text AS subtotal,
                  COALESCE(SUM(discount_amount), 0)::text AS discount,
                  COALESCE(SUM(line_total), 0)::text AS total
           FROM order_items WHERE sub_account_id = $1 AND status = 'active'`,
          [primary.id],
        );
        const row = totals.rows[0];
        await client.query(
          `UPDATE sub_accounts
           SET subtotal_amount = $2, discount_amount = $3, total_amount = $4,
               version = version + 1, updated_at = now()
           WHERE id = $1`,
          [primary.id, row?.subtotal ?? "0", row?.discount ?? "0", row?.total ?? "0"],
        );
      }

      const updated = await client.query(
        `UPDATE branches
         SET feature_flags = COALESCE(feature_flags, '{}'::jsonb) || '{"enableSplitAccounts": false}'::jsonb
         WHERE id = $1
         RETURNING feature_flags AS "featureFlags"`,
        [branchId],
      );

      return {
        blocked: false as const,
        consolidatedSubAccounts,
        featureFlags: updated.rows[0]?.featureFlags ?? {},
      };
    });

    if (result.blocked) {
      return reply.status(409).send({
        error: "SPLIT_ACCOUNTS_HAVE_PAYMENTS",
        message:
          "Alguna sub-cuenta secundaria ya tiene abonos o fiado registrados. Cóbrala desde Mesas & POS antes de desactivar cuentas divididas.",
      });
    }

    broadcastCatalogChange(branchId, "SETTINGS_UPDATED");
    return result;
  });

  // Update parametric role module permissions (none | view | edit) — strictly Admin only!
  app.patch("/api/v1/branches/:branchId/role-permissions", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = branchRolePermissionsPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: "INVALID_ROLE_PERMISSIONS", issues: parsed.error.issues });
    }

    const currentRes = await db.query<{ role_permissions: Partial<BranchRolePermissions> | null }>(
      `SELECT role_permissions FROM branches WHERE id = $1`,
      [branchId],
    );
    if (!currentRes.rows[0]) {
      return reply.status(404).send({ error: "BRANCH_NOT_FOUND" });
    }

    const current = resolveBranchRolePermissions(currentRes.rows[0].role_permissions);
    const merged = resolveBranchRolePermissions({
      cashier: { ...current.cashier, ...(parsed.data.cashier ?? {}) },
      waiter: { ...current.waiter, ...(parsed.data.waiter ?? {}) },
    });

    await db.query(
      `UPDATE branches SET role_permissions = $2::jsonb WHERE id = $1`,
      [branchId, JSON.stringify(merged)],
    );

    broadcastCatalogChange(branchId, "ROLE_PERMISSIONS_UPDATED");
    return { rolePermissions: merged };
  });

  // Create Category (e.g. "Snacks & Papas", "Cigarrillos", "Empanadas de la Casa")
  app.post("/api/v1/branches/:branchId/categories", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;
    const parsed = categoryCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_CATEGORY", issues: parsed.error.issues });
    }

    const id = generateUuidV7();
    const maxSort = await db.query<{ next_sort: number }>(
      `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort FROM categories WHERE branch_id = $1`,
      [branchId],
    );
    await db.query(
      `INSERT INTO categories (id, branch_id, name, color_token, sort_order)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, branchId, parsed.data.name, parsed.data.colorToken, maxSort.rows[0]?.next_sort ?? 10],
    );
    broadcastCatalogChange(branchId, "CATEGORY_CREATED");
    return reply.status(201).send({ id, name: parsed.data.name });
  });

  // Admin atomic catalog ordering (categories, products within categories, and presentations) — synced 1:1 to POS!
  app.put("/api/v1/branches/:branchId/catalog/order", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = z
      .object({
        categoryIds: z.array(z.string().uuid()).optional(),
        products: z
          .array(
            z.object({
              id: z.string().uuid(),
              categoryId: z.string().uuid().optional(),
              sortOrder: z.number().int().min(0),
            }),
          )
          .optional(),
        presentations: z
          .array(
            z.object({
              id: z.string().uuid(),
              sortOrder: z.number().int().min(0),
            }),
          )
          .optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_CATALOG_ORDER",
        message: "El formato de orden de la carta no es válido.",
        issues: parsed.error.issues,
      });
    }

    const { categoryIds, products, presentations } = parsed.data;
    await withTransaction(async (client) => {
      if (categoryIds && categoryIds.length > 0) {
        for (let idx = 0; idx < categoryIds.length; idx += 1) {
          await client.query(
            `UPDATE categories SET sort_order = $3 WHERE id = $1 AND branch_id = $2`,
            [categoryIds[idx], branchId, idx + 1],
          );
        }
      }
      if (products && products.length > 0) {
        for (const prod of products) {
          await client.query(
            `UPDATE menu_products
             SET sort_order = $3,
                 category_id = COALESCE($4::uuid, category_id),
                 updated_at = now()
             WHERE id = $1 AND branch_id = $2`,
            [prod.id, branchId, prod.sortOrder, prod.categoryId ?? null],
          );
        }
      }
      if (presentations && presentations.length > 0) {
        for (const pres of presentations) {
          await client.query(
            `UPDATE product_presentations
             SET sort_order = $3,
                 updated_at = now()
             WHERE id = $1 AND branch_id = $2`,
            [pres.id, branchId, pres.sortOrder],
          );
        }
      }
    });

    broadcastCatalogChange(branchId, "CATALOG_ORDER_UPDATED");
    return {
      updated: true,
      categoriesCount: categoryIds?.length ?? 0,
      productsCount: products?.length ?? 0,
      presentationsCount: presentations?.length ?? 0,
    };
  });

  // Create Product (with optional image & ally)
  app.post("/api/v1/branches/:branchId/products", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;
    const parsed = productCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_PRODUCT", issues: parsed.error.issues });
    }

    const id = generateUuidV7();
    const d = parsed.data;
    if (!(await assertBelongsToBranch(db, "categories", d.categoryId, branchId))) {
      return reply.status(400).send({ error: "INVALID_CATEGORY", message: "La categoría no pertenece a esta sucursal." });
    }
    if (d.allyId && !(await assertBelongsToBranch(db, "allies", d.allyId, branchId))) {
      return reply.status(400).send({ error: "INVALID_ALLY", message: "El aliado no pertenece a esta sucursal." });
    }
    await db.query(
      `INSERT INTO menu_products
         (id, branch_id, category_id, name, short_label, image_url, edition_tag, product_kind, ally_id, available_from, available_until, is_available)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        branchId,
        d.categoryId,
        d.name,
        d.shortLabel ?? d.name.slice(0, 14),
        d.imageUrl ?? null,
        d.editionTag?.trim() || null,
        d.productKind,
        d.allyId ?? null,
        d.availableFrom || null,
        d.availableUntil || null,
        d.isAvailable,
      ],
    );

    broadcastCatalogChange(branchId, "PRODUCT_CREATED");
    return reply.status(201).send({ id });
  });

  app.patch("/api/v1/branches/:branchId/products/:productId", async (request, reply) => {
    const { branchId, productId } = request.params as { branchId: string; productId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, productId, "Producto")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "settings", requiredLevel: "edit" },
      { moduleId: "inventory", requiredLevel: "edit" },
    ]);
    if (!auth) return;
    const parsed = productCreateSchema.partial().safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_PRODUCT_PATCH", issues: parsed.error.issues });
    }

    const d = parsed.data;
    if (d.categoryId && !(await assertBelongsToBranch(db, "categories", d.categoryId, branchId))) {
      return reply.status(400).send({ error: "INVALID_CATEGORY", message: "La categoría no pertenece a esta sucursal." });
    }
    const hasEditionTag = Object.prototype.hasOwnProperty.call(d, "editionTag");
    const res = await db.query(
      `UPDATE menu_products
       SET name = COALESCE($3, name),
           short_label = COALESCE($4, short_label),
           image_url = COALESCE($5, image_url),
           product_kind = COALESCE($6, product_kind),
           is_available = COALESCE($7, is_available),
           edition_tag = CASE WHEN $8::boolean THEN $9 ELSE edition_tag END,
           category_id = COALESCE($10::uuid, category_id),
           updated_at = now()
       WHERE id = $1 AND branch_id = $2 AND is_active = true
       RETURNING id`,
      [
        productId,
        branchId,
        d.name ?? null,
        d.shortLabel ?? null,
        d.imageUrl ?? null,
        d.productKind ?? null,
        d.isAvailable ?? null,
        hasEditionTag,
        hasEditionTag ? d.editionTag?.trim() || null : null,
        d.categoryId ?? null,
      ],
    );
    if (res.rows.length === 0) return reply.status(404).send({ error: "PRODUCT_NOT_FOUND" });

    broadcastCatalogChange(branchId, "PRODUCT_UPDATED");
    return { id: productId };
  });

  // Admin password-protected product delete (soft-archive preserving historical sales)
  app.post("/api/v1/branches/:branchId/products/:productId/delete", async (request, reply) => {
    const { branchId, productId } = request.params as { branchId: string; productId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, productId, "Producto")) {
      return;
    }
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const parsed = z
      .object({
        adminPassword: z.string().min(1, "Ingresa tu contraseña de administrador."),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_DELETE_REQUEST",
        message: "Ingresa tu contraseña de administrador.",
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

    const archived = await withTransaction(async (client) => {
      const prodRes = await client.query<{ id: string; name: string }>(
        `UPDATE menu_products
         SET is_active = false, is_available = false, updated_at = now()
         WHERE id = $1 AND branch_id = $2 AND is_active = true
         RETURNING id, name`,
        [productId, branchId],
      );
      if (!prodRes.rows[0]) return null;

      await client.query(
        `UPDATE product_presentations
         SET is_active = false, is_available = false, updated_at = now()
         WHERE menu_product_id = $1 AND branch_id = $2`,
        [productId, branchId],
      );
      await client.query(
        `UPDATE combo_templates
         SET is_active = false
         WHERE branch_id = $2 AND scope_type = 'product' AND target_id = $1`,
        [productId, branchId],
      );
      return prodRes.rows[0];
    });

    if (!archived) {
      return reply.status(404).send({ error: "PRODUCT_NOT_FOUND", message: "Producto no encontrado." });
    }

    broadcastCatalogChange(branchId, "PRODUCT_DELETED");
    return { deleted: true, ...archived };
  });

  // Create Presentation (with recipes & foam loss formula)
  app.post("/api/v1/branches/:branchId/presentations", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;
    const parsed = presentationCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_PRESENTATION", issues: parsed.error.issues });
    }

    const d = parsed.data;
    if (!(await assertBelongsToBranch(db, "menu_products", d.menuProductId, branchId))) {
      return reply.status(400).send({ error: "INVALID_PRODUCT", message: "El producto no pertenece a esta sucursal." });
    }
    if (d.allyId && !(await assertBelongsToBranch(db, "allies", d.allyId, branchId))) {
      return reply.status(400).send({ error: "INVALID_ALLY", message: "El aliado no pertenece a esta sucursal." });
    }
    const id = generateUuidV7();
    let createdInventoryItemId: string | null = null;

    try {
      await withTransaction(async (client) => {
        const prodRow = await client.query<{ name: string }>(
          `SELECT name FROM menu_products WHERE id = $1 AND branch_id = $2`,
          [d.menuProductId, branchId],
        );
        const prodName = prodRow.rows[0]?.name ?? "Producto";

        await client.query(
          `INSERT INTO product_presentations
             (id, branch_id, menu_product_id, name, short_label, presentation_group, image_url, sale_price, ally_id, ally_payout_amount, is_available)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            id,
            branchId,
            d.menuProductId,
            d.name,
            d.shortLabel ?? d.name.slice(0, 14),
            d.presentationGroup,
            d.imageUrl ?? null,
            d.salePrice,
            d.allyId ?? null,
            d.allyPayoutAmount,
            d.isAvailable,
          ],
        );

        if (d.createIndependentStock) {
          const ind = d.createIndependentStock;
          const label = ind.containerLabel?.trim() || d.name.trim();
          const invId = generateUuidV7();
          createdInventoryItemId = invId;
          const avgCost =
            ind.initialStockUnits > 0 && ind.initialTotalCost > 0
              ? ind.initialTotalCost / ind.initialStockUnits
              : 0;
          await client.query(
            `INSERT INTO inventory_items
               (id, branch_id, name, base_unit, current_stock_base, min_stock_base,
                avg_unit_cost_base, default_pour_loss_pct, is_keg,
                parent_product_id, container_label, container_volume_base, auto_uncork)
             VALUES ($1, $2, $3, 'unit', $4, $5, $6, 0, false, $7, $8, $9, false)`,
            [
              invId,
              branchId,
              `${prodName} · ${label}`,
              ind.initialStockUnits,
              ind.minStockUnits,
              avgCost,
              d.menuProductId,
              label,
              ind.containerVolumeMl ?? null,
            ],
          );
          await client.query(
            `INSERT INTO purchase_presentations
               (id, inventory_item_id, name, factor_to_base, last_purchase_cost, is_default)
             VALUES ($1, $2, $3, 1, $4, true)`,
            [generateUuidV7(), invId, `Unidad (${label})`, avgCost > 0 ? avgCost : null],
          );
          if (ind.initialStockUnits > 0) {
            await client.query(
              `INSERT INTO inventory_ledger (
                 id, branch_id, inventory_item_id, movement_type,
                 quantity_delta_base, nominal_qty_base, pour_loss_qty_base,
                 stock_after_base, unit_cost_base, reference_type, reason, created_by, idempotency_key
               ) VALUES ($1, $2, $3, 'purchase', $4, $4, 0, $4, $5, 'purchase', 'Stock inicial envase nuevo', $6, $7)`,
              [
                generateUuidV7(),
                branchId,
                invId,
                ind.initialStockUnits,
                avgCost,
                auth.userId,
                generateUuidV7(),
              ],
            );
          }
          await client.query(
            `INSERT INTO presentation_recipes
               (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
             VALUES ($1, $2, $3, 'unit', 1, 1, 0, 0)`,
            [generateUuidV7(), id, invId],
          );
        }

        for (const rec of d.recipes) {
          const invRes = await client.query<{ base_unit: BaseUnit }>(
            `SELECT base_unit FROM inventory_items WHERE id = $1 AND branch_id = $2`,
            [rec.inventoryItemId, branchId],
          );
          const baseUnit = invRes.rows[0]?.base_unit;
          if (!baseUnit) throw new Error("INVENTORY_ITEM_NOT_FOUND");

          const qtyBase = convertToBaseUnit(rec.displayQuantity, rec.displayUnit as DisplayUnit, baseUnit);
          await client.query(
            `INSERT INTO presentation_recipes
               (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              generateUuidV7(),
              id,
              rec.inventoryItemId,
              rec.displayUnit,
              rec.displayQuantity,
              qtyBase,
              rec.pourLossPercent,
              rec.fixedLossBase,
            ],
          );
        }
      });
    } catch (err) {
      if (err instanceof Error && (err.message === "INVENTORY_ITEM_NOT_FOUND" || err.message.startsWith("Cannot convert"))) {
        return reply.status(400).send({ error: "INVALID_RECIPE", message: err.message });
      }
      throw err;
    }

    broadcastCatalogChange(branchId, "PRESENTATION_CREATED");
    if (createdInventoryItemId) {
      branchHub.broadcast({
        type: "INVENTORY_UPDATED",
        branchId,
        originDeviceId: "admin",
        timestamp: new Date().toISOString(),
        payload: { createdInventoryItemId },
      });
    }
    return reply.status(201).send({ id, createdInventoryItemId });
  });

  app.patch("/api/v1/branches/:branchId/presentations/:presentationId", async (request, reply) => {
    const { branchId, presentationId } = request.params as { branchId: string; presentationId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, presentationId, "Presentación")) {
      return;
    }
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;
    const parsed = presentationCreateSchema.partial().safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_PRESENTATION_PATCH", issues: parsed.error.issues });
    }

    const d = parsed.data;
    try {
      const updated = await withTransaction(async (client) => {
        const res = await client.query<{ id: string }>(
          `UPDATE product_presentations
           SET name = COALESCE($3, name),
               short_label = COALESCE($4, short_label),
               presentation_group = COALESCE($5, presentation_group),
               sale_price = COALESCE($6, sale_price),
               ally_payout_amount = COALESCE($7, ally_payout_amount),
               is_available = COALESCE($8, is_available),
               updated_at = now()
           WHERE id = $1 AND branch_id = $2 AND is_active = true
           RETURNING id`,
          [
            presentationId,
            branchId,
            d.name ?? null,
            d.shortLabel ?? (d.name ? d.name.slice(0, 14) : null),
            d.presentationGroup ?? null,
            d.salePrice ?? null,
            d.allyPayoutAmount ?? null,
            d.isAvailable ?? null,
          ],
        );
        // CRITICAL multi-tenant guard: never mutate presentation_recipes if presentation does not belong to branchId!
        if (res.rows.length === 0) return false;

        if (d.recipes) {
          await client.query(`DELETE FROM presentation_recipes WHERE presentation_id = $1`, [presentationId]);
          for (const rec of d.recipes) {
            const invRes = await client.query<{ base_unit: BaseUnit }>(
              `SELECT base_unit FROM inventory_items WHERE id = $1 AND branch_id = $2`,
              [rec.inventoryItemId, branchId],
            );
            const baseUnit = invRes.rows[0]?.base_unit;
            if (!baseUnit) throw new Error("INVENTORY_ITEM_NOT_FOUND");

            const qtyBase = convertToBaseUnit(rec.displayQuantity, rec.displayUnit as DisplayUnit, baseUnit);
            await client.query(
              `INSERT INTO presentation_recipes
                 (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [
                generateUuidV7(),
                presentationId,
                rec.inventoryItemId,
                rec.displayUnit,
                rec.displayQuantity,
                qtyBase,
                rec.pourLossPercent,
                rec.fixedLossBase,
              ],
            );
          }
        }
        return true;
      });
      if (!updated) {
        return reply.status(404).send({ error: "PRESENTATION_NOT_FOUND" });
      }
    } catch (err) {
      if (err instanceof Error && (err.message === "INVENTORY_ITEM_NOT_FOUND" || err.message.startsWith("Cannot convert"))) {
        return reply.status(400).send({ error: "INVALID_RECIPE", message: err.message });
      }
      throw err;
    }

    broadcastCatalogChange(branchId, "PRESENTATION_UPDATED");
    return { id: presentationId };
  });

  // Admin delete of a presentation (soft-archive if used in historical sales)
  app.delete("/api/v1/branches/:branchId/presentations/:presentationId", async (request, reply) => {
    const { branchId, presentationId } = request.params as {
      branchId: string;
      presentationId: string;
    };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, presentationId, "Presentación")) {
      return;
    }
    const auth = await requireBranchRole(request, reply, branchId, ["admin"]);
    if (!auth) return;

    const res = await db.query(
      `UPDATE product_presentations
       SET is_active = false, is_available = false, updated_at = now()
       WHERE id = $1 AND branch_id = $2 AND is_active = true
       RETURNING id`,
      [presentationId, branchId],
    );
    if (res.rows.length === 0) {
      return reply.status(404).send({ error: "PRESENTATION_NOT_FOUND" });
    }

    broadcastCatalogChange(branchId, "PRESENTATION_DELETED");
    return { deleted: true, id: presentationId };
  });

  // Create Ally with operating hours
  app.post("/api/v1/branches/:branchId/allies", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;
    const parsed = allyCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_ALLY", issues: parsed.error.issues });
    }

    const id = generateUuidV7();
    const d = parsed.data;
    const schedules = d.operatingSchedules ?? [];
    await db.query(
      `INSERT INTO allies (id, branch_id, name, contact_phone, operating_days, open_time, close_time, operating_schedules, is_temporarily_closed)
       VALUES ($1, $2, $3, $4, $5::smallint[], $6::time, $7::time, $8::jsonb, false)`,
      [
        id,
        branchId,
        d.name,
        d.contactPhone ?? null,
        d.operatingDays,
        d.openTime,
        d.closeTime,
        JSON.stringify(schedules),
      ],
    );

    broadcastCatalogChange(branchId, "ALLY_CREATED");
    return reply.status(201).send({ id });
  });

  // Update Branch Operating Schedules (supports multiple weekday/weekend/late-night & seasonal date slots)
  app.patch("/api/v1/branches/:branchId/operating-schedules", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "settings", requiredLevel: "edit" },
      { moduleId: "users", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = z
      .object({
        operatingSchedules: z.array(operatingScheduleSlotSchema),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_OPERATING_SCHEDULES",
        message: "Revisa los días y horas del horario.",
        issues: parsed.error.issues,
      });
    }

    const res = await db.query<{ operatingSchedules: unknown[] }>(
      `UPDATE branches
       SET operating_schedules = $2::jsonb
       WHERE id = $1
       RETURNING operating_schedules AS "operatingSchedules"`,
      [branchId, JSON.stringify(parsed.data.operatingSchedules)],
    );
    if (!res.rows[0]) return reply.status(404).send({ error: "BRANCH_NOT_FOUND" });

    broadcastCatalogChange(branchId, "BRANCH_SCHEDULES_UPDATED");
    return res.rows[0];
  });

  // Dynamic Category / Product Combo Templates (e.g. Any Craft Beer 330ml + Hot Dog Ally)
  app.get("/api/v1/branches/:branchId/combo-templates", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "view" },
      { moduleId: "settings", requiredLevel: "view" },
      { moduleId: "pos", requiredLevel: "view" },
    ]);
    if (!auth) return;

    const res = await db.query(
      `SELECT id, branch_id AS "branchId", name, short_label AS "shortLabel",
              scope_type AS "scopeType", target_id AS "targetId",
              presentation_group AS "presentationGroup",
              presentation_name AS "presentationName",
              base_quantity AS "baseQuantity",
              companion_type AS "companionType",
              pricing_mode AS "pricingMode",
              price_value::float8 AS "priceValue",
              ally_id AS "allyId",
              ally_payout_amount::float8 AS "allyPayoutAmount",
              COALESCE(fixed_recipes, '[]'::jsonb) AS "fixedRecipes",
              event_tag AS "eventTag",
              to_char(valid_from, 'YYYY-MM-DD') AS "validFrom",
              to_char(valid_until, 'YYYY-MM-DD') AS "validUntil",
              days_of_week AS "daysOfWeek",
              to_char(start_time, 'HH24:MI') AS "startTime",
              to_char(end_time, 'HH24:MI') AS "endTime",
              is_active AS "isActive"
       FROM combo_templates
       WHERE branch_id = $1
       ORDER BY created_at DESC`,
      [branchId],
    );
    return {
      comboTemplates: res.rows.map((r) => ({
        ...r,
        daysOfWeek: Array.isArray(r.daysOfWeek) ? r.daysOfWeek.map(Number) : null,
      })),
    };
  });

  async function resolveComboFixedRecipes(
    branchId: string,
    inputs: Array<{ inventoryItemId: string; displayUnit: DisplayUnit; displayQuantity: number }>,
  ) {
    const resolved: Array<{
      inventoryItemId: string;
      displayUnit: DisplayUnit;
      displayQuantity: number;
      quantityBase: number;
      itemName: string;
    }> = [];
    for (const r of inputs) {
      const invRes = await db.query<{ name: string; base_unit: BaseUnit }>(
        `SELECT name, base_unit FROM inventory_items WHERE id = $1 AND branch_id = $2`,
        [r.inventoryItemId, branchId],
      );
      const inv = invRes.rows[0];
      if (!inv) {
        throw new Error("COMBO_FIXED_INGREDIENT_NOT_FOUND");
      }
      const quantityBase = convertToBaseUnit(r.displayQuantity, r.displayUnit, inv.base_unit);
      resolved.push({
        inventoryItemId: r.inventoryItemId,
        displayUnit: r.displayUnit,
        displayQuantity: r.displayQuantity,
        quantityBase,
        itemName: inv.name,
      });
    }
    return resolved;
  }

  app.post("/api/v1/branches/:branchId/combo-templates", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = comboTemplateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_COMBO_TEMPLATE",
        message: "Verifica el nombre, categoría/producto, presentación y precio del combo.",
        issues: parsed.error.issues,
      });
    }

    const d = parsed.data;
    const targetTable = d.scopeType === "category" ? "categories" : "menu_products";
    if (!(await assertBelongsToBranch(db, targetTable, d.targetId, branchId))) {
      return reply.status(400).send({
        error: "INVALID_COMBO_TARGET",
        message: "La categoría o producto objetivo no pertenece a esta sucursal.",
      });
    }
    const effectiveAllyId = d.companionType === "house" ? null : (d.allyId ?? null);
    if (effectiveAllyId && !(await assertBelongsToBranch(db, "allies", effectiveAllyId, branchId))) {
      return reply.status(400).send({ error: "INVALID_ALLY", message: "El aliado no pertenece a esta sucursal." });
    }
    const effectiveAllyPayout = effectiveAllyId ? d.allyPayoutAmount : 0;
    let resolvedFixedRecipes: Awaited<ReturnType<typeof resolveComboFixedRecipes>> = [];
    if (d.companionType !== "ally" && d.fixedRecipes.length > 0) {
      try {
        resolvedFixedRecipes = await resolveComboFixedRecipes(branchId, d.fixedRecipes);
      } catch {
        return reply.status(400).send({
          error: "COMBO_FIXED_INGREDIENT_NOT_FOUND",
          message: "Uno de los alimentos de la casa seleccionados no existe en el inventario.",
        });
      }
    }

    const cleanValidFrom = d.validFrom && d.validFrom.trim() ? d.validFrom.trim() : null;
    const cleanValidUntil = d.validUntil && d.validUntil.trim() ? d.validUntil.trim() : null;
    if (cleanValidFrom && cleanValidUntil && cleanValidFrom > cleanValidUntil) {
      return reply.status(400).send({
        error: "INVALID_COMBO_DATE_RANGE",
        message: "La fecha de inicio del combo temporal no puede ser posterior a la fecha fin.",
      });
    }
    const cleanDaysOfWeek =
      d.daysOfWeek && d.daysOfWeek.length > 0 ? Array.from(new Set(d.daysOfWeek)) : null;

    const id = generateUuidV7();
    await db.query(
      `INSERT INTO combo_templates
         (id, branch_id, name, short_label, scope_type, target_id, presentation_group,
          presentation_name, base_quantity, companion_type, pricing_mode, price_value,
          ally_id, ally_payout_amount, fixed_recipes,
          event_tag, valid_from, valid_until, days_of_week, start_time, end_time, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb, $16, $17::date, $18::date, $19::smallint[], $20::time, $21::time, $22)`,
      [
        id,
        branchId,
        d.name,
        d.shortLabel && d.shortLabel.trim() ? d.shortLabel.trim() : null,
        d.scopeType,
        d.targetId,
        d.presentationGroup,
        d.presentationName && d.presentationName.trim() ? d.presentationName.trim() : null,
        d.baseQuantity,
        d.companionType,
        d.pricingMode,
        d.priceValue,
        effectiveAllyId,
        effectiveAllyPayout,
        JSON.stringify(resolvedFixedRecipes),
        d.eventTag && d.eventTag.trim() ? d.eventTag.trim() : null,
        cleanValidFrom,
        cleanValidUntil,
        cleanDaysOfWeek,
        d.startTime && d.startTime.trim() ? d.startTime.trim() : null,
        d.endTime && d.endTime.trim() ? d.endTime.trim() : null,
        d.isActive,
      ],
    );

    broadcastCatalogChange(branchId, "COMBO_TEMPLATE_CREATED");
    return reply.status(201).send({ id });
  });

  app.patch("/api/v1/branches/:branchId/combo-templates/:templateId", async (request, reply) => {
    const { branchId, templateId } = request.params as { branchId: string; templateId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const parsed = comboTemplateSchema.partial().safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_COMBO_TEMPLATE_PATCH", issues: parsed.error.issues });
    }

    const d = parsed.data;
    if (d.targetId) {
      const targetTable = (d.scopeType ?? "category") === "product" ? "menu_products" : "categories";
      const okCat = await assertBelongsToBranch(db, "categories", d.targetId, branchId);
      const okProd = await assertBelongsToBranch(db, "menu_products", d.targetId, branchId);
      if (d.scopeType ? !(await assertBelongsToBranch(db, targetTable, d.targetId, branchId)) : !(okCat || okProd)) {
        return reply.status(400).send({ error: "INVALID_COMBO_TARGET", message: "El objetivo no pertenece a esta sucursal." });
      }
    }
    if (d.allyId && d.companionType !== "house" && !(await assertBelongsToBranch(db, "allies", d.allyId, branchId))) {
      return reply.status(400).send({ error: "INVALID_ALLY", message: "El aliado no pertenece a esta sucursal." });
    }
    let resolvedFixedRecipesJson: string | null = null;
    if (d.fixedRecipes !== undefined) {
      try {
        const resolved =
          d.companionType === "ally"
            ? []
            : await resolveComboFixedRecipes(branchId, d.fixedRecipes);
        resolvedFixedRecipesJson = JSON.stringify(resolved);
      } catch {
        return reply.status(400).send({
          error: "COMBO_FIXED_INGREDIENT_NOT_FOUND",
          message: "Uno de los alimentos de la casa seleccionados no existe en el inventario.",
        });
      }
    }

    const patchValidFrom = d.validFrom !== undefined ? (d.validFrom && d.validFrom.trim() ? d.validFrom.trim() : null) : undefined;
    const patchValidUntil = d.validUntil !== undefined ? (d.validUntil && d.validUntil.trim() ? d.validUntil.trim() : null) : undefined;
    if (patchValidFrom && patchValidUntil && patchValidFrom > patchValidUntil) {
      return reply.status(400).send({
        error: "INVALID_COMBO_DATE_RANGE",
        message: "La fecha de inicio del combo temporal no puede ser posterior a la fecha fin.",
      });
    }
    const patchDaysOfWeek =
      d.daysOfWeek !== undefined
        ? d.daysOfWeek && d.daysOfWeek.length > 0
          ? Array.from(new Set(d.daysOfWeek))
          : null
        : undefined;

    const clearAlly = d.companionType === "house";
    const res = await db.query(
      `UPDATE combo_templates
       SET name = COALESCE($3, name),
           short_label = CASE WHEN $4::boolean THEN $5 ELSE short_label END,
           scope_type = COALESCE($6, scope_type),
           target_id = COALESCE($7::uuid, target_id),
           presentation_group = COALESCE($8, presentation_group),
           presentation_name = CASE WHEN $9::boolean THEN $10 ELSE presentation_name END,
           base_quantity = COALESCE($11, base_quantity),
           companion_type = COALESCE($12, companion_type),
           pricing_mode = COALESCE($13, pricing_mode),
           price_value = COALESCE($14, price_value),
           ally_id = CASE WHEN $15::boolean THEN $16::uuid ELSE ally_id END,
           ally_payout_amount = COALESCE($17, ally_payout_amount),
           fixed_recipes = CASE WHEN $18::boolean THEN $19::jsonb ELSE fixed_recipes END,
           event_tag = CASE WHEN $20::boolean THEN $21 ELSE event_tag END,
           valid_from = CASE WHEN $22::boolean THEN $23::date ELSE valid_from END,
           valid_until = CASE WHEN $24::boolean THEN $25::date ELSE valid_until END,
           days_of_week = CASE WHEN $26::boolean THEN $27::smallint[] ELSE days_of_week END,
           start_time = CASE WHEN $28::boolean THEN $29::time ELSE start_time END,
           end_time = CASE WHEN $30::boolean THEN $31::time ELSE end_time END,
           is_active = COALESCE($32, is_active)
       WHERE id = $1 AND branch_id = $2
       RETURNING id`,
      [
        templateId,
        branchId,
        d.name ?? null,
        d.shortLabel !== undefined,
        d.shortLabel && d.shortLabel.trim() ? d.shortLabel.trim() : null,
        d.scopeType ?? null,
        d.targetId ?? null,
        d.presentationGroup ?? null,
        d.presentationName !== undefined,
        d.presentationName && d.presentationName.trim() ? d.presentationName.trim() : null,
        d.baseQuantity ?? null,
        d.companionType ?? null,
        d.pricingMode ?? null,
        d.priceValue ?? null,
        clearAlly || d.allyId !== undefined,
        clearAlly ? null : (d.allyId ?? null),
        clearAlly ? 0 : (d.allyPayoutAmount ?? null),
        resolvedFixedRecipesJson !== null,
        resolvedFixedRecipesJson ?? "[]",
        d.eventTag !== undefined,
        d.eventTag && d.eventTag.trim() ? d.eventTag.trim() : null,
        patchValidFrom !== undefined,
        patchValidFrom ?? null,
        patchValidUntil !== undefined,
        patchValidUntil ?? null,
        patchDaysOfWeek !== undefined,
        patchDaysOfWeek ?? null,
        d.startTime !== undefined,
        d.startTime && d.startTime.trim() ? d.startTime.trim() : null,
        d.endTime !== undefined,
        d.endTime && d.endTime.trim() ? d.endTime.trim() : null,
        d.isActive ?? null,
      ],
    );
    if (res.rows.length === 0) return reply.status(404).send({ error: "COMBO_TEMPLATE_NOT_FOUND" });

    broadcastCatalogChange(branchId, "COMBO_TEMPLATE_UPDATED");
    return { id: templateId };
  });

  app.delete("/api/v1/branches/:branchId/combo-templates/:templateId", async (request, reply) => {
    const { branchId, templateId } = request.params as { branchId: string; templateId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;

    const res = await db.query(
      `DELETE FROM combo_templates WHERE id = $1 AND branch_id = $2 RETURNING id`,
      [templateId, branchId],
    );
    if (res.rows.length === 0) return reply.status(404).send({ error: "COMBO_TEMPLATE_NOT_FOUND" });

    broadcastCatalogChange(branchId, "COMBO_TEMPLATE_DELETED");
    return { deleted: true, id: templateId };
  });

  // One-step Combo Builder (supports Bar-only combos, Mixed Bar + Ally combos like "Pinta + Salchipapa", or Pure Ally combos)
  app.post("/api/v1/branches/:branchId/combos", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "inventory", requiredLevel: "edit" },
      { moduleId: "settings", requiredLevel: "edit" },
    ]);
    if (!auth) return;
    const parsed = comboCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_COMBO", issues: parsed.error.issues });
    }

    const d = parsed.data;
    if (d.recipes.length === 0 && !d.allyId) {
      return reply.status(400).send({
        error: "COMBO_EMPTY",
        message: "El combo debe incluir al menos un insumo del bar o un producto de aliado.",
      });
    }
    if (d.categoryId && !(await assertBelongsToBranch(db, "categories", d.categoryId, branchId))) {
      return reply.status(400).send({ error: "INVALID_CATEGORY", message: "La categoría no pertenece a esta sucursal." });
    }
    if (d.allyId && !(await assertBelongsToBranch(db, "allies", d.allyId, branchId))) {
      return reply.status(400).send({ error: "INVALID_ALLY", message: "El aliado no pertenece a esta sucursal." });
    }

    const productId = generateUuidV7();
    const presentationId = generateUuidV7();
    const productKind = d.recipes.length === 0 && d.allyId ? "third_party_ally" : "combo";

    await withTransaction(async (client) => {
      let categoryId = d.categoryId ?? null;
      if (!categoryId && d.newCategoryName) {
        categoryId = generateUuidV7();
        const maxSort = await client.query<{ next_sort: number }>(
          `SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_sort FROM categories WHERE branch_id = $1`,
          [branchId],
        );
        await client.query(
          `INSERT INTO categories (id, branch_id, name, color_token, sort_order)
           VALUES ($1, $2, $3, 'emerald', $4)`,
          [categoryId, branchId, d.newCategoryName, maxSort.rows[0]?.next_sort ?? 10],
        );
      }

      if (!categoryId) {
        const firstCat = await client.query<{ id: string }>(
          `SELECT id FROM categories WHERE branch_id = $1 ORDER BY sort_order ASC LIMIT 1`,
          [branchId],
        );
        categoryId = firstCat.rows[0]?.id ?? null;
      }
      if (!categoryId) throw new Error("CATEGORY_REQUIRED");

      await client.query(
        `INSERT INTO menu_products
           (id, branch_id, category_id, name, short_label, image_url, product_kind, ally_id, is_available)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true)`,
        [
          productId,
          branchId,
          categoryId,
          d.name,
          d.name.slice(0, 14),
          d.imageUrl ?? null,
          productKind,
          d.allyId ?? null,
        ],
      );

      await client.query(
        `INSERT INTO product_presentations
           (id, branch_id, menu_product_id, name, short_label, presentation_group, image_url, sale_price, ally_id, ally_payout_amount, is_available)
         VALUES ($1, $2, $3, $4, $5, 'combo', $6, $7, $8, $9, true)`,
        [
          presentationId,
          branchId,
          productId,
          d.presentationLabel ?? "Combo",
          (d.presentationLabel ?? "Combo").slice(0, 14),
          d.imageUrl ?? null,
          d.salePrice,
          d.allyId ?? null,
          d.allyId ? d.allyPayoutAmount : 0,
        ],
      );

      for (const rec of d.recipes) {
        const invRes = await client.query<{ base_unit: BaseUnit }>(
          `SELECT base_unit FROM inventory_items WHERE id = $1 AND branch_id = $2`,
          [rec.inventoryItemId, branchId],
        );
        const baseUnit = invRes.rows[0]?.base_unit;
        if (!baseUnit) throw new Error(`Inventory item ${rec.inventoryItemId} not found`);

        const qtyBase = convertToBaseUnit(rec.displayQuantity, rec.displayUnit as DisplayUnit, baseUnit);
        await client.query(
          `INSERT INTO presentation_recipes
             (id, presentation_id, inventory_item_id, display_unit, display_quantity, quantity_base, pour_loss_percent, fixed_loss_base)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            generateUuidV7(),
            presentationId,
            rec.inventoryItemId,
            rec.displayUnit,
            rec.displayQuantity,
            qtyBase,
            rec.pourLossPercent,
            rec.fixedLossBase,
          ],
        );
      }
    });

    broadcastCatalogChange(branchId, "COMBO_CREATED");
    return reply.status(201).send({ productId, presentationId, productKind });
  });

  // Update Ally schedule or toggle temporarily closed (immediately hides combos across all tablets!)
  app.patch("/api/v1/branches/:branchId/allies/:allyId", async (request, reply) => {
    const { branchId, allyId } = request.params as { branchId: string; allyId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, allyId, "Aliado")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;
    const parsed = allyPatchSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_ALLY", issues: parsed.error.issues });
    }

    const d = parsed.data;
    const res = await db.query(
      `UPDATE allies
       SET name = COALESCE($3, name),
           contact_phone = COALESCE($4, contact_phone),
           open_time = COALESCE($5::time, open_time),
           close_time = COALESCE($6::time, close_time),
           operating_days = COALESCE($7::smallint[], operating_days),
           operating_schedules = CASE WHEN $8::boolean THEN $9::jsonb ELSE operating_schedules END,
           is_temporarily_closed = COALESCE($10, is_temporarily_closed)
       WHERE id = $1 AND branch_id = $2
       RETURNING id`,
      [
        allyId,
        branchId,
        d.name ?? null,
        d.contactPhone ?? null,
        d.openTime ?? null,
        d.closeTime ?? null,
        d.operatingDays ?? null,
        d.operatingSchedules !== undefined,
        JSON.stringify(d.operatingSchedules ?? []),
        d.isTemporarilyClosed ?? null,
      ],
    );
    if (res.rows.length === 0) return reply.status(404).send({ error: "ALLY_NOT_FOUND" });

    broadcastCatalogChange(branchId, "ALLY_UPDATED");
    return { id: allyId };
  });

  // Create & toggle Promotions
  app.post("/api/v1/branches/:branchId/promotions", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;
    const parsed = promoCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_PROMOTION", issues: parsed.error.issues });
    }

    const id = generateUuidV7();
    const d = parsed.data;
    if (d.scopeType !== "order" && d.targetId) {
      const targetTable =
        d.scopeType === "category"
          ? "categories"
          : d.scopeType === "product"
            ? "menu_products"
            : "product_presentations";
      if (!(await assertBelongsToBranch(db, targetTable, d.targetId, branchId))) {
        return reply.status(400).send({
          error: "INVALID_PROMOTION_TARGET",
          message: "El objetivo de la promoción no pertenece a esta sucursal.",
        });
      }
    }
    await db.query(
      `INSERT INTO promotion_rules
         (id, branch_id, name, rule_type, scope_type, application_mode, target_id, days_of_week, start_time, end_time, valid_from, valid_until, config, priority, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::smallint[], $9::time, $10::time, $11::date, $12::date, $13::jsonb, $14, $15)`,
      [
        id,
        branchId,
        d.name,
        d.ruleType,
        d.scopeType,
        d.applicationMode,
        d.targetId ?? null,
        d.daysOfWeek && d.daysOfWeek.length > 0 ? d.daysOfWeek : null,
        d.startTime || null,
        d.endTime || null,
        d.validFrom || null,
        d.validUntil || null,
        JSON.stringify(d.config),
        d.priority,
        d.isActive,
      ],
    );

    broadcastCatalogChange(branchId, "PROMOTION_CREATED");
    return reply.status(201).send({ id });
  });

  app.patch("/api/v1/branches/:branchId/promotions/:promoId", async (request, reply) => {
    const { branchId, promoId } = request.params as { branchId: string; promoId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;
    const parsed = promoCreateSchema.partial().safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_PROMOTION_PATCH", issues: parsed.error.issues });
    }

    const d = parsed.data;
    const setClauses: string[] = [];
    const params: unknown[] = [promoId, branchId];
    let idx = 3;

    const push = (col: string, val: unknown, cast = "") => {
      setClauses.push(`${col} = $${idx}${cast}`);
      params.push(val);
      idx += 1;
    };

    if (d.name !== undefined) push("name", d.name);
    if (d.ruleType !== undefined) push("rule_type", d.ruleType);
    if (d.scopeType !== undefined) push("scope_type", d.scopeType);
    if (d.applicationMode !== undefined) push("application_mode", d.applicationMode);
    if (d.targetId !== undefined) push("target_id", d.targetId);
    if (d.daysOfWeek !== undefined) {
      push("days_of_week", d.daysOfWeek && d.daysOfWeek.length > 0 ? d.daysOfWeek : null, "::smallint[]");
    }
    if (d.startTime !== undefined) push("start_time", d.startTime || null, "::time");
    if (d.endTime !== undefined) push("end_time", d.endTime || null, "::time");
    if (d.validFrom !== undefined) push("valid_from", d.validFrom || null, "::date");
    if (d.validUntil !== undefined) push("valid_until", d.validUntil || null, "::date");
    if (d.config !== undefined) push("config", JSON.stringify(d.config), "::jsonb");
    if (d.priority !== undefined) push("priority", d.priority);
    if (d.isActive !== undefined) push("is_active", d.isActive);

    if (setClauses.length === 0) {
      return { id: promoId };
    }

    const res = await db.query(
      `UPDATE promotion_rules SET ${setClauses.join(", ")} WHERE id = $1 AND branch_id = $2 RETURNING id`,
      params,
    );
    if (res.rows.length === 0) {
      return reply.status(404).send({ error: "PROMOTION_NOT_FOUND" });
    }

    broadcastCatalogChange(branchId, "PROMOTION_UPDATED");
    return { id: promoId };
  });

  app.delete("/api/v1/branches/:branchId/promotions/:promoId", async (request, reply) => {
    const { branchId, promoId } = request.params as { branchId: string; promoId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;

    const deleted = await withTransaction(async (client) => {
      // Preserve historical sales totals/discounts while safely removing FK reference
      await client.query(
        `UPDATE order_items SET promotion_rule_id = NULL WHERE promotion_rule_id = $1 AND branch_id = $2`,
        [promoId, branchId],
      );
      const res = await client.query(
        `DELETE FROM promotion_rules WHERE id = $1 AND branch_id = $2 RETURNING id`,
        [promoId, branchId],
      );
      return res.rows.length > 0;
    });

    if (!deleted) {
      return reply.status(404).send({ error: "PROMOTION_NOT_FOUND" });
    }

    broadcastCatalogChange(branchId, "PROMOTION_DELETED");
    return { deleted: true, id: promoId };
  });

  // Manage Customers (Lista Blanca / Lista Negra — Admin only)
  const formatCreditStatusLabel = (status: string) =>
    status === "whitelist_credit"
      ? "Lista Blanca"
      : status === "blacklist_blocked"
        ? "Lista Negra"
        : "Cliente Frecuente";

  app.post("/api/v1/branches/:branchId/customers", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;
    const parsed = customerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({ error: "INVALID_CUSTOMER", issues: parsed.error.issues });
    }

    const d = parsed.data;
    const cleanedName = d.fullName.trim().replace(/\s+/g, " ");

    const dup = await db.query<{ id: string; full_name: string; credit_status: string }>(
      `SELECT id, full_name, credit_status
       FROM customers
       WHERE branch_id = $1
         AND lower(regexp_replace(btrim(full_name), '\s+', ' ', 'g')) = lower($2)
       LIMIT 1`,
      [branchId, cleanedName],
    );
    if (dup.rows[0]) {
      return reply.status(409).send({
        error: "CUSTOMER_NAME_ALREADY_EXISTS",
        message: `Ya existe un cliente registrado con el nombre "${dup.rows[0].full_name}" (${formatCreditStatusLabel(dup.rows[0].credit_status)}). Edita el existente o agrega apellido/apodo para diferenciarlo.`,
      });
    }

    const id = generateUuidV7();
    await db.query(
      `INSERT INTO customers (id, branch_id, full_name, nickname, phone, credit_status, credit_limit, status_reason)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        id,
        branchId,
        cleanedName,
        d.nickname?.trim() || null,
        d.phone?.trim() || null,
        d.creditStatus,
        d.creditLimit ?? null,
        d.statusReason?.trim() || null,
      ],
    );
    broadcastCatalogChange(branchId, "CUSTOMER_CREATED");
    return reply.status(201).send({ id });
  });

  app.patch("/api/v1/branches/:branchId/customers/:customerId", async (request, reply) => {
    const { branchId, customerId } = request.params as { branchId: string; customerId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, customerId, "Cliente")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "settings", "edit");
    if (!auth) return;
    const parsed = customerSchema.partial().safeParse(request.body);
    if (!parsed.success) return reply.status(400).send({ error: "INVALID_CUSTOMER_PATCH", issues: parsed.error.issues });

    const d = parsed.data;
    const cleanedName = d.fullName ? d.fullName.trim().replace(/\s+/g, " ") : null;

    if (cleanedName) {
      const dup = await db.query<{ id: string; full_name: string; credit_status: string }>(
        `SELECT id, full_name, credit_status
         FROM customers
         WHERE branch_id = $1
           AND id <> $2
           AND lower(regexp_replace(btrim(full_name), '\s+', ' ', 'g')) = lower($3)
         LIMIT 1`,
        [branchId, customerId, cleanedName],
      );
      if (dup.rows[0]) {
        return reply.status(409).send({
          error: "CUSTOMER_NAME_ALREADY_EXISTS",
          message: `Ya existe otro cliente con el nombre "${dup.rows[0].full_name}" (${formatCreditStatusLabel(dup.rows[0].credit_status)}).`,
        });
      }
    }

    const hasCreditLimit = Object.prototype.hasOwnProperty.call(d, "creditLimit");
    const hasNickname = Object.prototype.hasOwnProperty.call(d, "nickname");
    const hasPhone = Object.prototype.hasOwnProperty.call(d, "phone");
    const hasStatusReason = Object.prototype.hasOwnProperty.call(d, "statusReason");

    const res = await db.query(
      `UPDATE customers
       SET full_name = COALESCE($3, full_name),
           nickname = CASE WHEN $4::boolean THEN $5 ELSE nickname END,
           phone = CASE WHEN $6::boolean THEN $7 ELSE phone END,
           credit_status = COALESCE($8, credit_status),
           credit_limit = CASE WHEN $9::boolean THEN $10 ELSE credit_limit END,
           status_reason = CASE WHEN $11::boolean THEN $12 ELSE status_reason END,
           updated_at = now()
       WHERE id = $1 AND branch_id = $2
       RETURNING id`,
      [
        customerId,
        branchId,
        cleanedName,
        hasNickname,
        hasNickname ? (d.nickname?.trim() || null) : null,
        hasPhone,
        hasPhone ? (d.phone?.trim() || null) : null,
        d.creditStatus ?? null,
        hasCreditLimit,
        hasCreditLimit ? (d.creditLimit ?? null) : null,
        hasStatusReason,
        hasStatusReason ? (d.statusReason?.trim() || null) : null,
      ],
    );
    if (res.rows.length === 0) return reply.status(404).send({ error: "CUSTOMER_NOT_FOUND" });
    broadcastCatalogChange(branchId, "CUSTOMER_UPDATED");
    return { id: customerId };
  });

  // Fortuitous unpaid tab incident: Waiters/Cashiers/Admins can register the non-paying customer
  // directly into Lista Negra (blacklist_blocked) with MANDATORY phone number & record the debt.
  // Strict rule preserved: waiters NEVER add/promote customers to Lista Blanca.
  const blacklistDebtSchema = z.object({
    fullName: z.string().trim().min(2, "Ingresa el nombre completo de la persona.").max(120),
    phone: z
      .string()
      .trim()
      .min(7, "El teléfono es obligatorio (mínimo 7 dígitos).")
      .max(40)
      .refine((val) => val.replace(/\D/g, "").length >= 7, "Ingresa un número de teléfono válido (mínimo 7 dígitos)."),
    nickname: z.string().trim().max(80).optional().nullable(),
    reason: z
      .string()
      .trim()
      .min(3, "Describe brevemente el motivo de la deuda.")
      .max(240)
      .default("No pudo pagar la cuenta (registrado en Lista Negra)"),
    amount: boundedMoneyNonNegSchema.optional(),
  });

  app.post("/api/v1/branches/:branchId/sub-accounts/:subAccountId/blacklist-debt", async (request, reply) => {
    const { branchId, subAccountId } = request.params as { branchId: string; subAccountId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, subAccountId, "Sub-cuenta")) {
      return;
    }
    const auth = await requireBranchModulePermission(request, reply, branchId, "pos", "edit");
    if (!auth) return;

    const parsed = blacklistDebtSchema.safeParse(request.body);
    if (!parsed.success) {
      const firstMsg = parsed.error.issues[0]?.message ?? "Datos inválidos para registrar la deuda en Lista Negra.";
      return reply.status(400).send({
        error: "INVALID_BLACKLIST_DEBT",
        message: firstMsg,
        issues: parsed.error.issues,
      });
    }

    const d = parsed.data;
    const cleanedPhone = d.phone.trim();
    const phoneDigits = cleanedPhone.replace(/\D/g, "");

    try {
      const result = await withTransaction(async (client) => {
        const subRes = await client.query<{
          id: string;
          table_session_id: string;
          status: string;
          total_amount: string;
          paid_amount: string;
          credit_amount: string;
        }>(
          `SELECT id, table_session_id, status, total_amount::text, paid_amount::text, credit_amount::text
           FROM sub_accounts
           WHERE id = $1 AND branch_id = $2
           FOR UPDATE`,
          [subAccountId, branchId],
        );
        const subRow = subRes.rows[0];
        if (!subRow) {
          throw Object.assign(new Error("Sub-cuenta no encontrada en esta sucursal."), {
            statusCode: 404,
            code: "SUB_ACCOUNT_NOT_FOUND",
          });
        }
        if (subRow.status !== "open") {
          throw Object.assign(new Error("Esta sub-cuenta ya está cerrada y no admite nuevos cargos."), {
            statusCode: 409,
            code: "SUB_ACCOUNT_ALREADY_CLOSED",
          });
        }

        const total = Number(subRow.total_amount ?? "0");
        const paid = Number(subRow.paid_amount ?? "0");
        const credit = Number(subRow.credit_amount ?? "0");
        const remaining = Math.max(0, Math.round((total - paid - credit) * 100) / 100);
        if (remaining <= 0.01) {
          throw Object.assign(new Error("Esta cuenta no tiene saldo pendiente por registrar."), {
            statusCode: 400,
            code: "NO_REMAINING_BALANCE",
          });
        }

        const requestedAmount = d.amount !== undefined && d.amount > 0 ? d.amount : remaining;
        if (requestedAmount > remaining + 0.01) {
          throw Object.assign(
            new Error(`El monto adeudado ($${requestedAmount}) supera el saldo pendiente ($${remaining}).`),
            { statusCode: 400, code: "DEBT_EXCEEDS_BALANCE" },
          );
        }
        const appliedAmount = Math.round(Math.min(requestedAmount, remaining) * 100) / 100;

        // Active shift (or create fallback open shift if needed)
        const shiftRes = await client.query<{ id: string }>(
          `SELECT id FROM cash_shifts WHERE branch_id = $1 AND status = 'open' LIMIT 1`,
          [branchId],
        );
        let shiftId = shiftRes.rows[0]?.id;
        if (!shiftId) {
          shiftId = generateUuidV7();
          await client.query(
            `INSERT INTO cash_shifts (id, branch_id, opened_by, status, opening_float)
             VALUES ($1, $2, $3, 'open', 0)`,
            [shiftId, branchId, auth.userId],
          );
        }

        // Reuse existing customer with same phone digits in this branch or create a new one,
        // ALWAYS placing/keeping them in Lista Negra (blacklist_blocked) with credit_limit = 0.
        const existingCust = await client.query<{
          id: string;
          full_name: string;
          current_debt: string;
        }>(
          `SELECT id, full_name, current_debt::text
           FROM customers
           WHERE branch_id = $1
             AND regexp_replace(COALESCE(phone, ''), '[^0-9]+', '', 'g') = $2
           LIMIT 1
           FOR UPDATE`,
          [branchId, phoneDigits],
        );

        let customerId: string;
        let finalFullName: string;
        let nextDebt: number;

        if (existingCust.rows[0]) {
          customerId = existingCust.rows[0].id;
          finalFullName = d.fullName.trim() || existingCust.rows[0].full_name;
          const prevDebt = Number(existingCust.rows[0].current_debt ?? "0");
          nextDebt = Math.round((prevDebt + appliedAmount) * 100) / 100;
          await client.query(
            `UPDATE customers
             SET full_name = $2,
                 nickname = COALESCE($3, nickname),
                 phone = $4,
                 credit_status = 'blacklist_blocked',
                 credit_limit = 0,
                 current_debt = $5,
                 status_reason = $6,
                 updated_at = now()
             WHERE id = $1 AND branch_id = $7`,
            [
              customerId,
              finalFullName,
              d.nickname?.trim() || null,
              cleanedPhone,
              nextDebt,
              d.reason.trim(),
              branchId,
            ],
          );
        } else {
          customerId = generateUuidV7();
          finalFullName = d.fullName.trim();
          nextDebt = appliedAmount;
          await client.query(
            `INSERT INTO customers (
               id, branch_id, full_name, nickname, phone,
               credit_status, credit_limit, current_debt, status_reason
             ) VALUES ($1, $2, $3, $4, $5, 'blacklist_blocked', 0, $6, $7)`,
            [
              customerId,
              branchId,
              finalFullName,
              d.nickname?.trim() || null,
              cleanedPhone,
              nextDebt,
              d.reason.trim(),
            ],
          );
        }

        const ledgerNotes = `Deuda sin pago (Lista Negra): ${d.reason.trim()}`.slice(0, 200);
        await client.query(
          `INSERT INTO customer_credit_ledger (
             id, branch_id, customer_id, cash_shift_id, sub_account_id,
             entry_type, amount_delta, balance_after, notes, created_by, idempotency_key
           ) VALUES ($1, $2, $3, $4, $5, 'charge', $6, $7, $8, $9, $10)`,
          [
            generateUuidV7(),
            branchId,
            customerId,
            shiftId,
            subAccountId,
            appliedAmount,
            nextDebt,
            ledgerNotes,
            auth.userId,
            generateUuidV7(),
          ],
        );

        const nextCredit = Math.round((credit + appliedAmount) * 100) / 100;
        const settled = paid + nextCredit >= total - 0.01;
        const closedStatus = paid > 0 ? "partial_credit" : "credit";

        await client.query(
          `UPDATE sub_accounts
           SET customer_id = $2,
               credit_amount = $3,
               status = CASE WHEN $4 THEN $5 ELSE status END,
               closed_at = CASE WHEN $4 THEN now() ELSE closed_at END,
               closed_in_shift_id = CASE WHEN $4 THEN $6 ELSE closed_in_shift_id END,
               version = version + 1,
               updated_at = now()
           WHERE id = $1 AND branch_id = $7`,
          [subAccountId, customerId, nextCredit, settled, closedStatus, shiftId, branchId],
        );

        if (settled) {
          const openLeft = await client.query<{ cnt: string }>(
            `SELECT COUNT(*)::text AS cnt FROM sub_accounts WHERE table_session_id = $1 AND status = 'open'`,
            [subRow.table_session_id],
          );
          if (Number(openLeft.rows[0]?.cnt ?? "0") === 0) {
            await client.query(
              `UPDATE table_sessions SET status = 'closed', closed_at = now() WHERE id = $1 AND status = 'open'`,
              [subRow.table_session_id],
            );
          }
        }

        return {
          customerId,
          fullName: finalFullName,
          phone: cleanedPhone,
          creditStatus: "blacklist_blocked" as const,
          amountCharged: appliedAmount,
          newDebt: nextDebt,
          subAccountClosed: settled,
        };
      });

      broadcastCatalogChange(branchId, "BLACKLIST_DEBT_REGISTERED");
      branchHub.broadcast({
        type: "ORDER_UPDATED",
        branchId,
        originDeviceId: "server",
        timestamp: new Date().toISOString(),
        payload: { action: "BLACKLIST_DEBT_REGISTERED", subAccountId, customerId: result.customerId },
      });
      return reply.status(201).send(result);
    } catch (err: unknown) {
      const e = err as { statusCode?: number; code?: string; message?: string };
      if (e.statusCode) {
        return reply.status(e.statusCode).send({
          error: e.code ?? "BLACKLIST_DEBT_FAILED",
          message: e.message ?? "No se pudo registrar la deuda en Lista Negra.",
        });
      }
      throw err;
    }
  });
}

