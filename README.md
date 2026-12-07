# VivahLens

From card dump to delivered gallery, with three inputs: **the dump, who matters, your style.** Everything else is automatic.

VivahLens reads every file from the event (RAW or JPEG, every camera, no pre-sorting), finds the people in it so you can say who matters, learns your look from finished photos, then culls, ranks, edits, checks and delivers — a client gallery with Before/After and full-size JPEGs.

VivahLens is the orchestrator, not the engine. Every judgement about pixels comes from a paid service you plug in: **Amazon Rekognition** for faces and identity, **Google Gemini** for culling and develop settings, and **Imagen AI** or **Adobe Lightroom** (cloud API, or Lightroom Classic on your computer) for the actual edit. Without any keys the app still runs and tells you exactly what to add.

> **Status: working beta.** Verified live on a real Canon EOS R3 CR3 dump: faces grouped into people by Rekognition, style learned by Gemini from reference JPEGs, per-frame settings, culling judgement, parts of the day, sidecars written for Lightroom. The Imagen and Adobe-cloud engines are implemented against their published APIs and tested against fakes; they need an Imagen API key and an Adobe partner credential respectively, which this repo's author has not yet exercised live.

## The five steps

| Step | What you do | What VivahLens does |
|---|---|---|
| 1 · Upload dump | Pick the event type and the dump folder | Reads every photo (sub-folders too); thumbnails, metadata, sharpness, tone; **Rekognition** finds every face with eyes-open, sharpness, brightness and pose |
| 2 · Set VIP levels | Rename the people cards and set L1 / L2 / L3 / Guest | **Rekognition** matches faces across the dump into people, most photographed first, pre-filled with the event's usual roles |
| 3 · Your style | Point at a folder of finished JPEGs (or pick an Imagen profile, or load the sample) | Lightroom settings inside the files win when most carry them; otherwise **Gemini** reads the look and writes it as develop settings. Saved to your studio |
| 4 · Auto cull + edit | Pick the engine, press **Start** | Cull → rank by VIP level → settings per frame → edit → quality check → deliver, with a cost estimate first |
| 5 · Delivered | Review, approve, flag for retouch, download | Gallery with Before/After and VIP filters, full-size JPEGs, one-click ZIP. Cut frames stay recoverable |

### How the pieces work

