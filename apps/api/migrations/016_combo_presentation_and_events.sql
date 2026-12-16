-- ============================================================================
-- 016: Dynamic Presentation Name Matching & Temporary / Event Schedules on Combos
-- - presentation_name: targets an exact deduplicated presentation name (e.g.
--   "Vaso 330ml", "Jarra 1.5L", "Copa Evento") instead of only generic group enum.
--   NULL preserves backward compatibility with legacy presentation_group combos.
-- - event_tag, valid_from, valid_until, days_of_week, start_time, end_time:
--   allows creating temporary / event combos that appear and hide automatically
--   in the POS according to branch local date & time (supports overnight windows).
-- ============================================================================

ALTER TABLE combo_templates
  ADD COLUMN IF NOT EXISTS presentation_name text,
  ADD COLUMN IF NOT EXISTS event_tag text,
  ADD COLUMN IF NOT EXISTS valid_from date,
  ADD COLUMN IF NOT EXISTS valid_until date,
  ADD COLUMN IF NOT EXISTS days_of_week smallint[],
  ADD COLUMN IF NOT EXISTS start_time time,
  ADD COLUMN IF NOT EXISTS end_time time;
