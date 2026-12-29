-- Store money as integer cents instead of `real` (float32).
--
-- `real` only has ~7 significant digits: cents are lost beyond ~131 072 € and sums
-- computed in SQL drift (e.g. 403.25998). Matching is done in JS, so integer cents
-- give exact arithmetic there (see the int8 type parser in src/db.ts).
--
-- Conversion goes through float8 on purpose: a direct real::numeric cast keeps only
-- 6 significant digits (12345.67 -> 12345.7), whereas real -> float8 is exact and
-- rounding the result to the nearest cent recovers the original value.

alter table transaction
  alter column amount type bigint using round(amount::float8 * 100)::bigint;
alter table transaction rename column amount to amount_cents;

alter table buying_invoice
  alter column tax_free_total type bigint using round(tax_free_total::float8 * 100)::bigint,
  alter column vat_amount type bigint using round(vat_amount::float8 * 100)::bigint;
alter table buying_invoice rename column tax_free_total to tax_free_total_cents;
alter table buying_invoice rename column vat_amount to vat_amount_cents;
