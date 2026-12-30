import { db } from "./db";

type TransactionRow = {
  id: string;
  amount_cents: number;
  label: string;
  reference: string | null;
  date: Date;
};

type InvoiceRow = {
  id: string;
  supplier_name: string;
  invoice_number: string;
  tax_free_total_cents: number;
  vat_amount_cents: number;
  due_date: string;
};

export function normalizeLabel(value: string): string {
  return value.trim().toLowerCase();
}

export function dayDiff(a: Date | string, b: Date | string): number {
  return Math.floor((new Date(a).getTime() - new Date(b).getTime()) / 86400000);
}

function scoreCandidate(
  transaction: TransactionRow,
  invoice: InvoiceRow,
): number {
  const label = normalizeLabel(transaction.label);
  let score = Math.abs(dayDiff(transaction.date, invoice.due_date));

  if (
    label.includes(normalizeLabel(invoice.supplier_name)) ||
    label.includes(normalizeLabel(invoice.invoice_number))
  ) {
    score -= 100;
  }

  return score;
}

// Invoice number -> invoice, over ALL invoices of the company (not only those that
// fit a transaction's amount and window): we must tell "the cited invoice exists but
// doesn't fit" from "the cited number is unknown". Empty / NULL numbers are skipped,
// otherwise they would match anything.
function indexByInvoiceNumber(invoices: InvoiceRow[]): Map<string, InvoiceRow> {
  const index = new Map<string, InvoiceRow>();
  for (const invoice of invoices) {
    const normalizedNumber = invoice.invoice_number?.trim().toLowerCase();
    if (normalizedNumber) {
      index.set(normalizedNumber, invoice);
    }
  }
  return index;
}

// The invoice a transaction explicitly says it pays, from its `reference` column or
// a whole word of its label (never a substring: "sfr" must not match "sfri").
// - null: the transaction cites no known invoice number
// - "abstain": it cites something we can't trust (unknown reference, or several
//   different invoices)
// - an invoice: the one it cites
function citedInvoice(
  transaction: TransactionRow,
  invoicesByNumber: Map<string, InvoiceRow>,
): InvoiceRow | "abstain" | null {
  const reference = transaction.reference?.trim().toLowerCase();
  if (reference && !invoicesByNumber.has(reference)) {
    return "abstain";
  }

  const words = transaction.label.trim().toLowerCase().split(/\s+/);
  const cited = new Set(
    [reference, ...words]
      .map((word) => (word ? invoicesByNumber.get(word) : undefined))
      .filter((invoice) => invoice !== undefined),
  );

  if (cited.size === 0) {
    return null;
  }
  if (cited.size > 1) {
    return "abstain";
  }
  return [...cited][0];
}

function findMatch(
  transaction: TransactionRow,
  invoices: InvoiceRow[],
  invoicesByNumber: Map<string, InvoiceRow>,
  citedInvoiceIds: Set<string>,
): InvoiceRow | null {
  const candidates = invoices
    .filter(
      (invoice) =>
        invoice.tax_free_total_cents + invoice.vat_amount_cents ===
        -transaction.amount_cents,
    )
    .filter((invoice) => {
      const diff = dayDiff(transaction.date, invoice.due_date);
      return diff >= -30 && diff <= 3;
    });

  // An explicit invoice number decides, not the score: either the cited invoice is
  // a candidate and it's the match, or it isn't and we abstain. Never fall back on
  // another invoice: the transaction says it pays something else.
  const cited = citedInvoice(transaction, invoicesByNumber);
  if (cited === "abstain") {
    return null;
  }
  if (cited) {
    return candidates.find((invoice) => invoice.id === cited.id) ?? null;
  }

  // No number cited: an invoice cited by another transaction is reserved for it,
  // so that this one doesn't take it by proximity.
  const available = candidates.filter(
    (invoice) => !citedInvoiceIds.has(invoice.id),
  );

  if (available.length === 0) {
    return null;
  }

  const scored = available.map((invoice) => {
    try {
      return { invoice, score: scoreCandidate(transaction, invoice) };
    } catch (e) {
      throw new Error(
        `scoring failed for invoice ${invoice.id} ` +
          `(supplier_name=${JSON.stringify(invoice.supplier_name)}, ` +
          `invoice_number=${JSON.stringify(invoice.invoice_number)})`,
        { cause: e },
      );
    }
  });
  scored.sort((a, b) => a.score - b.score);
  return scored[0].invoice;
}

