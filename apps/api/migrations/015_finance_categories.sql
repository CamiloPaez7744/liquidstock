-- ============================================================================
-- 015: Hierarchical Finance Categories & Subcategories (Income & Expense)
--      Allows Admins to classify cash_expenses and cash_extras into custom
--      Category -> Subcategory taxonomies (e.g. Gastos Fijos / Arriendo,
--      Gastos Variables / Aseo, Personal / Nómina) for deep filtering & YoY/MoM analytics.
-- ============================================================================

CREATE TABLE IF NOT EXISTS finance_categories (
  id          uuid PRIMARY KEY,
  branch_id   uuid NOT NULL REFERENCES branches(id) ON DELETE CASCADE,
  direction   text NOT NULL CHECK (direction IN ('income', 'expense')),
  parent_id   uuid REFERENCES finance_categories(id) ON DELETE CASCADE,
  code        text,
  name        text NOT NULL,
  color_token text NOT NULL DEFAULT 'cyan' CHECK (
    color_token IN ('amber', 'cyan', 'emerald', 'magenta', 'rose', 'slate')
  ),
  sort_order  integer NOT NULL DEFAULT 0,
  is_system   boolean NOT NULL DEFAULT false,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_finance_categories_branch_dir
  ON finance_categories (branch_id, direction, parent_id, sort_order)
  WHERE is_active = true;

CREATE UNIQUE INDEX IF NOT EXISTS finance_categories_branch_dir_code_uq
  ON finance_categories (branch_id, direction, code)
  WHERE code IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS finance_categories_branch_parent_name_uq
  ON finance_categories (
    branch_id,
    direction,
    COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid),
    lower(name)
  )
  WHERE is_active = true;

-- Link cash_expenses and cash_extras to hierarchical finance_categories
ALTER TABLE cash_expenses
  ADD COLUMN IF NOT EXISTS finance_category_id uuid REFERENCES finance_categories(id) ON DELETE SET NULL;

ALTER TABLE cash_extras
  ADD COLUMN IF NOT EXISTS finance_category_id uuid REFERENCES finance_categories(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_cash_expenses_branch_fin_cat
  ON cash_expenses (branch_id, finance_category_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_cash_extras_branch_fin_cat
  ON cash_extras (branch_id, finance_category_id, created_at DESC);
