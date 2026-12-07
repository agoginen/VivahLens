# VivahLens

From card dump to delivered gallery, with three inputs: **the dump, who matters, your style.** Everything else is automatic.

VivahLens reads every file from the event (RAW or JPEG, every camera, no pre-sorting), finds the people in it so you can say who matters, learns your look from finished photos, then culls, ranks, edits, checks and delivers — a client gallery with Before/After and full-size JPEGs.

VivahLens is the orchestrator, not the engine. Every judgement about pixels comes from a paid service you plug in: **Amazon Rekognition** for faces and identity, **Google Gemini** for culling and develop settings, and **Imagen AI** or **Adobe Lightroom** (cloud API, or Lightroom Classic on your computer) for the actual edit. Without any keys the app still runs and tells you exactly what to add.

> **Status: working beta.** Verified live on a real Canon EOS R3 CR3 dump with the photographer's own Lightroom exports as references: faces grouped into people (with age and gender, so a toddler is a child and not a parent), the style read from the exports' own settings, per-frame settings and crops, culling judgement, parts of the day, sidecars hard-linked for Lightroom, and the photographer's corrections read back from the export. The Imagen and Adobe-cloud engines are implemented against their published APIs and tested against fakes; they need an Imagen API key and an Adobe partner credential respectively, which this repo's author has not yet exercised live. No dump larger than a dozen frames has been run yet.

## For photographers: start here

1. Install **Node.js 22 or newer** from nodejs.org (one installer, defaults are fine).
2. Download this repository (Code → Download ZIP) and unpack it anywhere, for example `C:\VivahLens`.
3. Double-click **`VivahLens.cmd`**. The first start installs and builds (a few minutes); every later start takes seconds. Your browser opens on the app; keep the black window open while you work.
4. Click **⚙ Keys** in the header and paste the service keys you have (see *Setting up the services* below). Nothing runs without them, but the app tells you what each one would do.
5. Follow the five steps. Your card dump is never written to; everything the app makes goes to a folder next to it.

## The five steps

| Step | What you do | What VivahLens does |
|---|---|---|
| 1 · Upload dump | Pick the event type (wedding, engagement, reception, anniversary, birthday, corporate, other) and the dump folder | Reads every photo (sub-folders too); thumbnails, metadata, sharpness, tone; **Rekognition** finds every face with eyes-open, sharpness, brightness, pose, age and gender. Lists the camera bodies and suggests how far each clock is off |
| 2 · Set VIP levels | Name the people cards and set L1 / L2 / L3 / Guest; merge two cards of one person, split a stranger's face out, find someone from a photo | **Rekognition** matches faces across the dump into people, most photographed first, each with four face crops to check and a suggested role that respects age and gender |
| 3 · Your style | Point at a folder of finished JPEGs (or pick an Imagen profile, or load the sample) | Lightroom settings inside the files win when most carry them — sliders, camera profile, process version, lens corrections, how often you crop and to what ratio, the camera's As Shot white balance; otherwise **Gemini** reads the look and writes it as develop settings. Saved to your studio |
| 4 · Auto cull + edit | Say how much to keep, pick the engine and options, press **Start** | Cull → rank by VIP level (details are always kept) → settings and crops per frame → edit → quality check → deliver, with a cost estimate and a keep preview first |
| 5 · Delivered | Review: approve, reject, flag for retouch; set the gallery's name and watermark; download | The client gets only what you approve. Before/After and VIP filters for you; a client gallery and ZIP of approved photos; a retouch list; what you changed in Lightroom read back from the exports |

### How the pieces work

