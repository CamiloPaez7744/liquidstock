import type {
  Ally,
  ComboTemplate,
  InventoryItem,
  MenuProduct,
  OperatingScheduleSlot,
  ProductPresentation,
} from "../entities/types.js";
import { explodePresentationSale } from "./recipe-exploder.js";

export type UnavailabilityReason =
  | "PRODUCT_DISABLED"
  | "PRESENTATION_DISABLED"
  | "OUT_OF_STOCK"
  | "ALLY_CLOSED"
  | "OUTSIDE_SCHEDULE";

export interface PresentationAvailability {
  presentationId: string;
  available: boolean;
  /** Maximum servings currently possible based on limiting ingredient (null = unlimited / ally-only). */
  maxServings: number | null;
  /** True when maxServings is low (<= 5) so POS can show a helpful amber badge without blocking. */
  isLowStock: boolean;
  reason?: UnavailabilityReason;
  detail?: string;
}

/**
 * Checks if a local "HH:MM" time falls inside [startTime, endTime],
 * naturally handling overnight bar windows (e.g., 18:00 -> 02:00).
 */
export function isWithinTimeWindow(
  currentTimeHHMM: string,
  startTime?: string | null,
  endTime?: string | null,
): boolean {
  if (!startTime || !endTime) return true;
  if (startTime <= endTime) {
    return currentTimeHHMM >= startTime && currentTimeHHMM <= endTime;
  }
  // Overnight window (e.g. 18:00 to 02:00)
  return currentTimeHHMM >= startTime || currentTimeHHMM <= endTime;
}

export function isScheduleOpenAt(
  slots: readonly OperatingScheduleSlot[] | null | undefined,
  isoDayOfWeek: number,
  currentTimeHHMM: string,
  currentDateYYYYMMDD?: string,
): boolean {
  if (!slots || slots.length === 0) return true;
  const prevIsoDay = isoDayOfWeek === 1 ? 7 : isoDayOfWeek - 1;

  for (const slot of slots) {
    if (currentDateYYYYMMDD) {
      if (slot.validFrom && currentDateYYYYMMDD < slot.validFrom) continue;
      if (slot.validUntil && currentDateYYYYMMDD > slot.validUntil) continue;
    }

    const days = slot.daysOfWeek ?? [];
    const appliesToday = days.length === 0 || days.includes(isoDayOfWeek);
    const appliesYesterday = days.length === 0 || days.includes(prevIsoDay);

    if (slot.openTime <= slot.closeTime) {
      // Same-day window (e.g. 12:00 -> 23:00)
      if (appliesToday && currentTimeHHMM >= slot.openTime && currentTimeHHMM <= slot.closeTime) {
        return true;
      }
    } else {
      // Overnight window (e.g. Fri 17:00 -> Sat 03:00)
      if (appliesToday && currentTimeHHMM >= slot.openTime) {
        return true;
      }
      if (appliesYesterday && currentTimeHHMM <= slot.closeTime) {
        return true;
      }
    }
  }

  return false;
}

export function isAllyOpenAt(
  ally: Ally,
  isoDayOfWeek: number,
  currentTimeHHMM: string,
  currentDateYYYYMMDD?: string,
): boolean {
  if (!ally.isActive || ally.isTemporarilyClosed) {
    return false;
  }

  if (ally.operatingSchedules && ally.operatingSchedules.length > 0) {
    return isScheduleOpenAt(ally.operatingSchedules, isoDayOfWeek, currentTimeHHMM, currentDateYYYYMMDD);
  }

  const schedule = ally.operatingSchedule;
  if (!schedule) return true;

  if (schedule.openTime && schedule.closeTime && schedule.openTime > schedule.closeTime) {
    const prevIsoDay = isoDayOfWeek === 1 ? 7 : isoDayOfWeek - 1;
    const days = schedule.daysOfWeek ?? [];
    const appliesToday = days.length === 0 || days.includes(isoDayOfWeek);
    const appliesYesterday = days.length === 0 || days.includes(prevIsoDay);
    return (
      (appliesToday && currentTimeHHMM >= schedule.openTime) ||
      (appliesYesterday && currentTimeHHMM <= schedule.closeTime)
    );
  }

  if (schedule.daysOfWeek && schedule.daysOfWeek.length > 0 && !schedule.daysOfWeek.includes(isoDayOfWeek)) {
    return false;
  }

  return isWithinTimeWindow(currentTimeHHMM, schedule.openTime, schedule.closeTime);
}

