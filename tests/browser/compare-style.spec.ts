import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test as browserTest, type Page } from "@playwright/test";
import capture from "../fixtures/forecast-receipt-concurrency.json" with { type: "json" };

// Legibility of the comparison: text sizes, tap targets, border contrast and overflow.
// Every page comes from the pinned catalog fixture, which answers each provider from its captured records, so no
// request leaves the machine. Sizes and positions are computed styles and bounding boxes; the panel behind a border
// and the list markers are read from rendered pixels.

const test = browserTest.extend<{ pinnedServer: { base: string; mode: string } }>({
  pinnedServer: async ({ request }, use) => {
    const listener = createServer().listen(0, "127.0.0.1");
    await once(listener, "listening");
    const address = listener.address();
    if (!address || typeof address === "string") throw new Error("No local port available");
    listener.close();
    await once(listener, "close");

    const directory = await mkdtemp(join(tmpdir(), "aftline-compare-style-"));
    const mode = join(directory, "catalog-mode");
    await writeFile(mode, "captured-proof-healthy");
    const base = `http://127.0.0.1:${address.port}`;
    // Keep an earlier successful Gamma lookup from hiding the outage.
    const build = join(directory, ".next");
    await mkdir(build);
    for (const entry of await readdir(".next")) {
      if (entry !== "cache") await symlink(resolve(".next", entry), join(build, entry));
    }
    await symlink(resolve("node_modules"), join(directory, "node_modules"));
    await symlink(resolve("package.json"), join(directory, "package.json"));
    const server = spawn(process.execPath, [
      "--require", "./tests/browser/fixtures/pinned-catalog.cjs",
      "node_modules/next/dist/bin/next", "start", directory, "-H", "127.0.0.1", "-p", String(address.port),
    ], { env: { ...process.env, AFTLINE_TEST_PINNED_CATALOG_MODE_FILE: mode }, stdio: "inherit" });
    const closed = once(server, "close");
    try {
      await expect.poll(async () => (await request.get(`${base}/compare?live=1`, { maxRedirects: 0 })
        .catch(() => undefined))?.status()).toBe(307);
      await use({ base, mode });
    } finally {
      server.kill();
      await closed;
      await rm(directory, { recursive: true, force: true });
    }
  },
});

test.skip(Boolean(process.env.SETTLEMENT_E2E_URL), "Requires an isolated server for the captured proof fixture");

const viewports = [{ width: 1280, height: 900 }, { width: 320, height: 568 }] as const;
const market = `https://jup.ag/prediction/BISON-${capture.receipt.jupiter.market}`;
const receipt = [...capture.receipt.jupiter.proofs, ...capture.receipt.polymarket.proofs]
  .map(({ url }) => new URL(url).pathname.split("/").at(-1)).join(",");
// The link a judge receives: a closed window with both payouts verified and a chosen side.
const proofLink = `/compare?${new URLSearchParams({ market, receipt, side: "UP" })}`;

// The only text allowed under 14 px: the uppercase chain tags and the table column headers, never under 12 px.
const smallCaps = new Map([
  ["SOLANA MAINNET", 12], ["POLYGON MAINNET", 12], ["Market", 12], ["Price input", 12], ["At each boundary", 12],
]);

// With JavaScript the share control is a button; without it the same link is a plain anchor.
const shareButtons = [".strip-tools button.secondary", ".position-check .receipt-share button.secondary"];
const shareLinks = [".strip-tools a.secondary", ".position-check a.secondary"];
const positionTargets = ["details.position-check > summary", ".position-check .choice"];
const controlSelectors = [
  ".forecast-records a", ...shareButtons, ...shareLinks, ...positionTargets, ".forecast-venue .venue-link", ".strip-tools .text-button",
  "#forecast-link", ".position-check .choice:not(.selected)", ".terminal-intro a.secondary",
  ".home-terminal .home-proof-actions a.secondary", ".workspace-heading a.secondary",
];

type Box = { left: number; top: number; right: number; bottom: number };
type Collected = {
  viewportWidth: number;
  texts: { text: string; selector: string; size: number; lines: Box[]; control: number }[];
  // One entry per rendered element that matches an asked-for selector. x and y are document coordinates.
  controls: { selectors: string[]; name: string; color: string; borderWidth: number; opacity: number; x: number; y: number; box: Box }[];
  clipped: string[];
  offscreen: string[];
};

