import { describe, expect, it } from "vitest";
import {
  citedInvoice,
  dayDiff,
  excludeDuplicateMatches,
  findMatch,
  indexByInvoiceNumber,
  type InvoiceRow,
  type Match,
  type TransactionRow,
} from "./matching";

// Builders: only the fields relevant to each test are spelled out.

let nextId = 0;

// pg returns `date` columns as local midnight: build transaction dates the same way.
function localDate(isoDate: string): Date {
  const [year, month, day] = isoDate.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function transaction(
  fields: Partial<Omit<TransactionRow, "date">> & { date?: string } = {},
): TransactionRow {
  const { date = "2026-05-15", ...rest } = fields;
  return {
    id: `tx-${++nextId}`,
    amount_cents: -10000,
    label: "PRLV SEPA ACME",
    reference: null,
    date: localDate(date),
    ...rest,
  };
}

function invoice(fields: Partial<InvoiceRow> = {}): InvoiceRow {
  return {
    id: `inv-${++nextId}`,
    supplier_name: "Acme",
    invoice_number: `F-${nextId}`,
    tax_free_total_cents: 8000,
    vat_amount_cents: 2000,
    due_date: "2026-05-20",
    ...fields,
  };
}

// findMatch with the context runAutoMatching builds around it.
function match(
  tx: TransactionRow,
  invoices: InvoiceRow[],
  citedInvoiceIds = new Set<string>(),
): InvoiceRow | null {
  return findMatch(
    tx,
    invoices,
    indexByInvoiceNumber(invoices),
    citedInvoiceIds,
  );
}

describe("indexByInvoiceNumber", () => {
  it("indexes invoices by normalized number", () => {
    const inv = invoice({ invoice_number: " F-2026-00251 " });
    expect(indexByInvoiceNumber([inv]).get("f-2026-00251")).toBe(inv);
  });

  it("skips empty and NULL numbers, which would otherwise match anything", () => {
    const index = indexByInvoiceNumber([
      invoice({ invoice_number: "" }),
      invoice({ invoice_number: null as unknown as string }),
    ]);
    expect(index.size).toBe(0);
  });
});

describe("citedInvoice", () => {
  const cited = invoice({ invoice_number: "F-2026-00251" });
  const other = invoice({ invoice_number: "F-2026-00300" });
  const index = indexByInvoiceNumber([cited, other]);

  it("returns null when no known invoice number is cited", () => {
    expect(
      citedInvoice(transaction({ label: "PRLV SEPA ORANGE SA" }), index),
    ).toBeNull();
  });

  it("finds a number cited as a whole word of the label", () => {
    const tx = transaction({ label: "PRLV SEPA ORANGE SA F-2026-00251" });
    expect(citedInvoice(tx, index)).toBe(cited);
  });

  it("finds a number given in the reference column", () => {
    const tx = transaction({
      label: "PRLV SEPA ORANGE SA",
      reference: "F-2026-00251",
    });
    expect(citedInvoice(tx, index)).toBe(cited);
  });

  it("accepts the same number in both the reference and the label", () => {
    const tx = transaction({
      label: "PRLV SEPA ORANGE SA F-2026-00251",
      reference: "F-2026-00251",
    });
    expect(citedInvoice(tx, index)).toBe(cited);
  });

  it("ignores a number that is only a substring of a word", () => {
    const tx = transaction({ label: "PRLV SEPA ORANGE XF-2026-00251" });
    expect(citedInvoice(tx, index)).toBeNull();
  });

  it("abstains on an unknown reference", () => {
    const tx = transaction({ reference: "F-2026-99999" });
    expect(citedInvoice(tx, index)).toBe("abstain");
  });

  it("abstains when two different invoices are cited", () => {
    const tx = transaction({
      label: "PRLV SEPA ORANGE SA F-2026-00300",
      reference: "F-2026-00251",
    });
    expect(citedInvoice(tx, index)).toBe("abstain");
  });
});

describe("dayDiff", () => {
  // Transaction dates come from pg as local midnight, due dates as "YYYY-MM-DD".
  it("counts calendar days between a local date and a date string", () => {
    expect(dayDiff(localDate("2026-05-15"), "2026-05-11")).toBe(4);
    expect(dayDiff(localDate("2026-05-15"), "2026-05-15")).toBe(0);
  });

  it("is not shifted by daylight saving time", () => {
    // 2026-03-29 is the switch to summer time in Europe/Paris.
    expect(dayDiff(localDate("2026-03-29"), "2026-04-28")).toBe(-30);
  });
});

describe("findMatch date window: due date from 3 days before to 30 days after", () => {
  it.each([
    ["2026-05-12", "3 days before", true],
    ["2026-05-11", "4 days before", false],
    ["2026-06-14", "30 days after", true],
    ["2026-06-15", "31 days after", false],
  ])("due date %s (%s): matched=%s", (dueDate, _, expected) => {
    const inv = invoice({ due_date: dueDate });
    const tx = transaction({ date: "2026-05-15" });
    expect(match(tx, [inv]) === inv).toBe(expected);
  });

  it("includes 30 days after across a daylight saving switch (e7)", () => {
    const inv = invoice({ due_date: "2026-04-28" });
    expect(match(transaction({ date: "2026-03-29" }), [inv])).toBe(inv);
  });
});

describe("findMatch", () => {
  it("matches on the exact amount in cents (e3: no float rounding)", () => {
    const tx = transaction({
      amount_cents: -61540,
      label: "VIR SEPA CABINET BERNARD CONSEIL",
    });
    const inv = invoice({
      supplier_name: "Cabinet Bernard Conseil",
      tax_free_total_cents: 51283,
      vat_amount_cents: 10257,
    });
    expect(match(tx, [inv])).toBe(inv);
  });

  it("never matches an incoming payment (e9)", () => {
    const tx = transaction({
      amount_cents: 10000,
      label: "VIR RECU CLIENT ACME",
    });
    expect(match(tx, [invoice()])).toBeNull();
  });

  it("never matches a different amount", () => {
    expect(
      match(transaction({ amount_cents: -10001 }), [invoice()]),
    ).toBeNull();
  });

  describe("with an invoice number cited", () => {
    it("picks the cited invoice over a closer one of the same supplier (Atlassian)", () => {
      const tx = transaction({
        label: "CB ATLASSIAN F-2026-00134",
        date: "2026-05-15",
      });
      const closer = invoice({
        supplier_name: "Atlassian",
        due_date: "2026-05-16",
      });
      const citedInv = invoice({
        supplier_name: "Atlassian",
        invoice_number: "F-2026-00134",
        due_date: "2026-06-01",
      });
      expect(match(tx, [closer, citedInv])).toBe(citedInv);
    });

    it("abstains rather than falling back when the cited invoice is out of the window (Orange)", () => {
      const tx = transaction({
        label: "PRLV SEPA ORANGE SA F-2026-00251",
        date: "2026-10-11",
      });
      const late = invoice({
        supplier_name: "Orange",
        invoice_number: "F-2026-00251",
        due_date: "2026-10-03",
      });
      const plausible = invoice({
        supplier_name: "Orange",
        due_date: "2026-10-11",
      });
      expect(match(tx, [late, plausible])).toBeNull();
    });

    it("abstains when the cited invoice has another amount", () => {
      const tx = transaction({ label: "CB ATLASSIAN F-2026-00172" });
      const citedInv = invoice({
        invoice_number: "F-2026-00172",
        vat_amount_cents: 2001,
      });
      const plausible = invoice();
      expect(match(tx, [citedInv, plausible])).toBeNull();
    });
  });

  describe("without an invoice number cited", () => {
    it("does not take an invoice reserved by another transaction that cites it", () => {
      const tx = transaction({ label: "PRLV SEPA ORANGE SA" });
      const reserved = invoice({ supplier_name: "Orange" });
      expect(match(tx, [reserved], new Set([reserved.id]))).toBeNull();
    });

    it("falls back on a non-reserved invoice", () => {
      const tx = transaction({ label: "PRLV SEPA ORANGE SA" });
      const reserved = invoice({ supplier_name: "Orange" });
      const free = invoice({ supplier_name: "Orange" });
      expect(match(tx, [reserved, free], new Set([reserved.id]))).toBe(free);
    });
  });
});

describe("findMatch supplier name in the label", () => {
  it("prefers the supplier whose full name is in the label (e4)", () => {
    const tx = transaction({
      label: "VIR TRANSFERT SFRI SARL",
      date: "2026-07-06",
    });
    const sfr = invoice({ supplier_name: "SFR", due_date: "2026-07-06" });
    const sfri = invoice({
      supplier_name: "SFRI SARL",
      due_date: "2026-07-08",
    });
    expect(match(tx, [sfr, sfri])).toBe(sfri);
  });

  it("does not crash on a NULL supplier name (e13-1)", () => {
    const tx = transaction({ label: "PRLV SEPA ASSURANCE" });
    const inv = invoice({ supplier_name: null as unknown as string });
    expect(match(tx, [inv])).toBe(inv);
  });

  it("gives no bonus for an empty invoice number (e13-2)", () => {
    const tx = transaction({ label: "PRLV SEPA SAGE", date: "2026-01-27" });
    const sage = invoice({ supplier_name: "Sage SAS", due_date: "2026-01-26" });
    const qonto = invoice({
      supplier_name: "Qonto",
      invoice_number: "",
      due_date: "2026-02-15",
    });
    expect(match(tx, [sage, qonto])).toBe(sage);
  });

  it("matches a multi-word supplier name", () => {
    const tx = transaction({ label: "VIR SEPA CABINET BERNARD CONSEIL" });
    const near = invoice({ supplier_name: "Other", due_date: "2026-05-15" });
    const named = invoice({
      supplier_name: "Cabinet Bernard Conseil",
      due_date: "2026-06-01",
    });
    expect(match(tx, [near, named])).toBe(named);
  });
});

describe("findMatch with equivalent candidates", () => {
  it("abstains when two invoices get the same best score (e2)", () => {
    const tx = transaction({
      label: "PRLV SEPA FACT 0512",
      date: "2026-05-12",
    });
    const bureauVallee = invoice({
      supplier_name: "Bureau Vallée",
      due_date: "2026-05-15",
    });
    const lyreco = invoice({
      supplier_name: "Lyreco France",
      due_date: "2026-05-15",
    });
    expect(match(tx, [bureauVallee, lyreco])).toBeNull();
  });

  it("still picks the best one when it is strictly better", () => {
    const tx = transaction({
      label: "PRLV SEPA FACT 0512",
      date: "2026-05-12",
    });
    const closer = invoice({ due_date: "2026-05-14" });
    const farther = invoice({ due_date: "2026-05-15" });
    expect(match(tx, [closer, farther])).toBe(closer);
  });
});

describe("excludeDuplicateMatches", () => {
  const pair = (tx: TransactionRow, inv: InvoiceRow): Match => ({
    transaction: tx,
    invoice: inv,
  });

  it("keeps matches whose invoice was picked once", () => {
    const matches = [
      pair(transaction(), invoice()),
      pair(transaction(), invoice()),
    ];
    expect(excludeDuplicateMatches(matches)).toEqual(matches);
  });

  it("drops every transaction competing for the same invoice, not just the second one", () => {
    const shared = invoice();
    const unique = pair(transaction(), invoice());
    const result = excludeDuplicateMatches([
      pair(transaction(), shared),
      unique,
      pair(transaction(), shared),
    ]);
    expect(result).toEqual([unique]);
  });
});
