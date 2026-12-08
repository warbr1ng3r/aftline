"use client";

import { useSearchParams } from "next/navigation";
import { type ComponentProps, useEffect, useRef, useState } from "react";
import { payoutRecord, type Legs, type PositionProof, type PositionSides, type Side } from "@/lib/position-risk";
import { CopyLink } from "../receipts/_components/copy-link";
import { PositionRisk } from "./position-risk";

export type { PositionProof } from "@/lib/position-risk";

const positionAnchor = "opposing-positions";

const proofLabels = {
  pending: "Awaiting payout proof",
  unavailable: "Payout proof unavailable",
  rejected: "Payout proof rejected",
};

function isSide(value?: string): value is Side {
  return value === "UP" || value === "DOWN";
}

function payoutLabel(proof: PositionProof, side: Side) {
  if (!isSide(proof)) return proofLabels[proof];
  return proof === side ? "Would pay out" : "Would pay $0";
}

function positionSide(params: URLSearchParams) {
  const [side, duplicate] = params.getAll("side");
  return duplicate === undefined && isSide(side) ? side : undefined;
}

function syncProofPosition(form: HTMLFormElement | null) {
  if (!form) return;
  const writeSide = ({ formData }: FormDataEvent) => {
    // The address bar updates before Next commits its search params.
    const side = positionSide(new URLSearchParams(window.location.search));
    if (side) formData.set("side", side);
    else formData.delete("side");
  };
  form.addEventListener("formdata", writeSide);
  return () => form.removeEventListener("formdata", writeSide);
}

