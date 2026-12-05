// The one read of the Jupiter Forecast issuer's open accounts behind the sentence of the pause on /evidence, and the
// research note that records it: research/jupiter-series-pause-2026-12-05.md. The sentence names this UTC minute.
export const accountsReadAt = "2026-12-05T12:05:46Z";

// The run before the pause: two listings of the issuer's accounts at finalized commitment, the open ones first and the
// compacted ones after them, hold a BTC 15-minute market for every window from the first opening time to the last window of
// the December 5 journal. The sentence on /evidence names the later read's UTC minute and the count of windows.
export const seriesReadAt = "2026-12-05T13:50:55Z";
export const seriesFirstOpensAt = 1_784_709_000;
export const seriesWindows = 13_049;
// The window where the run stopped: the last window of the December 5 journal. While it is still the latest market the issuer
// has published, a window without a market belongs to this pause, and the comparison page says so under its alert.
export const seriesLastOpensAt = 1_796_452_200;
