import type { PaymentFeeType, PaymentMethod } from "../entities/types.js";
import { Money } from "../value-objects/money.js";

export interface PaymentFeeCalculation {
  baseAmount: number;
  feeType: PaymentFeeType;
  feePercent: number;
  feeFixedAmount: number;
  feeAmount: number;
  totalCharged: number;
}

/**
 * Pure calculator for payment method commissions / surcharges (e.g. Datáfono % and/or fixed fee).
 * Applied on top of the base amount being paid toward the account balance.
 */
export function calculatePaymentMethodFee(
  baseAmount: number,
  method?: Pick<PaymentMethod, "feeType" | "feePercent" | "feeFixedAmount"> | null,
): PaymentFeeCalculation {
  const safeBase = Number.isFinite(baseAmount) && baseAmount > 0 ? Math.round(baseAmount * 100) / 100 : 0;
  const feeType: PaymentFeeType = method?.feeType ?? "none";
  const feePercent =
    typeof method?.feePercent === "number" && Number.isFinite(method.feePercent) && method.feePercent > 0
      ? Math.min(100, method.feePercent)
      : 0;
  const feeFixedAmount =
    typeof method?.feeFixedAmount === "number" && Number.isFinite(method.feeFixedAmount) && method.feeFixedAmount > 0
      ? Math.round(method.feeFixedAmount * 100) / 100
      : 0;

  if (safeBase <= 0 || feeType === "none") {
    return {
      baseAmount: safeBase,
      feeType,
      feePercent,
      feeFixedAmount,
      feeAmount: 0,
      totalCharged: safeBase,
    };
  }

  let rawFee = 0;
  if (feeType === "percentage") {
    rawFee = (safeBase * feePercent) / 100;
  } else if (feeType === "fixed") {
    rawFee = feeFixedAmount;
  } else if (feeType === "percentage_plus_fixed") {
    rawFee = (safeBase * feePercent) / 100 + feeFixedAmount;
  }

  const feeAmount = Math.max(0, Math.round(rawFee * 100) / 100);
  const totalCharged = Math.round((safeBase + feeAmount) * 100) / 100;

  return {
    baseAmount: safeBase,
    feeType,
    feePercent,
    feeFixedAmount,
    feeAmount,
    totalCharged,
  };
}

/**
 * Formats a concise human-readable badge label for a payment method's surcharge (or null if none).
 */
export function formatPaymentMethodFeeLabel(
  method?: Pick<PaymentMethod, "feeType" | "feePercent" | "feeFixedAmount"> | null,
): string | null {
  const feeType: PaymentFeeType = method?.feeType ?? "none";
  const pct = Number(method?.feePercent ?? 0);
  const fixed = Number(method?.feeFixedAmount ?? 0);
  if (feeType === "none") return null;

  const fmtFixed = (val: number) =>
    `$${Math.round(val).toLocaleString("es-CO")}`;
  const fmtPct = (val: number) =>
    `${Number(val.toFixed(2))}%`;

  if (feeType === "percentage" && pct > 0) return `+${fmtPct(pct)}`;
  if (feeType === "fixed" && fixed > 0) return `+${fmtFixed(fixed)}`;
  if (feeType === "percentage_plus_fixed") {
    const parts: string[] = [];
    if (pct > 0) parts.push(`+${fmtPct(pct)}`);
    if (fixed > 0) parts.push(`+${fmtFixed(fixed)}`);
    return parts.length > 0 ? parts.join(" ") : null;
  }
  return null;
}

export interface ShiftPaymentRecord {
  paymentMethodId: string;
  paymentMethodName: string;
  countsAsPhysicalCash: boolean;
  purpose: "sale_payment" | "credit_repayment";
  amount: number;
  feeAmount?: number;
}

export interface ShiftSaleSummaryInput {
  openingFloat: number;
  grossSales: number;
  discounts: number;
  creditIssued: number;
  allyPayablesByAlly: Array<{ allyId: string; allyName: string; amount: number }>;
  payments: ShiftPaymentRecord[];
  declaredPhysicalCash?: number | null;
}

export interface PaymentMethodBreakdown {
  paymentMethodId: string;
  paymentMethodName: string;
  countsAsPhysicalCash: boolean;
  saleCollected: number;
  creditRepaymentsCollected: number;
  totalCollected: number;
  feeCollected: number;
  totalChargedWithFees: number;
}

export interface CashShiftClosureReport {
  openingFloat: number;
  totalGrossSales: number;
  totalDiscounts: number;
  totalNetSales: number;
  totalCollectedFromSales: number;
  totalCreditRecovered: number;
  totalCollectedOverall: number;
  totalPaymentFees: number;
  totalCreditIssued: number;
  totalAllyPayable: number;
  allyPayablesByAlly: Array<{ allyId: string; allyName: string; amount: number }>;
  paymentBreakdown: PaymentMethodBreakdown[];
  expectedPhysicalCash: number;
  declaredPhysicalCash: number | null;
  cashDiscrepancy: number | null;
}

