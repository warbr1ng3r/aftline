import { redirect } from "next/navigation";
import { invalidReceiptInputMessage, parseReceiptInput } from "@/lib/receipt-input";

export default async function ReceiptLookup({ searchParams }: {
  searchParams: Promise<{ transaction?: string | string[] }>;
}) {
  const { transaction } = await searchParams;
  if (transaction === undefined) redirect("/#open-receipt");

  const signature = typeof transaction === "string" ? parseReceiptInput(transaction) : undefined;
  if (signature) redirect(`/receipts/${signature}`);

  return <main className="shell receipt-shell">
    <section className="panel" aria-labelledby="receipt-input-error">
      <h1 id="receipt-input-error">Invalid receipt lookup</h1>
      <p className="notice error" role="alert">{invalidReceiptInputMessage}</p>
      <a href="/#open-receipt">Back to receipt lookup ↗</a>
    </section>
  </main>;
}
