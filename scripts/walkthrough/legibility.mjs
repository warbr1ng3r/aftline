// legibility.mjs — crops (2x) of the smallest text of a recorded clip next to the same kind of text in an older video.
//
//   fnm exec --using 26.14.0 -- node scripts/walkthrough/legibility.mjs <clip.mp4> <outDir> --timeline <timeline.json>
//        --stills <captureDir>/stills [--old <older.mp4>] [--regions <regions.json>]
//
// For every region one frame of the clip is decoded: the frame at "at" seconds of the scene "scene" of the timeline
// (30 frames a second). The region's box [x, y, width, height] in viewport pixels is cropped and enlarged 2x (nearest
// neighbour, so the encoded pixels stay visible) and written as <outDir>/legibility-<name>-new.png. With --old the older
// video's frame at the region's "time" is cropped the same way (-old.png) and both are stacked in one image, old above
// new (-old-top_new-bottom.png); a region without "old" has no counterpart in that video. With --stills (the stills of
// capture.mjs, one per scene named after it and taken at the region's "at") the new crop is also compared with the
// lossless still of the same frame: SSIM and PSNR. For every crop a reference-free sharpness number is written: the
// variance of the Laplacian of the green channel, which rises with crisp edges and falls with blur.
// The regions are those of the comparison page, the venue card and the evidence journal as laid out on 2026-12-05
// (DEFAULT_REGIONS); --regions replaces them with a JSON file holding an array of the same objects.
// Decoded frames and 1x crops are kept in <outDir>/legibility-work/. Writes <outDir>/legibility.json with the numbers.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { one, parseArgs } from "./lib/args.mjs";

const FFMPEG = process.env.FFMPEG ?? "/opt/homebrew/bin/ffmpeg";
const { positional, values } = parseArgs(process.argv.slice(2), { value: ["--old", "--timeline", "--stills", "--regions"] });
const [clipArg, outDirArg] = positional;
if (!clipArg || !outDirArg || !values["--timeline"]) {
  console.error("Usage: node scripts/walkthrough/legibility.mjs <clip.mp4> <outDir> --timeline <timeline.json> --stills <dir> [--old <older.mp4>] [--regions <regions.json>]");
  process.exit(2);
}
const clip = resolve(clipArg);
const outDir = resolve(outDirArg);
const old = values["--old"] ? resolve(values["--old"]) : undefined;
const timeline = JSON.parse(readFileSync(resolve(values["--timeline"]), "utf8"));
const fps = timeline.video.fps ?? 30;
const stills = values["--stills"] ? resolve(values["--stills"]) : undefined;
const regionsFile = values["--regions"] ? resolve(values["--regions"]) : undefined;
mkdirSync(outDir, { recursive: true });
const scratch = join(outDir, "legibility-work");
mkdirSync(scratch, { recursive: true });

// The older video shows the comparison page of an earlier build: the top of the page has the same layout, so the
// eyebrow is at the same place; its venue card has no "Price change" row, so its lower rows sit higher. It has no
// evidence journal and no hypothetical note.
const DEFAULT_REGIONS = [
  { name: "eyebrow-11.7px", scene: "intro", at: 0.6, box: [108, 84, 200, 22], old: { time: 1.0, box: [108, 84, 200, 22] } },
  { name: "note-14px", scene: "intro", at: 0.6, box: [108, 182, 480, 20] },
  { name: "prices-16px", scene: "verified", at: 9.3, box: [126, 306, 200, 44], old: { time: 25.0, box: [120, 682, 588, 26] } },
  { name: "proof-links-12.5px", scene: "verified", at: 9.3, box: [124, 500, 300, 130], old: { time: 25.0, box: [120, 801, 440, 70] } },
  { name: "journal-links-11px", scene: "evidence", at: 6.9, box: [510, 120, 240, 70] },
  { name: "journal-labels-12px", scene: "evidence", at: 6.9, box: [86, 92, 200, 56] },
];
const REGIONS = regionsFile ? JSON.parse(readFileSync(regionsFile, "utf8")) : DEFAULT_REGIONS;
const startFrame = scene => {
  const found = timeline.scenes.find(entry => entry.id === scene);
  if (!found) throw new Error(`The timeline has no scene ${scene}.`);
  return found.startFrame;
};
for (const region of REGIONS) region.frame = startFrame(region.scene) + Math.round(region.at * fps);