export interface MatchedComboOffer {
  template: ComboTemplate;
  finalPrice: number;
  allyName: string | null;
  canFulfill: boolean;
  insufficientReason?: string | null;
}

export function computeComboTemplatePrice(
  template: ComboTemplate,
  presentationSalePrice: number,
): number {
  const baseQty = Math.max(1, Math.trunc(template.baseQuantity ?? 1));
  if (template.pricingMode === "add_on_price") {
    return Math.round((presentationSalePrice * baseQty + template.priceValue) * 100) / 100;
  }
  return Math.round(template.priceValue * 100) / 100;
}

/**
 * Formats the display label of a combo for POS buttons, tickets, and Mi Cuenta:
 * - If the admin set a custom name (`shortLabel`, e.g. "Combo 1"), returns it directly.
 * - Otherwise falls back to "<qty× ><presentation> + <companion name>".
 */
export function formatComboDisplayLabel(
  template: Pick<ComboTemplate, "name" | "shortLabel" | "baseQuantity">,
  basePresentationLabel: string,
): string {
  const customName = template.shortLabel?.trim();
  if (customName) return customName;
  const baseQty = Math.max(1, Math.trunc(template.baseQuantity ?? 1));
  return `${baseQty > 1 ? `${baseQty}× ` : ""}${basePresentationLabel} + ${template.name}`;
}

/**
 * Builds the effective presentation recipes for a unified combo sale:
 * - Scales the chosen drink's own recipes by `template.baseQuantity` (preserving foam/pour loss)
 * - Appends any fixed in-house companion ingredients (`template.fixedRecipes`) so BOTH
 *   the dynamically chosen drink and the fixed house food deduct atomically in one ledger pass!
 */
export function buildComboPresentationForExplosion(
  presentation: ProductPresentation,
  template: ComboTemplate,
): ProductPresentation {
  const baseQty = Math.max(1, Math.trunc(template.baseQuantity ?? 1));
  const scaledDrinkRecipes = presentation.recipes.map((rec) => ({
    ...rec,
    displayQuantity: Math.round(rec.displayQuantity * baseQty * 1000) / 1000,
    quantityBase: Math.round(rec.quantityBase * baseQty * 1000) / 1000,
    fixedLossBase: Math.round(rec.fixedLossBase * baseQty * 1000) / 1000,
  }));

  const houseRecipes = (template.fixedRecipes ?? []).map((fr, idx) => ({
    id: `combo-fixed-${template.id}-${idx}`,
    presentationId: presentation.id,
    inventoryItemId: fr.inventoryItemId,
    displayUnit: fr.displayUnit,
    displayQuantity: fr.displayQuantity,
    quantityBase: fr.quantityBase,
    pourLossPercent: 0,
    fixedLossBase: 0,
  }));

  return {
    ...presentation,
    recipes: [...scaledDrinkRecipes, ...houseRecipes],
  };
}

/**
 * Checks whether a combo template is currently within its optional temporary / event schedule
 * (validFrom..validUntil calendar dates, daysOfWeek, and optional startTime..endTime including overnight).
 */
export function isComboTemplateScheduledAt(
  template: Pick<
    ComboTemplate,
    "isActive" | "validFrom" | "validUntil" | "daysOfWeek" | "startTime" | "endTime"
  >,
  clock: {
    isoDayOfWeek: number;
    currentTimeHHMM: string;
    currentDateYYYYMMDD?: string;
  },
): boolean {
  if (!template.isActive) return false;
  if (clock.currentDateYYYYMMDD) {
    if (template.validFrom && clock.currentDateYYYYMMDD < template.validFrom) return false;
    if (template.validUntil && clock.currentDateYYYYMMDD > template.validUntil) return false;
  }

  const days = template.daysOfWeek ?? [];
  if (template.startTime && template.endTime && template.startTime > template.endTime) {
    // Overnight event window (e.g. Fri 18:00 -> Sat 02:00)
    const prevIsoDay = clock.isoDayOfWeek === 1 ? 7 : clock.isoDayOfWeek - 1;
    const appliesToday = days.length === 0 || days.includes(clock.isoDayOfWeek);
    const appliesYesterday = days.length === 0 || days.includes(prevIsoDay);
    return (
      (appliesToday && clock.currentTimeHHMM >= template.startTime) ||
      (appliesYesterday && clock.currentTimeHHMM <= template.endTime)
    );
  }

  if (days.length > 0 && !days.includes(clock.isoDayOfWeek)) return false;
  return isWithinTimeWindow(clock.currentTimeHHMM, template.startTime, template.endTime);
}

