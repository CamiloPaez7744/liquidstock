-- 012_soft_delete_menu_products.sql
-- Adds soft-delete support (is_active) to menu_products and product_presentations
-- so Admins can permanently remove products with password confirmation without breaking historical sales/Kardex.

ALTER TABLE menu_products
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;

ALTER TABLE product_presentations
  ADD COLUMN IF NOT EXISTS is_active boolean NOT NULL DEFAULT true;
