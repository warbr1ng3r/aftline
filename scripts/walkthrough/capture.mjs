// capture.mjs — records the scenes of a storyboard from the served build as lossless video segments of exactly 30 fps.
//
//   fnm exec --using 26.14.0 -- node scripts/walkthrough/capture.mjs <storyboard.json> <outDir>
//        [--base http://127.0.0.1:3185] [--mode-file <file>] [--port 3186] [--scene <id>]... [--route <glob>=<file>]...
//        [--keep-frames] [--no-clock]
//
// <storyboard.json> names the checkout (for Playwright and, when no --base is given, for a server that capture.mjs starts
// itself with the repository's e2e fixture tests/browser/fixtures/pinned-catalog.cjs and stops at the end), the scenes,
// and optionally the narration timeline whose scene lengths it must match. Schema, with the defaults:
//   { "checkout": "<dir with .next and node_modules>", "mode": "captured-proof-healthy", "timeline": "<timeline.json>",
//     "fps": 30, "width": 1440, "height": 900, "overlays": "<dir with overlay.css and slide.html>", "clock": true,
//     "chromiumArgs": ["--disable-partial-raster"], "scale": 1,
//     "preloads": [ "preloads/live-lead.cjs" ],  // further preloads of that server after the fixture (paths relative
//     "env": { "AFTLINE_LIVE_LEAD_SECONDS": "6" }, // to the storyboard); "env" adds variables of that server
//     "routes": [ { "url": "**/walkthrough.jpg", "file": "public/walkthrough.jpg" } ],  // files relative to the checkout
//     "stills": [ { "scene": "<id>", "at": 1.5, "name": "poster" } ],
//     "scenes": [ {
//       "id": "verified", "frames": 240,            // frames: required unless the timeline gives this scene its length
//       "mode": "captured-proof-healthy",           // fixture mode for this scene (needs the mode file)
//       "navigate": "/compare?...", "badge": "TEXT", // shortcuts for setup steps
//       "setup": [ <step without duration>, ... ],   // done before the first frame
//       "steps": [ <step>, ... ] } ] }
// "checkout" defaults to the repository this script lies in (scripts/walkthrough/../..); a relative path is taken from
// there. Paths in the storyboard other than "routes" are relative to the storyboard's directory. --route adds a route or
// replaces one of the storyboard with the same url: it serves <file> (relative to the current directory) for every
// request that matches <glob>, which is how the second capture pass shows the new poster on /walkthrough.
// --timeline names the timeline.json of narrate.mjs for a storyboard without "timeline": it gives every scene its
// length. --scale is the device scale factor in place of the storyboard's "scale".
// A step is one object with one action and a "duration" in seconds (default 0). The action happens at the first frame
// of the step; the step then lasts its duration. Steps whose durations add up must fill the scene's frames exactly.
//   { "hold": true, "duration": 1.0 }                 nothing changes
//   { "scroll": { "to": 300 }, "duration": 2.0 }      smooth scroll of window.scrollTo to a y in px, "bottom", or
//                                                     { "selector": "#jupiter-proof", "offset": -120 }; "easing":
//                                                     "easeInOutCubic" (default), "easeOutCubic", "easeInOutSine", "linear"
//   { "click": { "role": "button", "name": "Jupiter UP", "exact": true } }   or { "selector": "#id" }
//   { "type": { "selector": "#forecast-jupiter", "text": "..." }, "duration": 1.5 }   typed character by character
//   { "press": "Enter", "navigates": true }             a key press; "navigates" waits for the page it loads
//   { "badge": "REPLAY · {{date}} · {{time}} UTC" }  the overlay badge; null hides it. {{date}} ("DEC 4"), {{time}}
//                                                     ("06:30–06:45") and {{status}} ("Payouts verified") are read from
//                                                     the matched window on the page; {{count}} ("48") from the evidence
//                                                     journal's "N consecutive windows". The badge sits in the header's
//                                                     indicator slot and is shown only while the page is at its top: for
//                                                     every frame whose scroll position is not 0 it is hidden (class
//                                                     aft-rec-scrolled on <html>, set from the scroll position of the
//                                                     frame), so it never covers content. A badge whose left edge comes
//                                                     closer than 12 px to the navigation links fails the capture.
//   { "slide": { "receipt": "page" }, "fade": 0.4, "duration": 6 }   the overlay slide on; { "slide": null } off.
//                                                     "fade" in seconds, default 0 (a cut). Values: see overlays/slide.html
//   { "navigate": "/compare" }                        a page load; { "reload": true };
//                                                     { "navigate": { "capturedWindow": { "side": "DOWN" } } } is the
//                                                     comparison of the window whose records the fixture holds, and
//                                                     { "type": { "text": { "fixture": "foreignClose" }, ... } } types a
//                                                     value of that fixture
//   { "mode": "captured-proof-partial" }              switch the fixture's catalog mode (before a reload or refresh)
//   { "expect": { "text": "Payouts verified" } }      wait until the page shows it; also { "selector": "#id" },
//                                                     { "value": "typed text" } (of the type target) or { "url": "…" }
//   { "move": [720, 450] }                            move the pointer; { "evaluate": "<function body>" } run in the page
//
// "scale" is the device scale factor the page is rendered at. 1 (the default, as the old video) captures 1440x900 pixels
// directly. 2 renders 2880x1800 and reduces every frame to 1440x900 with Lanczos before the colour conversion: the glyphs
// then match a 4x render more closely (SSIM 0.997-0.999 against it where 1x gives 0.987-0.993 on the five smallest
// texts of the comparison page) at about twice the capture time. Stills are always reduced to 1440x900.
// Technique: virtual time. Every scene gets a fresh browser context (1440x900 css px), Playwright's fake
// clock is paused and advanced by one frame before each capture, and the page state of each frame is set from the frame
// index (scroll positions rounded to whole pixels, the number of typed characters, the opacity of a fading slide).
// The frame is then one PNG screenshot (lossless) fed to ffmpeg, which writes <outDir>/segments/<id>.mkv with libx264
// at qp 0 (lossless) in yuv420p: the single RGB -> YUV conversion of the pipeline happens here. Time that the page needs
// to react (a navigation, the requests that a click or a key press starts, a copy of its data) is wall-clock time
// outside the video, so the segments cannot stall: after a click or a key press the page's requests are waited for,
// the clock moves one frame, and the pixels are compared until two captures in a row are equal.
// --no-clock leaves the real clock running. --keep-frames also writes every PNG to <outDir>/frames/<id>/.
// The recording hides the page's scrollbar (class aft-recording on <html>, from overlays/overlay.css), as the old
// video and the poster do. capture.json also holds, per scene, the time stamps and the place of every badge shown.
// Requests to any other host than the page's are aborted and reported; an uncaught page error fails the scene.
// Retired wording: after every setup step and every step of a scene the visible text of the page is compared with
// RETIRED below, phrases of earlier builds that must not be in the video. A hit fails the capture and names the phrase,
// the scene and the step.
//
// Writes <outDir>/segments/<id>.mkv, <outDir>/stills/<name>.png for every entry of "stills", and <outDir>/capture.json
// with per scene the frame count, the time stamps, the wall-clock cost, the SHA-256 of all its frames (equal in two
// runs that recorded the same pixels) and of the segment, external requests, page errors and the badges with their
// measured place.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { many, one, parseArgs } from "./lib/args.mjs";
import { PORTS, freePort, startPinnedServer } from "./lib/server.mjs";

