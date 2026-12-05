// measure.mjs — measures a recorded walkthrough clip: streams, frame timing, A/V sync, and playback in Chromium.
//
//   fnm exec --using 26.14.0 -- node measure.mjs <outDir> [--name walkthrough] [--timeline <timeline.json>] [--segments <dir>]
//        [--checkout <dir>] [--port 3187] [--play-seconds 3]   (--checkout defaults to the repository)
//
// <outDir> holds <name>.mp4, <name>.jpg, <name>.en.vtt and assembly.json as assemble.mjs wrote them (assemble.mjs runs
// this script at the end unless --no-measure is given). Writes <outDir>/measurements.json and, for the playback check,
// <outDir>/measure/*.png.
//
//   files          size and SHA-256 of the three files; the captions start with WEBVTT and hold one cue per sentence
//   video, audio   stream facts from ffprobe: codec, profile, level, size, pixel format, rates, frame count, duration,
//                  bit rate; the poster: 1440x900 baseline JPEG 4:4:4 full range within 201,807 bytes
//   faststart      from the file's top-level boxes: "moov" before "mdat"
//   frames         every presentation time of the video stream: count, first, last, the histogram of the intervals in
//                  units of 1/15360 s, the largest deviation from one frame (33.333 ms) — a constant frame rate has
//                  512 everywhere — and whether the count equals the timeline's
//   sync           for every scene: the first sound of its first sentence in the decoded audio against the planned
//                  cue start (from the timeline, measured on the same PCM with the same -40 dBFS threshold), in ms and
//                  in frames; and the picture: the frame at the scene's first index against the segment's own first
//                  frame and against the previous segment's last frame (PSNR), which shows the cut at that index
//   playback       the clip played in Chromium through a <video> element with the markup of app/walkthrough/page.tsx:
//                  duration, videoWidth, videoHeight, the captions track and its cues, frames decoded and dropped,
//                  the level of the audio the element produced, and the first presented frame's times
//   walkthroughPage the same on the real /walkthrough page of the build named by --checkout, with the three files
//                  served in place of public/walkthrough.*; every request for them with its status
//
// The servers for the playback checks listen on --port or a free port of 3185..3190 and are stopped at the end.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { PORTS, freePort, startPinnedServer, startStaticServer } from "./lib/server.mjs";
import { one, parseArgs } from "./lib/args.mjs";

const FFMPEG = process.env.FFMPEG ?? "/opt/homebrew/bin/ffmpeg";
const FFPROBE = process.env.FFPROBE ?? "/opt/homebrew/bin/ffprobe";
const { positional, values } = parseArgs(process.argv.slice(2), {
  value: ["--name", "--timeline", "--segments", "--checkout", "--port", "--play-seconds"], number: ["--port", "--play-seconds"] });
