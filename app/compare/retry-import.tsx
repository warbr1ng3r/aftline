"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { PositionProofLink } from "./position-check";

// The link that looks again. Its name says what it does: an import that failed is retried; a paused series is checked for a
// new market.
export function RetryImport({ href, retryAfter, label = "Retry market import", pendingLabel = "Retrying market import…" }: {
  href: string;
  retryAfter?: number;
  label?: string;
  pendingLabel?: string;
}) {
  const router = useRouter();
  const [expiresAt] = useState(() => performance.now() + 300_000);
  const [pending, startTransition] = useTransition();
  const refreshing = useRef(false);
  const retriedAfterDeadline = useRef(false);
  const retry = useCallback(() => {
    if (refreshing.current) return;
    refreshing.current = true;
    startTransition(() => router.refresh());
  }, [router, startTransition]);

  useEffect(() => {
    if (pending) return;
    refreshing.current = false;
    const retryDelay = (retryAfter ?? 0) * 1_000;
    const retryNotBefore = performance.now() + retryDelay;
    const timer = retryNotBefore >= expiresAt ? undefined : setInterval(() => {
      const now = performance.now();
      if (now >= expiresAt) clearInterval(timer);
      else if (now >= retryNotBefore && document.visibilityState === "visible") retry();
    }, Math.max(12_000, retryDelay));
    const retryOnReturn = () => {
      const now = performance.now();
      if (now < retryNotBefore || document.visibilityState !== "visible" || refreshing.current) return;
      if (now >= expiresAt) {
        if (retriedAfterDeadline.current) return;
        retriedAfterDeadline.current = true;
      }
      retry();
    };
    document.addEventListener("visibilitychange", retryOnReturn);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", retryOnReturn);
    };
  }, [expiresAt, pending, retry, retryAfter]);

  return <PositionProofLink className="text-button" href={href} aria-disabled={pending} onClick={event => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    retry();
  }}>
    {pending ? pendingLabel : label}
  </PositionProofLink>;
}