const FFMPEG = process.env.FFMPEG ?? "/opt/homebrew/bin/ffmpeg";
const CONTENT_TYPES = { ".mp4": "video/mp4", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png",
  ".vtt": "text/vtt; charset=utf-8", ".json": "application/json", ".html": "text/html; charset=utf-8" };
const here = dirname(fileURLToPath(import.meta.url));
const { positional, flags, values } = parseArgs(process.argv.slice(2), {
  value: ["--base", "--mode-file", "--port", "--scene", "--route", "--timeline", "--scale"], number: ["--port", "--scale"], many: ["--scene", "--route"] });
const [storyboardFile, outDirArg] = positional;
if (!storyboardFile || !outDirArg) {
  console.error("Usage: node scripts/walkthrough/capture.mjs <storyboard.json> <outDir> [--base <url>] [--mode-file <file>] [--port <n>] [--scene <id>]... [--route <glob>=<file>]... [--timeline <timeline.json>] [--scale <n>] [--keep-frames] [--no-clock]");
  process.exit(2);
}
const storyboard = JSON.parse(readFileSync(resolve(storyboardFile), "utf8"));
const root = dirname(resolve(storyboardFile));
const outDir = resolve(outDirArg);
// The build to record: the storyboard's "checkout", by default the repository this script lies in.
const repository = join(here, "..", "..");
const checkout = resolve(repository, storyboard.checkout ?? ".");
const fps = storyboard.fps ?? 30;
const width = storyboard.width ?? 1440;
const height = storyboard.height ?? 900;
const scale = one(values, "--scale", storyboard.scale ?? 1);
if (![1, 2, 3, 4].includes(scale)) throw new Error(`"scale" must be 1, 2, 3 or 4: ${scale}`);
const useClock = storyboard.clock === false ? false : !flags.includes("--no-clock");
const keepFrames = flags.includes("--keep-frames");
const only = many(values, "--scene");
const ACTIONS = ["hold", "scroll", "click", "type", "press", "badge", "slide", "navigate", "reload", "mode", "expect", "move", "evaluate"];
// Phrases of earlier builds that must not be on screen; the storyboard may add more under "retired". They are looked
// for in the page's visible text with runs of whitespace folded. The one regular expression lets "60-second average"
// stand when it follows "Trailing".
const RETIRED = [
  "Your other position is",
  { pattern: /(?<!Trailing )60-second average/ },
  "Positions on this page are hypothetical",
  "Saved result of the same check",
  "Contract payouts",
  "Matches finalized payout",
  "of 2 positions pay out",
  ...(storyboard.retired ?? []),
];
// Throws when a retired phrase is on screen.
async function assertNoRetiredText(page, where) {
  const text = await page.evaluate(() => document.body.innerText.replace(/\s+/g, " "));
  for (const retired of RETIRED) {
    const hit = typeof retired === "string" ? (text.includes(retired) ? retired : null) : retired.pattern.exec(text)?.[0];
    if (hit) throw new Error(`Retired wording on screen (${where}): "${hit}"`);
  }
}
const EASING = {
  linear: progress => progress,
  easeInOutCubic: progress => progress < 0.5 ? 4 * progress ** 3 : 1 - (-2 * progress + 2) ** 3 / 2,
  easeOutCubic: progress => 1 - (1 - progress) ** 3,
  easeInOutSine: progress => -(Math.cos(Math.PI * progress) - 1) / 2,
};
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];