// Runs in the page and must not refer to anything outside it. It reads the layout once: every painted text node of
// the page, the site header included, the controls that match the given selectors, and every box that is clipped or
// outside the viewport.
function collect(selectors: string[]): Collected {
  const main = document.body;
  const describe = (element: Element) => element.tagName.toLowerCase() + (element.id ? `#${element.id}` : "") +
    [...element.classList].map((name) => `.${name}`).join("");
  const toBox = ({ left, top, right, bottom }: DOMRect): Box => ({ left, top, right, bottom });
  const text = (element: Element) => (element.textContent ?? element.getAttribute("aria-label") ?? "").replace(/\s+/g, " ").trim();
  // Painted: not hidden, not a visually hidden label, and not inside a closed disclosure, whose content keeps
  // layout boxes without being painted.
  const painted = (element: Element) => {
    const closed = element.closest("details:not([open])");
    if (closed && !element.closest("summary")) return false;
    for (let current: Element | null = element; current; current = current.parentElement) {
      const style = getComputedStyle(current);
      if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") return false;
      const box = current.getBoundingClientRect();
      if (box.width <= 1 && box.height <= 1 && /hidden|clip/.test(style.overflow)) return false;
    }
    return true;
  };

  const elements = [...main.querySelectorAll(selectors.join(", "))].filter(painted);
  const controls = elements.map((element) => {
    const style = getComputedStyle(element);
    const box = element.getBoundingClientRect();
    let opacity = 1;
    for (let current: Element | null = element; current; current = current.parentElement) opacity *= Number(getComputedStyle(current).opacity);
    return { selectors: selectors.filter((selector) => element.matches(selector)), name: text(element).slice(0, 60),
      color: style.borderTopColor, borderWidth: parseFloat(style.borderTopWidth), opacity,
      x: box.left + scrollX, y: box.top + scrollY, box: toBox(box) };
  });

  const texts: Collected["texts"] = [];
  const clipped: string[] = [];
  const offscreen: string[] = [];
  const walker = document.createTreeWalker(main, NodeFilter.SHOW_TEXT);
  const range = document.createRange();
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const value = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
    const element = node.parentElement;
    if (!value || !element || element.closest("script, style") || !painted(element)) continue;
    range.selectNodeContents(node);
    const lines = [...range.getClientRects()].filter((rect) => rect.width > 0 && rect.height > 0).map(toBox);
    if (!lines.length) continue;
    texts.push({ text: value, selector: describe(element), size: parseFloat(getComputedStyle(element).fontSize), lines,
      control: elements.findIndex((control) => control.contains(element)) });
    if (lines.some((line) => line.left < -0.5 || line.right > innerWidth + 0.5)) offscreen.push(`text outside the viewport: "${value}"`);
  }
  for (const element of document.querySelectorAll("body *")) {
    if (/^(SCRIPT|STYLE|LINK|META|NOSCRIPT|INPUT|TEXTAREA)$/.test(element.tagName) || !painted(element)) continue;
    const box = element.getBoundingClientRect();
    const cut = (owner: Element) => /hidden|clip|auto|scroll/.test(getComputedStyle(owner).overflowX);
    if ((box.right > innerWidth + 0.5 || box.left < -0.5) && !cut(element.parentElement ?? element)) offscreen.push(`box outside the viewport: ${describe(element)}`);
    // A field clips its own value by design; anything else that cuts its content hides it.
    if (cut(element) && element.scrollWidth - element.clientWidth > 1) clipped.push(describe(element));
  }
  return { viewportWidth: innerWidth, texts, controls, clipped, offscreen };
}

async function collectLayout(page: Page) {
  return page.evaluate(collect, controlSelectors);
}

function expectTextSizes(layout: Collected, viewport: (typeof viewports)[number]) {
  expect(layout.texts.length).toBeGreaterThan(40);
  const tooSmall = layout.texts.filter((node) => node.size < (smallCaps.get(node.text) ?? 14))
    .map((node) => `"${node.text}" at ${node.size}px in ${node.selector}`);
  expect(tooSmall, "text under 14 px outside the named exceptions").toEqual([]);
  // Each exception is still in use and still at least 12 px. The rule table's header row is hidden on narrow screens.
  for (const name of viewport.width === 320 ? ["SOLANA MAINNET", "POLYGON MAINNET"] : [...smallCaps.keys()]) {
    const sizes = layout.texts.filter((node) => node.text === name).map((node) => node.size);
    expect(sizes.length, `"${name}" is on the page`).toBeGreaterThan(0);
    expect(Math.min(...sizes), `"${name}" stays at 12 px or more`).toBeGreaterThanOrEqual(smallCaps.get(name)!);
  }
}

