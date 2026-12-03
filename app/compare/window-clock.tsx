"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

export function WindowClock({ opensAt, closesAt, serverTime, waiting }: {
  opensAt: number;
  closesAt: number;
  serverTime: number;
  waiting: boolean;
}) {
  const router = useRouter();
  const [now, setNow] = useState(serverTime);
  useEffect(() => {
    const clock = setInterval(() => setNow(Math.floor(Date.now() / 1_000)), 1_000);
    return () => clearInterval(clock);
  }, []);

  useEffect(() => {
    if (!waiting || serverTime >= closesAt + 300) return;
    const transition = serverTime < opensAt ? opensAt : closesAt;
    if (serverTime < transition) {
      const timer = setTimeout(() => router.refresh(), Math.max(100, transition * 1_000 - Date.now() + 1_000));
      return () => clearTimeout(timer);
    }
    const timer = setInterval(() => {
      if (Date.now() < (closesAt + 300) * 1_000 && document.visibilityState === "visible") router.refresh();
    }, 12_000);
    return () => clearInterval(timer);
  }, [router, opensAt, closesAt, serverTime, waiting]);

  const seconds = Math.max(0, (now < opensAt ? opensAt : closesAt) - now);
  const countdown = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  if (now >= closesAt) return <span className="window-clock">Window closed</span>;
  return <span className="window-clock">{now < opensAt ? "Opens in" : "Closes in"} <strong>{countdown}</strong></span>;
}
