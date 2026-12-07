# VivahLens

Turns a card dump from an event shoot into culled, edited, client-ready photos in your own style, in five steps on one page:

1. **Upload dump** – point it at the folder with every camera's files (CR3, CR2, NEF, ARW, RAF, ORF, DNG, RW2, JPEG).
2. **Set VIP levels** – it finds the people, you say who matters (L1 couple, L2 family, L3 friends, guests).
3. **Your style** – it reads a folder of photos you finished before and learns how you edit.
4. **Auto cull + edit** – bursts, blur and shut eyes go; what is left is ranked by who is in it and edited to your style.
5. **Delivered** – you approve, it writes full-size files and a client gallery.

VivahLens has no photo engine of its own. Faces, judgement and editing come from paid services; it does the plumbing, the learning and the hand-off to Lightroom.

## What you need

- Windows, macOS or Linux with **Node.js 22 or newer** (https://nodejs.org).
- Service keys, each optional; the page header shows which ones are on and what they are doing:

| Service | What it does | Key | What it costs |
| --- | --- | --- | --- |
| Amazon Rekognition | Faces, who-is-who, eyes open or shut | IAM user with `AmazonRekognitionFullAccess` | about $1 per 1,000 photos |
| Google Gemini | Culling judgement, parts of the day, develop settings per frame, quality check | Google AI Studio key | well under $1 per 1,000 photos |
| Imagen AI | Edits with your Imagen profile (one of the three editing engines) | API access on your Imagen account | per photo, by your plan |
| Adobe Lightroom | Edits with Lightroom's cloud engine (one of the three engines) | Adobe Developer Console project with the Lightroom Services API | your Adobe plan |

Without any key the app still runs: it reads, groups bursts and measures sharpness locally, and hands everything off to Lightroom with sidecars built from your style.

Only small thumbnails are sent to Rekognition and Gemini. Full originals leave the machine only when you choose the Imagen or Adobe engine, and only the selected frames.

## Run it

**Windows, no terminal:** double-click `VivahLens.cmd`. The first run installs and builds (a few minutes); after that it starts in seconds. Keep the window open while you work; close it to stop.

**Any platform, from a terminal:**

```bash
npm ci
npm run build
npm start                                   # opens the page in your browser
npm start -- --resume "D:\Shoots\Dump - VivahLens"   # pick up an earlier job; also --port 8787, --no-open
```

The terminal prints the address, for example `http://127.0.0.1:8787/?t=Kx3…`. The `t=` part is the page's key for this run: it is the only way in, so copy the whole address if the browser does not open by itself. Each start makes a new one; old tabs stop working.

### Keys

Either copy `.env.example` to `.env` and fill it in, or click **Keys** in the page header and paste them there. Anything set in `.env` or the environment wins over what the page holds; the page never shows a key back.

Adobe needs a sign-in on top of the key: choose the Adobe engine and the page sends you to Adobe once; the tokens are kept in the studio folder (`%APPDATA%\VivahLens` on Windows, `~/Library/Application Support/VivahLens` on macOS, `~/.config/vivahlens` on Linux; override with `VIVAHLENS_HOME`).

Behind a corporate proxy put `HTTPS_PROXY=http://proxy:port` in `.env`; remove it when you are off that network.

## A job, step by step

**1. Upload dump.** Pick the event type (wedding, engagement, reception, anniversary, birthday, corporate, other) and the dump folder. The output goes to a folder next to it named `<dump> - VivahLens`; change it if you like. Nothing in the dump is written to unless you ask for sidecars beside the originals. The scan reads every file once (about half a second per RAW), finds faces, and lists the camera bodies with their time ranges; when two bodies' clocks disagree, it suggests the offset from people seen on both.

**2. Set VIP levels.** People appear as cards with sample faces, how many photos they are in, age and gender when the service could tell, and a suggested role for the event. Accept, rename or change the level; merge two cards that are the same person, split a card that is two people, or find someone from a photo. The level decides how much of a person's coverage is kept.

**3. Your style.** Give it a folder of photos you finished before (Lightroom exports work best: their XMP holds your actual settings, and it learns your camera profile, lens corrections, white-balance habit and crop ratio). It can also learn from pixels alone, use a built-in sample style, or use an Imagen profile. Saved styles are kept in the studio folder for the next job.

**4. Auto cull + edit.** Before starting you see how many frames will be kept per level and can change the shares or ask for a target count. Pick the engine:

- **Lightroom (sidecars)** – default and free. Selected originals are placed in `for-lightroom/` (hard links when the output is on the dump's drive, so no extra space) with a `.xmp` sidecar each holding the develop settings. Import that folder in Lightroom, check, export to `edited/`, click **Scan edited**. VivahLens reads your exports, compares them with what it proposed, and when you correct the same thing on enough frames it nudges the saved style (undoable).
- **Imagen** – uploads the selected originals to an Imagen project, edits with your profile, downloads the finished JPEGs.
- **Adobe** – uploads each selected original to your Lightroom catalog, applies the settings, exports full size.

The run shows stage by stage progress, per-frame reasons for every cut, and what the services have cost so far.

**5. Delivered.** Review the before/after of every edited frame: approve, flag for retouching (goes to `retouch-list.txt`, never delivered until you clear it) or reject. Only approved frames reach the client gallery (`gallery/index.html`: web-size copies, GPS stripped, optional watermark, grouped by part of the day, nothing about levels or counts) and the ZIP. **Open gallery folder** shows it; upload the folder anywhere static.

### What stays hand work

Mask-based retouching (skin, eyes, clothes), straightening, and anything Lightroom's AI masks do. VivahLens detects when your references use masks and tells you so; it does not try to carry them.

## Output folder

```
<dump> - VivahLens/
  .vivahlens/          job.json, thumbnails, previews, face crops, reference copies (the app's own files)
  for-lightroom/       selected originals + .xmp sidecars (Lightroom engine)
  edited/              finished full-size JPEGs (yours, Imagen's or Adobe's)
  gallery/             index.html, photos/, thumbs/  – the client-safe gallery
  retouch-list.txt     flagged frames with notes, for a retoucher
```

Close the app and start it again with `--resume "<output folder>"`, or pick the job from **Recent** on the page; everything picks up where it was.

## Test and develop

```bash
npm test               # vitest, 200+ tests, every service faked – nothing leaves the machine
npm run build          # tsc -b for all packages + copies the page's assets
npm run ci             # build then test, what GitHub Actions runs on Ubuntu and Windows, Node 22 and 24
node scripts/smoke.mjs "D:\Shoots\Card dump" --refs "D:\Styles\Warm" --event wedding
```

The smoke script runs a whole job headless with whatever keys are in `.env` and prints counts, timings and spend; use it to try a real dump without the page.

The code is a TypeScript monorepo under `packages/`; [docs/architecture.md](docs/architecture.md) describes the packages, the pipeline, the data model and the HTTP API.
