import { promises as fs } from "node:fs";
import path from "node:path";
import type { WatermarkPosition } from "@vivahlens/delivery";
import { delivered, galleryDir, type Job, type Photo } from "./job.js";
import type { WorkerPool } from "./workers/pool.js";

/**
 * The client gallery: one folder that needs no server, holding the page, a web-size copy of every delivered photo and
 * thumbnails for the grid, with the full-size files next to it in `edited/`. It shows what a client may see and nothing
 * else: no unedited frames, no VIP levels, no counts of what was shot. Open `index.html` in any browser, or upload the
 * whole output folder.
 */
export interface GalleryOptions {
  /** The studio's name, as the page title. */
  studioName?: string;
  /** A PNG with transparency, laid over every web copy. */
  watermark?: { file: string; position?: WatermarkPosition; opacity?: number };
  /** Long edge of the web copies (default 2048). */
  webEdgePx?: number;
  /** Link each photo to its full-size file in `edited/` (default on). */
  fullSizeLinks?: boolean;
}

export interface GalleryDeps {
  pool: Pick<WorkerPool, "deliver">;
  options?: GalleryOptions;
}

const EVENT_TITLES: Record<string, string> = { wedding: "Wedding", birthday: "Birthday", engagement: "Engagement", reception: "Reception", anniversary: "Anniversary", corporate: "Event", other: "Event" };

/** Writes (or brings up to date) the client gallery for the job's delivered frames. Returns the page's path. */
export async function writeGallery(job: Job, deps: GalleryDeps, flags: { remake?: boolean } = {}): Promise<string> {
  const dir = galleryDir(job.output);
  const photosDir = path.join(dir, "photos");
  const thumbsDir = path.join(dir, "thumbs");
  // New gallery settings (a watermark, a size) apply to every copy, so the old ones go first.
  if (flags.remake) await fs.rm(photosDir, { recursive: true, force: true });
  await fs.mkdir(photosDir, { recursive: true });
  await fs.mkdir(thumbsDir, { recursive: true });
  const items: GalleryItem[] = [];
  const keep = new Set<string>();
  const opts = deps.options ?? {};
  for (const p of job.photos) {
    if (!delivered(p) || !p.edited) continue;
    keep.add(`${p.id}.jpg`);
    const web = path.join(photosDir, `${p.id}.jpg`);
    const thumb = path.join(thumbsDir, `${p.id}.jpg`);
    // A copy is remade only when the finished file is newer than it: approving a frame again costs nothing.
    if (await stale(web, p.edited.file)) {
      await deps.pool.deliver({ source: p.edited.file, dest: web, maxEdgePx: opts.webEdgePx ?? 2048, ...(opts.watermark && { watermark: opts.watermark }) }).catch(async () => fs.copyFile(p.edited!.file, web));
    }
    if (await stale(thumb, p.edited.thumb)) await fs.copyFile(p.edited.thumb, thumb).catch(() => undefined);
    items.push({
      id: p.id,
      web: `photos/${p.id}.jpg`,
      thumb: `thumbs/${p.id}.jpg`,
      ...(opts.fullSizeLinks !== false && { full: `../edited/${path.basename(p.edited.file)}` }),
      segment: p.segment ?? 0,
      time: timeOf(p),
    });
  }
  // Frames no longer delivered (unapproved, flagged, rejected) leave the gallery folder too.
  for (const sub of [photosDir, thumbsDir]) {
    for (const name of await fs.readdir(sub).catch(() => [] as string[])) if (!keep.has(name)) await fs.rm(path.join(sub, name), { force: true });
  }
  items.sort((a, b) => a.time - b.time);
  const data: GalleryData = {
    title: opts.studioName?.trim() || `${EVENT_TITLES[job.eventType] ?? "Event"} gallery`,
    subtitle: opts.studioName?.trim() ? `${EVENT_TITLES[job.eventType] ?? "Event"} · ${items.length} photo${items.length === 1 ? "" : "s"}` : `${items.length} photo${items.length === 1 ? "" : "s"}`,
    segments: job.segments.map((s) => s.label.replace(/ · .*$/, "")),
    items,
  };
  await fs.writeFile(path.join(dir, "index.html"), page(data));
  return path.join(dir, "index.html");
}

/** The frame's time with its camera's clock offset applied (see `job.cameras`). */
export const timeOf = (p: Photo, job?: Job): number => (p.capturedAt ?? 0) + (job?.cameras?.find((c) => c.key === p.cull?.camera)?.offsetMs ?? 0);

async function stale(copy: string, source: string): Promise<boolean> {
  try {
    const [c, s] = await Promise.all([fs.stat(copy), fs.stat(source)]);
    return c.mtimeMs < s.mtimeMs;
  } catch {
    return true;
  }
}