const require = createRequire(join(checkout, "package.json"));
const { chromium } = require("@playwright/test");
// The one window whose chain records the fixture holds in full (tests/fixtures/forecast-receipt-concurrency.json).
const captured = () => require(join(checkout, "tests/fixtures/forecast-receipt-concurrency.json"));
const capturedWindowUrl = ({ side } = {}) => {
  const { receipt } = captured();
  const market = `https://jup.ag/prediction/BISON-${receipt.jupiter.market}`;
  const token = [receipt.jupiter, receipt.polymarket].flatMap(({ proofs }) => proofs.map(({ url }) => new URL(url).pathname.split("/").at(-1))).join(",");
  return `/compare?${new URLSearchParams({ market, receipt: token, ...(side ? { side } : {}) })}`;
};
const capturedValue = value => {
  if (value && typeof value === "object" && Object.hasOwn(value, "fixture")) {
    if (!(value.fixture in captured())) throw new Error(`The fixture has no ${value.fixture}.`);
    return captured()[value.fixture];
  }
  return value;
};

// ---- The timeline gives every scene its length; without one each scene names its frames ----
const timelineFile = one(values, "--timeline", storyboard.timeline);
const timeline = timelineFile ? JSON.parse(readFileSync(resolve(root, timelineFile), "utf8")) : undefined;
const timelineScenes = new Map((timeline?.scenes ?? []).map(scene => [scene.id, scene]));
if (!storyboard.scenes?.length) throw new Error("The storyboard has no scenes.");
if (new Set(storyboard.scenes.map(scene => scene.id)).size !== storyboard.scenes.length) throw new Error("Two scenes share an id.");
for (const scene of storyboard.scenes) {
  scene.steps ??= [];
  scene.setup = [...(scene.navigate !== undefined ? [{ navigate: scene.navigate }] : []),
    ...(scene.setup ?? []), ...(scene.badge !== undefined ? [{ badge: scene.badge }] : [])];
  scene.frames ??= timelineScenes.get(scene.id)?.frames;
  if (scene.frames === undefined) throw new Error(`Scene ${scene.id} has no length: give "frames", a "timeline" or --timeline <timeline.json> that has this scene.`);
  if (timeline && !timelineScenes.has(scene.id)) throw new Error(`Scene ${scene.id} is not in the timeline ${storyboard.timeline}.`);
  for (const step of [...scene.setup, ...scene.steps]) {
    const found = ACTIONS.filter(action => Object.hasOwn(step, action));
    // A step with no action and a duration (or "fill") is a hold.
    if (!found.length && (step.duration !== undefined || step.fill)) found.push("hold");
    if (found.length !== 1) throw new Error(`Scene ${scene.id}: a step needs exactly one action of ${ACTIONS.join(", ")}, or only a duration for a hold; got ${JSON.stringify(step)}.`);
    step.action = found[0];
    if (step.action === "scroll") step.scroll = typeof step.scroll === "object" ? step.scroll : { to: step.scroll };
  }
  for (const step of scene.setup) if (step.duration) throw new Error(`Scene ${scene.id}: setup steps take no time; remove the duration of ${JSON.stringify(step)}.`);
  // A last step with "fill": true lasts until the scene ends.
  const fill = scene.steps.findIndex(step => step.fill);
  if (fill !== -1) {
    if (fill !== scene.steps.length - 1) throw new Error(`Scene ${scene.id}: only the last step can fill the scene.`);
    const before = scene.steps.slice(0, fill).reduce((sum, step) => sum + (step.duration ?? 0), 0);
    scene.steps[fill].duration = scene.frames / fps - before;
    if (scene.steps[fill].duration < 1 / fps) throw new Error(`Scene ${scene.id}: the steps before the filling step are longer than the scene.`);
  }
  // Step frames from cumulative times, so that the sum of the rounded parts is the rounded total.
  let time = 0;
  for (const step of scene.steps) {
    const start = time;
    time += step.duration ?? 0;
    step.startFrame = Math.round(start * fps);
    step.frames = Math.round(time * fps) - step.startFrame;
  }
  if (Math.round(time * fps) !== scene.frames) {
    throw new Error(`Scene ${scene.id}: its steps fill ${Math.round(time * fps)} frames (${time.toFixed(3)} s) but the scene is ${scene.frames} frames.`);
  }
}
const scenes = storyboard.scenes.filter(scene => !only.length || only.includes(scene.id));
for (const id of only) if (!scenes.some(scene => scene.id === id)) throw new Error(`No scene ${id} in the storyboard.`);
// Several stills may name the same frame (e.g. "poster" and a state's own name): every name is written.
const stills = new Map();
for (const still of storyboard.stills ?? []) {
  if (!scenes.some(scene => scene.id === still.scene)) continue;
  const key = `${still.scene}:${Math.round(still.at * fps)}`;
  stills.set(key, [...(stills.get(key) ?? []), still.name]);
}

