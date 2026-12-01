-- ============================================================================
-- 013: Security & Financial Data Integrity Hardening
-- - Enforce at most one SuperAdmin at database level (eliminates setup TOCTOU)
-- - Case-insensitive unique index on users(lower(email))
-- - Non-negative monetary CHECK constraints on sub_accounts
-- - Sign consistency CHECK constraint on customer_credit_ledger
-- - Distinct source/destination CHECK constraint on cash_transfers
-- ============================================================================

CREATE UNIQUE INDEX IF NOT EXISTS users_single_super_admin_uq
  ON users ((true))
  WHERE is_super_admin = true;

CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_uq
  ON users (lower(email))
  WHERE email IS NOT NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'sub_accounts_non_negative_amounts_chk'
  ) THEN
    ALTER TABLE sub_accounts
      ADD CONSTRAINT sub_accounts_non_negative_amounts_chk
      CHECK (
        subtotal_amount >= 0 AND
        discount_amount >= 0 AND
        total_amount >= 0 AND
        paid_amount >= 0 AND
        credit_amount >= 0
      ) NOT VALID;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'customer_credit_ledger_sign_chk'
  ) THEN
    ALTER TABLE customer_credit_ledger
      ADD CONSTRAINT customer_credit_ledger_sign_chk
      CHECK (
        (entry_type = 'charge' AND amount_delta > 0) OR
        (entry_type = 'repayment' AND amount_delta < 0) OR
        (entry_type = 'adjustment' AND amount_delta <> 0)
      ) NOT VALID;
  END IF;
END
$$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'cash_transfers_distinct_accounts_chk'
  ) THEN
    ALTER TABLE cash_transfers
      ADD CONSTRAINT cash_transfers_distinct_accounts_chk
      CHECK (from_payment_method_id <> to_payment_method_id) NOT VALID;
  END IF;
END
$$;
