// The matching job: read eligible data, compute matches in memory, write them once.

import {
  citedInvoice,
  excludeDuplicateMatches,
  findMatch,
  indexByInvoiceNumber,
  type Match,
} from "./matching";
import {
  getCandidates,
  getCompanyBySiren,
  getTransactionsToMatch,
  saveMatches,
} from "./repository";

export async function runAutoMatching(companySiren: string): Promise<void> {
  const company = await getCompanyBySiren(companySiren);
  const transactions = await getTransactionsToMatch(company.id);
  const candidates = await getCandidates(company.id);

  const invoicesByNumber = indexByInvoiceNumber(candidates);
  const citedInvoiceIds = new Set<string>();
  for (const transaction of transactions) {
    const cited = citedInvoice(transaction, invoicesByNumber);
    if (cited && cited !== "abstain") {
      citedInvoiceIds.add(cited.id);
    }
  }

  const matches: Match[] = [];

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
  const matched = await saveMatches(uniqueMatches);

  console.log(`Matched ${matched} of ${transactions.length} transactions`);
}
