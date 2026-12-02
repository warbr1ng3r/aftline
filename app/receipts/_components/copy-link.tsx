"use client";

import { useState } from "react";

export function CopyLink() {
  const [copied, setCopied] = useState(false);
  const [manualLink, setManualLink] = useState("");
  return <>
    <button className="secondary" type="button" onClick={async () => {
      const link = window.location.href;
      try {
        await navigator.clipboard.writeText(link);
        setCopied(true);
        setManualLink("");
      } catch {
        setCopied(false);
        setManualLink(link);
      }
    }}>{copied ? "Link copied" : "Copy receipt link"}</button>
    {manualLink && <label className="copy-fallback">
      <span>Copy this receipt URL</span>
      <input value={manualLink} readOnly onFocus={event => event.currentTarget.select()} />
    </label>}
  </>;
}
