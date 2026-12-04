"use client";

import { useState } from "react";

type CopySubject = "receipt" | "comparison" | "market";
type CopyState = { path?: string; subject: CopySubject; copied?: boolean; manualLink?: string };

export function CopyLink({ path, subject = "receipt" }: { path?: string; subject?: CopySubject } = {}) {
  const [feedback, setFeedback] = useState<CopyState>({ path, subject });
  // Reset feedback without remounting the focused button.
  if (feedback.path !== path || feedback.subject !== subject) setFeedback({ path, subject });

  return <>
    <button className="secondary" type="button" onClick={async () => {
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
      <input value={feedback.manualLink} readOnly onFocus={event => event.currentTarget.select()} />
    </label>}
  </>;
}
