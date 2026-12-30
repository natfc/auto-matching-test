// Database access: what the job reads (eligibility rules live here) and writes.

import { db } from "./db";
import type { InvoiceRow, Match, TransactionRow } from "./matching";

export async function getCompanyBySiren(
  companySiren: string,
): Promise<{ id: string }> {
  const {
    rows: [company],
  } = await db.query(`select * from company where siren = $1`, [companySiren]);
  return company;
}

// Transactions that may pay a supplier invoice: outgoing, booked (a pending one
// may still change or disappear), not deleted, and not already matched (never
// overwrite a match, possibly made by hand).
export async function getTransactionsToMatch(
  companyId: string,
): Promise<TransactionRow[]> {
  const { rows } = await db.query<TransactionRow>(
    `select transaction.*
     from transaction
     join account on account.id = transaction.account_id
     where account.company_id = $1
       and transaction.amount_cents < 0
       and transaction.status = 'Booked'
       and transaction.deleted_at is null
       and transaction.matched_invoice_id is null`,
    [companyId],
  );
  return rows;
}

// Invoices that can still receive a payment. `Paid` is deliberately kept: we don't
// know who sets it or what it means (see FINDINGS.md). An invoice already matched to
// a live transaction is excluded with the same condition as the unique index.
export async function getCandidates(companyId: string): Promise<InvoiceRow[]> {
  const { rows } = await db.query(
    `select b.*
     from buying_invoice b
     where b.company_id = $1
       and b.deleted_at is null
       and b.invoice_status <> 'Cancelled'
       and b.due_date is not null
       and not exists (
         select 1 from transaction t
         where t.matched_invoice_id = b.id
           and t.deleted_at is null
       )`,
    [companyId],
  );
  return rows;
}

// One statement for all matches: atomic (all or nothing) and a single round trip.
// Returns the number of transactions actually updated.
export async function saveMatches(matches: Match[]): Promise<number | null> {
  const { rowCount } = await db.query(
    `update transaction t
        set matched_invoice_id = m.invoice_id
       from unnest($1::uuid[], $2::uuid[]) as m(transaction_id, invoice_id)
      where t.id = m.transaction_id`,
    [matches.map((m) => m.transaction.id), matches.map((m) => m.invoice.id)],
  );
  return rowCount;
}
