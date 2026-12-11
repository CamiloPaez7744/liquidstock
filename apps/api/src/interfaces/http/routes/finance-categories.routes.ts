import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { generateUuidV7 } from "@liquistock/domain";
import {
  requireBranchAnyModulePermission,
  requireBranchModulePermission,
} from "../../../infrastructure/auth/auth-guard.js";
import {
  ensureDefaultFinanceCategories,
  type FinanceCategoryColor,
  type FinanceCategoryDirection,
} from "../../../infrastructure/db/finance-categories.js";
import { db } from "../../../infrastructure/db/pool.js";
import { branchHub } from "../../../infrastructure/realtime/branch-hub.js";
import { requireValidUuid } from "../validation.js";

const colorEnum = z.enum(["amber", "cyan", "emerald", "magenta", "rose", "slate"]);
const directionEnum = z.enum(["income", "expense"]);

const createCategorySchema = z.object({
  direction: directionEnum,
  parentId: z.string().uuid().optional().nullable(),
  name: z.string().trim().min(2).max(60),
  colorToken: colorEnum.optional(),
});

const patchCategorySchema = z.object({
  name: z.string().trim().min(2).max(60).optional(),
  colorToken: colorEnum.optional(),
  parentId: z.string().uuid().optional().nullable(),
  sortOrder: z.number().int().min(0).max(10_000).optional(),
  isActive: z.boolean().optional(),
});

type CategoryRow = {
  id: string;
  branchId: string;
  direction: FinanceCategoryDirection;
  parentId: string | null;
  code: string | null;
  name: string;
  colorToken: FinanceCategoryColor;
  sortOrder: number;
  isSystem: boolean;
  isActive: boolean;
  usageCount: number;
};

export interface FinanceCategoryNode {
  id: string;
  direction: FinanceCategoryDirection;
  parentId: string | null;
  code: string | null;
  name: string;
  colorToken: FinanceCategoryColor;
  sortOrder: number;
  isSystem: boolean;
  isActive: boolean;
  usageCount: number;
  subcategories: FinanceCategoryNode[];
}

function buildTree(rows: CategoryRow[], direction: FinanceCategoryDirection): FinanceCategoryNode[] {
  const dirRows = rows.filter((r) => r.direction === direction);
  const parents = dirRows
    .filter((r) => r.parentId === null)
    .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const byParent = new Map<string, CategoryRow[]>();
  for (const r of dirRows) {
    if (!r.parentId) continue;
    const list = byParent.get(r.parentId) ?? [];
    list.push(r);
    byParent.set(r.parentId, list);
  }

  return parents.map((p) => {
    const children = (byParent.get(p.id) ?? [])
      .sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name))
      .map((c) => ({
        id: c.id,
        direction: c.direction,
        parentId: c.parentId,
        code: c.code,
        name: c.name,
        colorToken: c.colorToken,
        sortOrder: c.sortOrder,
        isSystem: c.isSystem,
        isActive: c.isActive,
        usageCount: c.usageCount,
        subcategories: [],
      }));
    const totalUsage = p.usageCount + children.reduce((acc, c) => acc + c.usageCount, 0);
    return {
      id: p.id,
      direction: p.direction,
      parentId: null,
      code: p.code,
      name: p.name,
      colorToken: p.colorToken,
      sortOrder: p.sortOrder,
      isSystem: p.isSystem,
      isActive: p.isActive,
      usageCount: totalUsage,
      subcategories: children,
    };
  });
}

