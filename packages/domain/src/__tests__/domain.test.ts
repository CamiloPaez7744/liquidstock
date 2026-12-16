import { describe, expect, it } from "vitest";
import {
  calculateCashShiftClosure,
  calculatePaymentMethodFee,
  calculatePourDeduction,
  comboTemplateMatchesPresentation,
  convertToBaseUnit,
  evaluateCreditRequest,
  evaluateLinePromotion,
  evaluatePresentationAvailability,
  evaluateSubAccountPromotion,
  explodePresentationSale,
  formatComboDisplayLabel,
  formatPaymentMethodFeeLabel,
  generateUuidV7,
  getQuickPromoOffersForPresentation,
  isComboTemplateScheduledAt,
  isPromotionEligibleAt,
  Money,
  resolveAutoUncorkPlan,
  type Ally,
  type Customer,
  type InventoryItem,
  type MenuProduct,
  type ProductPresentation,
  type PromotionRule,
} from "../index.js";

describe("LiquiStock Domain Core", () => {
  it("converts kegs (L), shots (oz), and bottles (ml) accurately to base unit ml", () => {
    expect(convertToBaseUnit(30, "L", "ml")).toBe(30000);
    expect(convertToBaseUnit(1.5, "oz", "ml")).toBe(44.36);
    expect(convertToBaseUnit(2, "oz", "ml")).toBe(59.147);
    expect(convertToBaseUnit(750, "ml", "ml")).toBe(750);
  });

  it("calculates craft beer keg pour deduction with foam percentage + fixed purge loss", () => {
    // Pinta 500 ml + 8% foam (40 ml) + 15 ml line purge = 555 ml real deduction per pinta
    const result = calculatePourDeduction({
      nominalQuantityBase: 500,
      servings: 2,
      pourLossPercent: 8,
      fixedLossPerServingBase: 15,
    });

    expect(result.nominalTotalBase).toBe(1000);
    expect(result.pourLossTotalBase).toBe(110); // 80 ml foam + 30 ml purge
    expect(result.realDeductionTotalBase).toBe(1110);
  });

  it("explodes a mixed Combo (Jirafa 3L from keg + Ally wings) deducting keg with foam AND recording ally payout", () => {
    const comboPresentation: ProductPresentation = {
      id: "pres-combo",
      branchId: "b1",
      menuProductId: "prod-combo",
      name: "Combo Jirafa 3L + Alitas",
      presentationGroup: "combo",
      salePrice: 85000,
      allyId: "ally-wings",
      allyPayoutAmount: 24000,
      isAvailable: true,
      sortOrder: 1,
      recipes: [
        {
          id: "rec-1",
          presentationId: "pres-combo",
          inventoryItemId: "keg-ipa",
          displayUnit: "L",
          displayQuantity: 3,
          quantityBase: 3000,
          pourLossPercent: 3, // 3% foam on jirafa = 90 ml
          fixedLossBase: 20, // 20 ml purge
        },
      ],
    };

    const explosion = explodePresentationSale({
      productKind: "combo",
      presentation: comboPresentation,
      quantity: 1,
    });

    expect(explosion.affectsBarInventory).toBe(true);
    expect(explosion.allyId).toBe("ally-wings");
    expect(explosion.totalAllyPayout).toBe(24000);
    expect(explosion.deductions).toEqual([
      {
        inventoryItemId: "keg-ipa",
        nominalQuantityBase: 3000,
        pourLossQuantityBase: 110,
        totalDeductionBase: 3110,
      },
    ]);
  });

  it("never touches bar inventory for pure third_party_ally products", () => {
    const allyPresentation: ProductPresentation = {
      id: "pres-burger",
      branchId: "b1",
      menuProductId: "prod-burger",
      name: "Hamburguesa Especial",
      presentationGroup: "comida",
      salePrice: 28000,
      allyId: "ally-burger",
      allyPayoutAmount: 22000,
      isAvailable: true,
      sortOrder: 1,
      recipes: [],
    };

    const explosion = explodePresentationSale({
      productKind: "third_party_ally",
      presentation: allyPresentation,
      quantity: 2,
    });

    expect(explosion.affectsBarInventory).toBe(false);
    expect(explosion.deductions).toHaveLength(0);
    expect(explosion.totalAllyPayout).toBe(44000);
  });

  it("synchronizes catalog availability with keg stock: blocks Jirafa 3L while still allowing Pinta 500ml", () => {
    const kegIpa: InventoryItem = {
      id: "keg-ipa",
      branchId: "b1",
      name: "Barril IPA Artesanal",
      baseUnit: "ml",
      currentStockBase: 1800, // Only 1.8 L left in keg!
      minStockBase: 3000,
      avgUnitCostBase: 12,
      defaultPourLossPercent: 8,
      isKeg: true,
      isActive: true,
    };

    const ipaProduct: MenuProduct = {
      id: "prod-ipa",
      branchId: "b1",
      categoryId: "cat-beer",
      name: "Cerveza IPA Artesanal",
      productKind: "standard",
      isAvailable: true,
      sortOrder: 1,
    };

    const jirafa3L: ProductPresentation = {
      id: "pres-jirafa",
      branchId: "b1",
      menuProductId: "prod-ipa",
      name: "Jirafa 3L",
      presentationGroup: "jirafa",
      salePrice: 65000,
      allyPayoutAmount: 0,
      isAvailable: true,
      sortOrder: 2,
      recipes: [
        {
          id: "r-j",
          presentationId: "pres-jirafa",
          inventoryItemId: "keg-ipa",
          displayUnit: "L",
          displayQuantity: 3,
          quantityBase: 3000,
          pourLossPercent: 3,
          fixedLossBase: 0,
        },
      ],
    };

    const pinta500: ProductPresentation = {
      id: "pres-pinta",
      branchId: "b1",
      menuProductId: "prod-ipa",
      name: "Pinta 500ml",
      presentationGroup: "pinta",
      salePrice: 14000,
      allyPayoutAmount: 0,
      isAvailable: true,
      sortOrder: 1,
      recipes: [
        {
          id: "r-p",
          presentationId: "pres-pinta",
          inventoryItemId: "keg-ipa",
          displayUnit: "ml",
          displayQuantity: 500,
          quantityBase: 500,
          pourLossPercent: 8, // 540 ml real deduction
          fixedLossBase: 0,
        },
      ],
    };

    const inventoryMap = new Map([[kegIpa.id, kegIpa]]);
    const alliesMap = new Map<string, Ally>();

    const jirafaAvail = evaluatePresentationAvailability({
      product: ipaProduct,
      presentation: jirafa3L,
      inventoryById: inventoryMap,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "21:00",
    });
    expect(jirafaAvail.available).toBe(false);
    expect(jirafaAvail.reason).toBe("OUT_OF_STOCK");

    const pintaAvail = evaluatePresentationAvailability({
      product: ipaProduct,
      presentation: pinta500,
      inventoryById: inventoryMap,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "21:00",
    });
    expect(pintaAvail.available).toBe(true);
    expect(pintaAvail.maxServings).toBe(3); // floor(1800 / 540) = 3
    expect(pintaAvail.isLowStock).toBe(true);
  });

  it("hides ally combos automatically once the ally restaurant closes for the night", () => {
    const ally: Ally = {
      id: "ally-1",
      branchId: "b1",
      name: "Hamburguesas El Vecino",
      operatingSchedule: {
        daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
        openTime: "17:00",
        closeTime: "23:00",
      },
      isTemporarilyClosed: false,
      isActive: true,
    };

    const product: MenuProduct = {
      id: "prod-combo",
      branchId: "b1",
      categoryId: "cat-combos",
      name: "Combo Burger + Pinta",
      productKind: "third_party_ally",
      allyId: "ally-1",
      isAvailable: true,
      sortOrder: 1,
    };

    const presentation: ProductPresentation = {
      id: "pres-combo",
      branchId: "b1",
      menuProductId: "prod-combo",
      name: "Combo Clásico",
      presentationGroup: "combo",
      salePrice: 35000,
      allyId: "ally-1",
      allyPayoutAmount: 20000,
      isAvailable: true,
      sortOrder: 1,
      recipes: [],
    };

    const alliesMap = new Map([[ally.id, ally]]);
    const emptyInv = new Map<string, InventoryItem>();

    // Open at 22:30
    const openRes = evaluatePresentationAvailability({
      product,
      presentation,
      inventoryById: emptyInv,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "22:30",
    });
    expect(openRes.available).toBe(true);

    // Closed at 23:15
    const closedRes = evaluatePresentationAvailability({
      product,
      presentation,
      inventoryById: emptyInv,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "23:15",
    });
    expect(closedRes.available).toBe(false);
    expect(closedRes.reason).toBe("ALLY_CLOSED");
  });

  it("applies 2x1 Thursdays promotion rule offline and online identically", () => {
    const rules: PromotionRule[] = [
      {
        id: "promo-thu-2x1",
        branchId: "b1",
        name: "Jueves 2x1 Cócteles",
        ruleType: "bxgy",
        scopeType: "category",
        targetId: "cat-cocktails",
        daysOfWeek: [4], // Thursday
        startTime: "18:00",
        endTime: "23:59",
        config: { buyQty: 2, payQty: 1 },
        priority: 10,
        isStackable: false,
        isActive: true,
      },
    ];

    const thursday = evaluateLinePromotion({
      line: {
        categoryId: "cat-cocktails",
        menuProductId: "prod-mojito",
        presentationId: "pres-mojito",
        unitPrice: 24000,
        quantity: 3,
      },
      rules,
      isoDayOfWeek: 4,
      currentTimeHHMM: "20:00",
    });
    expect(thursday.grossTotal).toBe(72000);
    expect(thursday.discountAmount).toBe(24000); // 1 free out of 3
    expect(thursday.netTotal).toBe(48000);

    const friday = evaluateLinePromotion({
      line: {
        categoryId: "cat-cocktails",
        menuProductId: "prod-mojito",
        presentationId: "pres-mojito",
        unitPrice: 24000,
        quantity: 2,
      },
      rules,
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(friday.discountAmount).toBe(0);
  });

  it("enforces Lista Negra hard block and Lista Blanca credit limits", () => {
    const blacklisted: Customer = {
      id: "c1",
      branchId: "b1",
      fullName: "Pedro Moroso",
      creditStatus: "blacklist_blocked",
      currentDebt: 180000,
      statusReason: "Deuda vencida > 45 días",
    };

    const resBlack = evaluateCreditRequest(blacklisted, 50000);
    expect(resBlack.allowed).toBe(false);
    expect(resBlack.code).toBe("BLOCKED_BLACKLIST");
    expect(resBlack.requiresAdminOverride).toBe(false);

    const whitelisted: Customer = {
      id: "c2",
      branchId: "b1",
      fullName: "Carlos Frecuente",
      creditStatus: "whitelist_credit",
      creditLimit: 200000,
      currentDebt: 150000,
    };

    const resOver = evaluateCreditRequest(whitelisted, 70000);
    expect(resOver.allowed).toBe(false);
    expect(resOver.code).toBe("EXCEEDS_CREDIT_LIMIT");
    expect(resOver.maxCreditableAmount).toBe(50000);
    expect(resOver.requiredUpfrontCash).toBe(20000);
  });

  it("separates Cash Shift Closure cleanly into Total Sold, Collected by Method, Allies, and Credit", () => {
    const report = calculateCashShiftClosure({
      openingFloat: 200000,
      grossSales: 2540000,
      discounts: 90000,
      creditIssued: 320000,
      allyPayablesByAlly: [
        { allyId: "a1", allyName: "El Vecino", amount: 180000 },
        { allyId: "a2", allyName: "Pizzería", amount: 60000 },
      ],
      payments: [
        {
          paymentMethodId: "pm-cash",
          paymentMethodName: "Efectivo",
          countsAsPhysicalCash: true,
          purpose: "sale_payment",
          amount: 950000,
        },
        {
          paymentMethodId: "pm-cash",
          paymentMethodName: "Efectivo",
          countsAsPhysicalCash: true,
          purpose: "credit_repayment",
          amount: 100000,
        },
        {
          paymentMethodId: "pm-nequi",
          paymentMethodName: "Nequi",
          countsAsPhysicalCash: false,
          purpose: "sale_payment",
          amount: 1180000,
        },
      ],
      declaredPhysicalCash: 1250000,
    });

    expect(report.totalNetSales).toBe(2450000);
    expect(report.totalCollectedFromSales).toBe(2130000);
    expect(report.totalCreditRecovered).toBe(100000);
    expect(report.totalAllyPayable).toBe(240000);
    expect(report.totalCreditIssued).toBe(320000);
    expect(report.expectedPhysicalCash).toBe(1250000); // 200k base + 950k sales + 100k recovery
    expect(report.cashDiscrepancy).toBe(0);
  });

  it("generates monotonically sortable RFC 9562 UUIDv7 identifiers", () => {
    const id1 = generateUuidV7(1700000000000);
    const id2 = generateUuidV7(1700000005000);
    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(id2 > id1).toBe(true);
  });

  it("evaluates accumulated sub-account promos: '10+1 gratis' across multiple rounds & March Women's Month 3x2", () => {
    // 1) Toma 10, la 11 es gratis (buyQty=11, payQty=10) across 3 separate beer rounds
    const rule10Plus1: PromotionRule = {
      id: "promo-10-plus-1",
      branchId: "b1",
      name: "Toma 10, la 11 es gratis",
      ruleType: "bxgy",
      scopeType: "category",
      applicationMode: "automatic",
      targetId: "cat-beer",
      config: { buyQty: 11, payQty: 10 },
      priority: 10,
      isStackable: false,
      isActive: true,
    };

    const rounds = [
      { id: "l1", categoryId: "cat-beer", menuProductId: "p1", presentationId: "pr1", unitPrice: 14000, quantity: 4 },
      { id: "l2", categoryId: "cat-beer", menuProductId: "p1", presentationId: "pr1", unitPrice: 14000, quantity: 4 },
      { id: "l3", categoryId: "cat-beer", menuProductId: "p1", presentationId: "pr1", unitPrice: 14000, quantity: 3 },
    ];
    const res11 = evaluateSubAccountPromotion(rule10Plus1, rounds);
    expect(res11.totalDiscount).toBe(14000); // 11 beers accumulated -> 1 free!

    // 2) Marzo Mes de la Mujer 3x2 (manual_at_checkout, date-scoped March only)
    const womensMonth: PromotionRule = {
      id: "promo-march-3x2",
      branchId: "b1",
      name: "Mes de la Mujer · Mesa con chicas 3x2",
      ruleType: "bxgy",
      scopeType: "category",
      applicationMode: "manual_at_checkout",
      targetId: "cat-cocktails",
      validFrom: "2026-03-01",
      validUntil: "2026-03-31",
      config: { buyQty: 3, payQty: 2 },
      priority: 5,
      isStackable: false,
      isActive: true,
    };

    expect(
      isPromotionEligibleAt(womensMonth, {
        isoDayOfWeek: 5,
        currentTimeHHMM: "21:00",
        currentDateYYYYMMDD: "2026-03-15",
      }),
    ).toBe(true);
    expect(
      isPromotionEligibleAt(womensMonth, {
        isoDayOfWeek: 5,
        currentTimeHHMM: "21:00",
        currentDateYYYYMMDD: "2026-04-02",
      }),
    ).toBe(false);

    const cocktailRes = evaluateSubAccountPromotion(womensMonth, [
      { id: "c1", categoryId: "cat-cocktails", menuProductId: "m1", presentationId: "pm1", unitPrice: 22000, quantity: 2 },
      { id: "c2", categoryId: "cat-cocktails", menuProductId: "m2", presentationId: "pm2", unitPrice: 20000, quantity: 1 },
    ]);
    // 3 cocktails total -> cheapest one (20.000) is free!
    expect(cocktailRes.totalDiscount).toBe(20000);
  });

  it("supports 1-click quick promo offers (automatic + manual) and prevents double-discounting across multiple bundle lines", () => {
    const rule2x1: PromotionRule = {
      id: "promo-2x1",
      branchId: "b1",
      name: "Jueves 2x1 Cervezas",
      ruleType: "bxgy",
      scopeType: "category",
      applicationMode: "automatic",
      targetId: "cat-beer",
      daysOfWeek: [4],
      config: { buyQty: 2, payQty: 1 },
      priority: 5,
      isStackable: false,
      isActive: true,
    };

    const manual3x2: PromotionRule = {
      id: "promo-manual-3x2",
      branchId: "b1",
      name: "Mesa Cumpleaños 3x2",
      ruleType: "bxgy",
      scopeType: "category",
      applicationMode: "manual_at_checkout",
      targetId: "cat-beer",
      config: { buyQty: 3, payQty: 2 },
      priority: 10,
      isStackable: false,
      isActive: true,
    };

    // On Thursday (day 4), BOTH automatic 2x1 and manual 3x2 appear as quick offers
    const thursdayOffers = getQuickPromoOffersForPresentation({
      categoryId: "cat-beer",
      menuProductId: "prod-ipa",
      presentationId: "pres-pinta",
      unitPrice: 14000,
      rules: [rule2x1, manual3x2],
      isoDayOfWeek: 4,
      currentTimeHHMM: "20:00",
    });
    expect(thursdayOffers).toHaveLength(2);
    expect(thursdayOffers[0]?.shortBadge).toBe("2x1");
    expect(thursdayOffers[0]?.bundleQty).toBe(2);
    expect(thursdayOffers[0]?.promoTotal).toBe(14000);
    expect(thursdayOffers[1]?.shortBadge).toBe("3x2");
    expect(thursdayOffers[1]?.bundleQty).toBe(3);
    expect(thursdayOffers[1]?.promoTotal).toBe(28000);
    expect(thursdayOffers[1]?.isManual).toBe(true);

    // On Friday (day 5), Thursday 2x1 is hidden, only manual 3x2 remains
    const fridayOffers = getQuickPromoOffersForPresentation({
      categoryId: "cat-beer",
      menuProductId: "prod-ipa",
      presentationId: "pres-pinta",
      unitPrice: 14000,
      rules: [rule2x1, manual3x2],
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(fridayOffers).toHaveLength(1);
    expect(fridayOffers[0]?.rule.id).toBe("promo-manual-3x2");

    // forcedRuleId applies a manual_at_checkout rule directly on 1-click add
    const manualApplied = evaluateLinePromotion({
      line: {
        categoryId: "cat-beer",
        menuProductId: "prod-ipa",
        presentationId: "pres-pinta",
        unitPrice: 14000,
        quantity: 3,
      },
      rules: [rule2x1, manual3x2],
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
      forcedRuleId: "promo-manual-3x2",
    });
    expect(manualApplied.promotionRuleId).toBe("promo-manual-3x2");
    expect(manualApplied.discountAmount).toBe(14000);
    expect(manualApplied.netTotal).toBe(28000);

    // Two 1-click 2x1 bundle lines stay cleanly separated (14.000 discount EACH, never 28.000 on line 1)
    const twoBundles = evaluateSubAccountPromotion(rule2x1, [
      { id: "b1", categoryId: "cat-beer", menuProductId: "prod-ipa", presentationId: "pres-pinta", unitPrice: 14000, quantity: 2 },
      { id: "b2", categoryId: "cat-beer", menuProductId: "prod-ipa", presentationId: "pres-pinta", unitPrice: 14000, quantity: 2 },
    ]);
    expect(twoBundles.totalDiscount).toBe(28000);
    expect(twoBundles.allocations).toEqual([
      { lineId: "b1", promotionRuleId: "promo-2x1", discountAmount: 14000, netTotal: 14000 },
      { lineId: "b2", promotionRuleId: "promo-2x1", discountAmount: 14000, netTotal: 14000 },
    ]);

    // Category-scoped promo filtered to presentationGroups: ["pinta"] applies to ALL craft beer Pintas, never Jirafas!
    const onlyPintasRule: PromotionRule = {
      id: "promo-only-pintas",
      branchId: "b1",
      name: "2x1 Solo Pintas Artesanales",
      ruleType: "bxgy",
      scopeType: "category",
      applicationMode: "automatic",
      targetId: "cat-craft",
      config: { buyQty: 2, payQty: 1, presentationGroups: ["pinta"] },
      priority: 1,
      isStackable: false,
      isActive: true,
    };

    const pintaOffers = getQuickPromoOffersForPresentation({
      categoryId: "cat-craft",
      menuProductId: "prod-ipa",
      presentationId: "pres-ipa-pinta",
      presentationGroup: "pinta",
      unitPrice: 14000,
      rules: [onlyPintasRule],
      isoDayOfWeek: 4,
      currentTimeHHMM: "20:00",
    });
    expect(pintaOffers).toHaveLength(1);
    expect(pintaOffers[0]?.promoTotal).toBe(14000);

    const jirafaOffers = getQuickPromoOffersForPresentation({
      categoryId: "cat-craft",
      menuProductId: "prod-ipa",
      presentationId: "pres-ipa-jirafa",
      presentationGroup: "jirafa",
      unitPrice: 65000,
      rules: [onlyPintasRule],
      isoDayOfWeek: 4,
      currentTimeHHMM: "20:00",
    });
    expect(jirafaOffers).toHaveLength(0);

    // Mixing 1 IPA Pinta + 1 Stout Pinta triggers 2x1 across the category, while a Jirafa in the same sub-account is untouched
    const mixedPintas = evaluateSubAccountPromotion(onlyPintasRule, [
      { id: "m1", categoryId: "cat-craft", menuProductId: "prod-ipa", presentationId: "p1", presentationGroup: "pinta", unitPrice: 15000, quantity: 1 },
      { id: "m2", categoryId: "cat-craft", menuProductId: "prod-stout", presentationId: "p2", presentationGroup: "pinta", unitPrice: 14000, quantity: 1 },
      { id: "m3", categoryId: "cat-craft", menuProductId: "prod-ipa", presentationId: "p3", presentationGroup: "jirafa", unitPrice: 65000, quantity: 2 },
    ]);
    expect(mixedPintas.totalDiscount).toBe(14000);
    expect(mixedPintas.allocations).toHaveLength(1);
    expect(mixedPintas.allocations[0]?.lineId).toBe("m2");
  });

  it("rejects non-finite, negative, or unsafe amounts in Money, CreditGuard, and PromotionEngine", () => {
    expect(() => Money.fromMajor(Number.NaN)).toThrow();
    expect(() => Money.fromMajor(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => Money.fromMajor(1e20)).toThrow();
    expect(() => Money.fromCents(1.5)).toThrow();

    const whitelisted: Customer = {
      id: "c-safe",
      branchId: "b1",
      fullName: "Cliente Seguro",
      creditStatus: "whitelist_credit",
      creditLimit: 200000,
      currentDebt: 50000,
    };
    for (const badAmount of [0, -50000, Number.NaN, Number.POSITIVE_INFINITY]) {
      const res = evaluateCreditRequest(whitelisted, badAmount);
      expect(res.allowed).toBe(false);
      expect(res.code).toBe("INVALID_AMOUNT");
      expect(res.requiresAdminOverride).toBe(false);
    }

    const maliciousRules: PromotionRule[] = [
      {
        id: "neg-fixed-unit",
        branchId: "b1",
        name: "Neg unit price",
        ruleType: "fixed_price",
        scopeType: "category",
        targetId: "cat-1",
        config: { fixedUnitPrice: -5000 },
        priority: 1,
        isStackable: false,
        isActive: true,
      },
      {
        id: "neg-fixed-amount",
        branchId: "b1",
        name: "Neg fixed amount",
        ruleType: "fixed_discount",
        scopeType: "category",
        targetId: "cat-1",
        config: { fixedAmount: -10000 },
        priority: 2,
        isStackable: false,
        isActive: true,
      },
      {
        id: "neg-percent",
        branchId: "b1",
        name: "Neg percent",
        ruleType: "percentage_discount",
        scopeType: "category",
        targetId: "cat-1",
        config: { percent: -50 },
        priority: 3,
        isStackable: false,
        isActive: true,
      },
      {
        id: "neg-bxgy",
        branchId: "b1",
        name: "Neg bxgy",
        ruleType: "bxgy",
        scopeType: "category",
        targetId: "cat-1",
        config: { buyQty: 2, payQty: -5 },
        priority: 4,
        isStackable: false,
        isActive: true,
      },
    ];

    const promoRes = evaluateLinePromotion({
      line: {
        categoryId: "cat-1",
        menuProductId: "prod-1",
        presentationId: "pres-1",
        unitPrice: 10000,
        quantity: 2,
      },
      rules: maliciousRules,
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(promoRes.discountAmount).toBe(0);
    expect(promoRes.netTotal).toBe(20000);
  });

  it("formats combo display label with optional custom name or falls back to presentation + companion", () => {
    expect(
      formatComboDisplayLabel(
        { name: "Perro Caliente", shortLabel: "Combo 1", baseQuantity: 1 },
        "Vaso 330ml",
      ),
    ).toBe("Combo 1");

    expect(
      formatComboDisplayLabel(
        { name: "Perro Caliente", shortLabel: null, baseQuantity: 1 },
        "Vaso 330ml",
      ),
    ).toBe("Vaso 330ml + Perro Caliente");

    expect(
      formatComboDisplayLabel(
        { name: "3 Empanadas", shortLabel: "   ", baseQuantity: 2 },
        "Pinta 500ml",
      ),
    ).toBe("2× Pinta 500ml + 3 Empanadas");
  });

  it("matches combo templates by exact presentationName (case-insensitive) and falls back to presentationGroup when null", () => {
    const product = { id: "prod-ipa", categoryId: "cat-beer" };
    const vasoNormal = { name: "Vaso 330ml", presentationGroup: "vaso" as const };
    const copaFestival = { name: "Copa Festival 16oz", presentationGroup: "vaso" as const };

    const exactTpl = {
      scopeType: "category" as const,
      targetId: "cat-beer",
      presentationGroup: "vaso" as const,
      presentationName: "copa festival 16oz",
    };
    expect(comboTemplateMatchesPresentation(exactTpl, product, copaFestival)).toBe(true);
    expect(comboTemplateMatchesPresentation(exactTpl, product, vasoNormal)).toBe(false);

    const legacyTpl = {
      scopeType: "category" as const,
      targetId: "cat-beer",
      presentationGroup: "vaso" as const,
      presentationName: null,
    };
    expect(comboTemplateMatchesPresentation(legacyTpl, product, vasoNormal)).toBe(true);
    expect(comboTemplateMatchesPresentation(legacyTpl, product, copaFestival)).toBe(true);
  });

  it("evaluates temporary/event combo schedules including date ranges, daysOfWeek, and overnight hours", () => {
    const festivalCombo = {
      isActive: true,
      validFrom: "2026-12-18",
      validUntil: "2026-12-20",
      daysOfWeek: [5, 6, 7],
      startTime: "19:00",
      endTime: "02:00",
    };

    // Before start date -> false
    expect(
      isComboTemplateScheduledAt(festivalCombo, {
        isoDayOfWeek: 4,
        currentTimeHHMM: "20:00",
        currentDateYYYYMMDD: "2026-12-17",
      }),
    ).toBe(false);

    // Friday 21:00 inside festival -> true
    expect(
      isComboTemplateScheduledAt(festivalCombo, {
        isoDayOfWeek: 5,
        currentTimeHHMM: "21:00",
        currentDateYYYYMMDD: "2026-12-18",
      }),
    ).toBe(true);

    // Saturday 01:30 overnight continuation from Friday -> true
    expect(
      isComboTemplateScheduledAt(festivalCombo, {
        isoDayOfWeek: 6,
        currentTimeHHMM: "01:30",
        currentDateYYYYMMDD: "2026-12-19",
      }),
    ).toBe(true);

    // Saturday 14:00 before 19:00 window -> false
    expect(
      isComboTemplateScheduledAt(festivalCombo, {
        isoDayOfWeek: 6,
        currentTimeHHMM: "14:00",
        currentDateYYYYMMDD: "2026-12-19",
      }),
    ).toBe(false);

    // After end date -> false
    expect(
      isComboTemplateScheduledAt(festivalCombo, {
        isoDayOfWeek: 1,
        currentTimeHHMM: "21:00",
        currentDateYYYYMMDD: "2026-12-21",
      }),
    ).toBe(false);
  });

  it("filters promotions by exact created presentationNames (case-insensitive)", () => {
    const rule: PromotionRule = {
      id: "promo-copa-evento",
      branchId: "b1",
      name: "Promo Copa Festival -20%",
      ruleType: "percentage_discount",
      scopeType: "category",
      applicationMode: "automatic",
      targetId: "cat-beer",
      config: { percent: 20, presentationNames: ["Copa Festival 16oz"] },
      priority: 10,
      isStackable: false,
      isActive: true,
    };

    const match = evaluateLinePromotion({
      line: {
        categoryId: "cat-beer",
        menuProductId: "prod-ipa",
        presentationId: "pres-copa",
        presentationGroup: "vaso",
        presentationName: "Copa Festival 16oz",
        unitPrice: 15000,
        quantity: 1,
      },
      rules: [rule],
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(match.discountAmount).toBe(3000);

    const noMatch = evaluateLinePromotion({
      line: {
        categoryId: "cat-beer",
        menuProductId: "prod-ipa",
        presentationId: "pres-vaso",
        presentationGroup: "vaso",
        presentationName: "Vaso 330ml",
        unitPrice: 12000,
        quantity: 1,
      },
      rules: [rule],
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(noMatch.discountAmount).toBe(0);
  });

  it("enforces independent per-container stock (Media/Botella/Litro) and hybrid auto-uncork for Shots", () => {
    const product: MenuProduct = {
      id: "prod-aguardiente",
      branchId: "b1",
      categoryId: "cat-licor",
      name: "Aguardiente Antioqueño",
      productKind: "standard",
      isAvailable: true,
      sortOrder: 1,
    };

    const invMedia: InventoryItem = {
      id: "inv-media",
      branchId: "b1",
      name: "Aguardiente Antioqueño · Media 375ml",
      baseUnit: "unit",
      currentStockBase: 2,
      minStockBase: 1,
      avgUnitCostBase: 26000,
      defaultPourLossPercent: 0,
      isKeg: false,
      parentProductId: product.id,
      containerLabel: "Media 375ml",
      containerVolumeBase: 375,
      autoUncork: false,
      isActive: true,
    };
    const invBotella: InventoryItem = {
      id: "inv-botella",
      branchId: "b1",
      name: "Aguardiente Antioqueño · Botella 750ml",
      baseUnit: "unit",
      currentStockBase: 0,
      minStockBase: 1,
      avgUnitCostBase: 48000,
      defaultPourLossPercent: 0,
      isKeg: false,
      parentProductId: product.id,
      containerLabel: "Botella 750ml",
      containerVolumeBase: 750,
      autoUncork: false,
      isActive: true,
    };
    const invOpenAuto: InventoryItem = {
      id: "inv-barra",
      branchId: "b1",
      name: "Aguardiente Antioqueño · Barra / Abierto",
      baseUnit: "ml",
      currentStockBase: 0,
      minStockBase: 150,
      avgUnitCostBase: 64,
      defaultPourLossPercent: 0,
      isKeg: false,
      parentProductId: product.id,
      containerLabel: "Barra / Abierto",
      uncorkSourceItemId: invBotella.id,
      autoUncork: true,
      isActive: true,
    };

    const invMap = new Map<string, InventoryItem>([
      [invMedia.id, invMedia],
      [invBotella.id, invBotella],
      [invOpenAuto.id, invOpenAuto],
    ]);
    const alliesMap = new Map<string, Ally>();

    const presMedia: ProductPresentation = {
      id: "p-media",
      branchId: "b1",
      menuProductId: product.id,
      name: "Media 375ml",
      presentationGroup: "botella",
      salePrice: 55000,
      allyPayoutAmount: 0,
      isAvailable: true,
      sortOrder: 0,
      recipes: [
        {
          id: "r1",
          presentationId: "p-media",
          inventoryItemId: invMedia.id,
          displayUnit: "unit",
          displayQuantity: 1,
          quantityBase: 1,
          pourLossPercent: 0,
          fixedLossBase: 0,
        },
      ],
    };
    const presBotella: ProductPresentation = {
      id: "p-botella",
      branchId: "b1",
      menuProductId: product.id,
      name: "Botella 750ml",
      presentationGroup: "botella",
      salePrice: 105000,
      allyPayoutAmount: 0,
      isAvailable: true,
      sortOrder: 1,
      recipes: [
        {
          id: "r2",
          presentationId: "p-botella",
          inventoryItemId: invBotella.id,
          displayUnit: "unit",
          displayQuantity: 1,
          quantityBase: 1,
          pourLossPercent: 0,
          fixedLossBase: 0,
        },
      ],
    };
    const presShot: ProductPresentation = {
      id: "p-shot",
      branchId: "b1",
      menuProductId: product.id,
      name: "Shot 1 oz",
      presentationGroup: "shot",
      salePrice: 8000,
      allyPayoutAmount: 0,
      isAvailable: true,
      sortOrder: 2,
      recipes: [
        {
          id: "r3",
          presentationId: "p-shot",
          inventoryItemId: invOpenAuto.id,
          displayUnit: "ml",
          displayQuantity: 30,
          quantityBase: 30,
          pourLossPercent: 0,
          fixedLossBase: 0,
        },
      ],
    };

    // 2 Medias bought -> ONLY Media is available (2), Botella stays OUT_OF_STOCK!
    const availMedia = evaluatePresentationAvailability({
      product,
      presentation: presMedia,
      inventoryById: invMap,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(availMedia.available).toBe(true);
    expect(availMedia.maxServings).toBe(2);

    const availBotella = evaluatePresentationAvailability({
      product,
      presentation: presBotella,
      inventoryById: invMap,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(availBotella.available).toBe(false);
    expect(availBotella.reason).toBe("OUT_OF_STOCK");

    // Shot with autoUncork=true falls back to sibling Media (2 * 375ml = 750ml = 25 shots of 30ml!)
    const availShotAuto = evaluatePresentationAvailability({
      product,
      presentation: presShot,
      inventoryById: invMap,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(availShotAuto.available).toBe(true);
    expect(availShotAuto.maxServings).toBe(25);

    const plan = resolveAutoUncorkPlan(invOpenAuto, 30, invMap);
    expect(plan).toHaveLength(1);
    expect(plan[0]?.sourceItemId).toBe(invMedia.id);
    expect(plan[0]?.unitsToOpen).toBe(1);
    expect(plan[0]?.volumeAddedBase).toBe(375);

    // When autoUncork=false (manual uncork only) and open pool is 0ml -> Shot is OUT_OF_STOCK!
    const invMapManual = new Map(invMap);
    invMapManual.set(invOpenAuto.id, { ...invOpenAuto, autoUncork: false });
    const availShotManual = evaluatePresentationAvailability({
      product,
      presentation: presShot,
      inventoryById: invMapManual,
      alliesById: alliesMap,
      isoDayOfWeek: 5,
      currentTimeHHMM: "20:00",
    });
    expect(availShotManual.available).toBe(false);
    expect(availShotManual.reason).toBe("OUT_OF_STOCK");
  });

  it("calculates payment method commissions (percentage, fixed, percentage_plus_fixed, none) and shift fee totals", () => {
    const noneCalc = calculatePaymentMethodFee(100000, {
      feeType: "none",
      feePercent: 3,
      feeFixedAmount: 1000,
    });
    expect(noneCalc.feeAmount).toBe(0);
    expect(noneCalc.totalCharged).toBe(100000);
    expect(formatPaymentMethodFeeLabel({ feeType: "none", feePercent: 3, feeFixedAmount: 1000 })).toBeNull();

    const pctCalc = calculatePaymentMethodFee(50000, {
      feeType: "percentage",
      feePercent: 3.5,
      feeFixedAmount: 0,
    });
    expect(pctCalc.feeAmount).toBe(1750);
    expect(pctCalc.totalCharged).toBe(51750);
    expect(formatPaymentMethodFeeLabel({ feeType: "percentage", feePercent: 3.5, feeFixedAmount: 0 })).toBe("+3.5%");

    const fixedCalc = calculatePaymentMethodFee(25000, {
      feeType: "fixed",
      feePercent: 0,
      feeFixedAmount: 1500,
    });
    expect(fixedCalc.feeAmount).toBe(1500);
    expect(fixedCalc.totalCharged).toBe(26500);
    expect(formatPaymentMethodFeeLabel({ feeType: "fixed", feePercent: 0, feeFixedAmount: 1500 })).toBe("+$1.500");

    const comboCalc = calculatePaymentMethodFee(100000, {
      feeType: "percentage_plus_fixed",
      feePercent: 2.99,
      feeFixedAmount: 900,
    });
    expect(comboCalc.feeAmount).toBe(3890);
    expect(comboCalc.totalCharged).toBe(103890);
    expect(
      formatPaymentMethodFeeLabel({
        feeType: "percentage_plus_fixed",
        feePercent: 2.99,
        feeFixedAmount: 900,
      }),
    ).toBe("+2.99% +$900");

    // $0 base amount never charges a fixed fee
    const zeroCalc = calculatePaymentMethodFee(0, {
      feeType: "percentage_plus_fixed",
      feePercent: 3,
      feeFixedAmount: 1500,
    });
    expect(zeroCalc.feeAmount).toBe(0);
    expect(zeroCalc.totalCharged).toBe(0);

    // Shift closure tracks payment fees separately from net sales while reporting voucher total
    const closure = calculateCashShiftClosure({
      openingFloat: 100000,
      grossSales: 100000,
      discounts: 0,
      creditIssued: 0,
      allyPayablesByAlly: [],
      payments: [
        {
          paymentMethodId: "pm-bold",
          paymentMethodName: "Datáfono Bold",
          countsAsPhysicalCash: false,
          purpose: "sale_payment",
          amount: 100000,
          feeAmount: 3890,
        },
      ],
    });
    expect(closure.totalCollectedOverall).toBe(100000);
    expect(closure.totalPaymentFees).toBe(3890);
    expect(closure.paymentBreakdown[0]?.feeCollected).toBe(3890);
    expect(closure.paymentBreakdown[0]?.totalChargedWithFees).toBe(103890);
  });
});

