-- An invoice is paid by at most one transaction.
--
-- Safety net at the database level: whatever the matching logic does, it can no
-- longer record two live transactions against the same invoice. A violation means
-- a bug, or a concurrent run / manual match between our read and our write.
--
-- Partial index: unmatched transactions (NULL) are not concerned, and a soft-deleted
-- transaction no longer holds its invoice, so the invoice can be matched again.

create unique index transaction_matched_invoice_id_unique
  on transaction (matched_invoice_id)
  where matched_invoice_id is not null
    and deleted_at is null;
