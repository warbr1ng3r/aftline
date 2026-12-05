// narrate.mjs — the narration of the walkthrough: one audio file per sentence, the timeline, and the captions.
//
//   fnm exec --using 26.14.0 -- node scripts/walkthrough/narrate.mjs <script.json> <outDir> [--max-seconds 80] [--no-repeat-check]
//
// <script.json> names the voice and the scenes; every scene holds its sentences in order:
//   { "voice": "Samantha",
//     "leadIn": 0.28, "sceneLeadIn": 0.26, "gap": 0.13, "hold": 0.46, "fps": 30,
//     "scenes": [ { "id": "verified", "hold": 0.46,
//       "sentences": [ "One sentence.", { "caption": "BTC is read as letters.", "say": "B T C is read as letters." } ] } ] }
// A sentence is the caption text, or an object whose "caption" is shown and whose "say" is spoken.
// Times follow the old recording (public/walkthrough.en.vtt): the first sentence starts 0.28 s after the first frame,
// the first sentence of every later scene starts 0.26 s after the scene's first frame, two sentences of one scene
// are 0.13 s apart, and a scene holds for 0.46 s after its last sentence. A scene's length is rounded to whole frames.
// Each cue starts when its sentence's audio starts and ends when the audio ends, as in the old file.
//
// What it does, per sentence: `say -v <voice> -o <n>.aiff "<text>"` (no -r unless "rate" is given: the old narration is
// Samantha at her default rate of 175; see the report for the measurement), the same command a second time to prove
// the output is byte-identical, then ffmpeg to 48 kHz mono PCM. Durations count samples; the first sound of each file
// is located at -40 dBFS. Everything is mixed sample-exactly into narration.wav, whose length is the video's.
//
// Writes to <outDir>: say/<n>.aiff, sentences/<n>-<scene>.wav, narration.wav, timeline.json, walkthrough.en.vtt.
// timeline.json is the input of capture.mjs and assemble.mjs: scenes with their first frame and frame count, and
// sentences with start, end, duration and onset. Stops with an error when a voice is not installed (say falls back to
// the default voice without a message), when a repeated synthesis differs, or when the result is longer than
// --max-seconds (default 80). Requires say, ffmpeg and ffprobe (/opt/homebrew/bin).
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { one, parseArgs } from "./lib/args.mjs";

const run = promisify(execFile);
const FFMPEG = process.env.FFMPEG ?? "/opt/homebrew/bin/ffmpeg";
const FFPROBE = process.env.FFPROBE ?? "/opt/homebrew/bin/ffprobe";
const SAMPLE_RATE = 48_000;
const { positional, flags, values } = parseArgs(process.argv.slice(2), { value: ["--max-seconds"], number: ["--max-seconds"] });
const maxSeconds = one(values, "--max-seconds", "80");
const repeatCheck = !flags.includes("--no-repeat-check");
const [scriptFile, outDirArg] = positional;
if (!scriptFile || !outDirArg) {
  console.error("Usage: node scripts/walkthrough/narrate.mjs <script.json> <outDir> [--max-seconds 80] [--no-repeat-check]");
  process.exit(2);
}
const script = JSON.parse(readFileSync(resolve(scriptFile), "utf8"));
const outDir = resolve(outDirArg);
const fps = script.fps ?? 30;
const leadIn = script.leadIn ?? 0.28;
const sceneLeadIn = script.sceneLeadIn ?? 0.26;
const gap = script.gap ?? 0.13;
const defaultHold = script.hold ?? 0.46;
if (!script.scenes?.length) throw new Error("The script has no scenes.");
for (const [index, scene] of script.scenes.entries()) {
  if (!/^[a-z0-9-]+$/.test(scene.id ?? "")) throw new Error(`Scene ${index + 1} needs an id of lower-case letters, digits and dashes.`);
  if (!scene.sentences?.length) throw new Error(`Scene ${scene.id} has no sentences.`);
}

// The voice must be installed under exactly this name: say exits 0 with the default voice for an unknown name.
const installed = execFileSync("say", ["-v", "?"], { encoding: "utf8" }).split("\n").map(line => /^(.+?)\s{2,}[a-z]{2}_[A-Z]{2}\s/.exec(line)?.[1])
  .filter(Boolean);
