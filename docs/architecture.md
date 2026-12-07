# Architecture

VivahLens is a TypeScript monorepo (Node 22+, ES modules, npm workspaces). One local HTTP server serves a single page and runs the pipeline; heavy pixel work runs in a worker pool; every external capability is a thin client over a paid service. Nothing is a photo engine of its own.

## Packages

```
cli ──► app ──► core, ingest, render, delivery, rekognition, llm, imagen, adobe
                 render ──► core, ingest        delivery ──► ingest
                 ingest ──► core                adobe, llm, imagen, rekognition ──► core
```

| Package | What it owns |
| --- | --- |
| `core` | Pure logic, no I/O. `EditRecipe` schema (the develop settings VivahLens reasons about), culling metrics and burst grouping, camera-clock offsets, VIP levels and role suggestions, face clustering, style profiles and learning (`learnStyle`, `recipeFor`, `corrections`, `crop`), `VivahError` codes. |
| `ingest` | Reading files: folder scan, EXIF (TIFF and CR3 containers, with pointers to the embedded JPEG so a RAW is read from a 2 MB head), embedded-JPEG extraction, orientation, XMP packets, one-decode `analyzePhoto`. |
| `render` | Draws an `EditRecipe` onto pixels (tone, colour, detail, geometry) for the page's before/after previews. Not meant to match Lightroom's pixels. |
| `delivery` | Finishing JPEGs without re-encoding where possible: GPS scrub, credit (IPTC + XMP), watermark and resize, ZIP. |
| `rekognition` | Amazon Rekognition over plain `fetch` with SigV4: collections, IndexFaces, SearchFaces, SearchFacesByImage. |
| `llm` | Gemini client (schema-bound JSON, model fallback, cut-off retry, token accounting) and the prompts: culling judgement, parts of the day, develop settings per frame, style proposal, quality check. |
| `imagen` | Imagen AI client: projects, uploads, edit with a profile, download. |
| `adobe` | Lightroom Services API client and OAuth (PKCE and web-app), and `xmp.ts`: `EditRecipe` ⇄ Camera Raw settings (`crs:`), white-balance anchoring, reading a Lightroom export's setup back. |
| `app` | The product: HTTP server and page, `Job` model and persistence, `Pipeline` orchestration, services wiring and cost ledger, studio settings and saved styles, worker pool, client gallery, folder browser. |
| `cli` | `vivah`: loads `.env`, starts the server, opens the browser. |

Tests live next to the code (`*.test.ts`, vitest). Every service is faked in tests; nothing may make a live call. `delivery/src/testing/fixtures.ts` and `ingest/src/exifFixture.ts` build the JPEG/TIFF files the tests need.

## The pipeline

`Pipeline` (`app/src/pipeline.ts`) owns one `Job` and runs it through six stages, each recorded in `job.stages` so a resumed job knows where it was:

| Stage | What happens | Services |
| --- | --- | --- |
| `ingest` | `scan()`: list the dump, `analyzePhoto` each file in the worker pool (thumbnail, 512 px grey, tone statistics, EXIF, embedded XMP), index faces, cluster them into people, describe cameras and suggest clock offsets. | Rekognition |
| `cull` | Bursts per camera body from difference hashes and capture time; blur from Laplacian variance; the model judges the rest (sharp subject, eyes, usable, what the frame is of). | Gemini |
| `rank` | Each frame is `people`, `strangers` or `details`; frames with people are ranked by their most important person and the keep shares per level; details are never cut by ratio. Segments (parts of the day) are labelled across cameras. | Gemini |
| `edit` | A recipe per selected frame: the style's base settings pulled toward each frame's own tones, optional crop in the learned ratio, white balance as a shift from the camera's reading. Then the engine: sidecars + hand-off folder, Imagen, or Adobe. | Gemini, Imagen or Adobe |
| `qc` | Quality verdict on each finished frame (skin, exposure, colour cast, …); findings go to the review and the retouch list. | Gemini |
| `deliver` | Gallery and ZIP of what is approved; `retouch-list.txt`. | – |

Everything the model returns is schema-bound JSON; when a reply is cut off or malformed the call is retried once at a higher temperature, then on the next model, then the pipeline falls back to statistics (`recipeFor` without the model).

Costs are a ledger: the pipeline snapshots the service counters when it takes a job and adds the difference, so a job's spend survives restarts and other jobs.

### Style

A style (`StyleProfile`, `core/src/style/styleProfile.ts`) is base adjustments, tonal targets measured from the references, and Lightroom habits (camera profile, process version, lens corrections, as-shot white balance per camera, crop ratio, mask use). It is learned from a folder of finished photos:

