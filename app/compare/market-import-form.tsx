"use client";

import { useRouter } from "next/navigation";
import { useCallback, useLayoutEffect, useRef, useTransition, type ReactNode } from "react";

export function MarketImportForm({ link, hasComparison, comparisonAbove, children }: {
  link?: string;
  hasComparison: boolean;
  comparisonAbove?: boolean;
  children?: ReactNode;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const submitted = useRef(false);

  useLayoutEffect(() => {
    if (!pending) submitted.current = false;
  }, [pending]);

  const attachSubmit = useCallback((form: HTMLFormElement | null) => {
    if (!form) return;
    // Let the browser submit the form normally before this handler is attached.
    const submit = (event: SubmitEvent) => {
      event.preventDefault();
      if (submitted.current) return;
      const market = new FormData(form).get("market");
      if (typeof market !== "string") return;
      const href = `/compare?${new URLSearchParams({ market })}`;
      const { pathname, search } = window.location;
      submitted.current = true;
      startTransition(() => {
        if (`${pathname}${search}` === href) router.refresh();
        else router.push(href);
      });
    };
    form.addEventListener("submit", submit);
    return () => form.removeEventListener("submit", submit);
  }, [router, startTransition]);

  return <>
    <form className="input-row" action="/compare" aria-busy={pending || undefined} ref={attachSubmit}>
      <div className="terminal-field">
        <label htmlFor="forecast-link">Market link</label>
        <input key={link} type="url" id="forecast-link" name="market" maxLength={360} defaultValue={link}
          placeholder="Paste a Jupiter Forecast or Polymarket link" required readOnly={pending} />
      </div>
      {/* With a comparison on screen the import is a secondary action: the result comes first. */}
      <button className={hasComparison ? "secondary" : "primary"} type="submit" aria-disabled={pending || undefined}>Find matching market</button>
    </form>
    <div role="status">{pending && <p className="notice subtle">
      Finding the matching market.{hasComparison &&
        ` The comparison ${comparisonAbove ? "above" : "below"} is from the previous lookup.`}
    </p>}</div>
    {!pending && children}
  </>;
}
