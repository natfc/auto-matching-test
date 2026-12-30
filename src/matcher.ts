import { db } from "./db";

type TransactionRow = {
  id: string;
  amount_cents: number;
  label: string;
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

function findMatch(
  transaction: TransactionRow,
  invoices: InvoiceRow[],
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

  if (candidates.length === 0) {
    return null;
  }

  const scored = candidates.map((invoice) => {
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

async function getCandidates(companyId: string): Promise<InvoiceRow[]> {
  const { rows } = await db.query(
    `select * from buying_invoice where company_id = $1`,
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

  const { rows: transactions } = await db.query<TransactionRow>(
    `select transaction.*
     from transaction
     join account on account.id = transaction.account_id
     where account.company_id = $1`,
    [company.id],
  );

  const candidates = await getCandidates(company.id);

  const matches: { transaction: TransactionRow; invoice: InvoiceRow }[] = [];

  for (const transaction of transactions) {
    try {
      const invoice = findMatch(transaction, candidates);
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