const voice = script.voice ?? "Samantha";
if (!installed.includes(voice)) throw new Error(`Voice "${voice}" is not installed. Installed English voices: ${installed.filter(name => /Samantha|Daniel|Karen|Moira|Tessa|Rishi|Fred|Kathy|Ralph|Junior|Albert/.test(name)).join(", ")}.`);
const rate = script.rate === undefined || script.rate === null ? undefined : Number(script.rate);
if (rate !== undefined && !(rate >= 1 && rate <= 500)) throw new Error(`rate ${script.rate} is outside 1..500.`);

mkdirSync(join(outDir, "say"), { recursive: true });
mkdirSync(join(outDir, "sentences"), { recursive: true });

function readWavPcm(file) {
  const buffer = readFileSync(file);
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") throw new Error(`${file} is not a WAV file.`);
  let offset = 12, format, data;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (id === "fmt ") format = { channels: buffer.readUInt16LE(offset + 10), sampleRate: buffer.readUInt32LE(offset + 12), bits: buffer.readUInt16LE(offset + 22) };
    if (id === "data") data = buffer.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size + (size % 2);
  }
  if (format?.channels !== 1 || format.bits !== 16 || format.sampleRate !== SAMPLE_RATE || !data) throw new Error(`${file} is not ${SAMPLE_RATE} Hz mono 16-bit PCM.`);
  const samples = new Int16Array(data.buffer, data.byteOffset, data.length >> 1);
  return { samples, duration: samples.length / SAMPLE_RATE };
}

// The first 5 ms window whose level passes -40 dBFS, with the sound staying up for the next 20 ms.
function onsetOf(samples) {
  const window = SAMPLE_RATE / 200;
  const threshold = 10 ** (-40 / 20);
  const level = start => {
    let sum = 0;
    for (let index = start; index < start + window; index++) sum += (samples[index] / 32768) ** 2;
    return Math.sqrt(sum / window);
  };
  for (let start = 0; start + 5 * window <= samples.length; start += window) {
    if (level(start) < threshold) continue;
    let held = true;
    for (let next = 1; next < 5; next++) if (level(start + next * window) < threshold / 4) held = false;
    if (held) return start / SAMPLE_RATE;
  }
  return null;
}

const stamp = seconds => {
  const total = Math.round(seconds * 1000);
  const pad = (value, length = 2) => String(value).padStart(length, "0");
  return `${pad(Math.floor(total / 3_600_000))}:${pad(Math.floor(total / 60_000) % 60)}:${pad(Math.floor(total / 1000) % 60)}.${pad(total % 1000, 3)}`;
};
const words = text => text.trim().split(/\s+/).filter(Boolean).length;

const sentences = [];
const scenes = [];
let frame = 0;
for (const [sceneIndex, scene] of script.scenes.entries()) {
  const hold = scene.hold ?? defaultHold;
  const sceneSentences = [];
  for (const [index, entry] of scene.sentences.entries()) {
    const caption = typeof entry === "string" ? entry : entry.caption;
    const spoken = typeof entry === "string" ? entry : (entry.say ?? entry.caption);
    if (!caption?.trim() || !spoken?.trim()) throw new Error(`Scene ${scene.id}, sentence ${index + 1} is empty.`);
    const number = String(sentences.length + 1).padStart(2, "0");
    const aiff = join(outDir, "say", `${number}.aiff`);
    const sayArgs = output => ["-v", voice, ...(rate === undefined ? [] : ["-r", String(rate)]), "-o", output, "--", spoken];
    await run("say", sayArgs(aiff));
    const first = createHash("sha256").update(readFileSync(aiff)).digest("hex");
    if (repeatCheck) {
      const again = join(outDir, "say", `${number}-again.aiff`);
      await run("say", sayArgs(again));
      const second = createHash("sha256").update(readFileSync(again)).digest("hex");
      if (first !== second) throw new Error(`say produced different audio for sentence ${number} ("${caption}").`);
      rmSync(again);
    }
    const file = join(outDir, "sentences", `${number}-${scene.id}.wav`);
    await run(FFMPEG, ["-v", "error", "-y", "-i", aiff, "-ac", "1", "-ar", String(SAMPLE_RATE), "-c:a", "pcm_s16le", file]);
    const { samples, duration } = readWavPcm(file);
    const onset = onsetOf(samples);
    sceneSentences.push({ index: sentences.length + 1, scene: scene.id, caption, say: spoken, file, duration, onset, words: words(caption), sha256: first });
    sentences.push(sceneSentences.at(-1));
  }
  const narration = sceneSentences.reduce((sum, sentence) => sum + sentence.duration, 0) + gap * (sceneSentences.length - 1);
  const seconds = (sceneIndex === 0 ? leadIn : sceneLeadIn) + narration + hold;
  const startFrame = frame;
  const frames = Math.round(seconds * fps);
  const start = startFrame / fps;
  let cursor = start + (sceneIndex === 0 ? leadIn : sceneLeadIn);
  for (const sentence of sceneSentences) {
    sentence.start = cursor;
    sentence.end = cursor + sentence.duration;
    cursor = sentence.end + gap;
  }
  scenes.push({ id: scene.id, index: sceneIndex, startFrame, frames, start, end: (startFrame + frames) / fps, seconds,
    narrationSeconds: narration, hold, sentences: sceneSentences.map(sentence => sentence.index) });
  frame += frames;
}
const totalFrames = frame;
const duration = totalFrames / fps;

