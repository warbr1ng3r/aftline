"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, useTransition, type ReactNode } from "react";
import { PositionProofForm } from "./position-check";

// After the close the page keeps asking for the payouts until this many seconds have passed.
export const payoutPollingSeconds = 300;

// Renders only in a browser that runs JavaScript, so that a page without it never promises an automatic refresh.
export function AfterHydration({ children }: { children: ReactNode }) {
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  return ready ? children : null;
}

export function WindowClock({ opensAt, closesAt, serverTime, waiting, retryAfter, ruleRetryAfter, manualRetryHref }: {
  opensAt: number;
  closesAt: number;
  serverTime: number;
  waiting: boolean;
  retryAfter?: number;
  ruleRetryAfter?: number;
  manualRetryHref?: string;
}) {
  const router = useRouter();
  const [now, setNow] = useState(serverTime);
  const [refreshing, startTransition] = useTransition();
  const serverOffset = useRef(0);
  const pending = useRef(false);
  const recheckedAfterDeadline = useRef<number | null>(null);
  const readClock = useCallback(() => performance.now() + serverOffset.current, []);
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
    // Measure elapsed time from the server snapshot, independent of the device clock.
    serverOffset.current = serverTime * 1_000 - performance.now();
    setNow(serverTime);
    const clock = setInterval(() => setNow(Math.floor(readClock() / 1_000)), 1_000);
    return () => clearInterval(clock);
  }, [readClock, serverTime]);

  useEffect(() => {
    if (!waiting || refreshing || serverTime >= closesAt + payoutPollingSeconds) return;
    const retryDelay = serverTime >= closesAt ? (retryAfter ?? 0) * 1_000 : 0;
    const retryNotBefore = readClock() + retryDelay;
    const transition = serverTime < opensAt ? opensAt : closesAt;
    const transitionAt = transition * 1_000;
    const ruleRetryAt = ruleRetryAfter === undefined ? Infinity : readClock() + Math.max(12_000, ruleRetryAfter * 1_000);
    const expiresAt = (closesAt + payoutPollingSeconds) * 1_000;
    let requested = false;
    const requestRefresh = () => {
      if (requested || document.visibilityState !== "visible" || readClock() < retryNotBefore) return false;
      requested = refresh();
      return requested;
    };
    const refreshBeforeDeadline = () => {
      if (readClock() < expiresAt) requestRefresh();
      else clearTimeout(timer);
    };
    const refreshOnReturn = () => {
      const currentTime = readClock();
      const afterDeadline = currentTime >= expiresAt;
      if (currentTime < Math.min(transitionAt, ruleRetryAt) || (afterDeadline && recheckedAfterDeadline.current === closesAt)) return;
      // A hidden tab may have missed the entire polling window.
      if (requestRefresh() && afterDeadline) recheckedAfterDeadline.current = closesAt;
    };
    const timer = serverTime < transition
      ? setTimeout(refreshBeforeDeadline, Math.max(100, Math.min(transitionAt + 1_000, ruleRetryAt) - readClock()))
      : setInterval(refreshBeforeDeadline, Math.max(12_000, Math.min(retryDelay, expiresAt - readClock())));
    document.addEventListener("visibilitychange", refreshOnReturn);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", refreshOnReturn);
    };
  }, [readClock, refresh, opensAt, closesAt, serverTime, waiting, refreshing, retryAfter, ruleRetryAfter]);

  const seconds = Math.max(0, (now < opensAt ? opensAt : closesAt) - now);
  const countdown = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  if (now >= closesAt) return <>
    <span className="window-clock">Window closed</span>
    {manualRetryHref && <PositionProofForm refreshHref={manualRetryHref} method="get" onSubmit={event => {
      event.preventDefault();
      refresh();
    }}>
      <button type="submit" className="text-button" aria-disabled={refreshing}>Refresh finalized proofs ↗</button>
    </PositionProofForm>}
  </>;
  return <>
    <span className="window-clock">{now < opensAt ? "Opens in" : "Closes in"} <strong>{countdown}</strong></span>
    {manualRetryHref && <noscript>
      <PositionProofForm refreshHref={manualRetryHref} method="get">
        <button type="submit" className="text-button">Refresh window status ↗</button>
      </PositionProofForm>
    </noscript>}
  </>;
}