- **Faces and people.** Each 1024 px thumbnail goes to Rekognition `IndexFaces` (one call per photo): bounding boxes, confidence, eyes open, smile, pose, sharpness, brightness, age range, gender. Every clear face is then searched against the job's collection and matches are joined (union–find) into people. A card shows four face crops so an identity can be checked, a suggested role that respects age and gender (the couple are the two most photographed adults; nobody under 18 is a parent), and can be merged with another card or have a face split out. *Find someone from a photo* searches the collection with a picture of a person (`SearchFacesByImage`). The collection is deleted when the job is closed; collections left behind by a killed process are removed the next time the app starts.
- **Cameras.** Every body in the dump is listed with its time range. Clocks between bodies rarely agree; the app suggests each body's offset from the moments the same people appear on both, and the parts of the day and the gallery order follow the corrected clocks. Bursts are always found per body.
- **Cull.** Bursts are found locally (look-alike frames within 4 seconds from the same camera body). Gemini judges every frame in batches of 8 thumbnails — what it is of, sharp subject, eyes, expression, composition, technical problems — and picks the keeper of each burst. A frame is cut as *unusable* only when the model says a client could not be given it; *eyes shut* needs Rekognition's reading on an L1/L2 person plus the model agreeing. Nothing is deleted: a cut frame is one click from being edited.
- **Rank by VIP level.** A frame with someone from a card in it takes that person's level (the highest present). A frame with faces but nobody from a card is a stranger's and follows the guest rule. A frame with nobody — rings, décor, the venue, invitations — is a **detail** and is always kept. L1 keeps every good frame; by default L2 keeps three quarters, L3 half and guests a quarter of their frames by the model's judgement; step 4 shows what that leaves before you start, and you can change the shares or give a target count. The day is split into parts by gaps in the timeline and Gemini names them for the event type (Haldi, Mehendi, Sangeet, Pheras, Reception… or Arrivals, Cake, Games…; an "other" event takes the parts you type).
- **Style.** If at least half the reference JPEGs carry Camera Raw settings in their XMP (export from Lightroom with *Metadata → All*), those exact sliders become the base, and so do the photographer's Lightroom habits: camera profile (say *Adobe Standard*), process version, lens profile and chromatic-aberration corrections, how often the exports are cropped and to what ratio, and how often mask-based retouching appears (that stays hand work in Lightroom). Otherwise Gemini describes the look and proposes the Lightroom settings that recreate it. For each frame, Gemini sees the frame beside the two references it most resembles and sets exposure and tone so that frame lands in the look; when the references crop, it may propose a crop in that ratio, which is fitted to the ratio exactly and kept clear of every face.
- **White balance.** A RAW file's balance is stored by Lightroom in absolute Kelvin that only Lightroom can read off the camera, and photographers mostly leave it *As Shot*; so the model never invents a Kelvin value. It says how far to move from the camera's balance (usually not at all), and the sidecar keeps **As Shot** unless a visible move is wanted. A move is written as exact values only when it can be: for a JPEG (Lightroom's relative scale), or for a RAW from a camera on a fixed balance whose As Shot reading Lightroom has shown in your references of that same camera (two or more agreeing). Otherwise the frame keeps the camera's balance and carries a note saying what it wanted, for a one-drag nudge in Lightroom.
- **Edit.** Three engines. **Imagen:** the selected originals go to an Imagen project, are edited with your Imagen profile (Personal = learned from your previous Lightroom edits) and its own crop, straighten, smooth-skin and subject-mask options, exported by Imagen and downloaded. **Adobe Lightroom (cloud):** each original is uploaded to your Lightroom catalog with the settings as XMP and exported full size by Lightroom's engine. **Lightroom on this computer:** nothing is uploaded; `for-lightroom\` gets the originals as hard links (same drive: no space at all) or copies (another drive, after a free-space check) with the settings beside each (sidecar for RAW, embedded for JPEG) — or, if you opt in, `.xmp` sidecars beside the originals in the dump itself; you import into Lightroom Classic, export to `edited\`, and press *Scan edited folder*. Until then the page shows local previews of the proposed settings.
- **Learning from you.** Every export's own develop settings are compared with what was proposed. What you changed is shown per frame and summarised; a move you make the same way on ten or more frames nudges the saved style by a fifth of it (undoable), and As Shot exports from the dump's camera refresh its white-balance anchor.
- **Quality check.** Gemini compares each finished frame with its nearest references: style match 0–100, skin/exposure/colour problems, and whether a retoucher should look. A frame it flags is held back from the client until you clear the flag.
- **Deliver.** The client gets what you approve: `gallery\index.html` is a self-contained client gallery of approved, unflagged photos — web-size copies with location data removed and an optional watermark, grouped by part of the day, with no unedited frames, levels or counts; `edited\` holds the full-size JPEGs; **Download approved** writes a ZIP of them; `retouch-list.txt` lists the flagged frames with their notes for a retoucher. Before/After, levels and cut frames stay in the app, for you.

### What leaves the computer, and what it costs

| Service | What is sent | Rough cost |
|---|---|---|
| Rekognition | 1024 px thumbnails of every photo | ~$4–5 per 1,000 photos (one index call per photo, one search per clear face) |
| Gemini | 512 px thumbnails (culling, segments, per-frame settings, QC) | well under $1 per 1,000 photos |
| Imagen | the **selected originals** | per photo, by your Imagen plan |
| Adobe cloud | the **selected originals** | included in a Lightroom subscription |
| Lightroom on this computer | nothing | — |

Step 4 shows the estimate for the job before you press Start, and the sidebar shows what has been spent so far.

## Run it

Requires **Node 22.13 or newer**.

```powershell
npm install
npm run build
copy .env.example .env      # then fill in the keys you have
npm start                   # opens http://127.0.0.1:8787/?t=... in your browser
```

The address carries a one-time token; copy it from the terminal if the browser does not open. Options: `npm start -- --port 9000`, `npm start -- --resume "D:\Shoots\Sharma wedding - VivahLens"`, `--no-open`. `VivahLens.cmd` does the install, build and start in one double-click.

The header shows one pill per service — **Faces**, **Judgement**, **Imagen**, **Adobe** — green when its live check passed, red with the error when it failed, grey with the variable to set when it is not configured. **↻** runs the checks again; **⚙ Keys** takes the service keys without a `.env` file (a key set in `.env` or the environment wins over one entered there).

### Headless smoke run

```powershell
node scripts/smoke.mjs "D:\Shoots\Card dump" --refs "D:\Styles\Warm" --event wedding
```

Reads the dump, learns the style, runs the pipeline with the sidecar engine and prints counts, timings and spend. The author's run on 12 CR3 files from a Canon EOS R3: a file is read in about 0.4 s (the camera's 1620 px preview is found through the CR3's own box pointers, so a 27 MB file costs about 2 MB of reading; the whole-file scan it replaced took 2.1 s), 20 faces → 4 people, 11 sidecars, ≈ $0.05 across Rekognition and Gemini. Nothing larger than a dozen frames has been run yet.

### Where things go

- Everything a job makes goes to the **Deliver to** folder (default: next to the dump, named `<dump> - VivahLens`): `for-lightroom\`, `edited\`, `gallery\`, `retouch-list.txt`, `VivahLens-delivery.zip`, and `.vivahlens\` (the job's state, thumbnails, previews, face crops). The dump itself is never written to, unless you opt in to sidecars beside the originals in step 4 (then one `.xmp` per selected RAW).
- Saved styles, settings (including keys entered on the settings page, gallery name and watermark, recent jobs) and Adobe tokens live in `%APPDATA%\VivahLens` (override with `VIVAHLENS_HOME`).

### Setting up the services

Keys go either into `.env` (developers) or into **⚙ Keys** in the header (everyone else); the fields are the same.

- **Amazon Rekognition:** create an IAM user with `AmazonRekognitionFullAccess`, make an access key, put `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION` in `.env`.
- **Gemini:** make a key at Google AI Studio and set `GEMINI_API_KEY`. The default model is `gemini-3.5-flash-lite` with minimal thinking (about 1.5 s a call); `GEMINI_MODEL` overrides it and the client falls back to other Flash-Lite models when one is retired, overloaded, or keeps running into its output limit.
- **Imagen:** an Imagen account with API access; set `IMAGEN_API_KEY`. Your Personal and Talent profiles appear in step 3.
- **Adobe Lightroom (cloud):** a Developer Console project with the Lightroom Services API and an OAuth credential whose redirect URI is `http://localhost:8787/adobe/callback`; set `ADOBE_CLIENT_ID` (and `ADOBE_CLIENT_SECRET` for a Web App credential). Sign in from the header. The API acts on that account's own Lightroom catalog and storage.
- **Behind a proxy:** set `HTTPS_PROXY` in `.env`; the app's own requests go through it. Remove it when you take the laptop off that network, or every service check will fail.

Never commit `.env`. Treat the keys in it like passwords: if one has ever been pasted into a chat, an email or a ticket, make a new one and delete the old.

### What stays hand work

- **Mask-based retouching.** Skin, clothes and brush masks are drawn on each frame in Lightroom and do not travel in a sidecar. Step 3 says how often your references carry them; flag the frames that need it and hand `retouch-list.txt` to whoever does it. Imagen's smooth-skin option is the one automatic retouch on offer.
- **Straightening.** The direction of Lightroom's crop angle has not been verified from a sidecar, so no angle is written.
- **The Imagen and Adobe-cloud engines** have not been run live by the author.

## Test

```powershell
npm test
```

No test touches the network. The service clients are exercised against scripted HTTP (including AWS's published Signature V4 test vector), and the end-to-end test drives the real server through all five steps with faked Rekognition and Gemini: a generated dump is read and its people grouped (with ages and genders, merged, split and found from a photo), a style is learned, the model's judgement culls a frame and picks a burst keeper while a faceless detail frame is kept, sidecars are written, a simulated Lightroom export with one hand-made change is scanned back in and the change read, approvals gate the gallery and the ZIP, a rejected frame leaves both, a cut frame is restored, the saved job is reopened with its spend intact and a second job starts from zero.

## Layout

| Package | What it is |
|---|---|
| `packages/core` | Recipe schema, burst grouping, image statistics, style profile, face clustering (union–find), VIP rules, event parts |
| `packages/ingest` | Reading JPEGs and the previews inside RAW files (incl. CR3 metadata), EXIF, XMP in and out |
| `packages/rekognition` | Signature V4 and the Rekognition JSON API: `IndexFaces`, `SearchFaces`, collections |
| `packages/llm` | Gemini client (schema-bound JSON, retries, model fallback) and the five prompts: judge frames, label segments, propose style, per-frame settings, quality verdict |
| `packages/imagen` | Imagen AI API client: profiles, project, upload, edit, export |
| `packages/adobe` | Adobe sign-in (OAuth + PKCE) and the Lightroom cloud API client; Camera Raw XMP compile/parse |
| `packages/render` | Draws settings onto thumbnails for the local previews |
| `packages/delivery` | ZIP writing and JPEG finishing |
| `packages/app` | The local server, service wiring and status, the job pipeline, worker threads, the five-step page and the client gallery |
| `packages/cli` | `vivah`: starts the server and opens the browser |
