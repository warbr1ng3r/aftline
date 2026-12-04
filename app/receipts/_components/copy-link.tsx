"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type CopySubject = "receipt" | "proof" | "comparison" | "market" | "recheck";
type CopyState = { path?: string; subject: CopySubject; copied?: boolean; manualLink?: string };

export function CopyLink({ path, subject = "receipt", nativeFallback }: {
  path?: string;
  subject?: CopySubject;
  nativeFallback?: boolean;
} = {}) {
  const [feedback, setFeedback] = useState<CopyState>({ path, subject });
  const [copyReady, setCopyReady] = useState(false);
  const nativePath = nativeFallback ? path : undefined;
  const nativeLink = useRef<HTMLAnchorElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!nativePath) return;
    const link = nativeLink.current;
    if (link && link.ownerDocument.activeElement !== link) setCopyReady(true);
  }, [nativePath]);
  const fallback = useCallback((input: HTMLInputElement | null) => {
    if (!input) return;
    const { ownerDocument } = input;
    if (ownerDocument.activeElement === button.current) input.focus();
    return () => {
      if (ownerDocument.activeElement === input) button.current?.focus();
    };
  }, []);
  // Reset feedback without remounting the focused button.
  if (feedback.path !== path || feedback.subject !== subject) setFeedback({ path, subject });

  const labels = subject === "recheck"
    ? { open: "Open market and positions to recheck", copy: "Copy market and positions to recheck",
      manual: "Copy URL to recheck the market and positions" }
    : { open: `Open ${subject} link`, copy: `Copy ${subject} link`, manual: `Copy this ${subject} URL` };

  if (nativePath && !copyReady) return <a ref={nativeLink} className="secondary action-link" href={nativePath}
    onBlur={() => setCopyReady(true)}>{labels.open}</a>;

  return <>
    <button ref={button} className="secondary" type="button" onClick={async () => {
      const attempt = { path, subject };
      setFeedback(attempt);
      const link = path ? new URL(path, window.location.origin).href : window.location.href;
      try {
        await navigator.clipboard.writeText(link);
        setFeedback(current => current === attempt ? { ...attempt, copied: true } : current);
      } catch {
        setFeedback(current => current === attempt ? { ...attempt, manualLink: link } : current);
      }
    }}>{feedback.copied ? "Link copied" : labels.copy}</button>
    {feedback.manualLink && <label className="copy-fallback">
      <span>{labels.manual}</span>
      <input ref={fallback} value={feedback.manualLink} readOnly onFocus={event => event.currentTarget.select()} />
    </label>}
  </>;
}
