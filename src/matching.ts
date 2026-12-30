// Pure matching logic: no database access, testable with in-memory data.

export type TransactionRow = {
  id: string;
  amount_cents: number;
  label: string;
  reference: string | null;
  date: Date;
};

export type InvoiceRow = {
  id: string;
  supplier_name: string;
  invoice_number: string;
  tax_free_total_cents: number;
  vat_amount_cents: number;
  due_date: string;
};

export type Match = { transaction: TransactionRow; invoice: InvoiceRow };

export function normalizeLabel(value: string): string {
  return value.trim().toLowerCase();
}

// Calendar day of a date, as a UTC timestamp at midnight. Transaction dates come
// from pg as a Date at local midnight, due dates as a "YYYY-MM-DD" string: both are
// reduced to their year / month / day, so no time zone or DST shift can creep in.
function calendarDay(value: Date | string): number {
  if (typeof value === "string") {
    const [year, month, day] = value.slice(0, 10).split("-").map(Number);
    return Date.UTC(year, month - 1, day);
  }
  return Date.UTC(value.getFullYear(), value.getMonth(), value.getDate());
}

// Number of calendar days from b to a (positive when a is after b).
export function dayDiff(a: Date | string, b: Date | string): number {
  return (calendarDay(a) - calendarDay(b)) / 86400000;
}

// Whether `name` appears in `label` as whole words: " sfr " is not in
// " vir transfert sfri sarl ", while " sfri sarl " is. A NULL or empty name is
// never mentioned (an empty string would otherwise be "contained" in anything).
function mentions(label: string, name: string | null): boolean {
  const words = (value: string) => value.trim().toLowerCase().split(/\s+/);
  if (!name?.trim()) {
    return false;
  }
  return ` ${words(label).join(" ")} `.includes(` ${words(name).join(" ")} `);
}

// Lower is better: days between the transaction and the due date, minus a bonus
// when the label names the supplier. Invoice numbers are not looked at here: a
// transaction citing a known number is decided before scoring (see findMatch).
export function scoreCandidate(
  transaction: TransactionRow,
  invoice: InvoiceRow,
): number {
  let score = Math.abs(dayDiff(transaction.date, invoice.due_date));

  if (mentions(transaction.label, invoice.supplier_name)) {
    score -= 100;
  }

  return score;
}

// Invoice number -> invoice, over ALL invoices of the company (not only those that
// fit a transaction's amount and window): we must tell "the cited invoice exists but
// doesn't fit" from "the cited number is unknown". Empty / NULL numbers are skipped,
// otherwise they would match anything.
export function indexByInvoiceNumber(
  invoices: InvoiceRow[],
): Map<string, InvoiceRow> {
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
export function citedInvoice(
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

export function findMatch(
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

  // Two invoices equally good: picking one would be arbitrary, so abstain and log
  // them (product decision to confirm: should such ties ever be resolved?).
  const tied = scored.filter(({ score }) => score === scored[0].score);
  if (tied.length > 1) {
    console.warn(
      `transaction ${transaction.id} left unmatched: ${tied.length} equivalent invoices ` +
        `(label=${JSON.stringify(transaction.label)}, ` +
        `amount_cents=${transaction.amount_cents}, ` +
        `invoices=${tied
          .map(
            ({ invoice }) =>
              `${invoice.id} ${JSON.stringify(invoice.supplier_name)} due ${invoice.due_date}`,
          )
          .join(" | ")})`,
    );
    return null;
  }

  return scored[0].invoice;
}

// Drops every match whose invoice was picked by more than one transaction in this
// run. Keeping one of them would be arbitrary (first come, first served), so none is
// kept: when in doubt, leave the transactions unmatched. Duplicates are logged.
export function excludeDuplicateMatches(matches: Match[]): Match[] {
  const byInvoice = new Map<string, typeof matches>();
  for (const m of matches) {
    byInvoice.set(m.invoice.id, [...(byInvoice.get(m.invoice.id) ?? []), m]);
  }
  const duplicates = [...byInvoice.values()].filter(
    (group) => group.length > 1,
  );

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

  return [...byInvoice.values()].filter((group) => group.length === 1).flat();
}