/**
 * Checks whether a combo template applies to a given product + presentation.
 * When `template.presentationName` is set (e.g. "Vaso 330ml" or "Copa Evento"), matches by exact
 * case-insensitive presentation name; otherwise falls back to `template.presentationGroup`.
 */
export function comboTemplateMatchesPresentation(
  template: Pick<
    ComboTemplate,
    "scopeType" | "targetId" | "presentationGroup" | "presentationName"
  >,
  product: Pick<MenuProduct, "id" | "categoryId">,
  presentation: Pick<ProductPresentation, "name" | "presentationGroup">,
): boolean {
  if (template.scopeType === "category" && template.targetId !== product.categoryId) return false;
  if (template.scopeType === "product" && template.targetId !== product.id) return false;

  const targetName = template.presentationName?.trim().toLowerCase();
  if (targetName) {
    return presentation.name.trim().toLowerCase() === targetName;
  }
  return template.presentationGroup === presentation.presentationGroup;
}

export function getMatchingComboTemplatesForPresentation(params: {
  product: MenuProduct;
  presentation: ProductPresentation;
  comboTemplates: readonly ComboTemplate[];
  alliesById: ReadonlyMap<string, Ally>;
  inventoryById?: ReadonlyMap<string, InventoryItem>;
  presentationMaxServings?: number | null;
  isoDayOfWeek: number;
  currentTimeHHMM: string;
  currentDateYYYYMMDD?: string;
  autoHideClosedAllies?: boolean;
}): MatchedComboOffer[] {
  const {
    product,
    presentation,
    comboTemplates,
    alliesById,
    inventoryById,
    presentationMaxServings,
    isoDayOfWeek,
    currentTimeHHMM,
    currentDateYYYYMMDD,
    autoHideClosedAllies = true,
  } = params;

  const offers: MatchedComboOffer[] = [];
  for (const tpl of comboTemplates) {
    if (
      !isComboTemplateScheduledAt(tpl, {
        isoDayOfWeek,
        currentTimeHHMM,
        currentDateYYYYMMDD,
      })
    ) {
      continue;
    }
    if (!comboTemplateMatchesPresentation(tpl, product, presentation)) continue;

    let allyName: string | null = null;
    if (tpl.allyId) {
      const ally = alliesById.get(tpl.allyId);
      if (ally) {
        allyName = ally.name;
        if (
          autoHideClosedAllies &&
          !isAllyOpenAt(ally, isoDayOfWeek, currentTimeHHMM, currentDateYYYYMMDD)
        ) {
          continue;
        }
      }
    }

    const baseQty = Math.max(1, Math.trunc(tpl.baseQuantity ?? 1));
    let canFulfill = true;
    let insufficientReason: string | null = null;

    if (
      presentationMaxServings !== undefined &&
      presentationMaxServings !== null &&
      presentationMaxServings < baseQty
    ) {
      canFulfill = false;
      insufficientReason = `Requiere ${baseQty}× ${presentation.shortLabel ?? presentation.name}`;
    }

    if (canFulfill && inventoryById && tpl.fixedRecipes && tpl.fixedRecipes.length > 0) {
      for (const fr of tpl.fixedRecipes) {
        const inv = inventoryById.get(fr.inventoryItemId);
        if (inv && inv.currentStockBase + 0.0001 < fr.quantityBase) {
          canFulfill = false;
          insufficientReason = `Sin stock de ${inv.name}`;
          break;
        }
      }
    }

    offers.push({
      template: tpl,
      finalPrice: computeComboTemplatePrice(tpl, presentation.salePrice),
      allyName,
      canFulfill,
      insufficientReason,
    });
  }
  return offers;
}

