-- ============================================================================
-- Migration 019: Per-Payment-Method Shift Open/Close Audit & Reconciliation
-- ============================================================================
-- Tracks expected vs declared balances and discrepancies for EVERY money source
-- (cash drawer, Nequi, Daviplata, Datáfono, banks, vault) at both shift opening
-- and shift closing, with alert flags and automatic Ingresos/Egresos sync.

ALTER TABLE cash_shifts
  ADD COLUMN IF NOT EXISTS opening_by_method jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS closing_by_method jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS opening_discrepancy_alert boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS closing_discrepancy_alert boolean NOT NULL DEFAULT false;
