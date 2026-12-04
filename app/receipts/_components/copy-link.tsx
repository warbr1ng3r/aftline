"use client";

import { useState } from "react";

export function CopyLink({ path, subject = "receipt" }: { path?: string; subject?: "receipt" | "comparison" | "market" } = {}) {
  const [copied, setCopied] = useState(false);
  const [manualLink, setManualLink] = useState("");
  return <>
    <button className="secondary" type="button" onClick={async () => {
      const link = path ? new URL(path, window.location.origin).href : window.location.href;
      try {
        await navigator.clipboard.writeText(link);
        setCopied(true);
        setManualLink("");
      } catch {
        setCopied(false);
        setManualLink(link);
      }
    }}>{copied ? "Link copied" : `Copy ${subject} link`}</button>
    {manualLink && <label className="copy-fallback">
      <span>Copy this {subject} URL</span>
      <input value={manualLink} readOnly onFocus={event => event.currentTarget.select()} />
    </label>}
  </>;
}