- **Faces and people.** Each 1024 px thumbnail goes to Rekognition `IndexFaces` (one call per photo): bounding boxes, confidence, eyes open, smile, pose, sharpness, brightness. Every clear face is then searched against the job's collection and matches are joined (union–find) into people. The collection is deleted when the job is closed; collections left behind by a killed process are removed the next time the app starts.
- **Cull.** Bursts are found locally (look-alike frames within 4 seconds from the same camera body; two bodies' clocks need not agree). Gemini judges every frame in batches of 8 thumbnails — sharp subject, eyes, expression, composition, technical problems — and picks the keeper of each burst. A frame is cut as *unusable* only when the model says a client could not be given it; *eyes shut* needs Rekognition's reading on an L1/L2 person plus the model agreeing. Nothing is deleted: a cut frame is one click from being edited.
- **Rank by VIP level.** A frame's level is the highest level of anyone in it. L1 keeps every good frame; L2 drops the weakest quarter; L3 keeps the stronger half; guests only the strongest quarter — "strong" by the model's judgement. The day is split into parts by gaps in the timeline and Gemini names them (Haldi, Mehendi, Sangeet, Pheras, Reception… or Arrivals, Cake, Games…).
- **Style.** If at least half the reference JPEGs carry Camera Raw settings in their XMP (export from Lightroom with *Metadata → All*), those exact sliders become the base, and so do the photographer's Lightroom habits: camera profile (say *Adobe Standard*), process version, lens profile and chromatic-aberration corrections. Otherwise Gemini describes the look and proposes the Lightroom settings that recreate it. For each frame, Gemini sees the frame beside the two references it most resembles and sets exposure and tone so that frame lands in the look.
- **White balance.** A RAW file's balance is stored by Lightroom in absolute Kelvin that only Lightroom can read off the camera, and photographers mostly leave it *As Shot*; so the model never invents a Kelvin value. It says how far to move from the camera's balance (usually not at all), and the sidecar keeps **As Shot** unless a visible move is wanted. A move is written as exact values only when it can be: for a JPEG (Lightroom's relative scale), or for a RAW from a camera on a fixed balance whose As Shot reading Lightroom has shown in your references of that same camera (two or more agreeing). Otherwise the frame keeps the camera's balance and carries a note saying what it wanted, for a one-drag nudge in Lightroom.
- **Edit.** Three engines. **Imagen:** the selected originals go to an Imagen project, are edited with your Imagen profile (Personal = learned from your previous Lightroom edits), exported by Imagen and downloaded. **Adobe Lightroom (cloud):** each original is uploaded to your Lightroom catalog with the settings as XMP and exported full size by Lightroom's engine. **Lightroom on this computer:** nothing is uploaded; the originals are copied into `for-lightroom\` with the settings beside each (sidecar for RAW, embedded for JPEG), you import that folder into Lightroom Classic, export to `edited\`, and press *Scan edited folder*. Until then the page shows local previews of the proposed settings.
- **Quality check.** Gemini compares each finished frame with its nearest references: style match 0–100, skin/exposure/colour problems, and whether a retoucher should look. Flagged frames are still delivered.
- **Deliver.** `edited\` holds the full-size JPEGs; `gallery\index.html` is a self-contained client gallery (Before/After, VIP filters, full-size links); **Download full-res** writes a ZIP next to them.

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

The address carries a one-time token; copy it from the terminal if the browser does not open. Options: `npm start -- --port 9000`, `npm start -- --resume "D:\Shoots\Sharma wedding - VivahLens"`, `--no-open`.

The header shows one pill per service — **Faces**, **Judgement**, **Imagen**, **Adobe** — green when its live check passed, red with the error when it failed, grey with the variable to set when it is not configured. **↻** runs the checks again.

### Headless smoke run

```powershell
node scripts/smoke.mjs "D:\Shoots\Card dump" --refs "D:\Styles\Warm" --event wedding
```

Reads the dump, learns the style, runs the pipeline with the sidecar engine and prints counts, timings and spend. Output of the author's run on 12 CR3 files: 12 photos and 20 faces read in 22 s, 4 people found, style learned, 9 sidecars written, 3 frames set aside, 33 Rekognition + 13 Gemini calls ≈ $0.04.

### Where things go

- Everything a job makes goes to the **Deliver to** folder (default: next to the dump, named `<dump> - VivahLens`): `for-lightroom\`, `edited\`, `gallery\`, `VivahLens-delivery.zip`, and `.vivahlens\` (the job's state, thumbnails, previews, face crops). The dump itself is never written to.
- Saved styles, settings and Adobe tokens live in `%APPDATA%\VivahLens` (override with `VIVAHLENS_HOME`).

### Setting up the services

- **Amazon Rekognition:** create an IAM user with `AmazonRekognitionFullAccess`, make an access key, put `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_REGION` in `.env`.
- **Gemini:** make a key at Google AI Studio and set `GEMINI_API_KEY`. The default model is `gemini-3.5-flash-lite` with minimal thinking (about 1.5 s a call); `GEMINI_MODEL` overrides it and the client falls back to other Flash-Lite models when one is retired or overloaded.
- **Imagen:** an Imagen account with API access; set `IMAGEN_API_KEY`. Your Personal and Talent profiles appear in step 3.
- **Adobe Lightroom (cloud):** a Developer Console project with the Lightroom Services API and an OAuth credential whose redirect URI is `http://localhost:8787/adobe/callback`; set `ADOBE_CLIENT_ID` (and `ADOBE_CLIENT_SECRET` for a Web App credential). Sign in from the header. The API acts on that account's own Lightroom catalog and storage.
- **Behind a proxy:** set `HTTPS_PROXY` in `.env`; the app's own requests go through it. Remove it when you take the laptop off that network, or every service check will fail.

Never commit `.env`. Treat the keys in it like passwords: if one has ever been pasted into a chat, an email or a ticket, make a new one and delete the old.

## Test

```powershell
npm test
```

No test touches the network. The service clients are exercised against scripted HTTP (including AWS's published Signature V4 test vector), and the end-to-end test drives the real server through all five steps with faked Rekognition and Gemini: a generated dump is read and its people grouped, a style is learned, the model's judgement culls a frame and picks a burst keeper, sidecars are written, a simulated Lightroom export is scanned back in, the gallery and ZIP are produced, a cut frame is restored and the saved job reopened.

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