export async function registerFinanceCategoriesRoutes(app: FastifyInstance) {
  // List hierarchical finance categories (auto-seeds defaults & backfills untagged rows)
  app.get("/api/v1/branches/:branchId/finance/categories", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchAnyModulePermission(request, reply, branchId, [
      { moduleId: "finance", requiredLevel: "view" },
      { moduleId: "cash", requiredLevel: "view" },
    ]);
    if (!auth) return;

    await ensureDefaultFinanceCategories(branchId);

    const query = request.query as { includeInactive?: string };
    const includeInactive = query.includeInactive === "true";

    const res = await db.query<CategoryRow>(
      `SELECT fc.id, fc.branch_id AS "branchId", fc.direction, fc.parent_id AS "parentId",
              fc.code, fc.name, fc.color_token AS "colorToken",
              fc.sort_order AS "sortOrder", fc.is_system AS "isSystem",
              fc.is_active AS "isActive",
              (
                COALESCE((SELECT COUNT(*)::int FROM cash_expenses ce WHERE ce.branch_id = fc.branch_id AND ce.finance_category_id = fc.id), 0) +
                COALESCE((SELECT COUNT(*)::int FROM cash_extras cx WHERE cx.branch_id = fc.branch_id AND cx.finance_category_id = fc.id), 0)
              )::int AS "usageCount"
       FROM finance_categories fc
       WHERE fc.branch_id = $1 ${includeInactive ? "" : "AND fc.is_active = true"}
       ORDER BY fc.direction ASC, fc.sort_order ASC, fc.name ASC`,
      [branchId],
    );

    return {
      categories: res.rows,
      expenseCategories: buildTree(res.rows, "expense"),
      incomeCategories: buildTree(res.rows, "income"),
    };
  });

  // Create custom category or subcategory (strict 2-level hierarchy)
  app.post("/api/v1/branches/:branchId/finance/categories", async (request, reply) => {
    const { branchId } = request.params as { branchId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal")) return;
    const auth = await requireBranchModulePermission(request, reply, branchId, "finance", "edit");
    if (!auth) return;

    await ensureDefaultFinanceCategories(branchId);

    const parsed = createCategorySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_FINANCE_CATEGORY",
        message: "Ingresa un nombre válido (2 a 60 caracteres) y tipo de movimiento.",
        issues: parsed.error.issues,
      });
    }
    const d = parsed.data;
    let resolvedColor: FinanceCategoryColor =
      d.colorToken ?? (d.direction === "income" ? "emerald" : "cyan");

    if (d.parentId) {
      const parentRes = await db.query<{
        id: string;
        direction: FinanceCategoryDirection;
        parent_id: string | null;
        color_token: FinanceCategoryColor;
      }>(
        `SELECT id, direction, parent_id, color_token
         FROM finance_categories
         WHERE id = $1 AND branch_id = $2 AND is_active = true
         LIMIT 1`,
        [d.parentId, branchId],
      );
      const parent = parentRes.rows[0];
      if (!parent) {
        return reply.status(404).send({
          error: "PARENT_CATEGORY_NOT_FOUND",
          message: "La categoría padre no existe o está archivada.",
        });
      }
      if (parent.direction !== d.direction) {
        return reply.status(400).send({
          error: "PARENT_DIRECTION_MISMATCH",
          message: "La subcategoría debe tener el mismo tipo (ingreso/egreso) que su categoría padre.",
        });
      }
      if (parent.parent_id !== null) {
        return reply.status(400).send({
          error: "MAX_CATEGORY_DEPTH",
          message: "Solo se permiten dos niveles: Categoría y Subcategoría.",
        });
      }
      if (!d.colorToken) {
        resolvedColor = parent.color_token;
      }
    }

    const maxSortRes = await db.query<{ next_sort: number }>(
      `SELECT COALESCE(MAX(sort_order), 0) + 10 AS next_sort
       FROM finance_categories
       WHERE branch_id = $1 AND direction = $2 AND parent_id IS NOT DISTINCT FROM $3::uuid`,
      [branchId, d.direction, d.parentId ?? null],
    );

    const id = generateUuidV7();
    try {
      await db.query(
        `INSERT INTO finance_categories
           (id, branch_id, direction, parent_id, code, name, color_token, sort_order, is_system, is_active)
         VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, false, true)`,
        [
          id,
          branchId,
          d.direction,
          d.parentId ?? null,
          d.name,
          resolvedColor,
          maxSortRes.rows[0]?.next_sort ?? 10,
        ],
      );
    } catch (err: unknown) {
      const pgCode =
        typeof err === "object" && err && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      if (pgCode === "23505") {
        return reply.status(409).send({
          error: "FINANCE_CATEGORY_EXISTS",
          message: "Ya existe una categoría o subcategoría con ese nombre en este nivel.",
        });
      }
      throw err;
    }

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "FINANCE_CATEGORY_CREATED", categoryId: id },
    });

    return reply.status(201).send({
      id,
      direction: d.direction,
      parentId: d.parentId ?? null,
      name: d.name,
      colorToken: resolvedColor,
    });
  });

  // Update / rename / recolor / reactivate a finance category
  app.patch("/api/v1/branches/:branchId/finance/categories/:categoryId", async (request, reply) => {
    const { branchId, categoryId } = request.params as { branchId: string; categoryId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, categoryId, "Categoría")) {
      return;
    }
    const auth = await requireBranchModulePermission(request, reply, branchId, "finance", "edit");
    if (!auth) return;

    const parsed = patchCategorySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        error: "INVALID_FINANCE_CATEGORY_PATCH",
        message: "Verifica los datos de la categoría.",
        issues: parsed.error.issues,
      });
    }
    const d = parsed.data;

    const existingRes = await db.query<{
      id: string;
      direction: FinanceCategoryDirection;
      parent_id: string | null;
    }>(
      `SELECT id, direction, parent_id
       FROM finance_categories
       WHERE id = $1 AND branch_id = $2
       LIMIT 1`,
      [categoryId, branchId],
    );
    const current = existingRes.rows[0];
    if (!current) {
      return reply.status(404).send({ error: "FINANCE_CATEGORY_NOT_FOUND", message: "Categoría no encontrada." });
    }

    let nextParentId = current.parent_id;
    if (d.parentId !== undefined) {
      if (d.parentId === categoryId) {
        return reply.status(400).send({
          error: "INVALID_PARENT_CATEGORY",
          message: "Una categoría no puede ser padre de sí misma.",
        });
      }
      if (d.parentId !== null) {
        const hasChildren = await db.query(
          `SELECT 1 FROM finance_categories WHERE parent_id = $1 AND branch_id = $2 LIMIT 1`,
          [categoryId, branchId],
        );
        if (hasChildren.rows.length > 0) {
          return reply.status(400).send({
            error: "CATEGORY_HAS_CHILDREN",
            message: "No puedes convertir en subcategoría una categoría que ya tiene subcategorías.",
          });
        }
        const parentCheck = await db.query<{ direction: FinanceCategoryDirection; parent_id: string | null }>(
          `SELECT direction, parent_id FROM finance_categories
           WHERE id = $1 AND branch_id = $2 AND is_active = true`,
          [d.parentId, branchId],
        );
        if (!parentCheck.rows[0] || parentCheck.rows[0].direction !== current.direction || parentCheck.rows[0].parent_id !== null) {
          return reply.status(400).send({
            error: "INVALID_PARENT_CATEGORY",
            message: "Categoría padre inválida para este tipo de movimiento.",
          });
        }
      }
      nextParentId = d.parentId;
    }

    try {
      await db.query(
        `UPDATE finance_categories
         SET name = COALESCE($3, name),
             color_token = COALESCE($4, color_token),
             parent_id = $5::uuid,
             sort_order = COALESCE($6, sort_order),
             is_active = COALESCE($7, is_active),
             updated_at = now()
         WHERE id = $1 AND branch_id = $2`,
        [
          categoryId,
          branchId,
          d.name ?? null,
          d.colorToken ?? null,
          nextParentId,
          d.sortOrder ?? null,
          d.isActive ?? null,
        ],
      );
      // Propagate color change to children if parent color updated
      if (d.colorToken && nextParentId === null) {
        await db.query(
          `UPDATE finance_categories SET color_token = $3, updated_at = now()
           WHERE branch_id = $1 AND parent_id = $2`,
          [branchId, categoryId, d.colorToken],
        );
      }
    } catch (err: unknown) {
      const pgCode =
        typeof err === "object" && err && "code" in err
          ? String((err as { code?: unknown }).code)
          : "";
      if (pgCode === "23505") {
        return reply.status(409).send({
          error: "FINANCE_CATEGORY_EXISTS",
          message: "Ya existe otra categoría con ese nombre en el mismo nivel.",
        });
      }
      throw err;
    }

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "FINANCE_CATEGORY_UPDATED", categoryId },
    });

    return { id: categoryId };
  });

  // Archive or delete a finance category (soft-archive if referenced by historical movements)
  app.delete("/api/v1/branches/:branchId/finance/categories/:categoryId", async (request, reply) => {
    const { branchId, categoryId } = request.params as { branchId: string; categoryId: string };
    if (!requireValidUuid(reply, branchId, "Sucursal") || !requireValidUuid(reply, categoryId, "Categoría")) {
      return;
    }
    const auth = await requireBranchModulePermission(request, reply, branchId, "finance", "edit");
    if (!auth) return;

    const existingRes = await db.query<{ id: string; parent_id: string | null }>(
      `SELECT id, parent_id FROM finance_categories WHERE id = $1 AND branch_id = $2`,
      [categoryId, branchId],
    );
    if (!existingRes.rows[0]) {
      return reply.status(404).send({ error: "FINANCE_CATEGORY_NOT_FOUND", message: "Categoría no encontrada." });
    }

    const idsToCheckRes = await db.query<{ id: string }>(
      `SELECT id FROM finance_categories WHERE branch_id = $1 AND (id = $2 OR parent_id = $2)`,
      [branchId, categoryId],
    );
    const ids = idsToCheckRes.rows.map((r) => r.id);

    const usageRes = await db.query<{ cnt: string }>(
      `SELECT (
         COALESCE((SELECT COUNT(*) FROM cash_expenses WHERE branch_id = $1 AND finance_category_id = ANY($2::uuid[])), 0) +
         COALESCE((SELECT COUNT(*) FROM cash_extras WHERE branch_id = $1 AND finance_category_id = ANY($2::uuid[])), 0)
       )::text AS cnt`,
      [branchId, ids],
    );
    const used = Number(usageRes.rows[0]?.cnt ?? "0") > 0;

    if (used) {
      await db.query(
        `UPDATE finance_categories SET is_active = false, updated_at = now()
         WHERE branch_id = $1 AND (id = $2 OR parent_id = $2)`,
        [branchId, categoryId],
      );
    } else {
      await db.query(
        `DELETE FROM finance_categories WHERE branch_id = $1 AND id = $2`,
        [branchId, categoryId],
      );
    }

    branchHub.broadcast({
      type: "SHIFT_UPDATED",
      branchId,
      originDeviceId: "finance",
      timestamp: new Date().toISOString(),
      payload: { action: "FINANCE_CATEGORY_DELETED", categoryId, archived: used },
    });

    return { id: categoryId, archived: used, deleted: !used };
  });
}
