"use client";

import { isAddress } from "@solana/kit";
import { useEffect, useState } from "react";
import { MAX_TRACKED_MARKETS } from "@/lib/market-queue";
import type { MarketSnapshot } from "@/lib/markets";

const storageKey = "settlement-check:tracked-markets";
type QueueEntry = { address: string; market: MarketSnapshot | null };

function phase(market: MarketSnapshot) {
  if (market.phase === "resolved") return `Settled · ${market.winningSide ?? "Unknown"}`;
  if (market.reviewBlockedReason) return "Unsupported rule";
  return market.phase === "open" ? "Trading open" : "Ready for review";
}

export default function MarketQueue({ current, onOpen, disabled }: {
  current: MarketSnapshot | null;
  onOpen: (address: string) => void;
  disabled: boolean;
}) {
  const [tracked, setTracked] = useState<string[]>([]);
  const [entries, setEntries] = useState<QueueEntry[]>([]);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState("");
  const [storageError, setStorageError] = useState(false);

  useEffect(() => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
      if (Array.isArray(saved)) {
        setTracked([...new Set<string>(saved.filter((value: unknown) =>
          typeof value === "string" && isAddress(value),
        ))].slice(0, MAX_TRACKED_MARKETS));
      }
    } catch {
      setStorageError(true);
    }
  }, []);

  useEffect(() => {
    if (!tracked.length) return;
    const controller = new AbortController();
    const params = new URLSearchParams(tracked.map(value => ["market", value]));
    setError("");
    void fetch(`/api/markets?${params}`, { signal: controller.signal, cache: "no-store" })
      .then(async response => {
        if (!response.ok) throw new Error();
        return await response.json() as QueueEntry[];
      })
      .then(result => { if (!controller.signal.aborted) setEntries(result); })
      .catch(() => {
        if (!controller.signal.aborted) setError("Could not refresh market statuses. Try again shortly.");
      });
    return () => controller.abort();
  }, [tracked, refresh]);

  function update(addresses: string[]) {
    setTracked(addresses);
    try {
      localStorage.setItem(storageKey, JSON.stringify(addresses));
      setStorageError(false);
    } catch {
      setStorageError(true);
    }
  }

  if (!tracked.length && !current) return null;
  const hasCurrent = current && tracked.includes(current.address);
  return (
    <section className="panel queue-panel" aria-labelledby="market-queue-heading">
      <div className="queue-header">
        <div className="section-lead">
          <h2 id="market-queue-heading">Tracked markets</h2>
          <p>Saved in this browser.</p>
        </div>
        <div className="queue-actions">
          {current && !hasCurrent && tracked.length < MAX_TRACKED_MARKETS &&
            <button type="button" className="secondary" onClick={() => update([...tracked, current.address])}>Track this market</button>}
          {tracked.length > 0 &&
            <button type="button" className="text-button" onClick={() => setRefresh(refresh + 1)}>Refresh statuses</button>}
        </div>
      </div>
      {storageError && <p className="notice subtle" role="status">Browser storage is unavailable or unreadable. Tracking works for this page session.</p>}
      {error && tracked.length > 0 && <p className="notice subtle" role="status">{error}</p>}
      {current && !hasCurrent && tracked.length === MAX_TRACKED_MARKETS &&
        <p className="notice subtle">Remove a tracked market to add another.</p>}
      {tracked.length > 0 && <ul className="queue-list">
        {tracked.map(id => {
          const entry = entries.find(item => item.address === id);
          const market = entry?.market ?? (current?.address === id ? current : null);
          const label = market?.name || `${id.slice(0, 8)}…${id.slice(-6)}`;
          const status = market ? phase(market) : entry ? "Unavailable" : "Status pending";
          return (
            <li key={id}>
              <button type="button" className="text-button" disabled={disabled} onClick={() => onOpen(id)}>{label}</button>
              <span className="tag">{status}</span>
              <button type="button" className="text-button" aria-label={`Remove ${label}`} onClick={() => update(tracked.filter(value => value !== id))}>Remove</button>
            </li>
          );
        })}
      </ul>}
    </section>
  );
}
