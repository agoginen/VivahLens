# VivahLens

From card dump to delivered gallery, with three inputs: **the dump, who matters, your style.** Everything else is automatic.

VivahLens reads every file from the event (RAW or JPEG, every camera, no pre-sorting), finds the people in it so you can say who matters, learns your look from 30–50 finished photos, then culls, ranks, edits, checks and delivers — a client gallery with Before/After and full-size JPEGs.

> **Status: working prototype.** The whole flow runs end to end on this machine with the built-in editor and is covered by tests (`npm test`). The Adobe Lightroom route is implemented against Adobe's published API and tested against a fake; it has not yet been run against a live Adobe account. Face grouping needs an optional library (see below).

## The five steps

| Step | What you do | What VivahLens does |
|---|---|---|
| 1 · Upload dump | Pick the event type and the dump folder | Reads every photo (sub-folders too): thumbnails, metadata, sharpness, tone and colour; finds faces |
| 2 · Set VIP levels | Rename the people cards and set L1 / L2 / L3 / Guest | Groups faces into people, most photographed first, pre-filled with the event's usual roles |
| 3 · Your style | Point at a folder of 30–50 finished JPEGs (or load the sample) | Learns the look from their pixels — or from the exact Lightroom settings embedded in them. Saved to your studio for next time |
| 4 · Auto cull + edit | Press **Start**. Walk away | Cull (blur, duplicate bursts, eyes shut) → rank by VIP level → edit every selected frame to your style → quality check → deliver |
| 5 · Delivered | Review, approve, flag for retouch, download | Gallery with Before/After and VIP filters, full-size JPEGs, one-click ZIP. Cut frames stay recoverable |

### How the pieces work

- **Cull.** Sharpness (Laplacian variance), near-duplicate bursts (perceptual hash within a 4-second window, best frame kept by sharpness and clipping), and eyes shut on the people who matter (eye-aspect ratio from face landmarks). Nothing is deleted: a cut frame is one click from being edited.
- **Rank by VIP level.** A frame's level is the highest level of anyone in it. L1 keeps every good frame; L2 drops the softest quarter; L3 keeps the sharper half; guests only the sharpest quarter. The day is split into parts by gaps in the timeline.
- **Style.** The references are measured (lightness distribution, contrast, colour cast, colourfulness in CIE Lab). Each new frame is measured the same way and a recipe is derived that moves *that frame* toward the look — exposure for the mid-tones, shadows/highlights for the ends, white balance for the cast, saturation for the colourfulness — damped so unusual frames are nudged, not forced. If at least half the references carry Camera Raw settings in their XMP (Lightroom exports with metadata), those exact numbers become the base of the style instead.
- **Edit.** Two engines. **Adobe Lightroom (cloud):** each selected original (RAW included) is uploaded to your Lightroom catalog, given the recipe as XMP develop settings, and exported full size by Lightroom's own engine. **Built-in:** the recipe is rendered on this computer from the JPEG or the RAW file's embedded full-size preview; nothing is uploaded.
- **Quality check.** Style match, blown highlights, crushed shadows, faces too dark or too bright. A failed check flags the frame for retouch; it is still delivered.
- **Deliver.** `edited\` holds the full-size JPEGs (camera EXIF carried over); `gallery\index.html` is a self-contained client gallery (Before/After, VIP filters, full-size links) that opens in any browser; **Download full-res** writes a ZIP next to them.

## Run it

Requires **Node 22.13 or newer**.

```powershell
npm install
npm run build
npm start            # opens http://127.0.0.1:8787/?t=... in your browser
```

The address carries a one-time token; copy it from the terminal if the browser does not open. Options: `npm start -- --port 9000`, `npm start -- --resume "D:\Shoots\Sharma wedding - VivahLens"` (open a previous job), `--no-open`.

Then follow the five steps in the page. To try it without a real shoot, pick any folder of JPEGs as the dump and press **Load sample style** in step 3.

### Where things go

- Everything a job makes goes to the **Deliver to** folder (default: next to the dump, named `<dump> - VivahLens`): `edited\`, `gallery\`, `VivahLens-delivery.zip`, and `.vivahlens\` (the job's own state and thumbnails, so a job can be resumed). The dump itself is never written to.
- Saved styles, settings and Adobe tokens live in `%APPDATA%\VivahLens` (override with `VIVAHLENS_HOME`).

### Adobe Lightroom (optional)

1. In the [Adobe Developer Console](https://developer.adobe.com/console) create a project, add the **Lightroom Services** API, and create an OAuth credential. Register the redirect URI `http://localhost:8787/adobe/callback` (change the port if you run on another one).
2. Copy `.env.example` to `.env` and set `ADOBE_CLIENT_ID` (and `ADOBE_CLIENT_SECRET` for a Web App credential; leave it empty for a Single Page App credential). **Never commit `.env`.**
3. Restart, click **Sign in to Adobe** in the page header, and sign in with an Adobe ID that has a Lightroom plan (the API works on that account's own catalog). Step 4 then offers **Adobe Lightroom (cloud)** as the engine.

Every edited photo becomes an asset in that Lightroom catalog, so it counts against its storage.

### Face grouping (optional)

Step 2 needs a face detector. It is an optional dependency so the rest works without it:

```powershell
npm install @vladmandic/human @tensorflow/tfjs-node
# or, if the native TensorFlow build cannot be installed on this machine:
npm install @vladmandic/human @tensorflow/tfjs-backend-wasm
```

Restart VivahLens; the header shows **Faces: on**. Models ship inside the package and run on this computer. Without it, every frame is treated as L1 and step 2 says so.

## Test

```powershell
npm test
```

The suite includes an end-to-end run through the server: a small generated dump is read, a style is learned from reference JPEGs, the run culls a blurry frame and a duplicate burst, edits the rest with the built-in engine, writes the gallery and ZIP, restores a cut frame, and reopens the saved job. The Adobe client is tested against a fake Lightroom (asset → master → XMP → export → poll).

## Layout

| Package | What it is |
|---|---|
| `packages/core` | Recipe schema, culling, image statistics, style learning and per-frame recipes, face clustering, VIP rules |
| `packages/ingest` | Reading JPEGs and the previews inside RAW files, EXIF, XMP |
| `packages/render` | The built-in editor: draws a recipe onto pixels |
| `packages/faces` | The optional face detector (`@vladmandic/human`) |
| `packages/adobe` | Adobe sign-in (OAuth + PKCE) and the Lightroom cloud API client; Camera Raw XMP in and out |
| `packages/delivery` | ZIP writing and JPEG finishing |
| `packages/app` | The local server, the job pipeline, worker threads, the five-step page and the client gallery |
| `packages/cli` | `vivah`: starts the server and opens the browser |
