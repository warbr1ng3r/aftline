// assemble.mjs — joins the captured segments and the narration into the walkthrough files.
//
//   fnm exec --using 26.14.0 -- node scripts/walkthrough/assemble.mjs <segmentsDir> <narrationDir> <outDir>
//        [--name walkthrough] [--poster <png>] [--crf 20] [--max-bytes 8000000] [--audio-bitrate 100k] [--no-measure]
//        [--checkout <dir>] [--port 3187]
//
// <segmentsDir> is the output of capture.mjs (segments/<scene>.mkv, capture.json, stills/), <narrationDir> the output
// of narrate.mjs (timeline.json, narration.wav, walkthrough.en.vtt). The scenes of the timeline are joined in order.
//
// What it does:
// 1. Checks every segment against the timeline with ffprobe: h.264, 1440 x 900, 30 fps, exactly the scene's frames.
// 2. Encodes once, from the lossless segments and the PCM narration, into <outDir>/<name>.mp4:
//      -c:v libx264 -preset slow -crf 20 -profile:v high -level:v 4.0 -pix_fmt yuv420p -g 60 -r 30
//      -c:a aac -b:a 100k -ac 1 -ar 48000, -movflags +faststart
//    (the old file: High profile level 40, yuv420p, AAC mono 92.8 kb/s; ffmpeg's AAC encoder stays below the rate it
//    is asked for on speech, and 100k gave 92.2 kb/s on the proof narration where 92k gave 85.2 kb/s). The default
//    CRF is 20: on the 67.8 s rehearsal (rehearsal/) CRF 18, 20, 21 and 22 gave 7.28, 6.62, 6.31 and 6.02 MB while
//    the SSIM of the five smallest texts against the lossless frames moved by less than 0.002. If the file is larger
//    than --max-bytes it is encoded again with the next higher CRF, up to three times; the CRF used is written to
//    assembly.json.
// 3. Extracts <outDir>/<name>.jpg, the poster, from --poster (a PNG still of capture.mjs, e.g. stills/poster.png; the
//    default is stills/poster.png): a baseline JPEG, 1440 x 900, 4:4:4, full range, encoded with -q:v 1 and then 2, 3,
//    4 until it fits in 201,807 bytes (the size of the poster as committed in 60c5d30). It stops without a poster when
//    none does.
// 4. Copies the captions to <outDir>/<name>.en.vtt.
// 5. Measures its own output with measure.mjs (unless --no-measure) and writes <outDir>/measurements.json.
//    With --checkout the playback check also loads the real /walkthrough page of that build with these files in place
//    of public/walkthrough.* (a server for the check is started on --port or a free port of 3185..3190).
//
// Writes <outDir>/<name>.mp4, <name>.jpg, <name>.en.vtt, assembly.json and measurements.json.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { one, parseArgs } from "./lib/args.mjs";

const FFMPEG = process.env.FFMPEG ?? "/opt/homebrew/bin/ffmpeg";
const FFPROBE = process.env.FFPROBE ?? "/opt/homebrew/bin/ffprobe";
const here = dirname(fileURLToPath(import.meta.url));
const { positional, flags, values } = parseArgs(process.argv.slice(2), {
  value: ["--name", "--poster", "--crf", "--max-bytes", "--audio-bitrate", "--checkout", "--port"],
  number: ["--crf", "--max-bytes", "--port"] });
const [segmentsDirArg, narrationDirArg, outDirArg] = positional;
if (!segmentsDirArg || !narrationDirArg || !outDirArg) {
  console.error("Usage: node scripts/walkthrough/assemble.mjs <segmentsDir> <narrationDir> <outDir> [--name walkthrough] [--poster <png>] [--crf 20] [--max-bytes 8000000] [--audio-bitrate 100k] [--no-measure] [--checkout <dir>] [--port <n>]");
  process.exit(2);
}
const segmentsDir = resolve(segmentsDirArg);
const narrationDir = resolve(narrationDirArg);
const outDir = resolve(outDirArg);
const name = one(values, "--name", "walkthrough");
if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`--name must be lower-case letters, digits and dashes: ${name}`);
const timeline = JSON.parse(readFileSync(join(narrationDir, "timeline.json"), "utf8"));
const capture = JSON.parse(readFileSync(join(segmentsDir, "capture.json"), "utf8"));
const POSTER_BYTES = 201_807;
const maxBytes = one(values, "--max-bytes", 8_000_000);
const audioBitrate = one(values, "--audio-bitrate", "100k");
mkdirSync(outDir, { recursive: true });