// ---- Overlays: the badge and the slide live in the page's document, so they use its fonts and colours ----
const overlays = resolve(root, storyboard.overlays ?? join(here, "overlays"));
const overlayCss = readFileSync(join(overlays, "overlay.css"), "utf8");
const slideTemplate = readFileSync(join(overlays, "slide.html"), "utf8");
async function installOverlays(page) {
  await page.addStyleTag({ content: overlayCss });
  await page.evaluate(template => {
    document.documentElement.classList.add("aft-recording");
    document.querySelector("#aft-rec-badge")?.remove();
    document.querySelector("#aft-rec-slide")?.remove();
    const badge = document.createElement("div");
    badge.id = "aft-rec-badge";
    badge.hidden = true;
    document.body.append(badge);
    document.body.insertAdjacentHTML("beforeend", template);
    document.querySelector("#aft-rec-slide").hidden = true;
  }, slideTemplate);
}
// The badge must stay clear of the navigation links of the header; returns the measured places in viewport pixels.
async function badgePlace(page) {
  const place = await page.evaluate(() => {
    const rect = element => { const { left, right, width } = element.getBoundingClientRect(); return { left, right, width }; };
    return { badge: rect(document.querySelector("#aft-rec-badge")), navigation: rect(document.querySelector(".topbar nav")),
      indicator: rect(document.querySelector(".topbar .network")), viewport: window.innerWidth };
  });
  const clearance = place.badge.left - place.navigation.right;
  if (clearance < 12) throw new Error(`The badge comes within ${clearance.toFixed(1)} px of the navigation links at ${place.viewport} px.`);
  return { ...place, clearance };
}
async function setBadge(page, text) {
  await page.evaluate(text => {
    const badge = document.querySelector("#aft-rec-badge");
    badge.textContent = text ?? "";
    badge.hidden = text === null;
    document.documentElement.classList.toggle("aft-rec-badge", text !== null);
  }, text);
}
// The date, the time and the status of the window on screen, read from the page ("2026-12-04 · 06:30–06:45").
async function pageTokens(page) {
  const found = await page.evaluate(() => {
    const region = document.querySelector('section[aria-label="Matched UTC window"]');
    const texts = [...(region?.querySelectorAll("strong") ?? [])].map(strong => strong.textContent.replace(/\s+/g, " ").trim());
    return {
      count: document.body.innerText.match(/(\d+) consecutive windows/)?.[1] ?? null,
      stamp: texts.find(text => /^\d{4}-\d{2}-\d{2}/.test(text)) ?? null,
      status: region?.querySelector('[role="status"]')?.textContent.trim() ?? null,
      receiptHref: document.querySelector('a[href^="/api/forecast/receipt"]')?.href ?? null,
      chain: document.querySelector("#jupiter-proof .venue-chain")?.textContent.trim() ?? null,
      positions: [...document.querySelectorAll('dl[aria-label="Hypothetical position payouts"] > div')].map(row => ({
        label: row.querySelector("dt")?.textContent.trim() ?? "", value: row.querySelector("dd")?.textContent.trim() ?? "" })),
    };
  });
  const tokens = { status: found.status, ...(found.count === null ? {} : { count: found.count }) };
  const match = /^(\d{4})-(\d{2})-(\d{2})\s*·\s*(\d{2}:\d{2}–\d{2}:\d{2})/.exec(found.stamp ?? "");
  if (match) { tokens.date = `${MONTHS[Number(match[2]) - 1]} ${Number(match[3])}`; tokens.time = match[4]; }
  return { tokens, found };
}
function fill(template, tokens, where) {
  return template.replace(/\{\{(\w+)\}\}/g, (whole, name) => {
    if (tokens[name] === undefined || tokens[name] === null) throw new Error(`${where}: no value for {{${name}}}.`);
    return tokens[name];
  });
}
// "$51,790.9716" from "51790.971615057105": half-up to four decimals, as the slide of the old video shows its prices.
function price(decimal) {
  const [units, fraction = ""] = decimal.split(".");
  const digits = (fraction + "00000").slice(0, 5);
  let scaled = BigInt(units) * 10_000n + BigInt(digits.slice(0, 4));
  if (digits[4] >= "5") scaled += 1n;
  return `$${(scaled / 10_000n).toLocaleString("en-US")}.${String(scaled % 10_000n).padStart(4, "0")}`;
}
const compareDecimal = (a, b) => {
  const [ai, af = ""] = a.split("."), [bi, bf = ""] = b.split(".");
  const length = Math.max(af.length, bf.length);
  return BigInt(ai) * 10n ** BigInt(length) + BigInt((af + "0".repeat(length)).slice(0, length)) -
    (BigInt(bi) * 10n ** BigInt(length) + BigInt((bf + "0".repeat(length)).slice(0, length)));
};
const short = value => `${value.slice(0, 10)}…${value.slice(-6)}`;
async function setSlide(page, spec) {
  await page.evaluate(() => { document.querySelector("#aft-rec-slide").hidden = true; });
  if (spec === null || spec === undefined) return;
  let values = {};
  if (spec.receipt === undefined || spec.receipt === "page") {
    // The receipt JSON of the window on screen, through the link the page itself offers for it.
    const { found } = await pageTokens(page);
    if (!found.receiptHref) throw new Error("The page has no receipt JSON link for the slide.");
    const receipt = await page.evaluate(async href => {
      const response = await fetch(href);
      if (!response.ok) throw new Error(`${href} answered ${response.status}`);
      return response.json();
    }, found.receiptHref);
    const jupiter = receipt.jupiter;
    const opensAt = new Date(receipt.window.opensAt * 1_000), closesAt = new Date(receipt.window.closesAt * 1_000);
    const utc = date => `${String(date.getUTCHours()).padStart(2, "0")}:${String(date.getUTCMinutes()).padStart(2, "0")}`;
    const closing = jupiter.proofs.find(proof => /closing/i.test(proof.label))?.url ?? jupiter.proofs[1].url;
    values = {
      chain: found.chain ?? "SOLANA MAINNET",
      date: `${MONTHS[opensAt.getUTCMonth()]} ${opensAt.getUTCDate()}`,
      time: `${utc(opensAt)}–${utc(closesAt)}`,
      market: short(jupiter.market),
      closingTransaction: short(new URL(closing).pathname.split("/").at(-1)),
      open: price(jupiter.open), close: price(jupiter.close),
      direction: compareDecimal(jupiter.close, jupiter.open) >= 0n ? "rose" : "fell",
      outcome: jupiter.outcome,
      positionLabel: found.positions[0]?.label ?? "Recalculated outcome", positionValue: found.positions[0]?.value ?? jupiter.outcome,
    };
  } else if (typeof spec.receipt === "string") values = await (await fetch(spec.receipt)).json();
  else values = spec.receipt;
  values = { ...values, ...(spec.values ?? {}) };
  const html = fill(slideTemplate, values, "slide");
  await page.evaluate(html => {
    document.querySelector("#aft-rec-slide")?.remove();
    document.body.insertAdjacentHTML("beforeend", html);
    const slide = document.querySelector("#aft-rec-slide");
    slide.hidden = false;
    slide.style.opacity = "1";
  }, html);
}
async function setSlideOpacity(page, opacity) {
  await page.evaluate(opacity => { document.querySelector("#aft-rec-slide").style.opacity = String(opacity); }, opacity);
}