export function PositionProofForm({ children, refreshHref, ...props }: ComponentProps<"form"> & { refreshHref?: string }) {
  const side = positionSide(useSearchParams());
  const [pathname, query] = refreshHref?.split("?") ?? [];
  const action = pathname === "/compare" && side ? "/compare/refresh" : pathname || props.action;
  return <form {...props} action={action} ref={syncProofPosition}>
    {[...new URLSearchParams(query)].map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
    {side && <input type="hidden" name="side" value={side} />}
    {children}
  </form>;
}

export function PositionProofLink({ href, ...props }: ComponentProps<"a"> & { href: string }) {
  const side = positionSide(useSearchParams());
  return <a {...props} href={side ? `${href}${href.includes("?") ? "&" : "?"}side=${side}` : href} />;
}

export function PositionCheck({ market, proofs, records, sharedSide, comparisonPath, recheckSharedPositions, exampleAmounts, venue = "Jupiter Forecast" }: {
  market: string;
  proofs?: { jupiter: PositionProof; polymarket: PositionProof };
  // The transaction links each venue's own card lists, for the confirmed records beside an actual result.
  records?: Partial<Legs<readonly { label: string; url: string }[]>>;
  sharedSide?: Side;
  comparisonPath?: string;
  recheckSharedPositions?: boolean;
  exampleAmounts?: boolean;
  venue?: "Jupiter Forecast" | "World";
}) {
  const storageKey = `aftline:forecast-side:${market}`;
  const jupiterProof = proofs?.jupiter;
  const polymarketProof = proofs?.polymarket;
  const jupiterVerified = isSide(jupiterProof);
  const polymarketVerified = isSide(polymarketProof);
  const bothVerified = jupiterVerified && polymarketVerified;
  const primary = venue === "World" ? "World" : "Jupiter";
  const verifiedVenue = jupiterVerified ? venue : "Polymarket";
  const defaultSide = bothVerified && jupiterProof !== polymarketProof ? polymarketProof : "DOWN";
  const [jupiter, setJupiter] = useState<Side>(sharedSide ?? defaultSide);
  const [expanded, setExpanded] = useState(Boolean(sharedSide || exampleAmounts) || !bothVerified);
  const [ready, setReady] = useState(false);
  const details = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    setExpanded(Boolean(sharedSide || exampleAmounts) || (details.current?.open ?? false));
    setReady(true);
    if (sharedSide) {
      setJupiter(sharedSide);
      return;
    }
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved === "UP" || saved === "DOWN") {
        setJupiter(saved);
        setExpanded(true);
      }
    } catch {
      // The comparison remains available when the browser blocks storage.
    }
  }, [exampleAmounts, sharedSide, storageKey]);

  function choose(side: Side) {
    setJupiter(side);
    const url = new URL(window.location.href);
    const current = positionSide(url.searchParams);
    let keepSideInUrl = current !== undefined;
    try {
      sessionStorage.setItem(storageKey, side);
    } catch {
      keepSideInUrl = true;
    }
    if (keepSideInUrl && current !== side) {
      url.searchParams.set("side", side);
      window.history.replaceState(null, "", url);
    }
  }

  const polymarket = jupiter === "UP" ? "DOWN" : "UP";
  const jupiterPays = Number(jupiterProof === jupiter);
  const polymarketPays = Number(polymarketProof === polymarket);
  const wins = jupiterPays + polymarketPays;
  // The sides the reader holds, for the risk card's verdict.
  const selected: PositionSides = { primary: jupiter, polymarket };
  const sharePath = comparisonPath && `${comparisonPath}${comparisonPath.includes("?") ? "&" : "?"}side=${jupiter}#${positionAnchor}`;
  const [comparisonRoute, comparisonQuery] = comparisonPath?.split("?") ?? [];
  const nativeAction = comparisonRoute && `${comparisonRoute}#${positionAnchor}`;

  return <details ref={details} className="position-check" open={expanded} suppressHydrationWarning
    onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary id={positionAnchor}>Check opposing positions</summary>
    <form action={nativeAction} method="get">
      {[...new URLSearchParams(comparisonQuery)].map(([name, value]) => <input key={name} type="hidden" name={name} value={value} />)}
      <div className="choices" role="group" aria-label={`Select your ${venue} side`}>
        {(["UP", "DOWN"] as const).map(side => <button key={side}
          type="submit" name="side" value={side} className={side === jupiter ? "choice selected" : "choice"}
          disabled={!ready && !nativeAction} aria-pressed={side === jupiter} onClick={event => {
            if (!ready) return;
            event.preventDefault();
            choose(side);
          }}>
          {primary} {side}
        </button>)}
      </div>
    </form>
    <div aria-live="polite">
      <p>The hypothetical Polymarket position is <strong>{polymarket}</strong>.</p>
      <p>Both pay zero if {primary} settles <strong>{polymarket}</strong> and Polymarket settles <strong>{jupiter}</strong>.</p>
      {jupiterVerified !== polymarketVerified && <p>
        <a className="text-button" href={jupiterVerified ? `#${primary.toLowerCase()}-proof` : "#polymarket-proof"}
          aria-label={`${verifiedVenue} settlement verified. View on-chain evidence`}>
          {verifiedVenue} settlement verified. <span aria-hidden="true">↓</span>
        </a>
      </p>}
      {proofs && <dl className="facts" aria-label="Hypothetical position payouts">
        <div><dt>Your {venue} {jupiter}</dt><dd>{payoutLabel(proofs.jupiter, jupiter)}</dd></div>
        <div><dt>Your Polymarket {polymarket}</dt><dd>{payoutLabel(proofs.polymarket, polymarket)}</dd></div>
      </dl>}
      {bothVerified && <p className="position-result"><strong>{wins} of your 2 positions pay out</strong> in the verified result.</p>}
    </div>
    {!proofs && <p><a className="text-button" href="#rule-comparison">See settlement rules ↑</a></p>}
    {(ready || exampleAmounts) && <PositionRisk key={exampleAmounts ? "example" : "custom"}
      market={market} primary={primary} selected={selected}
      proofs={proofs && { primary: proofs.jupiter, polymarket: proofs.polymarket }}
      links={{ primary: payoutRecord(venue, records?.primary), polymarket: payoutRecord("Polymarket", records?.polymarket) }}
      exampleAmounts={exampleAmounts} readOnly={!ready} />}
    {sharePath && (ready || sharedSide) && <div className="receipt-share">
      <CopyLink path={sharePath} subject={recheckSharedPositions ? "recheck" : "comparison"} nativeFallback={Boolean(sharedSide)} />
    </div>}
  </details>;
}
