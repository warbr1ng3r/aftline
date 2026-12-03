import type { Metadata } from "next";
import type { ReactNode } from "react";
import Link from "next/link";
import "./globals.css";

export const metadata: Metadata = {
  title: "Settlement Check · PREDICT on Solana",
  description: "Verify a PREDICT market outcome before signing and reproduce a finalized settlement.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>
        <header className="topbar">
          <div className="topbar-inner">
            <Link href="/" className="brand">
              <span className="brand-mark" aria-hidden="true">✓</span>
              Settlement<span>Check</span>
            </Link>
            <nav aria-label="Primary">
              <Link href="/">Review</Link>
              <Link href="/create">Create</Link>
              <Link href="/#open-receipt">Open receipt</Link>
            </nav>
            <span className="network"><span aria-hidden="true" /> PREDICT devnet</span>
          </div>
        </header>
        {children}
      </body>
    </html>
  );
}