const run = (args) => {
  const result = spawnSync(FFMPEG, ["-hide_banner", "-nostats", ...args], { encoding: "utf8", maxBuffer: 1 << 28 });
  if (result.status !== 0) throw new Error(`ffmpeg ${args.join(" ")} exited with ${result.status}:\n${result.stderr.slice(-1_200)}`);
  return result.stderr;
};
const decoded = {};
for (const frame of new Set(REGIONS.map(region => region.frame))) {
  const file = join(scratch, `.frame-${frame}.png`);
  run(["-v", "error", "-y", "-i", clip, "-vf", `select=eq(n\\,${frame})`, "-frames:v", "1", file]);
  decoded[frame] = file;
}
const oldFrames = {};
if (old) for (const time of new Set(REGIONS.map(region => region.old?.time).filter(Boolean))) {
  const file = join(scratch, `.old-${time}.png`);
  run(["-v", "error", "-y", "-ss", String(time), "-i", old, "-frames:v", "1", file]);
  oldFrames[time] = file;
}
const cropArgs = (box, enlarge) => [`-vf`, enlarge ? `crop=${box[2]}:${box[3]}:${box[0]}:${box[1]},scale=iw*2:ih*2:flags=neighbor` : `crop=${box[2]}:${box[3]}:${box[0]}:${box[1]}`, "-frames:v", "1"];
const rawRgb = file => execFileSync(FFMPEG, ["-v", "error", "-i", file, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1 << 28 });
// The variance of the 4-neighbour Laplacian of the green channel.
function sharpness(file, box) {
  const data = rawRgb(file);
  const width = box[2], height = box[3];
  if (width * height * 3 !== data.length) throw new Error(`${file} is not ${width}x${height}.`);
  const green = (x, y) => data[(y * width + x) * 3 + 1];
  let sum = 0, sumSquared = 0, count = 0;
  for (let y = 1; y < height - 1; y++) for (let x = 1; x < width - 1; x++) {
    const laplacian = green(x - 1, y) + green(x + 1, y) + green(x, y - 1) + green(x, y + 1) - 4 * green(x, y);
    sum += laplacian; sumSquared += laplacian * laplacian; count++;
  }
  return sumSquared / count - (sum / count) ** 2;
}
const quality = (a, b) => {
  const text = run(["-i", a, "-i", b, "-lavfi", "[0:v][1:v]ssim;[0:v][1:v]psnr", "-frames:v", "1", "-f", "null", "-"]);
  return { ssim: Number(/SSIM .* All:([\d.]+)/.exec(text)?.[1] ?? NaN), psnrDb: Number(/PSNR .* average:([\d.]+)/.exec(text)?.[1] ?? NaN) };
};
const fixed = number => Number.isFinite(number) ? number.toFixed(4) : String(number);

const report = { clip, old, timeline: resolve(values["--timeline"]), regionsFile, regions: [] };
for (const region of REGIONS) {
  const entry = { name: region.name, scene: region.scene, atSeconds: region.at, newFrame: region.frame, newSeconds: region.frame / fps, newBox: region.box };
  const newCrop = join(outDir, `legibility-${region.name}-new.png`);
  run(["-v", "error", "-y", "-i", decoded[region.frame], ...cropArgs(region.box, true), newCrop]);
  const newPlain = join(scratch, `.crop-${region.name}-new.png`);
  run(["-v", "error", "-y", "-i", decoded[region.frame], ...cropArgs(region.box, false), newPlain]);
  entry.newSharpness = sharpness(newPlain, region.box);
  if (old && region.old) {
    entry.oldSeconds = region.old.time;
    entry.oldBox = region.old.box;
    const oldCrop = join(outDir, `legibility-${region.name}-old.png`);
    run(["-v", "error", "-y", "-i", oldFrames[region.old.time], ...cropArgs(region.old.box, true), oldCrop]);
    const oldPlain = join(scratch, `.crop-${region.name}-old.png`);
    run(["-v", "error", "-y", "-i", oldFrames[region.old.time], ...cropArgs(region.old.box, false), oldPlain]);
    entry.oldSharpness = sharpness(oldPlain, region.old.box);
    const stacked = join(outDir, `legibility-${region.name}-old-top_new-bottom.png`);
    // The old crop above, a grey line of 8 px, the new crop below; the narrower one is padded with grey on the right.
    const width = Math.max(region.box[2], region.old.box[2]) * 2;
    run(["-v", "error", "-y", "-i", oldCrop, "-i", newCrop, "-filter_complex",
      `[0:v]pad=${width}:ih:0:0:color=0x808080,pad=iw:ih+8:0:0:color=0x808080[top];[1:v]pad=${width}:ih:0:0:color=0x808080[bottom];[top][bottom]vstack=inputs=2[o]`,
      "-map", "[o]", "-frames:v", "1", stacked]);
    entry.stacked = stacked;
  }
  const still = stills ? join(stills, `${region.scene}.png`) : undefined;
  if (still) {
    const referencePlain = join(scratch, `.crop-${region.name}-reference.png`);
    run(["-v", "error", "-y", "-i", still, ...cropArgs(region.box, false), referencePlain]);
    entry.againstLossless = quality(newPlain, referencePlain);
    entry.losslessSharpness = sharpness(referencePlain, region.box);
  }
  report.regions.push(entry);
  console.log(`${region.name.padEnd(20)} new sharpness ${entry.newSharpness.toFixed(0).padStart(6)}${entry.oldSharpness !== undefined ? `  old sharpness ${entry.oldSharpness.toFixed(0).padStart(6)}` : "  old: not in that video"}${entry.losslessSharpness !== undefined ? `  lossless ${entry.losslessSharpness.toFixed(0).padStart(6)}  vs lossless SSIM ${fixed(entry.againstLossless.ssim)} PSNR ${fixed(entry.againstLossless.psnrDb)} dB` : ""}`);
}
writeFileSync(join(outDir, "legibility.json"), JSON.stringify(report, null, 2) + "\n");
console.log(`wrote ${join(outDir, "legibility.json")}`);