/**
 * Pure financial closure engine supporting partial closures with pending credit (fiado)
 * and third-party ally settlement separation.
 */
export function calculateCashShiftClosure(input: ShiftSaleSummaryInput): CashShiftClosureReport {
  const openingFloat = Money.fromMajor(input.openingFloat);
  const grossSales = Money.fromMajor(input.grossSales);
  const discounts = Money.fromMajor(input.discounts);
  const netSales = grossSales.subtract(discounts).maxZero();
  const creditIssued = Money.fromMajor(input.creditIssued);

  const byMethod = new Map<
    string,
    {
      paymentMethodId: string;
      paymentMethodName: string;
      countsAsPhysicalCash: boolean;
      saleCents: number;
      repaymentCents: number;
      feeCents: number;
    }
  >();

  let saleCollectedCents = 0;
  let creditRecoveredCents = 0;
  let totalFeeCents = 0;
  let physicalCashInflowCents = 0;

  for (const p of input.payments) {
    const amountCents = Money.fromMajor(p.amount).toCents();
    const feeCents = Money.fromMajor(p.feeAmount ?? 0).toCents();
    const bucket = byMethod.get(p.paymentMethodId) ?? {
      paymentMethodId: p.paymentMethodId,
      paymentMethodName: p.paymentMethodName,
      countsAsPhysicalCash: p.countsAsPhysicalCash,
      saleCents: 0,
      repaymentCents: 0,
      feeCents: 0,
    };

    if (p.purpose === "sale_payment") {
      bucket.saleCents += amountCents;
      saleCollectedCents += amountCents;
    } else {
      bucket.repaymentCents += amountCents;
      creditRecoveredCents += amountCents;
    }

    bucket.feeCents += feeCents;
    totalFeeCents += feeCents;

    if (p.countsAsPhysicalCash) {
      physicalCashInflowCents += amountCents;
    }

    byMethod.set(p.paymentMethodId, bucket);
  }

  let totalAllyCents = 0;
  const allyMap = new Map<string, { allyId: string; allyName: string; cents: number }>();
  for (const a of input.allyPayablesByAlly) {
    const c = Money.fromMajor(a.amount).toCents();
    totalAllyCents += c;
    const prev = allyMap.get(a.allyId);
    if (prev) {
      prev.cents += c;
    } else {
      allyMap.set(a.allyId, { allyId: a.allyId, allyName: a.allyName, cents: c });
    }
  }

  const expectedPhysicalCash = openingFloat.add(Money.fromCents(physicalCashInflowCents));
  const declared =
    input.declaredPhysicalCash !== null && input.declaredPhysicalCash !== undefined
      ? Money.fromMajor(input.declaredPhysicalCash)
      : null;

  return {
    openingFloat: openingFloat.toMajor(),
    totalGrossSales: grossSales.toMajor(),
    totalDiscounts: discounts.toMajor(),
    totalNetSales: netSales.toMajor(),
    totalCollectedFromSales: Money.fromCents(saleCollectedCents).toMajor(),
    totalCreditRecovered: Money.fromCents(creditRecoveredCents).toMajor(),
    totalCollectedOverall: Money.fromCents(saleCollectedCents + creditRecoveredCents).toMajor(),
    totalPaymentFees: Money.fromCents(totalFeeCents).toMajor(),
    totalCreditIssued: creditIssued.toMajor(),
    totalAllyPayable: Money.fromCents(totalAllyCents).toMajor(),
    allyPayablesByAlly: Array.from(allyMap.values()).map((a) => ({
      allyId: a.allyId,
      allyName: a.allyName,
      amount: Money.fromCents(a.cents).toMajor(),
    })),
    paymentBreakdown: Array.from(byMethod.values()).map((m) => ({
      paymentMethodId: m.paymentMethodId,
      paymentMethodName: m.paymentMethodName,
      countsAsPhysicalCash: m.countsAsPhysicalCash,
      saleCollected: Money.fromCents(m.saleCents).toMajor(),
      creditRepaymentsCollected: Money.fromCents(m.repaymentCents).toMajor(),
      totalCollected: Money.fromCents(m.saleCents + m.repaymentCents).toMajor(),
      feeCollected: Money.fromCents(m.feeCents).toMajor(),
      totalChargedWithFees: Money.fromCents(m.saleCents + m.repaymentCents + m.feeCents).toMajor(),
    })),
    expectedPhysicalCash: expectedPhysicalCash.toMajor(),
    declaredPhysicalCash: declared ? declared.toMajor() : null,
    cashDiscrepancy: declared ? declared.subtract(expectedPhysicalCash).toMajor() : null,
  };
}

