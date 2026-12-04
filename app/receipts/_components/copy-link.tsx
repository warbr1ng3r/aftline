"use client";

import { useCallback, useRef, useState } from "react";

type CopySubject = "receipt" | "proof" | "comparison" | "market";
type CopyState = { path?: string; subject: CopySubject; copied?: boolean; manualLink?: string };

export function CopyLink({ path, subject = "receipt" }: { path?: string; subject?: CopySubject } = {}) {
  const [feedback, setFeedback] = useState<CopyState>({ path, subject });
  const button = useRef<HTMLButtonElement>(null);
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
    }}>{feedback.copied ? "Link copied" : `Copy ${subject} link`}</button>
    {feedback.manualLink && <label className="copy-fallback">
      <span>Copy this {subject} URL</span>
      <input ref={fallback} value={feedback.manualLink} readOnly onFocus={event => event.currentTarget.select()} />
    </label>}
  </>;
}