const [outDirArg] = positional;
if (!outDirArg) {
  console.error("Usage: node scripts/walkthrough/measure.mjs <outDir> [--name walkthrough] [--timeline <timeline.json>] [--segments <dir>] [--checkout <dir>] [--port <n>] [--play-seconds 3]");
  process.exit(2);
}
const outDir = resolve(outDirArg);
const name = one(values, "--name", "walkthrough");
const playSeconds = one(values, "--play-seconds", 3);
const files = { mp4: join(outDir, `${name}.mp4`), jpg: join(outDir, `${name}.jpg`), vtt: join(outDir, `${name}.en.vtt`) };
for (const [kind, file] of Object.entries(files)) if (!existsSync(file)) throw new Error(`Missing ${file}.`);
mkdirSync(join(outDir, "measure"), { recursive: true });
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const ffmpegText = args => {
  const run = spawnSync(FFMPEG, ["-hide_banner", "-nostats", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (run.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} exited with ${run.status}:\n${run.stderr.slice(-1_500)}`);
  return run.stderr;
};
// ffmpeg's summary of the psnr filter ends with "average:<dB>"; identical pictures give inf.
const psnr = (a, b) => {
  const found = /average:([\d.]+|inf)/.exec(ffmpegText(["-i", a, "-i", b, "-lavfi", "[0:v][1:v]psnr", "-frames:v", "1", "-f", "null", "-"]))?.[1];
  if (!found) throw new Error(`No PSNR for ${a} and ${b}.`);
  return found === "inf" ? Infinity : Number(found);
};
// For JSON: identical pictures read "inf".
const decibels = value => value === Infinity ? "inf" : value;
const frameAt = (file, index, png) => ffmpegText(["-v", "error", "-y", "-i", file, "-vf", `select=eq(n\\,${index})`, "-frames:v", "1", png]);
const decode = file => execFileSync(FFMPEG, ["-v", "error", "-i", file, "-map", "0:a:0", "-f", "s16le", "-ac", "1", "-ar", "48000", "-"],
  { maxBuffer: 1 << 30 });
const LEVEL = 10 ** (-40 / 20);            // -40 dBFS, the threshold narrate.mjs used for the planned onsets
const SAMPLE_RATE = 48_000;
// The first 5 ms window at or above the threshold whose sound stays up for the next 20 ms, searched from `from`.
function onset(samples, from, to) {
  const window = SAMPLE_RATE / 200;
  const level = start => {
    let sum = 0;
    for (let index = start; index < start + window; index++) sum += (samples[index] / 32768) ** 2;
    return Math.sqrt(sum / window);
  };
  for (let start = Math.max(0, from); start + 5 * window <= Math.min(samples.length, to); start += window) {
    if (level(start) < LEVEL) continue;
    let held = true;
    for (let next = 1; next < 5; next++) if (level(start + next * window) < LEVEL / 4) held = false;
    if (held) return start;
  }
  return null;
}

const measurements = { measuredAt: new Date().toISOString(), name, files: {}, checks: {} };
for (const [kind, file] of Object.entries(files)) {
  const data = readFileSync(file);
  measurements.files[kind] = { file: join(outDir, file.slice(outDir.length + 1)), bytes: data.length, sha256: sha256(file) };
  if (kind === "vtt") {
    const text = data.toString("utf8");
    measurements.files.vtt.startsWithWebVtt = text.startsWith("WEBVTT\n\n");
    measurements.files.vtt.cues = text.split("\n\n").length - 1;
  }
}

// ---- Streams ----
const probe = JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", files.mp4], { encoding: "utf8", maxBuffer: 1 << 28 }));
const pick = (object, keys) => Object.fromEntries(keys.filter(key => object[key] !== undefined).map(key => [key, object[key]]));
const videoStream = probe.streams.find(stream => stream.codec_type === "video");
const audioStream = probe.streams.find(stream => stream.codec_type === "audio");
measurements.video = pick(videoStream, ["index", "codec_name", "profile", "level", "width", "height", "pix_fmt", "color_range", "color_space",
  "r_frame_rate", "avg_frame_rate", "nb_frames", "duration", "start_time", "bit_rate", "has_b_frames"]);
measurements.audio = pick(audioStream, ["index", "codec_name", "profile", "sample_rate", "channels", "channel_layout", "bit_rate", "duration", "start_time"]);
measurements.container = pick(probe.format, ["format_name", "duration", "size", "bit_rate", "start_time"]);
measurements.checks.video = {
  h264High1440x900yuv420p30fps: videoStream.codec_name === "h264" && videoStream.profile === "High" && videoStream.width === 1440 &&
    videoStream.height === 900 && videoStream.pix_fmt === "yuv420p" && videoStream.r_frame_rate === "30/1",
  level: Number(videoStream.level) / 10,
};
measurements.checks.audio = {
  // The old file carries 92,839 b/s. ffmpeg's AAC encoder stays below the rate it is asked for on speech: 100k asked
  // gave 92,172 b/s and 92k asked 85,208 b/s on the proof narration. Accepted: 87,000..99,000 b/s.
  aacMono48kNear92k: audioStream.codec_name === "aac" && Number(audioStream.channels) === 1 && Number(audioStream.sample_rate) === 48000 &&
    Number(audioStream.bit_rate) >= 87_000 && Number(audioStream.bit_rate) <= 99_000,
  bitRate: Number(audioStream.bit_rate),
};
// The poster: baseline (SOF0), 4:4:4 (three components with the same sampling factors, relative to the largest), full range.
const posterBytes = readFileSync(files.jpg);
let offset = 2, posterFrame = null;
while (offset + 4 <= posterBytes.length && posterBytes[offset] === 0xff) {
  const marker = posterBytes[offset + 1];
  if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
  const size = posterBytes.readUInt16BE(offset + 2);
  if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
    const components = posterBytes[offset + 9];
    const factors = Array.from({ length: components }, (_, index) => {
      const sampling = posterBytes[offset + 11 + index * 3];
      return [sampling >> 4, sampling & 15];
    });
    const most = [Math.max(...factors.map(([horizontal]) => horizontal)), Math.max(...factors.map(([, vertical]) => vertical))];
    posterFrame = { baseline: marker === 0xc0, marker: `0x${marker.toString(16)}`, width: posterBytes.readUInt16BE(offset + 7),
      height: posterBytes.readUInt16BE(offset + 5), samplingFactors: factors.map(([horizontal, vertical]) => `${horizontal}x${vertical}`),
      sampling: factors.map(([horizontal, vertical]) => `${most[0] / horizontal}x${most[1] / vertical}`) };
    break;
  }
  offset += 2 + size;
}
const posterProbe = execFileSync(FFPROBE, ["-v", "error", "-show_entries", "stream=color_range,pix_fmt,profile", "-of", "json", files.jpg], { encoding: "utf8" });
measurements.poster = { ...JSON.parse(posterProbe).streams[0], ...posterFrame, bytes: posterBytes.length, budgetBytes: 201_807 };
measurements.checks.poster = { baselineJpeg: posterFrame?.baseline === true, yuv444: posterFrame?.sampling.every(sampling => sampling === "1x1") === true,
  fullRange: /pc/.test(measurements.poster.color_range), size1440x900: posterFrame?.width === 1440 && posterFrame?.height === 900,
  withinBudget: posterBytes.length <= 201_807 };
measurements.checks.captions = { startsWithWebVtt: measurements.files.vtt.startsWithWebVtt === true };

// ---- faststart: the top-level boxes of the MP4, in order ----
const mp4Bytes = readFileSync(files.mp4);
const boxes = [];
for (let at = 0; at + 8 <= mp4Bytes.length;) {
  const head = mp4Bytes.subarray(at, at + 16);
  let size = head.readUInt32BE(0);
  const type = head.toString("latin1", 4, 8);
  if (size === 1) size = Number(head.readBigUInt64BE(8));
  if (size === 0) size = mp4Bytes.length - at;
  boxes.push(type);
  if (!["ftyp", "moov", "mdat", "free", "wide"].includes(type) || size < 8) break;
  at += size;
}
measurements.faststart = { boxes, moovBeforeMdat: boxes.indexOf("moov") !== -1 && boxes.indexOf("moov") < boxes.indexOf("mdat") };

// ---- Frames ----
const timeline = values["--timeline"] ? JSON.parse(readFileSync(resolve(values["--timeline"]), "utf8")) : undefined;
const pts = execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=pts", "-of", "csv=p=0", files.mp4],
  { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter(line => line.trim()).map(line => Number(line.split(",")[0])).filter(Number.isFinite);
const tick = 1 / 15360;
const intervals = {};
let largestDeviationMs = 0;
for (const [index, value] of pts.entries()) {
  if (!index) continue;
  const ticks = value - pts[index - 1];
  intervals[ticks] = (intervals[ticks] ?? 0) + 1;
  largestDeviationMs = Math.max(largestDeviationMs, Math.abs(ticks * tick * 1000 - 1000 / 30));
}
measurements.frames = {
  count: pts.length, firstPtsSeconds: pts[0] * tick, lastPtsSeconds: pts.at(-1) * tick, timeBase: "1/15360",
  intervalTicksHistogram: intervals, expectedTicksPerFrame: 15360 / 30, largestDeviationMs,
  durationSeconds: (pts.at(-1) - pts[0] + 15360 / 30) * tick,
  timelineFrames: timeline?.video.frames, equalsTimeline: timeline ? pts.length === timeline.video.frames : undefined,
  headerFrameCount: Number(videoStream.nb_frames),
};
measurements.checks.frames = {
  constantRate: Object.keys(intervals).length === 1 && Object.hasOwn(intervals, 512),
  countEqualsHeader: Number(videoStream.nb_frames) === pts.length,
};

// ---- Sync: the first sound of every scene against the timeline, and the picture at every scene's first frame ----
const decoded = decode(files.mp4);
const samples = new Int16Array(decoded.buffer, decoded.byteOffset, decoded.byteLength >> 1);
measurements.audio.samplesDecoded = samples.length;
measurements.audio.decodedSeconds = samples.length / SAMPLE_RATE;
measurements.audio.firstSoundSeconds = onset(samples, 0, samples.length) / SAMPLE_RATE;
measurements.sync = { thresholdDbFs: -40, scenes: [] };
if (timeline) {
  const segmentsDir = values["--segments"] ?? join(outDir, "..", "capture");
  const firstSound = measurements.audio.firstSoundSeconds;
  measurements.sync.firstOnsetAgainstFirstFrame = { plannedSeconds: timeline.sentences[0].start + timeline.sentences[0].onset,
    measuredSeconds: firstSound, deltaMs: (firstSound - timeline.sentences[0].start - timeline.sentences[0].onset) * 1000 };
  for (const [index, scene] of timeline.scenes.entries()) {
    const sentence = timeline.sentences.find(item => item.index === scene.sentences[0]);
    const planned = sentence.start + sentence.onset;
    const found = onset(samples, Math.floor((planned - 0.2) * SAMPLE_RATE), Math.ceil((planned + 0.2) * SAMPLE_RATE));
    const entry = { scene: scene.id, firstFrame: scene.startFrame, firstFrameSeconds: scene.start, cueStartSeconds: sentence.start,
      plannedOnsetSeconds: planned, measuredOnsetSeconds: found / SAMPLE_RATE, deltaMs: (found / SAMPLE_RATE - planned) * 1000,
      deltaFrames: (found / SAMPLE_RATE - planned) * timeline.video.fps };
    entry.withinOneFrame = Math.abs(entry.deltaFrames) <= 1;
    const segment = join(segmentsDir, "segments", `${scene.id}.mkv`);
    if (existsSync(segment)) {
      const own = join(outDir, "measure", `scene-${scene.id}-own.png`), at = join(outDir, "measure", `scene-${scene.id}-in-file.png`);
      const previous = index ? join(segmentsDir, "segments", `${timeline.scenes[index - 1].id}.mkv`) : undefined;
      const before = previous ? join(outDir, "measure", `scene-${timeline.scenes[index - 1].id}-last.png`) : undefined;
      ffmpegText(["-v", "error", "-y", "-i", segment, "-frames:v", "1", own]);
      frameAt(files.mp4, scene.startFrame, at);
      entry.frameAtSceneStartVsSegmentFirstFrameDb = decibels(psnr(at, own));
      if (previous) {
        const last = JSON.parse(readFileSync(join(segmentsDir, "capture.json"), "utf8")).scenes.find(item => item.id === timeline.scenes[index - 1].id).frames - 1;
        frameAt(previous, last, before);
        entry.frameAtSceneStartVsPreviousSceneLastFrameDb = decibels(psnr(at, before));
        // The cut is where the frame stops looking like the previous scene and looks like this segment's first frame.
        const ownDb = psnr(at, own), previousDb = psnr(at, before);
        entry.cutConfirmedAtFirstFrame = ownDb >= 40 && previousDb < ownDb - 6;
        if (ownDb >= 40 && previousDb >= 40) entry.note = "The frame looks like the previous scene's last frame as well: the two scenes show the same picture at the cut, so the cut itself is not visible.";
      } else entry.cutConfirmedAtFirstFrame = psnr(at, own) >= 40;
    }
    measurements.sync.scenes.push(entry);
  }
  measurements.checks.sync = {
    everySceneWithinOneFrame: measurements.sync.scenes.every(scene => scene.withinOneFrame),
    largestDeltaMs: Math.max(...measurements.sync.scenes.map(scene => Math.abs(scene.deltaMs))),
  };
}

// ---- Playback in Chromium ----
const playScript = async ({ video, src, poster, captions, playSeconds }) => {
  const facts = { expectedMarkup: "controls, playsInline, preload=metadata, poster, source video/mp4, track captions en default" };
  const ready = new Promise((ok, fail) => {
    video.addEventListener("loadedmetadata", ok, { once: true });
    video.addEventListener("error", () => fail(new Error(`media error ${video.error?.code}: ${video.error?.message}`)), { once: true });
  });
  if (video.readyState < 1) {
    const timer = new Promise((_, fail) => setTimeout(() => fail(new Error("loadedmetadata did not fire in 15 s")), 15_000));
    await Promise.race([ready, timer]);
  }
  facts.duration = video.duration;
  facts.videoWidth = video.videoWidth;
  facts.videoHeight = video.videoHeight;
  facts.readyState = video.readyState;
  facts.poster = video.poster;
  const track = video.textTracks[0];
  const trackFacts = track ? { kind: track.kind, label: track.label, language: track.language, mode: track.mode } : null;
  for (let attempt = 0; track && track.cues.length < captions && attempt < 100; attempt++) await new Promise(wait => setTimeout(wait, 50));
  trackFacts.cues = track ? track.cues.length : 0;
  trackFacts.firstCue = track?.cues[0] ? { start: track.cues[0].startTime, end: track.cues[0].endTime, text: track.cues[0].text } : null;
  trackFacts.activeAt = seconds => { const cue = track?.activeCues[0]; return cue ? { start: cue.startTime, end: cue.endTime, text: cue.text } : null; };
  facts.track = trackFacts;
  // The sound the element produces, read from its own audio graph.
  let analyser = null, context = null;
  try {
    context = new AudioContext();
    analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaElementSource(video).connect(analyser);
    await context.resume();
  } catch (error) { facts.audioGraphError = String(error); }
  const rms = () => {
    if (!analyser) return null;
    const data = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(data);
    let sum = 0;
    for (const value of data) sum += value * value;
    return Math.sqrt(sum / data.length);
  };
  let firstFrame = null;
  if (video.requestVideoFrameCallback) {
    video.requestVideoFrameCallback((now, metadata) => {
      firstFrame = { mediaTime: metadata.mediaTime, presentationTime: metadata.presentationTime, expectedDisplayTime: metadata.expectedDisplayTime,
        presentedForFrames: metadata.presentedForFrames, receivedFrames: metadata.receivedFrames, processingDuration: metadata.processingDuration };
    });
  }
  const samples = [];
  const playback = {};
  try {
    await video.play();
    const started = performance.now();
    while (video.currentTime < Math.min(playSeconds, video.duration) && performance.now() - started < 20_000) {
      samples.push({ t: video.currentTime, rms: rms(), activeCue: trackFacts.activeAt()?.text ?? null });
      await new Promise(wait => setTimeout(wait, 50));
    }
    video.pause();
  } catch (error) { playback.error = String(error); }
  playback.samples = samples.length;
  playback.reachedSeconds = video.currentTime;
  playback.quality = video.getVideoPlaybackQuality ? { totalVideoFrames: video.getVideoPlaybackQuality().totalVideoFrames,
    droppedVideoFrames: video.getVideoPlaybackQuality().droppedVideoFrames, corruptedVideoFrames: video.getVideoPlaybackQuality().corruptedVideoFrames } : null;
  const loud = samples.filter(sample => sample.rms !== null && sample.rms > 0.005).length;
  playback.audioSamplesAboveMinus46DbFs = loud;
  playback.audioMaxRms = samples.length && samples[0].rms !== null ? Math.max(...samples.map(sample => sample.rms)) : null;
  playback.audioRmsBeforeFirstCue = analyser ? Math.max(0, ...samples.filter(sample => sample.t < trackFacts.firstCue?.start).map(sample => sample.rms)) : null;
  playback.audioRmsInsideFirstCue = analyser ? Math.max(0, ...samples.filter(sample => trackFacts.firstCue && sample.t >= trackFacts.firstCue.start + 0.2 && sample.t < trackFacts.firstCue.end).map(sample => sample.rms)) : null;
  playback.samplesWithActiveCue = samples.filter(sample => sample.activeCue).length;
  playback.mediaError = video.error ? { code: video.error.code, message: video.error.message } : null;
  playback.firstPresentedFrame = firstFrame;
  facts.playback = playback;
  if (context) await context.close().catch(() => {});
  return facts;
};
// The build whose real /walkthrough page is checked: --checkout, by default the repository this script lies in.
const checkout = resolve(join(dirname(fileURLToPath(import.meta.url)), "..", ".."), values["--checkout"] ?? ".");
let port = one(values, "--port", await freePort(PORTS));
if (!PORTS.includes(port)) throw new Error(`The port must be one of ${PORTS.join(", ")}.`);
const staticServer = await startStaticServer({ directory: outDir, port });
let pageServer;
const playwright = checkout ? createRequire(join(checkout, "package.json"))("@playwright/test") : undefined;
let browser;
let browserVersion;
try {
  // The playback check has no user gesture; without this flag Chromium refuses to start a clip that has sound.
  browser = await playwright.chromium.launch({ args: ["--autoplay-policy=no-user-gesture-required"] });
  browserVersion = browser.version();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  const harness = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>playback</title><style>
    body { margin: 0; padding: 34px; background: #0a0b10; } video { display: block; width: 1232px; aspect-ratio: 8 / 5; }</style></head>
    <body><video class="walkthrough-video" aria-label="Aftline product walkthrough" controls playsInline preload="metadata" poster="/${name}.jpg">
    <source src="/${name}.mp4" type="video/mp4"><track kind="captions" src="/${name}.en.vtt" srcLang="en" label="English" default>
    <a href="/${name}.mp4">Open the walkthrough video</a></video></body></html>`;
  await page.route("**/__playback.html", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: harness }));
  const requests = [];
  page.on("response", response => {
    if (/\.(mp4|jpg|vtt)$/.test(response.url())) requests.push({ url: new URL(response.url()).pathname, status: response.status(),
      range: response.request().headers()["range"] ?? null, contentType: response.headers()["content-type"] ?? null });
  });
  await page.goto(`${staticServer.base}/__playback.html`);
  const cues = measurements.files.vtt.cues;
  measurements.playback = await page.evaluate(playScript, { video: await page.locator("video").elementHandle(), src: `/${name}.mp4`,
    poster: `/${name}.jpg`, captions: cues, playSeconds });
  measurements.playback.requests = requests;
  // Evidence: the element after the short playback (controls and, in Chromium's own layer, the captions).
  await page.screenshot({ path: join(outDir, "measure", "playback-element.png") });
  measurements.checks.playback = {
    durationMatchesVideoStream: Math.abs(measurements.playback.duration - Number(videoStream.duration)) < 0.05,
    size1440x900: measurements.playback.videoWidth === 1440 && measurements.playback.videoHeight === 900,
    captionsTrackLoaded: measurements.playback.track?.kind === "captions" && measurements.playback.track?.language === "en" && measurements.playback.track?.cues === cues,
    played: (measurements.playback.playback?.reachedSeconds ?? 0) >= Math.min(playSeconds, measurements.playback.duration) - 0.05 && !measurements.playback.playback?.error,
    framesDecoded: (measurements.playback.playback?.quality?.totalVideoFrames ?? 0) > 0,
    noDroppedFrames: (measurements.playback.playback?.quality?.droppedVideoFrames ?? 1) === 0,
    audioProduced: (measurements.playback.playback?.audioRmsInsideFirstCue ?? 0) > 0.005,
  };
  if (checkout) {
    // The real page: /walkthrough of the build, with the three files served in place of public/walkthrough.*.
    const assets = { mp4: files.mp4, jpg: files.jpg, vtt: files.vtt };
    pageServer = await startPinnedServer({ checkout, port: await freePort(PORTS), mode: "captured-proof-healthy", tag: "measure" });
    const real = await context.newPage();
    const pageRequests = [];
    real.on("response", response => {
      if (/\/walkthrough\.(mp4|jpg|en\.vtt)$/.test(response.url())) pageRequests.push({ url: new URL(response.url()).pathname,
        status: response.status(), range: response.request().headers()["range"] ?? null, contentType: response.headers()["content-type"] ?? null });
    });
    for (const [kind, pattern] of [["mp4", "**/walkthrough.mp4"], ["jpg", "**/walkthrough.jpg"], ["vtt", "**/walkthrough.en.vtt"]]) {
      await real.route(pattern, route => route.fulfill({ path: assets[kind], contentType: { mp4: "video/mp4", jpg: "image/jpeg", vtt: "text/vtt; charset=utf-8" }[kind] }));
    }
    await real.goto(`${pageServer.base}/walkthrough`, { waitUntil: "load" });
    const element = real.locator('video[aria-label="Aftline product walkthrough"]');
    await element.waitFor({ state: "visible" });
    const markup = await element.evaluate(video => ({ controls: video.controls, playsInline: video.playsInline, preload: video.preload,
      poster: video.poster, source: video.querySelector("source")?.getAttribute("src"), sourceType: video.querySelector("source")?.getAttribute("type"),
      track: video.querySelector("track")?.getAttribute("src"), trackKind: video.querySelector("track")?.getAttribute("kind"),
      trackLang: video.querySelector("track")?.getAttribute("srclang"), trackDefault: video.querySelector("track")?.hasAttribute("default") }));
    measurements.walkthroughPage = { url: `${pageServer.base}/walkthrough`, markup, ...(await real.evaluate(playScript, {
      video: await element.elementHandle(), src: "/walkthrough.mp4", poster: "/walkthrough.jpg", captions: cues, playSeconds })) };
    measurements.walkthroughPage.requests = pageRequests;
    await real.screenshot({ path: join(outDir, "measure", "walkthrough-page.png") });
    measurements.checks.walkthroughPage = {
      markupKeepsTheTestedAttributes: markup.controls && markup.source === "/walkthrough.mp4" && markup.sourceType === "video/mp4" &&
        new URL(markup.poster).pathname === "/walkthrough.jpg" && markup.track === "/walkthrough.en.vtt" && markup.trackKind === "captions" && markup.trackLang === "en" && markup.trackDefault === true,
      durationMatchesVideoStream: Math.abs(measurements.walkthroughPage.duration - Number(videoStream.duration)) < 0.05,
      size1440x900: measurements.walkthroughPage.videoWidth === 1440 && measurements.walkthroughPage.videoHeight === 900,
      captionsLoaded: measurements.walkthroughPage.track?.cues === cues,
      assetsServed: pageRequests.filter(request => ["/walkthrough.mp4", "/walkthrough.jpg", "/walkthrough.en.vtt"].includes(request.url)).length === 3 &&
        pageRequests.every(request => [200, 206].includes(request.status)),
    };
    await pageServer.stop();
    pageServer = undefined;
  }
} finally {
  await browser?.close();
  if (pageServer) await pageServer.stop();
  await staticServer.stop();
}
measurements.browser = playwright ? { executablePath: playwright.chromium.executablePath(), version: browserVersion } : undefined;
measurements.allChecksPass = Object.values(measurements.checks).every(group => Object.values(group).every(value => value !== false));
writeFileSync(join(outDir, "measurements.json"), JSON.stringify(measurements, null, 2) + "\n");
console.log(`video ${measurements.video.codec_name} ${measurements.video.profile} ${measurements.video.width}x${measurements.video.height} ${measurements.video.pix_fmt} ${measurements.video.r_frame_rate}: ${measurements.frames.count} frames, ${measurements.frames.durationSeconds.toFixed(3)} s, ${Number(measurements.video.bit_rate).toLocaleString("en-US")} b/s`);
console.log(`audio ${measurements.audio.codec_name} ${measurements.audio.sample_rate} Hz ${measurements.audio.channels} ch ${measurements.audio.bit_rate} b/s, ${measurements.audio.decodedSeconds.toFixed(3)} s`);
console.log(`file ${measurements.container.size} bytes, ${measurements.container.bit_rate} b/s, faststart ${measurements.faststart.moovBeforeMdat} (${measurements.faststart.boxes.join(" ")})`);
console.log(`frames: interval histogram ${JSON.stringify(measurements.frames.intervalTicksHistogram)}, largest deviation ${measurements.frames.largestDeviationMs.toFixed(3)} ms`);
console.log(`poster: baseline ${measurements.checks.poster.baselineJpeg}, 4:4:4 ${measurements.checks.poster.yuv444}, full range ${measurements.checks.poster.fullRange}, ${measurements.poster.bytes} bytes`);
if (measurements.sync?.scenes?.length) for (const scene of measurements.sync.scenes) {
  const db = value => value === undefined ? "n/a" : `${typeof value === "number" ? value.toFixed(1) : value} dB`;
  console.log(`sync ${scene.scene.padEnd(18)} frame ${String(scene.firstFrame).padStart(5)}  onset planned ${scene.plannedOnsetSeconds.toFixed(3)} measured ${scene.measuredOnsetSeconds.toFixed(3)}  ${scene.deltaMs >= 0 ? "+" : ""}${scene.deltaMs.toFixed(1)} ms (${scene.deltaFrames >= 0 ? "+" : ""}${scene.deltaFrames.toFixed(2)} frames)  ${scene.withinOneFrame ? "within one frame" : "OUT OF SYNC"}  picture vs own first frame ${db(scene.frameAtSceneStartVsSegmentFirstFrameDb)}, vs previous last frame ${db(scene.frameAtSceneStartVsPreviousSceneLastFrameDb)}${scene.note ? "  (" + scene.note + ")" : ""}`);
}
console.log(`playback: duration ${measurements.playback.duration}, ${measurements.playback.videoWidth}x${measurements.playback.videoHeight}, track ${measurements.playback.track?.kind}/${measurements.playback.track?.language} "${measurements.playback.track?.label}" mode ${measurements.playback.track?.mode}, ${measurements.playback.track?.cues} cues; played to ${measurements.playback.playback?.reachedSeconds?.toFixed(2)} s, frames ${JSON.stringify(measurements.playback.playback?.quality)}, audio max rms inside first cue ${measurements.playback.playback?.audioRmsInsideFirstCue?.toFixed(4)}, before first cue ${measurements.playback.playback?.audioRmsBeforeFirstCue}`);
if (measurements.walkthroughPage) console.log(`walkthrough page: duration ${measurements.walkthroughPage.duration}, ${measurements.walkthroughPage.videoWidth}x${measurements.walkthroughPage.videoHeight}, ${measurements.walkthroughPage.track?.cues} cues, requests ${measurements.walkthroughPage.requests.map(request => `${request.url.split("/").pop()} ${request.status}${request.range ? ` range ${request.range}` : ""}`).join("; ")}`);
console.log(`checks: ${Object.entries(measurements.checks).map(([group, checks]) => `${group} {${Object.entries(checks).map(([key, value]) => `${key}: ${value}`).join(", ")}}`).join("; ")}`);
console.log(measurements.allChecksPass ? "all checks pass" : "SOME CHECKS FAIL");
if (!measurements.allChecksPass) process.exitCode = 1;
