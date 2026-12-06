# Walkthrough video

Records the three files that the [walkthrough page](../../app/walkthrough/page.tsx) plays: `public/walkthrough.mp4`,
`public/walkthrough.jpg` (its poster) and `public/walkthrough.en.vtt` (its captions, one cue per sentence). The video is
1440 x 900, 30 fps, h.264 High with AAC mono, 74 s long, narrated by the macOS voice Samantha. It shows pages of a
production build of this repository: the comparison page of a recorded window (2026-12-04, 06:30 to 06:45 UTC) while a
replay of its countdown closes, what "verified" means, the slide "How Aftline verifies Jupiter", the rejection of a
transaction from another market, the walkthrough page, the reference window that pays $0 + $0, and the evidence journal.
No public provider is asked: every page is static or answered from captured records by the e2e fixture
`tests/browser/fixtures/pinned-catalog.cjs`, which these scripts use unchanged.

## Files

| File | Role |
| --- | --- |
| `walkthrough.narration.json` | The narration: the voice, the timing model and one entry per scene; every sentence is one caption. |
| `walkthrough.storyboard.json` | The scenes: the page, the fixture mode, the badge text, the steps with their durations, the stills, the routes, the device scale factor. |
| `narrate.mjs` | Says the sentences with `say` (each twice; the two audio files must be identical), measures them and writes `narration.wav`, `timeline.json` and `walkthrough.en.vtt`. |
| `capture.mjs` | Records every scene of the storyboard from the build as a lossless 30 fps segment: one PNG screenshot per frame under a paused clock, at 2,228 frames for the ten scenes. Badge and slide are overlays that it injects into the page (`overlays/`). It fails when a phrase of earlier builds (`RETIRED` in the script) is on screen. |
| `assemble.mjs` | Joins the segments and the narration into the three files, within 8 MB, and runs `measure.mjs`. |
| `measure.mjs` | Checks the files: streams, exact frame intervals, audio against the first frame of every scene, poster format and size, MP4 box order, playback in Chromium through the page's own video element and through the real `/walkthrough` page of the build. Exit status 1 when a check fails. |
| `legibility.mjs` | Crops the smallest texts of the clip, enlarged 2x, next to the same texts of the video being replaced, with SSIM and PSNR against the lossless frame. |
| `preloads/live-lead.cjs` | A preload of the recording server only: in the fixture's live mode it starts the server clock 4 s before the close instead of 1 s, so the countdown is visible. |
| `lib/` | The server the scripts start and stop (the build with the fixture, laid out like `pinned-catalog-recovery.spec.ts`), a static file server for the playback check, argument parsing. |

The options and the storyboard schema are documented at the top of each script.

## Requirements

- macOS with `say` (voice "Samantha"), `ffmpeg` and `ffprobe` in `/opt/homebrew/bin` or on the path (`FFMPEG`, `FFPROBE`).
- Node through fnm: every command starts with `fnm exec --using 26.14.0 --`.
- A production build of the checkout: `fnm exec --using 26.14.0 -- pnpm build`. The scripts read `.next` and `node_modules`
  of the repository and never build.
- A directory `<out>` outside the repository for the outputs.
- Ports 3185 to 3190 on 127.0.0.1 for the servers the scripts start and stop.

## Re-record from a checkout

From the repository root, after a build:

    fnm exec --using 26.14.0 -- node scripts/walkthrough/narrate.mjs scripts/walkthrough/walkthrough.narration.json <out>/narration
    fnm exec --using 26.14.0 -- node scripts/walkthrough/capture.mjs scripts/walkthrough/walkthrough.storyboard.json <out>/pass-1 --timeline <out>/narration/timeline.json
    fnm exec --using 26.14.0 -- node scripts/walkthrough/assemble.mjs <out>/pass-1 <out>/narration <out>/pass-1-files --name walkthrough --no-measure
    fnm exec --using 26.14.0 -- node scripts/walkthrough/capture.mjs scripts/walkthrough/walkthrough.storyboard.json <out>/pass-2 --timeline <out>/narration/timeline.json --route "**/walkthrough.jpg=<out>/pass-1-files/walkthrough.jpg" --route "**/walkthrough.mp4=<out>/pass-1-files/walkthrough.mp4" --route "**/walkthrough.en.vtt=<out>/pass-1-files/walkthrough.en.vtt"
    fnm exec --using 26.14.0 -- node scripts/walkthrough/assemble.mjs <out>/pass-2 <out>/narration <out>/walkthrough
    fnm exec --using 26.14.0 -- node scripts/walkthrough/legibility.mjs <out>/walkthrough/walkthrough.mp4 <out>/walkthrough/legibility --timeline <out>/narration/timeline.json --stills <out>/pass-2/stills --old public/walkthrough.mp4
    cp <out>/walkthrough/walkthrough.mp4 <out>/walkthrough/walkthrough.jpg <out>/walkthrough/walkthrough.en.vtt public/

Two capture passes because the walkthrough page shows the poster inside its video element: the first pass serves the
files currently in `public/`, the second pass serves the files of the first pass, so the shipped video shows the shipped
poster. Only the poster changes a frame: with the same poster and a different video or caption file served, the
"recorded" and "reference" scenes come out identical. The poster is the first screen of the last scene, without a
badge; `assemble.mjs` makes it from the still `poster.png` of the capture. Run `legibility.mjs` before the copy:
`--old` is the video being replaced.