// ---- The server ----
let ownServer;
let base = one(values, "--base", storyboard.baseUrl);
let modeFile = one(values, "--mode-file", storyboard.modeFile);
if (!base) {
  const port = one(values, "--port", await freePort(PORTS));
  if (!PORTS.includes(port)) throw new Error(`The port must be one of ${PORTS.join(", ")}.`);
  ownServer = await startPinnedServer({ checkout, port, mode: storyboard.mode ?? "outage", tag: "capture",
    preloads: (storyboard.preloads ?? []).map(file => resolve(root, file)), env: storyboard.env });
  base = ownServer.base;
  modeFile = ownServer.modeFile;
}
const external = (url) => {
  const host = new URL(url).hostname;
  return !["127.0.0.1", "localhost"].includes(host);
};
const ofBase = target => {
  const url = new URL(target, base);
  if (!url.href.startsWith(base.replace(/\/$/, "") )) throw new Error(`${target} is not on the page's origin ${base}; use "routes" to show content of another origin.`);
  return url.href;
};

mkdirSync(join(outDir, "segments"), { recursive: true });
mkdirSync(join(outDir, "stills"), { recursive: true });
if (keepFrames) mkdirSync(join(outDir, "frames"), { recursive: true });
// Chromium launches with --disable-partial-raster: with partial raster on, a tile that is only partly redrawn differs
// by one level of one channel at a few anti-aliased panel edges from the same tile fully redrawn, so 8 to 41 of the 161
// frames of one scene differed between two runs of the same storyboard; with it off, six runs gave identical frames.
// "chromiumArgs" in the storyboard replaces these arguments.
const browser = await chromium.launch({ args: storyboard.chromiumArgs ?? ["--disable-partial-raster"] });
const report = { storyboard: resolve(storyboardFile), base, browser: browser.version(), fps, width, height, scale, clock: useClock,
  startedAt: new Date().toISOString(),
  retired: RETIRED.map(entry => typeof entry === "string" ? entry : String(entry.pattern)),
  technique: "timed screenshots on virtual time", scenes: [] };

