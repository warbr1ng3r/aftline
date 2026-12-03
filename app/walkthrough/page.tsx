import type { Metadata } from "next";
import Link from "next/link";

export const metadata: Metadata = {
  title: "Video walkthrough · Settlement Check",
  description: "See Settlement Check block an incorrect PREDICT outcome and inspect a finalized Solana receipt.",
};

export default function WalkthroughPage() {
  return (
    <main className="shell">
      <div className="intro">
        <h1>Settlement Check walkthrough</h1>
      </div>
      <video
        className="walkthrough-video"
        aria-label="Settlement Check product walkthrough"
        controls
        playsInline
        preload="metadata"
        poster="/walkthrough.jpg"
      >
        <source src="/walkthrough.mp4" type="video/mp4" />
        <track kind="captions" src="/walkthrough.en.vtt" srcLang="en" label="English" default />
        <a href="/walkthrough.mp4">Open the walkthrough video</a>
      </video>
      <div className="home-actions">
        <Link className="primary action-link" href="/try">Try a real market</Link>
        <Link className="secondary action-link" href="/">Open Settlement Check</Link>
      </div>
    </main>
  );
}