// Invoices that can still receive a payment. `Paid` is deliberately kept: we don't
// know who sets it or what it means (see FINDINGS.md). An invoice already matched to
// a live transaction is excluded with the same condition as the unique index.
async function getCandidates(companyId: string): Promise<InvoiceRow[]> {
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

// Drops every match whose invoice was picked by more than one transaction in this
// run. Keeping one of them would be arbitrary (first come, first served), so none is
// kept: when in doubt, leave the transactions unmatched. Duplicates are logged.
function excludeDuplicateMatches(
  matches: { transaction: TransactionRow; invoice: InvoiceRow }[],
): { transaction: TransactionRow; invoice: InvoiceRow }[] {
  const byInvoice = new Map<string, typeof matches>();
  for (const m of matches) {
    byInvoice.set(m.invoice.id, [...(byInvoice.get(m.invoice.id) ?? []), m]);
  }
  const duplicates = [...byInvoice.values()].filter((group) => group.length > 1);

  for (const group of duplicates) {
    const { invoice } = group[0];
    console.warn(
      `invoice ${invoice.id} picked by ${group.length} transactions ` +
        `(supplier_name=${JSON.stringify(invoice.supplier_name)}, ` +
        `invoice_number=${JSON.stringify(invoice.invoice_number)}, ` +
        `total_cents=${invoice.tax_free_total_cents + invoice.vat_amount_cents}, ` +
        `due_date=${invoice.due_date})`,
    );
    for (const { transaction } of group) {
      console.warn(
        `  - transaction ${transaction.id} ` +
          `(label=${JSON.stringify(transaction.label)}, ` +
          `amount_cents=${transaction.amount_cents}, ` +
          // pg parses `date` columns as local midnight: format in local time too
          // (toISOString would print the previous day east of UTC).
          `date=${transaction.date.toLocaleDateString("sv-SE")})`,
      );
    }
  }
  console.warn(
    `${duplicates.length} invoices picked by several transactions: ` +
      `their transactions are left unmatched`,
  );

  return [...byInvoice.values()]
    .filter((group) => group.length === 1)
    .flat();
}

export async function runAutoMatching(companySiren: string): Promise<void> {
  const {
    rows: [company],
  } = await db.query(`select * from company where siren = $1`, [
    companySiren,
  ]);

  // Transactions that may pay a supplier invoice: outgoing, booked (a pending one
  // may still change or disappear), not deleted, and not already matched (never
  // overwrite a match, possibly made by hand).
  const { rows: transactions } = await db.query<TransactionRow>(
    `select transaction.*
     from transaction
     join account on account.id = transaction.account_id
     where account.company_id = $1
       and transaction.amount_cents < 0
       and transaction.status = 'Booked'
       and transaction.deleted_at is null
       and transaction.matched_invoice_id is null`,
    [company.id],
  );

  const candidates = await getCandidates(company.id);
  const invoicesByNumber = indexByInvoiceNumber(candidates);
  const citedInvoiceIds = new Set<string>();
  for (const transaction of transactions) {
    const cited = citedInvoice(transaction, invoicesByNumber);
    if (cited && cited !== "abstain") {
      citedInvoiceIds.add(cited.id);
    }
  }

  const matches: { transaction: TransactionRow; invoice: InvoiceRow }[] = [];

  for (const transaction of transactions) {
    try {
      const invoice = findMatch(
        transaction,
        candidates,
        invoicesByNumber,
        citedInvoiceIds,
      );
      if (!invoice) {
        continue;
      }

      matches.push({ transaction, invoice });
    } catch (e) {
      console.error(
        `skip transaction ${transaction.id} ` +
          `(label=${JSON.stringify(transaction.label)}, amount_cents=${transaction.amount_cents})`,
        e,
      );
    }
  }

  const uniqueMatches = excludeDuplicateMatches(matches);

  // One statement for all matches: atomic (all or nothing) and a single round trip.
  const { rowCount: matched } = await db.query(
    `update transaction t
        set matched_invoice_id = m.invoice_id
       from unnest($1::uuid[], $2::uuid[]) as m(transaction_id, invoice_id)
      where t.id = m.transaction_id`,
    [
      uniqueMatches.map((m) => m.transaction.id),
      uniqueMatches.map((m) => m.invoice.id),
    ],
  );

  console.log(`Matched ${matched} of ${transactions.length} transactions`);
}
