"use client";

import { useRouter } from "next/navigation";
import { useEffect } from "react";

export function ReceiptAutoRefresh({ signature }: { signature: string }) {
  const router = useRouter();
  useEffect(() => {
    const timers = [2_000, 6_000, 14_000].map(delay => setTimeout(() => router.refresh(), delay));
    return () => timers.forEach(timer => clearTimeout(timer));
  }, [router, signature]);
  return null;
}
