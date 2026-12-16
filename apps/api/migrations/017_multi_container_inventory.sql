-- ============================================================================
-- LIQUISTOCK — MIGRACIÓN 017: STOCK INDEPENDIENTE POR ENVASE + DESTAPE A BARRA
-- Permite que 1 solo producto maestro en POS (ej. "Aguardiente Antioqueño" o
-- "Coca-Cola") gestione sub-stocks independientes por envase (Media, Botella,
-- Litro, Lata) y opcionalmente un saldo abierto en ml para Shots/Tragos con
-- destape manual o auto-destape inteligente desde un envase sellado.
-- ============================================================================

ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS parent_product_id uuid REFERENCES menu_products(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS container_label text,
  ADD COLUMN IF NOT EXISTS container_volume_base numeric(14, 3) CHECK (container_volume_base IS NULL OR container_volume_base > 0),
  ADD COLUMN IF NOT EXISTS uncork_source_item_id uuid REFERENCES inventory_items(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS auto_uncork boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS inventory_items_parent_product_idx
  ON inventory_items (branch_id, parent_product_id)
  WHERE parent_product_id IS NOT NULL AND is_active = true;
