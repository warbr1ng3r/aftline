"use client";

import { isAddress, isSignature, isTransactionModifyingSigner, signature as parseSignature } from "@solana/kit";
import { useConnectedWallet, useWallets } from "@solana/kit-plugin-wallet/react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { Outcome } from "@/lib/evidence";
import type { MarketSnapshot } from "@/lib/markets";
import { invalidReceiptInputMessage, maxReceiptInputLength, parseReceiptInput } from "@/lib/receipt-input";
import type { ReviewResult } from "@/lib/settlement";
import MarketQueue from "./market-queue";
import { signExactTransaction, walletClient as client } from "./wallet-client";

const storageKey = "settlement-check:latest-signature";
const pendingKey = "settlement-check:pending-settlements";
const receiptPollInterval = 3_000;
const maxTimerDelay = 2 ** 31 - 1;
const walletChanged = "The connected wallet changed. Review and approve again.";
const draftKey = (market: string) => `settlement-check:draft:${market}`;
const marketExplorer = (address: string) => `https://explorer.solana.com/address/${address}?cluster=devnet`;
const txExplorer = (signature: string) => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
const dateTime = (seconds: number) => new Date(seconds * 1_000).toISOString().replace("T", " ").slice(0, 19) + " UTC";
const short = (value: string) => `${value.slice(0, 8)}…${value.slice(-6)}`;

type PendingSettlement = { market: string; signature: string; wire?: string; lastValidBlockHeight?: bigint };

function readBlockHeight(value: unknown) {
  return typeof value === "string" && /^\d{1,20}$/.test(value) ? BigInt(value) : undefined;
}

class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly signature?: string,
    readonly finalizedBlockHeight?: bigint,
  ) {
    super(message);
  }
}

