import type windows from "./btc-windows.json";

export type JournalRow = (typeof windows)[number];

export function journalReceiptToken({ jupiter, polymarket }: JournalRow) {
  return [
    jupiter.openingTransaction, jupiter.settlementTransaction,
    polymarket.reportTransaction, polymarket.settlementTransaction,
  ].join(",");
}

export function journalReceiptHref(row: JournalRow) {
  const { jupiter, polymarket } = row;
  const query = new URLSearchParams({
    market: `https://jup.ag/prediction/BISON-${jupiter.market}`,
    recheck: "1",
    receipt: journalReceiptToken(row),
  });
  if (jupiter.outcome !== polymarket.outcome) query.set("side", polymarket.outcome);
  return `/compare?${query}`;
}