interface GalleryItem {
  id: string;
  web: string;
  thumb: string;
  full?: string;
  segment: number;
  time: number;
}

interface GalleryData {
  title: string;
  subtitle: string;
  segments: string[];
  items: GalleryItem[];
}

const page = (data: GalleryData): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(data.title)}</title>
<style>
:root{--accent:#6d4ddb;--ink:#1d1a2b;--muted:#6b6880;--line:#e6e3f0;--bg:#faf9fd}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,Segoe UI,Roboto,sans-serif;color:var(--ink);background:var(--bg)}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:18px 24px;background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:2}
h1{font-size:20px;margin:0}.sub{color:var(--muted);font-size:13px}
nav{display:flex;gap:8px;flex-wrap:wrap}
button{font:inherit;border:1px solid var(--line);background:#fff;border-radius:999px;padding:6px 14px;cursor:pointer}
button[aria-pressed="true"]{background:var(--accent);color:#fff;border-color:var(--accent)}
.seg{padding:16px 24px 4px;color:var(--muted);font-size:13px;text-transform:uppercase;letter-spacing:.04em}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;padding:12px 24px}
figure{margin:0;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden;cursor:zoom-in}
figure img{display:block;width:100%;aspect-ratio:3/2;object-fit:cover;background:#eee}
dialog{border:0;padding:0;background:#111;max-width:96vw;max-height:96vh}
dialog::backdrop{background:rgba(0,0,0,.85)}
dialog img{display:block;max-width:96vw;max-height:88vh;object-fit:contain}
.bar{display:flex;gap:10px;justify-content:space-between;align-items:center;padding:8px 12px;color:#ddd;font-size:13px}
.bar a{color:#fff}.bar button{background:transparent;color:#fff;border-color:#555}
footer{padding:24px;color:var(--muted);font-size:12px;text-align:center}
</style></head><body>
<header><div><h1 id="title"></h1><div class="sub" id="sub"></div></div><nav id="parts"></nav></header>
<main id="main"></main>
<dialog id="box"><div class="bar"><button id="prev" type="button">‹ Previous</button><span id="pos"></span><span><a id="full" download>Download full size</a></span><button id="next" type="button">Next ›</button><button id="close" type="button">Close</button></div><img id="big" alt=""></dialog>
<footer>Use the arrow keys to move between photos.</footer>
<script id="data" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script>
const data = JSON.parse(document.getElementById("data").textContent);
document.getElementById("title").textContent = data.title;
document.getElementById("sub").textContent = data.subtitle;
const parts = [...new Set(data.items.map(i => i.segment))];
let part = "all", current = -1;
const nav = document.getElementById("parts");
if (parts.length > 1) for (const id of ["all", ...parts]) { const b = document.createElement("button"); b.textContent = id === "all" ? "All" : (data.segments[id] || "Part " + (id + 1)); b.setAttribute("aria-pressed", String(id === part)); b.onclick = () => { part = id; draw(); }; nav.append(b); }
const shown = () => data.items.filter(i => part === "all" || i.segment === part);
function draw() {
  for (const b of nav.children) b.setAttribute("aria-pressed", String(b.textContent === (part === "all" ? "All" : (data.segments[part] || "Part " + (part + 1)))));
  const main = document.getElementById("main"); main.replaceChildren();
  const groups = new Map();
  for (const it of shown()) { if (!groups.has(it.segment)) groups.set(it.segment, []); groups.get(it.segment).push(it); }
  for (const [seg, items] of groups) {
    if (groups.size > 1) { const h = document.createElement("div"); h.className = "seg"; h.textContent = data.segments[seg] || "Photos"; main.append(h); }
    const grid = document.createElement("div"); grid.className = "grid";
    for (const it of items) { const f = document.createElement("figure"); const img = document.createElement("img"); img.loading = "lazy"; img.src = it.thumb; img.alt = ""; f.append(img); f.onclick = () => open(shown().indexOf(it)); grid.append(f); }
    main.append(grid);
  }
}
const box = document.getElementById("box");
function open(i) { const list = shown(); if (i < 0 || i >= list.length) return; current = i; const it = list[i]; document.getElementById("big").src = it.web; document.getElementById("pos").textContent = (i + 1) + " / " + list.length; const full = document.getElementById("full"); full.href = it.full || it.web; if (!box.open) box.showModal(); }
document.getElementById("prev").onclick = () => open(current - 1);
document.getElementById("next").onclick = () => open(current + 1);
document.getElementById("close").onclick = () => box.close();
box.onclick = (e) => { if (e.target === box) box.close(); };
document.addEventListener("keydown", (e) => { if (!box.open) return; if (e.key === "ArrowLeft") open(current - 1); if (e.key === "ArrowRight") open(current + 1); });
draw();
</script></body></html>
`;

const escapeHtml = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