/**
 * Real-time catalog & inventory synchronization evaluator (runs identically offline in tablets and on server):
 * 1. Prevents selling items whose keg / bottle / recipe ingredients are depleted (accounting for foam loss!).
 *    Example: If an IPA keg has 1,800 ml left -> Jirafa 3L is OUT_OF_STOCK, while Pinta 500 ml still shows 3 left!
 * 2. Automatically hides/blocks third-party ally products & combos once the ally restaurant closes for the night.
 */
export interface AutoUncorkStep {
  sourceItemId: string;
  sourceName: string;
  unitsToOpen: number;
  volumeAddedBase: number;
  unitCost: number;
}

/**
 * Returns ordered candidate sealed containers eligible to be uncorked into `openItem`:
 * 1) Explicit `openItem.uncorkSourceItemId` first (if active & uncorkable)
 * 2) Other active sealed siblings under the same `parentProductId`, largest container first (Litro -> Botella -> Media).
 */
export function getUncorkCandidateSources(
  openItem: InventoryItem,
  inventoryById: ReadonlyMap<string, InventoryItem>,
): InventoryItem[] {
  if (openItem.baseUnit !== "ml") return [];
  const candidates: InventoryItem[] = [];
  const seen = new Set<string>([openItem.id]);

  if (openItem.uncorkSourceItemId) {
    const preferred = inventoryById.get(openItem.uncorkSourceItemId);
    if (
      preferred &&
      preferred.isActive &&
      preferred.baseUnit === "unit" &&
      (preferred.containerVolumeBase ?? 0) > 0
    ) {
      candidates.push(preferred);
      seen.add(preferred.id);
    }
  }

  if (openItem.parentProductId) {
    const siblings: InventoryItem[] = [];
    for (const item of inventoryById.values()) {
      if (
        !seen.has(item.id) &&
        item.isActive &&
        item.parentProductId === openItem.parentProductId &&
        item.baseUnit === "unit" &&
        (item.containerVolumeBase ?? 0) > 0
      ) {
        siblings.push(item);
        seen.add(item.id);
      }
    }
    siblings.sort((a, b) => (b.containerVolumeBase ?? 0) - (a.containerVolumeBase ?? 0));
    candidates.push(...siblings);
  }

  return candidates;
}

/**
 * Computes the exact sealed containers that must be auto-uncorked when an open bar pool (`ml`)
 * does not have enough open liquid to fulfill `requiredBase`.
 */
export function resolveAutoUncorkPlan(
  openItem: InventoryItem,
  requiredBase: number,
  inventoryById: ReadonlyMap<string, InventoryItem>,
): AutoUncorkStep[] {
  if (!openItem.autoUncork || openItem.baseUnit !== "ml") return [];
  const currentOpen = Math.max(0, openItem.currentStockBase);
  let deficit = Math.round((requiredBase - currentOpen) * 1000) / 1000;
  if (deficit <= 0) return [];

  const steps: AutoUncorkStep[] = [];
  const candidates = getUncorkCandidateSources(openItem, inventoryById);

  for (const src of candidates) {
    if (deficit <= 0) break;
    const availableUnits = Math.floor(Math.max(0, src.currentStockBase));
    const vol = src.containerVolumeBase ?? 0;
    if (availableUnits <= 0 || vol <= 0) continue;

    const neededUnits = Math.ceil(deficit / vol);
    const unitsToOpen = Math.min(availableUnits, neededUnits);
    if (unitsToOpen <= 0) continue;

    const volumeAddedBase = Math.round(unitsToOpen * vol * 1000) / 1000;
    steps.push({
      sourceItemId: src.id,
      sourceName: src.containerLabel?.trim() || src.name,
      unitsToOpen,
      volumeAddedBase,
      unitCost: src.avgUnitCostBase,
    });
    deficit = Math.round((deficit - volumeAddedBase) * 1000) / 1000;
  }

  return steps;
}

/**
 * Returns effective available stock in base units for POS availability calculation.
 * For open bar pools with `autoUncork = true`, includes liquid available in sealed source containers.
 */
export function getEffectiveStockBase(
  item: InventoryItem,
  inventoryById: ReadonlyMap<string, InventoryItem>,
): number {
  const base = Math.max(0, item.currentStockBase);
  if (!item.autoUncork || item.baseUnit !== "ml") return base;

  const candidates = getUncorkCandidateSources(item, inventoryById);
  let extra = 0;
  for (const src of candidates) {
    const units = Math.floor(Math.max(0, src.currentStockBase));
    const vol = src.containerVolumeBase ?? 0;
    if (units > 0 && vol > 0) {
      extra += units * vol;
    }
  }
  return Math.round((base + extra) * 1000) / 1000;
}

