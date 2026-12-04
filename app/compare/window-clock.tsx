"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition } from "react";

export function WindowClock({ opensAt, closesAt, serverTime, waiting, manualRetryHref }: {
  opensAt: number;
  closesAt: number;
  serverTime: number;
  waiting: boolean;
  manualRetryHref?: string;
}) {
  const router = useRouter();
  const [now, setNow] = useState(serverTime);
  const [refreshing, startTransition] = useTransition();
  const pending = useRef(false);
  const recheckedAfterDeadline = useRef<number | null>(null);
  const refresh = useCallback(() => {
    if (pending.current) return false;
    pending.current = true;
    startTransition(() => router.refresh());
    return true;
  }, [router, startTransition]);

  useEffect(() => {
    if (!refreshing) pending.current = false;
  }, [refreshing]);

  useEffect(() => {
    const clock = setInterval(() => setNow(Math.floor(Date.now() / 1_000)), 1_000);
    return () => clearInterval(clock);
  }, []);

  useEffect(() => {
    if (!waiting || refreshing || serverTime >= closesAt + 300) return;
    let requested = false;
    const requestRefresh = () => {
      if (requested || document.visibilityState !== "visible") return;
      requested = refresh();
    };
    const transition = serverTime < opensAt ? opensAt : closesAt;
    const expiresAt = (closesAt + 300) * 1_000;
    const refreshBeforeDeadline = () => {
      if (Date.now() < expiresAt) requestRefresh();
      else clearTimeout(timer);
    };
    const refreshOnReturn = () => {
      const currentTime = Date.now();
      if (requested || document.visibilityState !== "visible" || currentTime < transition * 1_000) return;
      if (currentTime >= expiresAt) {
        // A hidden tab may have missed the entire polling window.
        if (recheckedAfterDeadline.current === closesAt) return;
        recheckedAfterDeadline.current = closesAt;
      }
      requestRefresh();
    };
    const timer = serverTime < transition
      ? setTimeout(refreshBeforeDeadline, Math.max(100, transition * 1_000 - Date.now() + 1_000))
      : setInterval(refreshBeforeDeadline, 12_000);
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [refresh, opensAt, closesAt, serverTime, waiting, refreshing]);

  const seconds = Math.max(0, (now < opensAt ? opensAt : closesAt) - now);
  const countdown = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  if (now >= closesAt) return <>
    <span className="window-clock">Window closed</span>
    {manualRetryHref && <a className="text-button" href={manualRetryHref} aria-disabled={refreshing} onClick={event => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      refresh();
    }}>Refresh finalized proofs ↗</a>}
  </>;
  return <span className="window-clock">{now < opensAt ? "Opens in" : "Closes in"} <strong>{countdown}</strong></span>;
}
