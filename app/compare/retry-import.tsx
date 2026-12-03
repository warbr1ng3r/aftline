"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState, useTransition } from "react";

export function RetryImport() {
  const router = useRouter();
  const [expiresAt] = useState(() => Date.now() + 300_000);
  const [pending, startTransition] = useTransition();

  useEffect(() => {
    if (pending || Date.now() >= expiresAt) return;
    const timer = setInterval(() => {
      if (Date.now() >= expiresAt) clearInterval(timer);
      else if (document.visibilityState === "visible") startTransition(() => router.refresh());
    }, 12_000);
    return () => clearInterval(timer);
  }, [expiresAt, pending, router]);

  return <button className="text-button" type="button" disabled={pending}
    onClick={() => startTransition(() => router.refresh())}>
    {pending ? "Retrying market import…" : "Retry market import"}
  </button>;
}