// The mix: one silent track of the video's length with every sentence copied in at its cue start.
const mix = new Int16Array(totalFrames * SAMPLE_RATE / fps);
for (const sentence of sentences) {
  const { samples } = readWavPcm(sentence.file);
  const offset = Math.round(sentence.start * SAMPLE_RATE);
  mix.set(samples, offset);
}
const wav = Buffer.alloc(44 + mix.byteLength);
wav.write("RIFF", 0); wav.writeUInt32LE(36 + mix.byteLength, 4); wav.write("WAVE", 8); wav.write("fmt ", 12);
wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(SAMPLE_RATE, 24);
wav.writeUInt32LE(SAMPLE_RATE * 2, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36);
wav.writeUInt32LE(mix.byteLength, 40); Buffer.from(mix.buffer, mix.byteOffset, mix.byteLength).copy(wav, 44);
writeFileSync(join(outDir, "narration.wav"), wav);

// The captions in the format of the old file: "WEBVTT", a blank line, then "start --> end" and the text of every cue.
const vtt = "WEBVTT\n\n" + sentences.map(sentence => `${stamp(sentence.start)} --> ${stamp(sentence.end)}\n${sentence.caption}\n`).join("\n");
writeFileSync(join(outDir, "walkthrough.en.vtt"), vtt);

const spokenSeconds = sentences.reduce((sum, sentence) => sum + sentence.duration, 0);
const wordCount = sentences.reduce((sum, sentence) => sum + sentence.words, 0);
const pace = { words: wordCount, spokenSeconds, wordsPerSecond: wordCount / spokenSeconds, wordsPerMinute: wordCount / spokenSeconds * 60 };
const reference = { words: 169, spokenSeconds: 61.704, wordsPerSecond: 169 / 61.704, wordsPerMinute: 169 / 61.704 * 60,
  source: "public/walkthrough.en.vtt as committed in 60c5d30: 15 cues, Samantha at the default rate (175)" };
const timeline = { video: { id: script.id ?? "walkthrough", fps, width: 1440, height: 900, frames: totalFrames, duration },
  voice, rate: rate ?? "default (175 for Samantha)", sayRepeatCheck: repeatCheck, leadIn, sceneLeadIn, gap, hold: defaultHold,
  pace, referencePace: reference, scenes, sentences };
writeFileSync(join(outDir, "timeline.json"), JSON.stringify(timeline, null, 2) + "\n");

console.log(`voice ${voice}${rate === undefined ? "" : ` at ${rate}`} · ${sentences.length} sentences · ${wordCount} words in ${spokenSeconds.toFixed(3)} s = ${pace.wordsPerMinute.toFixed(0)} words/min (old narration ${reference.wordsPerMinute.toFixed(0)})`);
for (const scene of scenes) {
  console.log(`${scene.id.padEnd(18)} ${String(scene.startFrame).padStart(5)}–${String(scene.startFrame + scene.frames - 1).padStart(5)}  ${scene.seconds.toFixed(3)} s  ${scene.frames} frames  ${scene.sentences.length} sentence(s)`);
}
for (const sentence of sentences) {
  console.log(`  ${String(sentence.index).padStart(2)} ${stamp(sentence.start)} --> ${stamp(sentence.end)}  ${sentence.duration.toFixed(3)} s  onset ${sentence.onset === null ? "none" : `${(sentence.onset * 1000).toFixed(0)} ms`}  ${sentence.caption}`);
}
console.log(`video ${duration.toFixed(3)} s = ${totalFrames} frames at ${fps} fps; wrote ${outDir}`);
if (duration > maxSeconds) {
  console.error(`Longer than the ${maxSeconds} s budget by ${(duration - maxSeconds).toFixed(3)} s.`);
  process.exit(1);
}