const ffmpeg = (args, { check = true } = {}) => {
  const run = spawnSync(FFMPEG, ["-hide_banner", "-nostats", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (check && run.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} exited with ${run.status}:\n${run.stderr.slice(-2_000)}`);
  return run;
};
const probe = file => JSON.parse(execFileSync(FFPROBE, ["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
  { encoding: "utf8", maxBuffer: 1 << 28 }));
const sha256 = file => createHash("sha256").update(readFileSync(file)).digest("hex");
const video = timeline.video;

// ---- 1. Every scene has its segment, with exactly its frames ----
const captured = new Map(capture.scenes.map(scene => [scene.id, scene]));
const segments = [];
for (const scene of timeline.scenes) {
  const file = join(segmentsDir, "segments", `${scene.id}.mkv`);
  if (!existsSync(file)) throw new Error(`No segment for scene ${scene.id}: ${file}`);
  const stream = probe(file).streams.find(item => item.codec_type === "video");
  // Matroska stores no frame count in its header; the packets are counted from the index.
  const packets = Number(execFileSync(FFPROBE, ["-v", "error", "-select_streams", "v:0", "-count_packets", "-show_entries",
    "stream=nb_read_packets", "-of", "csv=p=0", file], { encoding: "utf8" }).trim());
  const problems = [];
  if (stream.codec_name !== "h264") problems.push(`codec ${stream.codec_name}`);
  if (Number(stream.width) !== video.width || Number(stream.height) !== video.height) problems.push(`${stream.width}x${stream.height}`);
  if (stream.avg_frame_rate !== `${video.fps}/1`) problems.push(`frame rate ${stream.avg_frame_rate}`);
  if (packets !== scene.frames) problems.push(`${packets} frames, the timeline has ${scene.frames}`);
  if (captured.get(scene.id)?.frames !== scene.frames) problems.push("capture.json does not agree with the timeline");
  if (problems.length) throw new Error(`Segment of ${scene.id}: ${problems.join("; ")}.`);
  // The encoded pictures, without the container's metadata: equal for two runs that captured the same frames.
  const streamHash = ffmpeg(["-v", "error", "-i", file, "-map", "0:v:0", "-c", "copy", "-f", "hash", "-hash", "sha256", "-"])
    .stdout.trim().replace(/^SHA256=/, "");
  segments.push({ id: scene.id, file, frames: scene.frames, startFrame: scene.startFrame, picturesSha256: streamHash });
}
const totalFrames = segments.reduce((sum, segment) => sum + segment.frames, 0);
if (totalFrames !== video.frames) throw new Error(`The scenes hold ${totalFrames} frames, the timeline ${video.frames}.`);
const narration = join(narrationDir, "narration.wav");
const captions = join(narrationDir, "walkthrough.en.vtt");
if (!existsSync(narration) || !existsSync(captions)) throw new Error(`${narrationDir} has no narration.wav and walkthrough.en.vtt.`);
const listFile = join(outDir, "concat.txt");
writeFileSync(listFile, segments.map(segment => `file '${segment.file.replace(/'/g, "'\\''")}'`).join("\n") + "\n");

// ---- 2. One encode of all segments and the narration ----
const mp4 = join(outDir, `${name}.mp4`);
const assembly = { name, segments, video: { ...video }, audio: { codec: "aac", bitrate: audioBitrate, channels: 1, sampleRate: 48_000 },
  maxBytes, attempts: [] };
let crf = one(values, "--crf", 20);
let bytes;
for (let attempt = 0; attempt < 3; attempt++) {
  const args = ["-y", "-f", "concat", "-safe", "0", "-i", listFile, "-i", narration, "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p",
    "-g", String(video.fps * 2), "-r", String(video.fps), "-x264-params", `keyint=${video.fps * 2}:min-keyint=${video.fps}`,
    "-c:a", "aac", "-b:a", audioBitrate, "-ac", "1", "-ar", "48000", "-movflags", "+faststart", mp4];
  const started = Date.now();
  ffmpeg(args);
  bytes = readFileSync(mp4).length;
  assembly.attempts.push({ crf, bytes, wallClockSeconds: (Date.now() - started) / 1000 });
  console.log(`crf ${crf}: ${bytes.toLocaleString("en-US")} bytes in ${assembly.attempts.at(-1).wallClockSeconds.toFixed(1)} s${bytes > maxBytes ? " (over the budget)" : ""}`);
  if (bytes <= maxBytes) break;
  crf += 1;
}
if (bytes > maxBytes) throw new Error(`${mp4} is ${bytes.toLocaleString("en-US")} bytes, more than the ${maxBytes.toLocaleString("en-US")} allowed even at crf ${crf}.`);
assembly.crf = crf;
assembly.mp4 = { file: mp4, bytes, sha256: sha256(mp4) };

// ---- 3. The poster ----
const still = one(values, "--poster", join(segmentsDir, "stills", "poster.png"));
if (!existsSync(still)) throw new Error(`No poster frame: ${still} does not exist. Name a still of the storyboard or pass --poster.`);
const jpg = join(outDir, `${name}.jpg`);
// SOF0 is a baseline frame; three components with equal sampling factors are 4:4:4.
function jpegFacts(bytes) {
  let offset = 2;
  while (offset + 4 <= bytes.length && bytes[offset] === 0xff) {
    const marker = bytes[offset + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
    const size = bytes.readUInt16BE(offset + 2);
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      const components = bytes[offset + 9];
      return { baseline: marker === 0xc0, progressive: marker === 0xc2, marker, width: bytes.readUInt16BE(offset + 7),
        height: bytes.readUInt16BE(offset + 5), components, sampling: samplingFactors(bytes, offset, components) };
    }
    offset += 2 + size;
  }
  throw new Error("Not a JPEG frame.");
}
// Sampling factors of a JPEG are relative to the largest one. The committed poster (181,001 bytes) and the old one
// (201,807 bytes) both carry 1x2 for all three components, which is 4:4:4; normalised it reads 1x1 for each.
function samplingFactors(bytes, offset, components) {
  const factors = Array.from({ length: components }, (_, index) => {
    const sampling = bytes[offset + 11 + index * 3];
    return [sampling >> 4, sampling & 15];
  });
  const most = [Math.max(...factors.map(([horizontal]) => horizontal)), Math.max(...factors.map(([, vertical]) => vertical))];
  return factors.map(([horizontal, vertical]) => `${most[0] / horizontal}x${most[1] / vertical}`);
}
const poster = { source: still, attempts: [] };
let chosen;
for (const quality of [1, 2, 3, 4]) {
  ffmpeg(["-v", "error", "-y", "-i", still, "-q:v", String(quality), "-pix_fmt", "yuv444p", "-color_range", "pc", "-frames:v", "1", jpg]);
  const data = readFileSync(jpg);
  const facts = jpegFacts(data);
  poster.attempts.push({ quality, bytes: data.length, ...facts });
  if (!facts.baseline || facts.components !== 3 || facts.sampling.some(sampling => sampling !== "1x1") ||
      facts.width !== video.width || facts.height !== video.height) throw new Error(`The JPEG encoder left the poster's format: ${JSON.stringify(facts)}`);
  if (data.length <= POSTER_BYTES) { chosen = quality; break; }
}
if (chosen === undefined) throw new Error(`No JPEG between -q:v 1 and 4 fits in ${POSTER_BYTES.toLocaleString("en-US")} bytes:\n${JSON.stringify(poster.attempts)}`);
const posterRange = execFileSync(FFPROBE, ["-v", "error", "-show_entries", "stream=color_range,pix_fmt,profile", "-of", "csv=p=0", jpg], { encoding: "utf8" }).trim();
if (!/pc/.test(posterRange)) throw new Error(`The poster's colour range is ${posterRange}, not pc (full).`);
assembly.poster = { file: jpg, quality: chosen, bytes: readFileSync(jpg).length, budget: POSTER_BYTES, sha256: sha256(jpg), source: still, probe: posterRange, attempts: poster.attempts };

// ---- 4. The captions ----
const vtt = join(outDir, `${name}.en.vtt`);
copyFileSync(captions, vtt);
const captionText = readFileSync(vtt, "utf8");
if (!captionText.startsWith("WEBVTT\n\n")) throw new Error("The captions do not start with WEBVTT and a blank line.");
assembly.captions = { file: vtt, cues: captionText.split("\n\n").length - 1, sha256: sha256(vtt) };
if (assembly.captions.cues !== timeline.sentences.length) throw new Error(`${assembly.captions.cues} cues for ${timeline.sentences.length} sentences.`);
writeFileSync(join(outDir, "assembly.json"), JSON.stringify(assembly, null, 2) + "\n");
console.log(`${mp4}: ${video.width}x${video.height}, ${totalFrames} frames, ${(totalFrames / video.fps).toFixed(3)} s, ${bytes.toLocaleString("en-US")} bytes, crf ${crf}`);
console.log(`${jpg}: ${video.width}x${video.height}, baseline 4:4:4 full range, -q:v ${chosen}, ${assembly.poster.bytes.toLocaleString("en-US")} of ${POSTER_BYTES.toLocaleString("en-US")} bytes`);
console.log(`${vtt}: ${assembly.captions.cues} cues`);

// ---- 5. The measurement of the files just written ----
if (!flags.includes("--no-measure")) {
  const measureArgs = [join(here, "measure.mjs"), outDir, "--name", name, "--timeline", join(narrationDir, "timeline.json"), "--segments", segmentsDir];
  if (values["--checkout"]) measureArgs.push("--checkout", values["--checkout"]);
  if (values["--port"]) measureArgs.push("--port", String(values["--port"]));
  const run = spawnSync(process.execPath, measureArgs, { stdio: "inherit" });
  if (run.status !== 0) throw new Error(`measure.mjs exited with ${run.status}.`);
}