// One PNG reduced to the video's size with Lanczos (the same reduction the frame pipe applies).
function reduce(png) {
  const run = spawnSync(FFMPEG, ["-v", "error", "-f", "image2pipe", "-c:v", "png", "-i", "-", "-vf", `scale=${width}:${height}:flags=lanczos`,
    "-f", "image2pipe", "-c:v", "png", "-"], { input: png, maxBuffer: 1 << 28 });
  if (run.status !== 0) throw new Error(`ffmpeg could not reduce a still: ${run.stderr}`);
  return run.stdout;
}
async function recordScene(scene) {
  const started = Date.now();
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: scale, locale: "en-US", reducedMotion: "reduce" });
  const entry = { id: scene.id, frames: scene.frames, seconds: scene.frames / fps, startedAt: new Date().toISOString() };
  report.scenes.push(entry);
  // The fixture's catalog mode for this scene, switched before anything is loaded.
  if (scene.mode !== undefined) {
    if (!modeFile) throw new Error(`Scene ${scene.id} names a mode, but the fixture's mode file is unknown (--mode-file, or a server started by capture.mjs).`);
    writeFileSync(modeFile, scene.mode);
  }
  const foreign = [];
  const pageErrors = [];
  const consoleErrors = [];
  await context.route(url => external(url.href), route => { foreign.push(route.request().url()); return route.abort(); });
  // Routes of the storyboard name their files from the checkout; --route overrides add theirs from the current directory.
  const routes = new Map();
  for (const route of storyboard.routes ?? []) routes.set(route.url, { ...route, file: resolve(checkout, route.file) });
  for (const override of many(values, "--route")) {
    const split = override.indexOf("=");
    if (split < 1) throw new Error(`--route expects <glob>=<file>, received "${override}".`);
    routes.set(override.slice(0, split), { url: override.slice(0, split), file: resolve(override.slice(split + 1)) });
  }
  for (const route of routes.values()) {
    const file = route.file;
    if (!file) throw new Error(`Route ${route.url}: file is missing.`);
    // The content type comes from the file's extension unless the route names one.
    const contentType = route.contentType ?? CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
    await context.route(route.url, item => item.fulfill({ path: file, contentType }));
  }
  const page = await context.newPage();
  page.on("pageerror", error => pageErrors.push(String(error)));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  let clockTime = Date.now();
  if (useClock) {
    // Paused from the first document on; the frame loop advances it by one frame before every capture.
    await page.clock.install({ time: new Date(clockTime) });
    await page.clock.pauseAt(new Date(clockTime + 200));
  }
  const overlay = { badge: null, slide: null };
  let typedTarget;
  // The scroll position of the frame being captured, known from the scroll steps and re-read after every load and
  // action; the badge is shown only while it is 0.
  let currentY = 0;
  let scrolled = null;
  // Wall-clock time that the page needs to react is spent outside the video. quiet() returns when no request of the
  // page has started or ended for `ms`, so a request that an action starts a few milliseconds later is waited for.
  let inFlight = 0;
  let lastChange = performance.now();
  page.on("request", () => { inFlight++; lastChange = performance.now(); });
  const ended = () => { inFlight--; lastChange = performance.now(); };
  page.on("requestfinished", ended);
  page.on("requestfailed", ended);
  const quiet = async (ms) => {
    while (inFlight > 0 || performance.now() - lastChange < ms) await new Promise(wait => setTimeout(wait, 20));
  };
  const settled = async () => {
    await page.waitForLoadState("load");
    await quiet(500);
    await page.evaluate(() => document.fonts.ready);
    await installOverlays(page);
    await setBadge(page, overlay.badge);
    if (overlay.slide) await setSlide(page, overlay.slide);
    currentY = await scrollY();
  };
  // After a click or a key press: the requests it causes are waited for, the clock moves one frame (so work that the
  // page defers with a timer runs; the first frame of the step does not move it again), and the pixels are compared
  // until two captures in a row are equal: the first frame of the step then shows the result of the action.
  let advanced = false;
  const still = async () => {
    await settled();
    if (useClock) { await page.clock.runFor(1000 / fps); advanced = true; }
    await quiet(150);
    for (let attempt = 0; attempt < 25; attempt++) {
      const first = await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
      await new Promise(wait => setTimeout(wait, 60));
      const second = await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
      if (first.equals(second)) return;
    }
    throw new Error("The page did not become still after the action.");
  };
  const scrollY = () => page.evaluate(() => window.scrollY);
  const maxScroll = () => page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight);
  const scrollTarget = async spec => {
    let target;
    if (spec === "bottom") target = await maxScroll();
    else if (typeof spec === "number") target = spec;
    else if (typeof spec?.to === "number" || spec?.to === "bottom") return scrollTarget(spec.to);
    else if (spec?.selector) target = await page.evaluate(({ selector, offset }) => {
      const element = document.querySelector(selector);
      if (!element) throw new Error(`No element for ${selector}`);
      return element.getBoundingClientRect().top + window.scrollY + (offset ?? 0);
    }, { selector: spec.selector, offset: spec.offset ?? 0 });
    else throw new Error(`Unknown scroll target ${JSON.stringify(spec)}`);
    return Math.max(0, Math.min(target, await maxScroll()));
  };
  const locatorFor = (spec, action) => {
    if (spec?.selector) return page.locator(spec.selector).first();
    if (spec?.role) return page.getByRole(spec.role, { name: spec.name, exact: spec.exact ?? false }).first();
    throw new Error(`${action} needs { "selector" } or { "role", "name" }.`);
  };

  async function run(step, inSetup) {
    const value = step[step.action];
    switch (step.action) {
      case "hold": return;
      case "navigate": {
        const target = typeof value === "object" ? capturedWindowUrl(value.capturedWindow) : value;
        const response = await page.goto(ofBase(target), { waitUntil: "load" });
        if (!response || response.status() !== 200) throw new Error(`${value} answered ${response?.status() ?? "nothing"}.`);
        await settled();
        return;
      }
      case "reload": await page.reload({ waitUntil: "load" }); await settled(); return;
      case "mode":
        if (!modeFile) throw new Error("A mode step needs the fixture's mode file (--mode-file, or a server started by capture.mjs).");
        writeFileSync(modeFile, value); return;
      case "expect": {
        if (value.text !== undefined) await page.getByText(value.text, { exact: value.exact ?? false }).first().waitFor({ state: "attached" });
        if (value.selector) await page.locator(value.selector).first().waitFor({ state: value.state ?? "visible" });
        if (value.value !== undefined) {
          if (!typedTarget) throw new Error('expect "value" needs a type step first.');
          for (let attempt = 0; ; attempt++) {
            if ((await page.locator(typedTarget).first().inputValue()) === value.value) break;
            if (attempt > 500) throw new Error(`The value of ${typedTarget} did not become ${value.value}.`);
            await new Promise(wait => setTimeout(wait, 20));
          }
        }
        if (value.url !== undefined) await page.waitForURL(url => url.href === ofBase(value.url));
        return;
      }
      case "badge": {
        let text = value;
        if (text !== null && /\{\{\w+\}\}/.test(text)) text = fill(text, (await pageTokens(page)).tokens, "badge");
        overlay.badge = text;
        await setBadge(page, text);
        (entry.badges ??= []).push({ text, frame: step.startFrame ?? 0, ...(text === null ? {} : { place: await badgePlace(page) }) });
        return;
      }
      case "slide":
        if (value) { overlay.slide = { fade: 0, ...value }; await setSlide(page, overlay.slide); }
        else if (!step.fade) { overlay.slide = null; await setSlide(page, null); }
        return;
      case "click": {
        const locator = locatorFor(value, "click");
        // A click that navigates or loads data is waited for here; the first frame of the step shows the result.
        await locator.click();
        await still();
        return;
      }
      case "type": {
        value.text = capturedValue(value.text);
        typedTarget = value.selector;
        const input = page.locator(value.selector).first();
        await input.fill("");
        await input.focus();
        return;
      }
      case "press":
        if (step.navigates) await Promise.all([page.waitForNavigation({ waitUntil: "load" }), page.keyboard.press(value)]);
        else await page.keyboard.press(value);
        await still();
        return;
      case "move": await page.mouse.move(value[0], value[1]); return;
      case "evaluate": await page.evaluate(value); return;
      case "scroll": {
        if (inSetup) { await page.evaluate(y => window.scrollTo(0, y), await scrollTarget(value)); return; }
        step.from = await scrollY();
        step.to = await scrollTarget(value);
        return;
      }
    }
    throw new Error(`Unknown action ${step.action}.`);
  }

  try {
    for (const step of scene.setup) await run(step, true);
    await assertNoRetiredText(page, `scene ${scene.id}, before the first frame`);
    const file = join(outDir, "segments", `${scene.id}.mkv`);
    const ffmpeg = spawn(FFMPEG, ["-v", "error", "-y", "-f", "image2pipe", "-c:v", "png", "-framerate", String(fps), "-i", "-",
      ...(scale > 1 ? ["-vf", `scale=${width}:${height}:flags=lanczos`] : []),
      "-sws_flags", "accurate_rnd+full_chroma_int+full_chroma_inp", "-c:v", "libx264", "-preset", "veryfast", "-qp", "0",
      "-pix_fmt", "yuv420p", "-r", String(fps), file], { stdio: ["pipe", "inherit", "pipe"] });
    let ffmpegError = "";
    ffmpeg.stderr.on("data", chunk => { ffmpegError += chunk; });
    const ffmpegDone = new Promise((done, fail) => ffmpeg.on("close", code => code === 0 ? done() : fail(new Error(`ffmpeg exited with ${code}: ${ffmpegError}`))));
    ffmpeg.stdin.on("error", error => { ffmpegError += String(error); });
    if (keepFrames) mkdirSync(join(outDir, "frames", scene.id), { recursive: true });
    const framesHash = createHash("sha256");
    const costs = [];
    let typed = 0;
    currentY = await scrollY();
    for (const [position, step] of scene.steps.entries()) {
      const guard = `scene ${scene.id}, step ${position + 1} (${step.action})`;
      await run(step, false);
      await assertNoRetiredText(page, guard);
      const fadeFrames = step.action === "slide" ? Math.round((step.fade ?? 0) * fps) : 0;
      for (let index = 0; index < step.frames; index++) {
        const began = Date.now();
        const progress = (index + 1) / step.frames;
        if (step.action === "scroll") {
          const ease = EASING[step.scroll.easing ?? "easeInOutCubic"];
          const y = Math.round(step.from + (step.to - step.from) * ease(progress));
          if (y !== currentY) { await page.evaluate(y => window.scrollTo(0, y), y); currentY = y; }
        } else if (step.action === "type") {
          const count = Math.round(progress * step.type.text.length);
          if (count > typed) { await page.keyboard.type(step.type.text.slice(typed, count)); typed = count; }
        } else if (step.action === "slide" && fadeFrames && index <= fadeFrames) {
          // The opacity of a fading slide follows the frame index and stays 0 or 1 outside the fade.
          await setSlideOpacity(page, Math.max(0, Math.min(1, (step.slide ? index + 1 : fadeFrames - index) / fadeFrames)));
        }
        // Per captured frame, from the frame's scroll position: the badge belongs to the header, which is only in view at
        // the top of the page.
        if ((currentY !== 0) !== scrolled) {
          scrolled = currentY !== 0;
          await page.evaluate(scrolled => document.documentElement.classList.toggle("aft-rec-scrolled", scrolled), scrolled);
        }
        if (useClock && !advanced) await page.clock.runFor(1000 / fps);
        advanced = false;
        const png = await page.screenshot({ type: "png", animations: "disabled", caret: "hide" });
        framesHash.update(png);
        const frame = step.startFrame + index;
        // A still is the poster's source and so always 1440x900, reduced like a frame of scale > 1.
        for (const name of stills.get(`${scene.id}:${frame}`) ?? []) {
          writeFileSync(join(outDir, "stills", `${name}.png`), scale > 1 ? reduce(png) : png);
        }
        if (keepFrames) writeFileSync(join(outDir, "frames", scene.id, `${String(frame).padStart(5, "0")}.png`), png);
        if (!ffmpeg.stdin.write(png)) await new Promise(drain => ffmpeg.stdin.once("drain", drain));
        costs.push(Date.now() - began);
      }
      if (step.action === "slide" && !step.slide && fadeFrames) { overlay.slide = null; await setSlide(page, null); }
      await assertNoRetiredText(page, guard);
    }
    ffmpeg.stdin.end();
    await ffmpegDone;
    entry.finishedAt = new Date().toISOString();
    Object.assign(entry, {
      segment: relative(outDir, file), framesSha256: framesHash.digest("hex"),
      segmentSha256: createHash("sha256").update(readFileSync(file)).digest("hex"),
      wallClockSeconds: (Date.now() - started) / 1000,
      perFrameMs: { mean: costs.reduce((sum, cost) => sum + cost, 0) / costs.length, max: Math.max(...costs) },
      externalRequests: foreign, pageErrors, consoleErrors,
      steps: scene.steps.map(step => ({ action: step.action, startFrame: step.startFrame, frames: step.frames })),
    });
    console.log(`${scene.id.padEnd(20)} ${String(scene.frames).padStart(5)} frames  ${(scene.frames / fps).toFixed(3)} s  wall ${entry.wallClockSeconds.toFixed(1)} s  ${entry.perFrameMs.mean.toFixed(0)} ms/frame (max ${entry.perFrameMs.max})  frames ${entry.framesSha256.slice(0, 12)}`);
    if (foreign.length) throw new Error(`${foreign.length} request(s) left the page's origin: ${foreign.join(", ")}`);
    if (pageErrors.length) throw new Error(`Uncaught page error(s): ${pageErrors.join(" | ")}`);
  } catch (error) {
    entry.error = String(error?.stack ?? error);
    throw error;
  } finally {
    await context.close();
  }
}

try {
  for (const scene of scenes) await recordScene(scene);
} finally {
  await browser.close();
  if (ownServer) await ownServer.stop();
  writeFileSync(join(outDir, "capture.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`wrote ${join(outDir, "capture.json")}`);
}
