import type {
  StaffEntryType,
  StaffPricingMode,
  StaffSettlementMode,
  UserRole,
} from "@liquistock/domain";

export interface StaffPricingPolicy {
  staffPricingMode: StaffPricingMode;
  staffDiscountPct: number;
}

export interface StaffAccountEntryItem {
  id: string;
  userId: string;
  cashShiftId: string | null;
  entryType: StaffEntryType;
  menuProductId: string | null;
  presentationId: string | null;
  comboTemplateId: string | null;
  quantity: number;
  productNameSnap: string | null;
  presentationNameSnap: string | null;
  catalogUnitPriceSnap: number;
  chargedUnitPriceSnap: number;
  unitCostSnap: number;
  pricingModeSnap: string;
  amount: number;
  description: string;
  reason: string | null;
  status: "pending" | "settled" | "voided";
  settlementId: string | null;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  allyPayoutSnap: number;
  createdBy: string;
  createdByName: string;
  voidedByName: string | null;
  voidReason: string | null;
  voidedAt: string | null;
  createdAt: string;
  canVoid: boolean;
  canSelfVoid: boolean;
  selfVoidSecondsLeft: number;
}

export interface StaffSettlementItem {
  id: string;
  userId: string;
  userName: string;
  userRole: UserRole;
  cashShiftId: string | null;
  settlementMode: StaffSettlementMode;
  grossPayrollAmount: number;
  settledEntriesTotal: number;
  netCashAmount: number;
  carryoverAmount: number;
  costTotalSnap: number;
  paymentMethodId: string | null;
  paymentMethodName: string | null;
  notes: string | null;
  settledByName: string;
  createdAt: string;
}

export interface MyStaffAccountResponse {
  user: {
    id: string;
    fullName: string;
    role: UserRole;
  };
  pricingPolicy: StaffPricingPolicy;
  selfVoidWindowSeconds: number;
  hasOpenShift: boolean;
  pendingBalance: number;
  pendingCount: number;
  currentShiftTotal: number;
  pendingConsumptionTotal: number;
  pendingAdvancesTotal: number;
  pendingAdjustmentsTotal: number;
  entries: StaffAccountEntryItem[];
  settlements: StaffSettlementItem[];
}

export interface StaffMemberSummary {
  userId: string;
  fullName: string;
  role: UserRole;
  isActive: boolean;
  pendingBalance: number;
  pendingCount: number;
  pendingCost: number;
  pendingConsumptionTotal: number;
  pendingAdvancesTotal: number;
  pendingAdjustmentsTotal: number;
  entries: StaffAccountEntryItem[];
  settlements: StaffSettlementItem[];
}

export interface TeamStaffAccountsResponse {
  pricingPolicy: StaffPricingPolicy;
  selfVoidWindowSeconds: number;
  summary: {
    totalPendingBalance: number;
    totalPendingCount: number;
    totalPendingCost: number;
    totalBusinessAbsorbedValue: number;
    totalBusinessAbsorbedCost: number;
    totalOwnerDrawValue: number;
    totalOwnerDrawCost: number;
  };
  members: StaffMemberSummary[];
  recentSettlements: StaffSettlementItem[];
}

export function formatPricingPolicyLabel(policy?: StaffPricingPolicy | null): string {
  if (!policy || policy.staffPricingMode === "catalog") return "Precio de carta";
  if (policy.staffPricingMode === "discount_pct") {
    return `Descuento personal ${policy.staffDiscountPct}%`;
  }
  return "Precio de costo (insumo)";
}

export function formatSettlementModeLabel(mode: StaffSettlementMode): string {
  switch (mode) {
    case "payroll_deduction":
      return "Descuento de nómina";
    case "direct_payment":
      return "Pago directo";
    case "business_absorbed":
      return "Cortesía / Asume bar";
    case "owner_draw":
      return "Retiro de socio";
  }
}

export function formatEntryTypeLabel(type: StaffEntryType): string {
  switch (type) {
    case "consumption":
      return "Consumo";
    case "cash_advance":
      return "Adelanto efectivo";
    case "charge_adjustment":
      return "Cargo / Novedad";
    case "credit_adjustment":
      return "Bono / A favor";
    case "carryover":
      return "Saldo arrastrado";
  }
}

export function formatRoleLabel(role: UserRole): string {
  if (role === "admin") return "Admin";
  if (role === "cashier") return "Caja";
  return "Mesero";
}
