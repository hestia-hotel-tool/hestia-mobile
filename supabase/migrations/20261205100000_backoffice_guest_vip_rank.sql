-- Back office 5M.7: sort guests by VIP code as a number.
--
-- guests.vip_code is text ("1" … "10", guests_vip_code_check), so ordering by
-- it puts "10" between "1" and "2". PostgREST orders by columns only, so the
-- number is kept beside the code as a generated column. The check constraint
-- guarantees the cast; nothing writes guests with a column list that could
-- include it (upsert_guest names its columns).

ALTER TABLE public.guests
  ADD COLUMN IF NOT EXISTS vip_rank smallint GENERATED ALWAYS AS (vip_code::smallint) STORED;

COMMENT ON COLUMN public.guests.vip_rank IS
  'vip_code as a number (1–10, null for a regular guest), for sorting. Generated; do not write.';
