import { expect, test } from "@playwright/test";
import windows from "../../app/evidence/btc-windows.json" with { type: "json" };

test("publishes the known UTC window in browser and social previews", async ({ page, request }) => {
  const reverseTitle = "BTC settlements · 2026-12-03 11:30–11:45 UTC · Aftline";
  await page.goto("/compare?example=reverse&side=DOWN");
  await expect(page).toHaveTitle(reverseTitle);

  const entry = windows.find(window => window.opensAt === 1796285700)!;
  const market = `https://jup.ag/prediction/BISON-${entry.jupiter.market}`;
  const receipt = [entry.jupiter.openingTransaction, entry.jupiter.settlementTransaction,
    entry.polymarket.reportTransaction, entry.polymarket.settlementTransaction].join(",");
  const journal = `/compare?${new URLSearchParams({ market, receipt, recheck: "1", side: "UP" })}`;
  const unknown = `/compare?${new URLSearchParams({ market: "<b>Untrusted market name</b>" })}`;
  const malformed = `/compare?${new URLSearchParams({ market, receipt: "invalid" })}`;
  const generic = "Compare BTC settlements · Aftline";
  for (const [path, title] of [
    ["/compare", "BTC settlements · 2026-12-03 16:15–16:30 UTC · Aftline"],
    ["/compare?example=reverse", reverseTitle],
    [journal, "BTC settlements · 2026-12-03 08:15–08:30 UTC · Aftline"],
    [unknown, generic],
    [malformed, generic],
  ]) {
    const response = await request.get(path, { headers: { "User-Agent": "facebookexternalhit/1.1" } });
    expect(response.ok()).toBe(true);
    const [head] = (await response.text()).split("</head>", 1);
    expect(head).toContain(`<title>${title}</title>`);
    expect(head).toContain(`<meta property="og:title" content="${title}"`);
  }
});
