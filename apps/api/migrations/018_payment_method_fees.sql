-- ============================================================================
-- Migration 018: Configurable Payment Method Commissions / Surcharges
-- ============================================================================
-- Allows configuring percentage (%), fixed amount (COP), or both on each
-- payment method (e.g. Datáfono / Bold / Tarjeta) and recording the exact
-- surcharge collected on each payment row.

ALTER TABLE payment_methods
  ADD COLUMN IF NOT EXISTS fee_type text NOT NULL DEFAULT 'none'
    CHECK (fee_type IN ('none', 'percentage', 'fixed', 'percentage_plus_fixed')),
  ADD COLUMN IF NOT EXISTS fee_percent numeric(6, 3) NOT NULL DEFAULT 0
    CHECK (fee_percent >= 0 AND fee_percent <= 100),
  ADD COLUMN IF NOT EXISTS fee_fixed_amount numeric(12, 2) NOT NULL DEFAULT 0
    CHECK (fee_fixed_amount >= 0);

ALTER TABLE payments
  ADD COLUMN IF NOT EXISTS fee_amount numeric(12, 2) NOT NULL DEFAULT 0
    CHECK (fee_amount >= 0);