export function evaluatePresentationAvailability(params: {
  product: MenuProduct;
  presentation: ProductPresentation;
  inventoryById: ReadonlyMap<string, InventoryItem>;
  alliesById: ReadonlyMap<string, Ally>;
  isoDayOfWeek: number; // 1=Mon .. 7=Sun
  currentTimeHHMM: string; // "HH:MM" in branch timezone
  applyFoamLossFormula?: boolean;
  autoHideClosedAllies?: boolean;
}): PresentationAvailability {
  const {
    product,
    presentation,
    inventoryById,
    alliesById,
    isoDayOfWeek,
    currentTimeHHMM,
    applyFoamLossFormula = true,
    autoHideClosedAllies = true,
  } = params;

  if (!product.isAvailable) {
    return {
      presentationId: presentation.id,
      available: false,
      maxServings: 0,
      isLowStock: false,
      reason: "PRODUCT_DISABLED",
      detail: "Producto desactivado por el administrador",
    };
  }

  if (!presentation.isAvailable) {
    return {
      presentationId: presentation.id,
      available: false,
      maxServings: 0,
      isLowStock: false,
      reason: "PRESENTATION_DISABLED",
      detail: "Presentación desactivada",
    };
  }

  if (!isWithinTimeWindow(currentTimeHHMM, product.availableFrom, product.availableUntil)) {
    return {
      presentationId: presentation.id,
      available: false,
      maxServings: 0,
      isLowStock: false,
      reason: "OUTSIDE_SCHEDULE",
      detail: `Disponible de ${product.availableFrom} a ${product.availableUntil}`,
    };
  }

  // Check third-party ally schedule (for pure ally products OR combos that include an ally)
  const effectiveAllyId = presentation.allyId ?? product.allyId ?? null;
  if (effectiveAllyId && autoHideClosedAllies) {
    const ally = alliesById.get(effectiveAllyId);
    if (!ally || !isAllyOpenAt(ally, isoDayOfWeek, currentTimeHHMM)) {
      return {
        presentationId: presentation.id,
        available: false,
        maxServings: 0,
        isLowStock: false,
        reason: "ALLY_CLOSED",
        detail: ally
          ? `${ally.name} cerrado en este horario`
          : "Aliado no disponible",
      };
    }
  }

  // Pure ally product doesn't depend on bar inventory
  if (product.productKind === "third_party_ally") {
    return {
      presentationId: presentation.id,
      available: true,
      maxServings: null,
      isLowStock: false,
    };
  }

  // Compute exact 1-serving requirement (including foam/pour loss!)
  const singleServing = explodePresentationSale({
    productKind: product.productKind,
    presentation,
    quantity: 1,
    applyFoamLossFormula,
  });

  if (singleServing.deductions.length === 0) {
    return {
      presentationId: presentation.id,
      available: true,
      maxServings: null,
      isLowStock: false,
    };
  }

  let limitingServings = Number.POSITIVE_INFINITY;
  let limitingIngredientName = "";

  for (const deduction of singleServing.deductions) {
    const item = inventoryById.get(deduction.inventoryItemId);
    if (!item || !item.isActive || deduction.totalDeductionBase <= 0) {
      limitingServings = 0;
      limitingIngredientName = item?.name ?? "Insumo";
      break;
    }

    const effectiveStock = getEffectiveStockBase(item, inventoryById);
    const possible = Math.floor(effectiveStock / deduction.totalDeductionBase);
    if (possible < limitingServings) {
      limitingServings = possible;
      limitingIngredientName = item.name;
    }
  }

  if (limitingServings <= 0) {
    return {
      presentationId: presentation.id,
      available: false,
      maxServings: 0,
      isLowStock: false,
      reason: "OUT_OF_STOCK",
      detail: `Sin stock suficiente de ${limitingIngredientName}`,
    };
  }

  return {
    presentationId: presentation.id,
    available: true,
    maxServings: limitingServings,
    isLowStock: limitingServings <= 5,
  };
}

