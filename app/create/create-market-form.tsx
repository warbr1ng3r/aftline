"use client";

import { useConnectedWallet, useWallets } from "@solana/kit-plugin-wallet/react";
import { isAddress, isSignature, isTransactionModifyingSigner } from "@solana/kit";
import { useRouter } from "next/navigation";
import { useEffect, useState, type FormEvent } from "react";
import type { PreparedMarketCreation } from "@/lib/market-creation";
import type { MarketSnapshot } from "@/lib/markets";
import { signExactTransaction, walletClient } from "../wallet-client";

type SignedCreation = { signature: string; wire: string };
type PendingCreation = Pick<PreparedMarketCreation, "market" | "plan" | "lastValidBlockHeight"> & { signature: string };
const pendingKey = "settlement-check:pending-creation";
const pollInterval = 4_000;
const maxTimerDelay = 2 ** 31 - 1;

function pollDelay(response: Response) {
  const retryAfter = response.status === 503 ? response.headers.get("Retry-After") : null;
  return retryAfter && /^\d+$/.test(retryAfter) ? Math.max(pollInterval, Number(retryAfter) * 1_000) : pollInterval;
}

function readPendingCreation(): PendingCreation | null {
  try {
    const saved: PendingCreation | null = JSON.parse(sessionStorage.getItem(pendingKey) ?? "null");
    if (saved && isAddress(saved.market) && isSignature(saved.signature) && isAddress(saved.plan.authority) &&
      typeof saved.plan.name === "string" && Number.isSafeInteger(saved.plan.endTime) &&
      typeof saved.lastValidBlockHeight === "string" && /^\d{1,20}$/.test(saved.lastValidBlockHeight)) return saved;
  } catch {
    // The creation form remains usable when session storage is disabled.
  }
  return null;
}

function rememberPendingCreation(pending: PendingCreation | null) {
  try {
    if (pending) sessionStorage.setItem(pendingKey, JSON.stringify(pending));
    else sessionStorage.removeItem(pendingKey);
  } catch {
    // The current page can still follow the signature in memory.
  }
}

async function postCreation<T>(body: unknown): Promise<T> {
  const result = await fetch("/api/markets/create", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error ?? "Market creation could not continue.");
  return data as T;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "The request could not be completed.";
}

