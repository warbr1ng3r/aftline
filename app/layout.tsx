import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Aftline · Prediction market proofs",
  description: "Compare prediction-market rules and verify finalized outcomes on Solana and Polygon.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="topbar">
          <div className="topbar-inner">
            <Link href="/" className="brand">
              <span className="brand-mark" aria-hidden="true">A</span>
              <span>Aftline</span>
            </Link>
            <nav aria-label="Primary">
              <Link href="/compare" prefetch={false}>Compare</Link>
              <Link href="/#predict-workspace">PREDICT</Link>
              <Link href="/audit">Audit</Link>
              <Link href="/#open-receipt">Receipts</Link>
            </nav>
            <span className="network"><span aria-hidden="true" /> Public chain data</span>
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