async function request<T>(url: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    ...(body === undefined ? {} : {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    signal,
    cache: "no-store",
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) {
    throw new RequestError(result?.error ?? "The request could not be completed. Try again shortly.",
      response.status, result?.code, result?.signature, readBlockHeight(result?.finalizedBlockHeight));
  }
  return result as T;
}

function message(error: unknown) {
  return error instanceof Error ? error.message : "The operation could not be completed.";
}

export default function ReviewDesk({ example, initialMarket, initialAddress }: {
  example: string;
  initialMarket?: MarketSnapshot;
  initialAddress?: string;
}) {
  const router = useRouter();
  const wallets = useWallets(client);
  const connected = useConnectedWallet(client);
  const [input, setInput] = useState(initialAddress ?? "");
  const restoreMarketInput = useCallback((field: HTMLInputElement | null) => {
    // The server-rendered input can be edited before React handles changes.
    if (field && field.value !== field.defaultValue) setInput(field.value);
  }, []);
  const [market, setMarket] = useState<MarketSnapshot | null>(initialMarket ?? null);
  const [candidate, setCandidate] = useState<Outcome | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [draftStatus, setDraftStatus] = useState("");
  const [recordedReview, setReview] = useState<{ result: ReviewResult; walletRevision: number } | null>(null);
  const [status, setStatus] = useState<"import" | "review" | "wallet" | "refresh" | "sign" | "submit" | "lookup" | null>(null);
  const [error, setError] = useState("");
  const [receiptError, setReceiptError] = useState("");
  const [lookup, setLookup] = useState("");
  const restoreReceiptInput = useCallback((field: HTMLInputElement | null) => {
    if (field && field.value !== field.defaultValue) setLookup(field.value);
  }, []);
  const [latestSignature, setLatestSignature] = useState<string | null>(null);
  const [pendingSettlements, setPendingSettlements] = useState<PendingSettlement[]>([]);
  const [submissionStatus, setSubmissionStatus] = useState<{ signature: string; text: string } | null>(null);
  const pendingNow = useRef<PendingSettlement[]>([]);
  const walletRevision = useRef(0);
  const checkButton = useRef<HTMLButtonElement>(null);
  const focusCheckAfterExpiry = useRef(false);
  const review = recordedReview?.result.decision === "ready" && recordedReview.walletRevision !== walletRevision.current
    ? null
    : recordedReview?.result ?? null;

  useEffect(() => {
    let previous = client.wallet.getState().connected;
    // Observe every wallet transition even when React batches the return to an earlier account.
    return client.wallet.subscribe(() => {
      const current = client.wallet.getState().connected;
      if (previous?.wallet === current?.wallet && previous?.account.address === current?.account.address) return;
      previous = current;
      walletRevision.current += 1;
      setReview(record => record?.result.decision === "ready" ? null : record);
    });
  }, []);

  const marketAddress = market?.address;
  const pending = pendingSettlements.find(record => record.market === marketAddress);

  useLayoutEffect(() => {
    if (!focusCheckAfterExpiry.current || status || pending) return;
    focusCheckAfterExpiry.current = false;
    if (document.activeElement === document.body) checkButton.current?.focus();
  }, [status, pending]);

  const rememberPending = useCallback((records: PendingSettlement[]) => {
    pendingNow.current = records;
    setPendingSettlements(records);
    try {
      if (records.length) {
        sessionStorage.setItem(pendingKey, JSON.stringify(records.map(({ market, signature }) => ({ market, signature }))));
      } else sessionStorage.removeItem(pendingKey);
    } catch {
      // The pending records still apply for this page while storage is unavailable.
    }
  }, []);
  const forgetPending = useCallback((id: string) => {
    rememberPending(pendingNow.current.filter(record => record.signature !== id));
  }, [rememberPending]);

  useEffect(() => {
    setDraftStatus("");
    setDraftNote("");
    setCandidate(null);
    if (!marketAddress) return;
    try {
      const saved = JSON.parse(localStorage.getItem(draftKey(marketAddress)) ?? "null");
      if (saved?.candidate === "YES" || saved?.candidate === "NO") setCandidate(saved.candidate);
      if (typeof saved?.note === "string") setDraftNote(saved.note.slice(0, 1_000));
    } catch {
      setDraftStatus("Could not read the draft from this browser.");
    }
  }, [marketAddress]);

  useEffect(() => {
    try {
      const saved: unknown = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
      if (!Array.isArray(saved)) return;
      const records: PendingSettlement[] = saved.flatMap(record =>
        typeof record?.market === "string" && isAddress(record.market) &&
        typeof record.signature === "string" && isSignature(record.signature)
          ? [{ market: record.market, signature: record.signature }] : []);
      pendingNow.current = records;
      setPendingSettlements(records);
    } catch {
      // A receipt can still be opened by its signature.
    }
  }, []);

  useEffect(() => {
    for (const storage of ["sessionStorage", "localStorage"] as const) {
      try {
        const saved = window[storage].getItem(storageKey);
        if (saved) {
          setLatestSignature(parseSignature(saved));
          return;
        }
      } catch {
        // The next storage source or a manually entered signature can still work.
      }
    }
  }, []);

  useEffect(() => {
    if (!pending) return;
    const controller = new AbortController();
    const id = pending.signature;
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    async function check() {
      let delay = receiptPollInterval;
      try {
        const response = await fetch(`/api/receipts/${id}`, { signal: controller.signal, cache: "no-store" });
        if (controller.signal.aborted) return;
        if (response.status === 200) {
          forgetPending(id);
          router.push(`/receipts/${id}`);
          return;
        }
        if ([400, 409, 422].includes(response.status)) {
          const { error } = await response.json();
          if (controller.signal.aborted) return;
          if (response.status === 422 && error === "The transaction failed on Solana.") {
            forgetPending(id);
            setError(error);
          } else {
            setSubmissionStatus({ signature: id, text: error ?? "The original settlement could not be verified." });
          }
          return;
        }
        if (response.status === 503) {
          const retryAfter = response.headers.get("Retry-After");
          if (retryAfter && /^\d+$/.test(retryAfter)) delay = Math.max(delay, Number(retryAfter) * 1_000);
        }
      } catch {
        // A temporary connection failure uses the normal polling interval.
      }
      if (controller.signal.aborted) return;
      attempts += 1;
      if (attempts < 18 && delay <= maxTimerDelay) timer = setTimeout(check, delay);
      else setSubmissionStatus({ signature: id, text: "Finalization is taking longer than expected. You can reopen this receipt by signature." });
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [forgetPending, pending, router]);

  async function importMarket(value: string) {
    setStatus("import");
    setError("");
    setMarket(null);
    setReview(null);
    setCandidate(null);
    try {
      setMarket(await request<MarketSnapshot>(`/api/markets/${encodeURIComponent(value.trim())}`));
    } catch (error) {
      setError(message(error));
    } finally {
      setStatus(null);
    }
  }

  async function connectWallet(wallet: typeof wallets[number]) {
    setError("");
    setStatus("wallet");
    setReview(null);
    try {
      await client.wallet.connect(wallet);
    } catch {
      setError("Wallet connection was declined or interrupted.");
    } finally {
      setStatus(null);
    }
  }

  function recordReview(result: ReviewResult, revision: number) {
    if (result.decision === "ready" && walletRevision.current !== revision) {
      setError(walletChanged);
      return false;
    }
    setReview({ result, walletRevision: revision });
    return true;
  }

  async function reviewCandidate() {
    if (!market || !candidate) return;
    const wallet = client.wallet.getState().connected;
    const revision = walletRevision.current;
    setError("");
    setReview(null);
    setStatus("review");
    try {
      const result = await request<ReviewResult>("/api/review", {
        market: market.address, candidate, wallet: wallet?.account.address ?? null,
      });
      recordReview(result, revision);
    } catch (error) {
      setError(message(error));
    } finally {
      setStatus(null);
    }
  }

  function saveDraft() {
    if (!market || !candidate) return;
    try {
      localStorage.setItem(draftKey(market.address), JSON.stringify({ candidate, note: draftNote }));
      setDraftStatus("Draft saved in this browser.");
    } catch {
      setDraftStatus("Could not save the draft in this browser.");
    }
  }

  function runSettlement(trigger: HTMLButtonElement, action: (shouldRestoreFocus: () => boolean) => Promise<void>) {
    let restoreFocus = document.activeElement === trigger;
    const focusMoved = () => { restoreFocus = false; };
    // Disabling the trigger can blur it before the response.
    if (restoreFocus) document.addEventListener("focusin", focusMoved, { once: true });
    void action(() => restoreFocus).finally(() => document.removeEventListener("focusin", focusMoved));
  }

  async function sendSigned(signed: PendingSettlement, shouldRestoreFocus: () => boolean) {
    if (!signed.wire) return;
    setStatus("submit");
    setSubmissionStatus(null);
    rememberPending([...pendingNow.current.filter(record => record.market !== signed.market), signed]);
    setLatestSignature(signed.signature);
    for (const storage of ["localStorage", "sessionStorage"] as const) {
      try {
        window[storage].setItem(storageKey, signed.signature);
        if (storage === "localStorage") {
          try {
            window.sessionStorage.removeItem(storageKey);
          } catch {
            // A disabled fallback must not undo the local write.
          }
        }
        break;
      } catch {
        // The in-memory link remains available when browser storage is disabled.
      }
    }
    try {
      const result = await request<{ signature: string }>("/api/submit", { transaction: signed.wire });
      if (result.signature !== signed.signature) throw new Error("Devnet returned a different transaction signature.");
    } catch (error) {
      if (!pendingNow.current.some(record => record.signature === signed.signature && record.market === signed.market)) return;
      if (error instanceof RequestError && error.status === 409 && error.code === "SETTLEMENT_BLOCKHASH_UNAVAILABLE" &&
          error.signature === signed.signature && error.finalizedBlockHeight !== undefined &&
          signed.lastValidBlockHeight !== undefined && error.finalizedBlockHeight > signed.lastValidBlockHeight) {
        focusCheckAfterExpiry.current = shouldRestoreFocus();
        forgetPending(signed.signature);
        setReview(null);
        setError("The transaction expired. Check the proposed outcome again to prepare a new transaction.");
        return;
      }
      setSubmissionStatus({ signature: signed.signature, text: message(error) });
    } finally {
      setStatus(null);
    }
  }

  async function signApproved(shouldRestoreFocus: () => boolean) {
    if (!market || !candidate || review?.decision !== "ready" || pending ||
        recordedReview?.walletRevision !== walletRevision.current) return;
    const session = client.wallet.getState().connected;
    const revision = walletRevision.current;
    if (session?.account.address !== market.authority || !session.signer ||
        !isTransactionModifyingSigner(session.signer) || !session.supportedTransactionVersions.has("legacy")) {
      setError("Connect the market authority with a wallet that can sign legacy Solana transactions.");
      return;
    }
    setError("");
    setStatus("refresh");
    try {
      // Refresh approval immediately before showing the wallet prompt.
      const current = await request<ReviewResult>("/api/review", {
        market: market.address, candidate, wallet: session.account.address,
      }).catch(error => {
        setReview(null);
        setError(message(error));
        return null;
      });
      if (!current || !recordReview(current, revision)) return;
      if (current.decision !== "ready" || !current.transaction) return;
      if (current.observation.digest !== review.observation.digest) {
        setError("The evidence changed. Review the updated evidence before signing.");
        return;
      }
      const activeWallet = client.wallet.getState().connected;
      if (activeWallet?.account.address !== market.authority || activeWallet.wallet !== session.wallet) {
        setError(walletChanged);
        return;
      }
      setStatus("sign");
      const signed = await signExactTransaction(session.signer, current.transaction);
      await sendSigned({
        ...signed, market: market.address, lastValidBlockHeight: readBlockHeight(current.lastValidBlockHeight),
      }, shouldRestoreFocus);
    } catch (error) {
      setError(message(error));
    } finally {
      setStatus(null);
    }
  }

  async function findReceipt() {
    if (!market) return;
    setError("");
    setStatus("lookup");
    try {
      const { signature } = await request<{ signature: string | null }>(`/api/markets/${market.address}/receipt`);
      if (signature) router.push(`/receipts/${parseSignature(signature)}`);
      else setError("No compatible receipt was found in the recent market history. You can still open it by transaction signature or devnet Explorer link.");
    } catch (error) {
      setError(message(error));
    } finally {
      setStatus(null);
    }
  }

  function openReceipt(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = parseReceiptInput(lookup);
    setReceiptError(id ? "" : invalidReceiptInputMessage);
    if (id) router.push(`/receipts/${id}`);
  }

  const busy = status !== null;
  const canReview = market && !market.reviewBlockedReason && market.phase !== "resolved";
  return (
    <>
      <section className="panel import-panel" aria-labelledby="market-import">
        <div className="section-lead">
          <h2 id="market-import">Import a market</h2>
          <p>Paste an address, market ID, or PREDICT devnet link.</p>
        </div>
        <form className="input-row" onSubmit={event => { event.preventDefault(); void importMarket(input); }}>
          <label htmlFor="market-input" className="sr-only">PREDICT market address or link</label>
          <input id="market-input" ref={restoreMarketInput} type="text" placeholder="PREDICT market address" value={input}
            onChange={event => setInput(event.target.value)} maxLength={240} required />
          <button className="primary" type="submit" disabled={busy || !input.trim()}>{status === "import" ? "Importing…" : "Import market"}</button>
        </form>
        <button className="text-button" type="button" disabled={busy} onClick={() => { setInput(example); void importMarket(example); }}>Load an example market ↗</button>
      </section>

      {error && !market && <p className="notice error" role="alert">{error}</p>}
      <MarketQueue current={market} disabled={busy} onOpen={address => {
        setInput(address);
        void importMarket(address);
      }} />
      <div className="review-grid">
        <section className="panel market-panel" aria-labelledby="market-heading">
          <div className="section-lead">
            <h2 id="market-heading">Market and rule</h2>
            <p>Read directly from the PREDICT account.</p>
          </div>
          {market ? <>
            <span className="tag">{market.phase === "resolved" ? `Settled · ${market.winningSide ?? "Unknown"}` : market.phase === "expired" ? "Ready for review" : "Trading open"}</span>
            <h3 className="market-name">{market.name || "Untitled market"}</h3>
            <dl className="facts">
              <div><dt>Market address</dt><dd><a href={marketExplorer(market.address)} target="_blank" rel="noreferrer" title={market.address}>{short(market.address)} ↗</a></dd></div>
              <div><dt>Authority</dt><dd><a href={marketExplorer(market.authority)} target="_blank" rel="noreferrer" title={market.authority}>{short(market.authority)} ↗</a></dd></div>
              <div><dt>Trading closes</dt><dd>{dateTime(market.endTime)}</dd></div>
              {market.rule && <>
                <div><dt>Evidence source</dt><dd>{market.rule.source}</dd></div>
                <div><dt>Rule</dt><dd>{market.ruleDescription}</dd></div>
                {"targetSlot" in market.rule && <div><dt>Target slot</dt><dd>{market.rule.targetSlot}</dd></div>}
              </>}
            </dl>
            {market.phase === "open" && <a className="text-button" href="https://pm-amm-devnet.vercel.app/markets" target="_blank" rel="noreferrer">Browse PREDICT markets ↗</a>}
            {market.reviewBlockedReason && <p className="notice subtle">{market.reviewBlockedReason}</p>}
          </> : <p className="empty">The market, its authority and the published rule will appear here after import.</p>}
        </section>

        <section className="panel review-panel" aria-labelledby="review-heading">
          <div className="section-lead">
            <h2 id="review-heading">Check before signing</h2>
            <p>Compare a proposed outcome with the observed value.</p>
          </div>
          {canReview ? <>
            <fieldset disabled={busy || Boolean(pending)}>
              <legend>Proposed outcome</legend>
              <div className="choices">
                {(["YES", "NO"] as const).map(side => (
                  <button type="button" key={side} aria-pressed={candidate === side} className={candidate === side ? "choice selected" : "choice"}
                    onClick={() => { setCandidate(side); setReview(null); setError(""); setDraftStatus(""); }}>{side}</button>
                ))}
              </div>
            </fieldset>
            <button type="button" className="primary" ref={checkButton} disabled={busy || !candidate || Boolean(pending)} onClick={() => void reviewCandidate()}>{status === "review" ? "Checking…" : "Check proposed outcome"}</button>
            <details className="private-draft">
              <summary>Private draft</summary>
              <label>Review note
                <textarea value={draftNote} maxLength={1000} rows={3} onChange={event => {
                  setDraftNote(event.target.value);
                  setDraftStatus("");
                }} />
              </label>
              <button type="button" className="secondary" disabled={!candidate} onClick={saveDraft}>Save draft</button>
              {draftStatus && <p className="create-note" role="status">{draftStatus}</p>}
            </details>
            {status === "refresh" && <p className="notice subtle" role="status">Rechecking the published source and devnet simulation.</p>}
            {status !== "refresh" && review && <div className={review.decision === "blocked" ? "decision blocked" : "decision approved"} aria-live="polite">
              <h3>{review.decision === "blocked" ? "Blocked before signing" : review.decision === "ready" ? "Approved for signing" : "Rule agrees"}</h3>
              <p>{review.reason}</p>
              <dl className="facts compact">
                <div><dt>Observed result</dt><dd>{review.observation.description}</dd></div>
                <div><dt>Rule result</dt><dd>{review.observation.outcome}</dd></div>
                <div><dt>Devnet simulation</dt><dd>{review.simulation === "passed" ? "Passed" : review.simulation === "failed" ? "Rejected" : "Unavailable"}</dd></div>
              </dl>
              <a href={review.observation.sourceUrl} target="_blank" rel="noreferrer">Inspect the published source ↗</a>
            </div>}
            <div className="wallet-section">
              {connected ? <div className="wallet-row">
                <span>Wallet <strong>{short(connected.account.address)}</strong></span>
                <button className="text-button" type="button" disabled={busy} onClick={() => {
                  setReview(null);
                  void client.wallet.disconnect().catch(() => setError("Could not disconnect the wallet."));
                }}>Disconnect</button>
              </div> : <div className="wallet-options">
                {wallets.map(wallet => <button key={wallet.name} className="secondary" type="button" disabled={busy} onClick={() => void connectWallet(wallet)}>Connect {wallet.name}</button>)}
                {wallets.length === 0 && <p>Connect a Wallet Standard wallet when ready to sign.</p>}
              </div>}
              {review?.decision === "ready" && connected?.account.address === market.authority && !pending &&
                <button className="primary" type="button" disabled={busy} onClick={event => runSettlement(event.currentTarget, signApproved)}>
                  {status === "refresh" ? "Checking source…" : status === "sign" ? "Waiting for wallet…" : "Sign and submit to devnet"}
                </button>}
            </div>
          </> : market?.phase === "resolved" ? <div className="empty">
            <p>This market is already settled. Search its finalized transactions for a public receipt.</p>
            <button type="button" className="secondary find-receipt" disabled={busy} onClick={() => void findReceipt()}>
              {status === "lookup" ? "Searching…" : "Find public receipt"}
            </button>
          </div> : <p className="empty">Choose YES or NO when a market with a supported rule is imported.</p>}
          {error && market && <p className="notice error" role="alert">{error}</p>}
          {pending && <div className="notice subtle" aria-live="polite">
            <p>{submissionStatus?.signature === pending.signature ? submissionStatus.text : "Waiting for Solana finalization…"}</p>
            <div className="wallet-options">
              <a href={`/receipts/${pending.signature}`}>Open receipt ↗</a>
              <a href={txExplorer(pending.signature)} target="_blank" rel="noreferrer">View transaction ↗</a>
              {pending.wire && <button className="text-button" type="button" disabled={busy}
                onClick={event => runSettlement(event.currentTarget, shouldRestoreFocus => sendSigned(pending, shouldRestoreFocus))}>
                Retry submission
              </button>}
              <button className="text-button" type="button" disabled={busy} onClick={() => { forgetPending(pending.signature); setReview(null); }}>Clear pending transaction</button>
            </div>
          </div>}
        </section>
      </div>

      <section className="panel receipt-lookup" id="open-receipt" aria-labelledby="receipt-lookup-heading">
        <div className="section-lead">
          <h2 id="receipt-lookup-heading">Open a public receipt</h2>
          <p>Paste a finalized settlement signature or its devnet link from Solana Explorer or Solscan.</p>
        </div>
        <form className="input-row" action="/receipts" method="get" onSubmit={openReceipt}>
          <label htmlFor="receipt-input" className="sr-only">Settlement transaction signature or devnet link from Solana Explorer or Solscan</label>
          <input id="receipt-input" name="transaction" ref={restoreReceiptInput} value={lookup} onChange={event => setLookup(event.target.value)}
            placeholder="Signature or devnet transaction link" maxLength={maxReceiptInputLength} required />
          <button className="secondary" type="submit">Open receipt</button>
        </form>
        {latestSignature && <p className="example-link"><a href={`/receipts/${latestSignature}`}>Open my latest receipt ↗</a></p>}
        {receiptError && <p className="notice error" role="alert">{receiptError}</p>}
      </section>
    </>
  );
}
