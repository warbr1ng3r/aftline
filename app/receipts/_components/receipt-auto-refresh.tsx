"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useTransition } from "react";

const retryDelays = [2_000, 4_000, 8_000];
const maxTimerDelay = 2 ** 31 - 1;

export function ReceiptAutoRefresh({ signature, retryAfter }: { signature: string; retryAfter?: number }) {
  const router = useRouter();
  const attempts = useRef(0);
  const [pending, startTransition] = useTransition();
  useEffect(() => { attempts.current = 0; }, [signature]);
  useEffect(() => {
    if (pending || attempts.current >= retryDelays.length) return;
    const delay = Math.max(retryDelays[attempts.current], (retryAfter ?? 0) * 1_000);
    if (delay > maxTimerDelay) return;
    const timer = setTimeout(() => {
      attempts.current++;
      startTransition(() => router.refresh());
    }, delay);
    return () => clearTimeout(timer);
  }, [pending, retryAfter, router, signature, startTransition]);
  return null;
}