function expectTargets(layout: Collected, selectors: string[]) {
  for (const selector of selectors) {
    const targets = layout.controls.filter((control) => control.selectors.includes(selector));
    expect(targets.length, `${selector} is on the page`).toBeGreaterThan(0);
    for (const target of targets) expect(target.box.bottom - target.box.top, `${selector} "${target.name}"`).toBeGreaterThanOrEqual(40);
  }
}

// Nothing is drawn over anything else: two text lines never cross, and a control only covers the text inside it.
function expectNoOverlap(layout: Collected) {
  const crosses = (a: Box, b: Box) => Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
  const problems = [...layout.clipped, ...layout.offscreen];
  const { texts, controls } = layout;
  for (let i = 0; i < texts.length; i += 1) for (let j = i + 1; j < texts.length; j += 1) {
    if (texts[i].lines.some((a) => texts[j].lines.some((b) => crosses(a, b)))) problems.push(`"${texts[i].text}" overlaps "${texts[j].text}"`);
  }
  for (const [index, control] of controls.entries()) {
    for (const node of texts) {
      if (node.control === index) continue;
      if (node.lines.some((line) => crosses(control.box, line))) problems.push(`control "${control.name}" covers "${node.text}"`);
    }
    for (const other of controls.slice(index + 1)) {
      if (crosses(control.box, other.box)) problems.push(`control "${control.name}" overlaps control "${other.name}"`);
    }
  }
  expect(problems).toEqual([]);
}

async function expectNoSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), "the page does not scroll sideways").toBe(true);
}

// ---------- rendered pixels ----------
type Rgb = [number, number, number];

function rgb(color: string): Rgb {
  const match = /^rgba?\((\d+), (\d+), (\d+)(?:, [\d.]+)?\)$/.exec(color);
  if (!match) throw new Error(`Not a resolved colour: ${color}`);
  return [+match[1], +match[2], +match[3]];
}

function contrast(first: Rgb, second: Rgb) {
  const luminance = ([red, green, blue]: Rgb) => [red, green, blue]
    .map((value) => { const channel = value / 255; return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4; })
    .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
  const [high, low] = [luminance(first), luminance(second)].sort((a, b) => b - a);
  return (high + 0.05) / (low + 0.05);
}

// The RGB values of a region of the page in document coordinates, one pixel per CSS pixel.
async function pixels(page: Page, clip: { x: number; y: number; width: number; height: number }) {
  const image = await page.screenshot({ fullPage: true, clip });
  return page.evaluate(async (source) => {
    const image = new Image();
    image.src = source;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = image.width;
    canvas.height = image.height;
    const context = canvas.getContext("2d")!;
    context.drawImage(image, 0, 0);
    return [...context.getImageData(0, 0, canvas.width, canvas.height).data];
  }, `data:image/png;base64,${Buffer.from(image).toString("base64")}`);
}

// The ratio of each control's border to the panel painted behind it. The border is the colour the browser resolved;
// the panel is sampled 3 px outside the top and the left edge, with the text hidden so no glyph is hit, and the lower
// ratio of the two counts.
async function expectBorderContrast(page: Page, layout: Collected, selectors: string[]) {
  const style = await page.addStyleTag({ content: "*, *::before, *::after { color: transparent !important; }" });
  try {
    for (const selector of selectors) {
      const controls = layout.controls.filter((control) => control.selectors.includes(selector));
      expect(controls.length, `${selector} is on the page`).toBeGreaterThan(0);
      for (const control of controls) {
        expect(control.opacity, `"${control.name}" is not faded`).toBe(1);
        expect(control.borderWidth, `"${control.name}" has a border`).toBeGreaterThanOrEqual(1);
        const { x, y, box } = control;
        const samples: Rgb[] = [];
        for (const [sampleX, sampleY] of [[x + (box.right - box.left) / 2, y - 3], [x - 3, y + (box.bottom - box.top) / 2]]) {
          const [red, green, blue] = await pixels(page, { x: sampleX, y: sampleY, width: 1, height: 1 });
          samples.push([red, green, blue]);
        }
        const ratio = Math.min(...samples.map((panel) => contrast(rgb(control.color), panel)));
        expect(ratio, `${selector} "${control.name}": border ${control.color} against ${JSON.stringify(samples)}`).toBeGreaterThanOrEqual(3);
      }
    }
  } finally {
    await style.evaluate((element: HTMLStyleElement) => element.remove());
  }
}

