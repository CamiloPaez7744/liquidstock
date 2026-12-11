-- ============================================================================
-- 014: Staff Personal Accounts ("Mi Cuenta"), Payroll Deductions,
--      Cash Advances, Owner Draws & Configurable Staff Pricing
-- ============================================================================

-- 1. Branch-level configurable staff consumption pricing policy
ALTER TABLE branches
  ADD COLUMN IF NOT EXISTS staff_pricing_mode text NOT NULL DEFAULT 'catalog'
    CHECK (staff_pricing_mode IN ('catalog', 'discount_pct', 'cost')),
  ADD COLUMN IF NOT EXISTS staff_discount_pct numeric(5, 2) NOT NULL DEFAULT 0
    CHECK (staff_discount_pct >= 0 AND staff_discount_pct <= 100);

-- 2. Extend inventory_ledger movement_type to track staff consumption separately from customer sales
ALTER TABLE inventory_ledger
  DROP CONSTRAINT IF EXISTS inventory_ledger_movement_type_check;

ALTER TABLE inventory_ledger
  ADD CONSTRAINT inventory_ledger_movement_type_check
  CHECK (
    movement_type IN (
      'purchase',
      'sale',
      'sale_void_reversal',
      'waste',
      'manual_adjustment',
      'transfer_in',
      'transfer_out',
      'staff_consumption',
      'staff_consumption_reversal'
    )
  );

-- 3. Symmetric reference tracking on cash_extras (for direct staff repayments)
ALTER TABLE cash_extras
  ADD COLUMN IF NOT EXISTS reference_type text,
  ADD COLUMN IF NOT EXISTS reference_id uuid;

-- 4. Staff settlement records (payroll deduction, direct payment, business courtesy, owner draw)
CREATE TABLE IF NOT EXISTS staff_settlements (
  id                     uuid PRIMARY KEY,
  branch_id              uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  user_id                uuid NOT NULL REFERENCES users(id),
  cash_shift_id          uuid REFERENCES cash_shifts(id) ON DELETE SET NULL,
  settlement_mode        text NOT NULL CHECK (
    settlement_mode IN ('payroll_deduction', 'direct_payment', 'business_absorbed', 'owner_draw')
  ),
  gross_payroll_amount   numeric(14, 2) NOT NULL DEFAULT 0 CHECK (gross_payroll_amount >= 0),
  settled_entries_total  numeric(14, 2) NOT NULL DEFAULT 0,
  net_cash_amount        numeric(14, 2) NOT NULL DEFAULT 0 CHECK (net_cash_amount >= 0),
  carryover_amount       numeric(14, 2) NOT NULL DEFAULT 0 CHECK (carryover_amount >= 0),
  cost_total_snap        numeric(14, 2) NOT NULL DEFAULT 0 CHECK (cost_total_snap >= 0),
  payment_method_id      uuid REFERENCES payment_methods(id),
  cash_expense_id        uuid REFERENCES cash_expenses(id) ON DELETE SET NULL,
  cash_extra_id          uuid REFERENCES cash_extras(id) ON DELETE SET NULL,
  notes                  text,
  settled_by             uuid NOT NULL REFERENCES users(id),
  created_at             timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_staff_settlements_branch_user
  ON staff_settlements (branch_id, user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_settlements_branch_mode
  ON staff_settlements (branch_id, settlement_mode, created_at DESC);

-- 5. Staff personal account entries (consumptions, adjustments, cash advances, carryovers)
CREATE TABLE IF NOT EXISTS staff_account_entries (
  id                       uuid PRIMARY KEY,
  branch_id                uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  user_id                  uuid NOT NULL REFERENCES users(id),
  cash_shift_id            uuid REFERENCES cash_shifts(id) ON DELETE SET NULL,
  entry_type               text NOT NULL CHECK (
    entry_type IN ('consumption', 'charge_adjustment', 'credit_adjustment', 'cash_advance', 'carryover')
  ),
  menu_product_id          uuid REFERENCES menu_products(id),
  presentation_id          uuid REFERENCES product_presentations(id),
  combo_template_id        uuid REFERENCES combo_templates(id),
  quantity                 integer NOT NULL DEFAULT 1 CHECK (quantity > 0),
  product_name_snap        text,
  presentation_name_snap   text,
  catalog_unit_price_snap  numeric(14, 2) NOT NULL DEFAULT 0 CHECK (catalog_unit_price_snap >= 0),
  charged_unit_price_snap  numeric(14, 2) NOT NULL DEFAULT 0 CHECK (charged_unit_price_snap >= 0),
  unit_cost_snap           numeric(14, 2) NOT NULL DEFAULT 0 CHECK (unit_cost_snap >= 0),
  pricing_mode_snap        text NOT NULL DEFAULT 'catalog',
  amount                   numeric(14, 2) NOT NULL,
  description              text NOT NULL,
  reason                   text,
  status                   text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled', 'voided')),
  settlement_id            uuid REFERENCES staff_settlements(id) ON DELETE SET NULL,
  cash_expense_id          uuid REFERENCES cash_expenses(id) ON DELETE SET NULL,
  payment_method_id        uuid REFERENCES payment_methods(id),
  ally_id_snap             uuid REFERENCES allies(id),
  ally_payout_snap         numeric(14, 2) NOT NULL DEFAULT 0 CHECK (ally_payout_snap >= 0),
  created_by               uuid NOT NULL REFERENCES users(id),
  voided_by                uuid REFERENCES users(id),
  void_reason              text,
  voided_at                timestamptz,
  created_at               timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_staff_entries_branch_user_status
  ON staff_account_entries (branch_id, user_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_staff_entries_branch_status
  ON staff_account_entries (branch_id, status, created_at DESC);

-- 6. Allow ally_settlement_entries to originate from staff consumption as well as POS orders
ALTER TABLE ally_settlement_entries
  ALTER COLUMN order_item_id DROP NOT NULL,
  ALTER COLUMN cash_shift_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS staff_entry_id uuid REFERENCES staff_account_entries(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS ally_settlement_entries_staff_entry_uq
  ON ally_settlement_entries (staff_entry_id)
  WHERE staff_entry_id IS NOT NULL;