1. Lightroom exports carry their settings in XMP → `profileFromRecipes` (the real settings win).
2. Otherwise from pixels: `imageStats` of the references → targets → `recipeFor` moves each frame toward them.
3. Or a model proposal, an Imagen profile, or the built-in sample.

After the photographer exports from Lightroom, `scanEdited` reads each export's XMP, `correctionFrom` compares it with what was proposed, and `nudgeStyle` moves the saved style by a fraction when enough frames agree (`job.learning`, undoable).

### Workers

`app/src/workers/pool.ts` runs `worker.ts` on up to six threads (one fewer than the machine has). Operations: `analyze` (one decode of an original), `finish` and `preview` (before/after JPEGs, rendering a recipe), `crop` (face crops), `reference` (measure a style reference), `deliver` (web copy for the gallery via `delivery.finishFile`).

## Data

`Job` (`app/src/job.ts`, `version: 3`; older files are migrated on load) is saved as `<output>/.vivahlens/job.json` through `JobSaver` (coalesced writes; anything that mutates the job calls `saver.save()`).

- `phase`: `scanning → scanned → running → done | failed`; `engine`: `sidecar | adobe | imagen`.
- `photos[]`: `state` `pending | cut | selected | editing | awaiting-export | edited | failed`, `kind` `people | strangers | details`, `level`, `segment`, `cutReason`/`cutNote`, `faces`, `judge`, `recipe`, `sidecar`, `edited` (file, thumb), `qc`, review (`approved`, `retouch` + note, `restored`), `correction`/`exportSetup` read back from the export.
- `people[]`: label, level, count, face crop and samples, median age / majority gender, suggested role.
- `cameras[]`: body, serial, time range, `offsetMs` (applied through `timeOf()`); `segments[]`: the parts of the day with their labels and spans.
- `keep`: shares per level and an optional target count; `options`: propose crops, sidecars beside originals, Imagen edit options; `learning`; `costs`; `faces.collectionId` (the Rekognition collection, deleted when the job is disposed and swept at startup).

Output folder: `.vivahlens/` (job.json, `thumbs/`, `small/`, `after/`, `preview/`, `faces/`, `refs/`), `for-lightroom/`, `edited/`, `gallery/` (`index.html`, `photos/`, `thumbs/`), `retouch-list.txt`.

Studio folder (`studioDir()`): `settings.json` (recent jobs, gallery options, keys pasted on the page), `styles/*.json`, `adobe-tokens.json`.

## HTTP API

The server (`app/src/server.ts`) binds `127.0.0.1` on port `VIVAHLENS_PORT` (default 8787) and generates a token per run; every request must carry it as `?t=` (the page keeps it from its own address). Bodies are validated with zod. One job is live at a time.

| Route | Purpose |
| --- | --- |
| `GET /`, `/assets/*` | The page (`ui.ts` + `client/`). |
| `GET /api/state` | Everything the page renders: job, counts, people, cameras, keep preview, services, settings (redacted). |
| `GET /api/photos`, `/api/thumb/:id`, `/api/after/:id`, `/api/face/:id`, `/api/file/*` | Frames and pictures. |
| `GET /api/places`, `/api/folder`, `/api/browse`; `POST /api/folders` | Folder picker. |
| `POST /api/job`, `/api/job/open`, `/api/reset`, `/api/rescan-failed` | Start, resume, start over. |
| `POST /api/people`, `/api/people/merge`, `/api/people/split`, `/api/people/find`, `/api/cameras` | Step 2. |
| `POST /api/style`; `GET /api/imagen/profiles` | Step 3. |
| `POST /api/keep`, `/api/options`, `/api/engine`, `/api/run`, `/api/cancel`, `/api/scan-edited`, `/api/learning/undo` | Step 4. |
| `POST /api/approve`, `/api/reject`, `/api/retouch`, `/api/restore`, `/api/zip`, `/api/gallery/settings`, `/api/reveal` | Step 5. |
| `POST /api/services/check`, `/api/settings/keys`, `/api/adobe/signout`; `GET /adobe/signin`, `/adobe/callback` | Services and Adobe sign-in. |

## Conventions

- `tsc -b` with `strict`, `noUncheckedIndexedAccess`, `noUnusedLocals`, `noUnusedParameters`; the build fails on an unused import or local.
- `npx knip --production` reports files and exports nothing in production reaches; keep it empty apart from the page's scripts, the test fixtures and `scripts/`.
- Errors that the page shows carry a `VivahError` code; services throw them with `retryable` and `retryAfterMs` so the pipeline can back off.
- The client is plain JavaScript modules (`client/app.js`, `dom.js`, `picker.js`) copied to `dist/client` by `scripts/copy-assets.mjs`; the server serves stale assets until `npm run build` runs again.
- Commit per change with the live result in the message; secrets never enter the repository (`.env` is ignored, keys from the page live in the studio folder).