// ---------- pages ----------
async function openProofLink(page: Page, base: string) {
  await page.goto(base + proofLink);
  await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
  await expect(page.getByRole("button", { name: "Jupiter DOWN", exact: true })).toBeEnabled();
}

// An import on this fixture ends at "Awaiting proof": its captured records answer only the reads that a shared
// receipt pins, so the result shows the comparison with both payouts still unverified.
async function importMarket(page: Page, base: string) {
  await page.goto(`${base}/compare`);
  await page.getByRole("textbox", { name: "Market link" }).fill(market);
  await page.getByRole("button", { name: "Find matching market" }).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("market") === market);
  await expect(page.getByRole("region", { name: "Matched UTC window" })).toContainText("Awaiting proof");
  await expect(page.getByRole("button", { name: "Jupiter DOWN", exact: true })).toBeEnabled();
}

for (const viewport of viewports) {
  const at = `${viewport.width}x${viewport.height}`;

  test(`keeps every text of the comparison at 14 px or more at ${at}`, async ({ page, pinnedServer }) => {
    await page.setViewportSize(viewport);
    await openProofLink(page, pinnedServer.base);
    expectTextSizes(await collectLayout(page), viewport);
    await importMarket(page, pinnedServer.base);
    expectTextSizes(await collectLayout(page), viewport);
  });

  test(`gives proof links, share buttons, the disclosure and position buttons a 40 px target at ${at}`, async ({ page, pinnedServer }) => {
    await page.setViewportSize(viewport);
    await openProofLink(page, pinnedServer.base);
    const proof = await collectLayout(page);
    expect(proof.controls.filter((control) => control.selectors.includes(".forecast-records a")).map((control) => control.name)).toHaveLength(5);
    expectTargets(proof, [".forecast-records a", ...shareButtons, ...positionTargets, ".forecast-venue .venue-link", ".strip-tools .text-button"]);
    await importMarket(page, pinnedServer.base);
    const imported = await collectLayout(page);
    expect(imported.controls.filter((control) => control.selectors.includes(".forecast-records a"))).toHaveLength(0);
    expectTargets(imported, [...shareButtons, ...positionTargets, ".forecast-venue .venue-link", ".strip-tools .text-button"]);
  });

  test(`draws input and secondary-button borders at 3:1 or more against their panel at ${at}`, async ({ page, pinnedServer }) => {
    await page.setViewportSize(viewport);
    for (const open of [openProofLink, importMarket]) {
      await open(page, pinnedServer.base);
      await expectBorderContrast(page, await collectLayout(page),
        ["#forecast-link", ...shareButtons, ".position-check .choice:not(.selected)", ".terminal-intro a.secondary"]);
    }
    await page.goto(`${pinnedServer.base}/`);
    await expectBorderContrast(page, await collectLayout(page),
      [".home-terminal .home-proof-actions a.secondary", ".workspace-heading a.secondary"]);
  });

  test(`fits the comparison, the landing and the journal at ${at} without sideways scrolling or overlap`, async ({ page, pinnedServer }) => {
    await page.setViewportSize(viewport);
    await openProofLink(page, pinnedServer.base);
    expectNoOverlap(await collectLayout(page));
    await expectNoSidewaysScroll(page);
    await importMarket(page, pinnedServer.base);
    expectNoOverlap(await collectLayout(page));
    await expectNoSidewaysScroll(page);
    for (const path of ["/", "/evidence", "/walkthrough"]) {
      await page.goto(pinnedServer.base + path);
      expectNoOverlap(await collectLayout(page));
      await expectNoSidewaysScroll(page);
    }
  });
}