The capture does not depend on the time at which it runs. `/walkthrough` is prerendered at build time and `/evidence`
prints fixed window times. In the replay scene's live mode the fixture answers every `Date.now()` of the server from the
captured window; in its other modes the server reads the real time, a day after that window closed, and nothing shown
depends on it: eight captures made between 06:22 and 07:26 UTC on 2026-12-05 gave the same frames whenever the same
files were served, and the four scenes changed last gave the same frames in two captures 5 minutes apart.
The browser clock is paused and advanced one frame per captured frame (`--no-clock` leaves the real clock running, for
a probe only).

A single scene can be recorded again into the same directory with `--scene <id>`; `--scale <n>` overrides the device
scale factor of the storyboard.

## Record the $102 pitch

After building the app, use an absolute output directory. The proof slide reads the saved comparison’s receipt JSON,
so recording it requires access to the finalized Solana and Polygon records. The pitch plays at `/walkthrough?v=102-example`.

    fnm exec --using 26.14.0 -- node scripts/walkthrough/narrate.mjs scripts/walkthrough/pitch-102.narration.json <out>/narration --max-seconds 45
    fnm exec --using 26.14.0 -- node scripts/walkthrough/capture.mjs scripts/walkthrough/pitch-102.storyboard.json <out>/capture --timeline <out>/narration/timeline.json
    fnm exec --using 26.14.0 -- node scripts/walkthrough/assemble.mjs <out>/capture <out>/narration <out>/pitch --name pitch-102
    cp <out>/pitch/pitch-102.mp4 <out>/pitch/pitch-102.jpg <out>/pitch/pitch-102.en.vtt public/

## What is recorded

| Scene | Page | Badge | Frames |
| --- | --- | --- | --- |
| intro | Comparison page of the recorded window, top, then scrolled to the bottom | none | 161 |
| hypothetical | The same page; the tabs Jupiter UP and Jupiter DOWN | none | 141 |
| replay | The window counting down, closed, "Awaiting proof", "Payouts verified" | REPLAY · DEC 4 · 06:30–06:45 UTC, then REPLAY · SAME TAB · AWAITING PROOF, then REPLAY · SAME TAB · PAYOUTS VERIFIED | 239 |
| verified | The venue cards with their proof rows | PAYOUTS VERIFIED · DEC 4 · 06:30–06:45 UTC while the page is at its top | 298 |
| slide | The overlay slide over the verified page | none | 290 |
| rejected | A closing transaction of another market typed into "Jupiter settlement signature" | none (the page is scrolled throughout) | 151 |
| recorded | The walkthrough page, then the recorded window's comparison page | none | 243 |
| reference | The walkthrough page, then `/compare?side=DOWN#opposing-positions` | none | 232 |
| evidence | The evidence journal | EVIDENCE JOURNAL · 48 WINDOWS (the count is read from the page) while the page is at its top | 213 |
| end | The first screen of the recorded window's page: the poster | none | 260 |

The badge sits in the header's indicator slot, where the page shows "Public chain data", and is shown only while the
page is at its top: `capture.mjs` hides it for every captured frame whose scroll position is not 0, so it never covers
content. A badge that comes closer than 12 px to the navigation links fails the capture; the widest badge of this
storyboard, "PAYOUTS VERIFIED · DEC 4 · 06:30–06:45 UTC", is 371 px wide and 494 px from the links at 1440 px.

The replay is a replay: the fixture answers from the captured records of a real window and `preloads/live-lead.cjs`
moves the server clock; the time between "Awaiting proof" and "Payouts verified" on screen is staged (1.5 s). While
"Awaiting proof" is shown, the fixture answers the read of the Polymarket payout receipt with a synthetic rate limit
(HTTP 429, `Retry-After: 1`), which is why the card says "Try again in 1 second"; every other read is a recorded
response of `tests/fixtures/forecast-receipt-concurrency.json`.

## Result of the recording of 2026-12-05 (build `c1e2842`)

- `walkthrough.mp4`: 74.267 s, 2,228 frames, 7,866,122 bytes (CRF 21: CRF 20 gave 8,284,472 bytes, over 8 MB), video
  747,548 b/s, audio 90,949 b/s, `ftyp moov free mdat`.
- `walkthrough.jpg`: 182,626 bytes. `walkthrough.en.vtt`: 13 cues.
- Narration: 13 sentences, 176 words, 63.657 s of speech, 166 words a minute.
- `measure.mjs`: every check passes. All 2,227 frame intervals are 512 ticks; the first sound of every scene is within
  one frame of the scene's first frame (largest deviation 0.02 ms).
- Determinism at device scale factor 2: the first pass and the second pass gave identical frame hashes in all ten
  scenes; two assemblies gave byte-identical files.
- Wall-clock: narrate 15 s, one capture 5 min 22 s, assemble with all checks 32 s.

Device scale factor 2 (the storyboard's `"scale"`) renders 2880 x 1800 and reduces every frame to 1440 x 900. Against a
4x render of the same frames the smallest texts score higher than at factor 1, for example the eyebrow 0.9512 against
0.9370, the hypothetical note 0.9889 against 0.9245, the proof links 0.9750 against 0.9635 (SSIM). Factor 1 takes
2 min 25 s per capture.

## Changing the video

1. Edit the sentences in `walkthrough.narration.json`; `narrate.mjs` fails above 80 s.
2. Edit the scenes in `walkthrough.storyboard.json`. Every `expect` text and badge string must be on the build; add the
   phrases of the wording you replace to `RETIRED` in `capture.mjs`.
3. Re-record as above, then run the browser tests of the walkthrough page:
   `fnm exec --using 26.14.0 -- pnpm exec playwright test tests/browser/walkthrough-proof-links.spec.ts`.