export function CreateMarketForm() {
  const router = useRouter();
  const wallets = useWallets(walletClient);
  const connected = useConnectedWallet(walletClient);
  const [kind, setKind] = useState("closing-transactions");
  const [prepared, setPrepared] = useState<PreparedMarketCreation | null>(null);
  const [signed, setSigned] = useState<SignedCreation | null>(null);
  const [pending, setPending] = useState<PendingCreation | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [progress, setProgress] = useState("");

  useEffect(() => {
    const saved = readPendingCreation();
    if (saved) {
      setPending(saved);
      setProgress("Checking the original creation transaction…");
    }
  }, []);

  useEffect(() => {
    if (!pending) return;
    const { market: address, plan, signature, lastValidBlockHeight } = pending;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let attempts = 0;
    async function check() {
      let delay = pollInterval;
      try {
        const statusResponse = await fetch(`/api/markets/create?signature=${signature}&lastValidBlockHeight=${lastValidBlockHeight}`, {
          cache: "no-store", signal: controller.signal,
        });
        delay = pollDelay(statusResponse);
        const { status } = statusResponse.ok ? await statusResponse.json() : {};
        if (controller.signal.aborted) return;
        if (status === "failed" || status === "expired") {
          rememberPendingCreation(null);
          setPending(null);
          setSigned(null);
          setPrepared(null);
          setError(status === "expired" ? "The signed transaction expired. Review the inputs and prepare a new transaction."
            : "Market creation failed on devnet. Review the inputs and prepare a new transaction.");
          return;
        }
        if (status === "finalized") {
          const response = await fetch(`/api/markets/${address}`, { cache: "no-store", signal: controller.signal });
          delay = pollDelay(response);
          if (response.ok) {
            const market: MarketSnapshot = await response.json();
            if (controller.signal.aborted) return;
            if (market.address === address && market.authority === plan.authority && market.name === plan.name && market.endTime === plan.endTime) {
              rememberPendingCreation(null);
              router.push(`/?market=${address}`);
              return;
            }
            setProgress("The finalized account does not match the approved market.");
            return;
          }
        }
      } catch {
        // A temporary connection failure uses the normal polling interval.
      }
      if (controller.signal.aborted) return;
      attempts += 1;
      if (attempts < 40 && delay <= maxTimerDelay) timer = setTimeout(check, delay);
      else setProgress("The market is still unavailable. Check the original signature before creating another market.");
    }
    void check();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [pending, router]);

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!connected) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    setPrepared(null);
    try {
      setPrepared(await postCreation<PreparedMarketCreation>({
        authority: connected.account.address,
        kind,
        threshold: fields.get("threshold"),
        minutes: Number(fields.get("minutes")),
        pair: fields.get("pair") || undefined,
        liquidity: Number(fields.get("liquidity")),
      }));
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  async function submit(draft: PreparedMarketCreation, submission: SignedCreation) {
    const original = {
      market: draft.market, plan: draft.plan, signature: submission.signature,
      lastValidBlockHeight: draft.lastValidBlockHeight,
    };
    rememberPendingCreation(original);
    setPending(original);
    setSigned(submission);
    setProgress("Waiting for Solana finalization…");
    const sent = await postCreation<{ market: string; signature: string }>({ plan: draft.plan, transaction: submission.wire });
    if (sent.market !== draft.market || sent.signature !== submission.signature) throw new Error("Devnet returned a different creation result.");
  }

  async function signAndSubmit() {
    if (!prepared) return;
    setBusy(true);
    setError("");
    try {
      if (signed) {
        await submit(prepared, { ...signed });
        return;
      }
      if (connected?.account.address !== prepared.plan.authority || !connected.signer ||
          !isTransactionModifyingSigner(connected.signer) || !connected.supportedTransactionVersions.has("legacy")) {
        throw new Error("Connect the same devnet authority with legacy transaction signing enabled.");
      }
      await submit(prepared, await signExactTransaction(connected.signer, prepared.transaction));
    } catch (error) {
      setError(errorText(error));
    } finally {
      setBusy(false);
    }
  }

  return <section className="panel" aria-label="Market creation">
    <div className="wallet-options">
      {connected ? <>
        <span>Authority <strong>{connected.account.address.slice(0, 8)}…</strong></span>
        <button type="button" className="text-button" disabled={busy || Boolean(pending)} onClick={() => {
          setPrepared(null);
          void walletClient.wallet.disconnect().catch(() => setError("Could not disconnect the wallet."));
        }}>Disconnect</button>
      </> : <>
        {wallets.map(wallet => <button key={wallet.name} type="button" className="secondary" disabled={busy}
          onClick={() => {
            setBusy(true);
            setError("");
            void walletClient.wallet.connect(wallet).catch(error => setError(errorText(error))).finally(() => setBusy(false));
          }}>Connect {wallet.name}</button>)}
        {wallets.length === 0 && <p>Open a Wallet Standard wallet on Solana devnet to create a market.</p>}
      </>}
    </div>
    <form onSubmit={event => void prepare(event)} onChange={() => { setPrepared(null); setError(""); }}>
      <fieldset className="create-fields" disabled={busy || Boolean(pending)}>
        <label>Rule<select value={kind} onChange={event => setKind(event.target.value)}>
          <option value="closing-transactions">Solana transaction count after close</option>
          <option value="coinbase-price">Coinbase price after close</option>
        </select></label>
        {kind === "closing-transactions" ?
          <label>Minimum transactions<input key="transactions" name="threshold" type="number" min="1" max="99999" defaultValue="100" required /></label> :
          <>
            <label>Price pair<select name="pair" defaultValue="SOL-USD">
              <option value="SOL-USD">SOL/USD</option>
              <option value="BTC-USD">BTC/USD</option>
              <option value="ETH-USD">ETH/USD</option>
            </select></label>
            <label>Price threshold in USD<input key="price" name="threshold" type="number" min="0.00000001" max="9999999.99999999" step="0.00000001" required /></label>
          </>}
        <label>Close in minutes<input name="minutes" type="number" min="6" max="1440" defaultValue="10" required /></label>
        <label>Initial liquidity in mUSDC<input name="liquidity" type="number" min="0" max="1000000" defaultValue="50" required /></label>
      </fieldset>
      <p className="create-note">The rule uses data after trading closes. Initial YES price is 50%. A zero deposit creates an unseeded market.</p>
      <button className="primary" disabled={!connected || busy || Boolean(pending)} type="submit">Review market creation</button>
    </form>
    {prepared && <div className="decision approved">
      <h2>Review committed rule</h2>
      <p>{prepared.description}. The market closes at <time dateTime={new Date(prepared.plan.endTime * 1_000).toISOString()}>
        {new Date(prepared.plan.endTime * 1_000).toISOString().replace("T", " ").slice(0, 19)} UTC</time>.</p>
      <p>{prepared.plan.liquidity} mUSDC initial liquidity.</p>
      <button type="button" className="primary" disabled={busy} onClick={() => void signAndSubmit()}>{signed ? "Retry same submission" : "Sign and create market"}</button>
    </div>}
    {pending && <p role="status">{progress} <a href={`https://explorer.solana.com/tx/${pending.signature}?cluster=devnet`} target="_blank" rel="noreferrer">View transaction ↗</a></p>}
    {error && <p className="notice error" role="alert">{error}</p>}
  </section>;
}