test.describe("without JavaScript", () => {
  test.use({ javaScriptEnabled: false });

  for (const viewport of viewports) {
    test(`keeps the native share links a 40 px target at ${viewport.width}x${viewport.height}`, async ({ page, pinnedServer }) => {
      await page.setViewportSize(viewport);
      await page.goto(`${pinnedServer.base}${proofLink}`);
      await expect(page.getByText("Matches the payout recorded on-chain", { exact: true })).toHaveCount(2);
      const layout = await collectLayout(page);
      expectTextSizes(layout, viewport);
      expectTargets(layout, [".forecast-records a", ...shareLinks, "details.position-check > summary"]);
    });
  }
});

test("numbers the verification steps of the walkthrough", async ({ page, pinnedServer }) => {
  for (const viewport of viewports) {
    await page.setViewportSize(viewport);
    await page.goto(`${pinnedServer.base}/walkthrough`);
    const steps = page.locator("#solana-proof ol");
    await expect(steps.locator("li")).toHaveCount(3);
    const list = await steps.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return {
        type: getComputedStyle(element).listStyleType, overflow: getComputedStyle(element).overflowX, left: box.left + scrollX,
        items: [...element.children].map((item) => {
          const style = getComputedStyle(item);
          const itemBox = item.getBoundingClientRect();
          return { type: style.listStyleType, display: style.display, lineHeight: parseFloat(style.lineHeight),
            x: itemBox.left + scrollX, y: itemBox.top + scrollY, height: itemBox.height };
        }),
      };
    });
    expect(list.overflow).toBe("visible");
    expect(list.type).toBe("decimal");
    for (const [index, item] of list.items.entries()) {
      expect([item.display, item.type], `step ${index + 1} is a decimal list item`).toEqual(["list-item", "decimal"]);
      // A number is drawn in the gutter left of the step: ink that is not the panel's colour.
      const data = await pixels(page, { x: list.left, y: item.y, width: item.x - list.left, height: Math.ceil(Math.min(item.height, item.lineHeight)) });
      const background = [data[0], data[1], data[2]];
      let ink = 0;
      for (let position = 0; position < data.length; position += 4) {
        if (Math.abs(data[position] - background[0]) + Math.abs(data[position + 1] - background[1]) + Math.abs(data[position + 2] - background[2]) > 40) ink += 1;
      }
      expect(ink, `step ${index + 1} shows its number`).toBeGreaterThan(0);
    }
  }
});

test("stacks the evidence journal on a narrow screen and keeps one row per window on a wide one", async ({ page, pinnedServer }) => {
  const geometry = () => page.evaluate(() => {
    const table = document.querySelector<HTMLTableElement>(".evidence-journal table")!;
    const box = (element: Element) => { const rect = element.getBoundingClientRect(); return { x: Math.round(rect.left), y: Math.round(rect.top), width: rect.width }; };
    const rows = [...table.tBodies[0].rows];
    return {
      thead: table.tHead?.getBoundingClientRect().width,
      venueLabel: getComputedStyle(table.querySelector(".evidence-venue")!).display,
      rows: [rows[0], rows[rows.length - 1]].map((row) => ({ display: getComputedStyle(row).display, cells: [...row.cells].map(box) })),
    };
  });

  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto(`${pinnedServer.base}/evidence`);
  await expect(page.locator(".evidence-journal tbody tr")).toHaveCount(48);
  const narrow = await geometry();
  expect(narrow.thead, "the header row is hidden").toBeLessThanOrEqual(1);
  expect(narrow.venueLabel, "each cell names its venue").toBe("block");
  for (const row of narrow.rows) {
    expect(row.display).toBe("grid");
    expect(row.cells.map((cell) => cell.x), "the three cells share one left edge").toEqual(Array(3).fill(row.cells[0].x));
    expect(row.cells[0].y).toBeLessThan(row.cells[1].y);
    expect(row.cells[1].y).toBeLessThan(row.cells[2].y);
    for (const cell of row.cells) expect(cell.width).toBeGreaterThan(280);
  }

  await page.setViewportSize({ width: 1280, height: 900 });
  const wide = await geometry();
  for (const row of wide.rows) {
    expect(row.display).toBe("table-row");
    expect(new Set(row.cells.map((cell) => cell.y)).size, "the three cells share one top edge").toBe(1);
    expect(row.cells[0].x).toBeLessThan(row.cells[1].x);
    expect(row.cells[1].x).toBeLessThan(row.cells[2].x);
  }
});
