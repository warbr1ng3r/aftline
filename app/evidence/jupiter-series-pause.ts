// The read behind both sentences of the pause on /evidence, and the research note that records it:
// research/jupiter-series-pause-2026-12-05.md, section "The run before the pause". One run of the cross-check script
// (scripts/evidence/cross-check-series-history.mjs) took two listings of the issuer's accounts at finalized commitment,
// the open ones first and the compacted ones after them, a second apart in the same minute. The block names that minute
// once: no market of the series has opened since the last window of the December 5 journal, and the same read holds every
// window of the run before it. The instant is the chain's own time of the open listing's slot (477849212).
export const accountsReadAt = "2026-12-05T16:45:26Z";
export const seriesFirstOpensAt = 1_784_709_000;
export const seriesWindows = 13_049;
// The window where the run stopped: the last window of the December 5 journal. While it is still the latest market the issuer
// has published, a window without a market belongs to this pause, and the comparison page says so under its alert.
export const seriesLastOpensAt = 1_796_452_200;
