"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";

export function RetryImport() {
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
    const timer = performance.now() >= expiresAt ? undefined : setInterval(() => {
      if (performance.now() >= expiresAt) clearInterval(timer);
      else if (document.visibilityState === "visible") retry();
    }, 12_000);
    const retryOnReturn = () => {
      if (document.visibilityState !== "visible" || refreshing.current) return;
      if (performance.now() >= expiresAt) {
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
  }, [expiresAt, pending, retry]);

  return <button className="text-button" type="button" disabled={pending} onClick={retry}>
    {pending ? "Retrying market import…" : "Retry market import"}
  </button>;
}
