import { promises as fs } from "node:fs";
import path from "node:path";
import { counts, galleryDir, thumbFile, type Job } from "./job.js";

/**
 * A client gallery that needs no server: one folder with the page, the before and after pictures, and the full-size files
 * next to it in `edited/`. Open `index.html` in any browser, or hand the whole output folder over.
 */
export async function writeGallery(job: Job): Promise<string> {
  const dir = galleryDir(job.output);
  await fs.mkdir(path.join(dir, "before"), { recursive: true });
  await fs.mkdir(path.join(dir, "after"), { recursive: true });
  const items: GalleryItem[] = [];
  for (const p of job.photos) {
    if (p.state !== "edited" || !p.edited) continue;
    const before = `before/${p.id}.jpg`;
    const after = `after/${p.id}.jpg`;
    await fs.copyFile(thumbFile(job.output, p.id), path.join(dir, before)).catch(() => undefined);
    await fs.copyFile(p.edited.thumb, path.join(dir, after)).catch(() => undefined);
    items.push({
      id: p.id,
      name: p.name,
      before,
      after,
      full: `../edited/${path.basename(p.edited.file)}`,
      level: p.level ?? "guest",
      segment: p.segment ?? 0,
      time: p.capturedAt ?? 0,
    });
  }
  items.sort((a, b) => a.time - b.time);
  const c = counts(job);
  const data = {
    title: `${job.eventType === "wedding" ? "Wedding" : "Birthday"} gallery`,
    delivered: c.edited,
    raw: c.raw,
    byLevel: c.byLevel,
    segments: job.segments.map((s) => s.label),
    style: job.style?.name ?? "",
    items,
  };
  await fs.writeFile(path.join(dir, "index.html"), page(data));
  return path.join(dir, "index.html");
}

interface GalleryItem {
  id: string;
  name: string;
  before: string;
  after: string;
  full: string;
  level: string;
  segment: number;
  time: number;
}

const page = (data: unknown): string => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>VivahLens gallery</title>
<style>
:root{--accent:#6d4ddb;--ink:#1d1a2b;--muted:#6b6880;--line:#e6e3f0;--bg:#faf9fd}
*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,Segoe UI,Roboto,sans-serif;color:var(--ink);background:var(--bg)}
header{display:flex;flex-wrap:wrap;gap:12px;align-items:center;justify-content:space-between;padding:18px 24px;background:#fff;border-bottom:1px solid var(--line);position:sticky;top:0;z-index:2}
h1{font-size:20px;margin:0}.sub{color:var(--muted);font-size:13px}
.controls{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
button{font:inherit;border:1px solid var(--line);background:#fff;border-radius:999px;padding:6px 14px;cursor:pointer}
button[aria-pressed="true"]{background:var(--accent);color:#fff;border-color:var(--accent)}
.seg{padding:16px 24px 4px;color:var(--muted);font-size:13px;text-transform:uppercase;letter-spacing:.04em}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;padding:12px 24px}
figure{margin:0;background:#fff;border:1px solid var(--line);border-radius:12px;overflow:hidden}
figure img{display:block;width:100%;aspect-ratio:3/2;object-fit:cover;background:#eee}
figcaption{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;font-size:12px;color:var(--muted)}
.badge{background:#efeaff;color:var(--accent);border-radius:999px;padding:2px 8px;font-weight:600}
a{color:var(--accent)}
</style></head><body>
<header><div><h1 id="title"></h1><div class="sub" id="sub"></div></div>
<div class="controls"><span class="sub">Show</span><button id="before" aria-pressed="false">Before</button><button id="after" aria-pressed="true">After</button>
<span class="sub" style="margin-left:12px">People</span><span id="filters"></span></div></header>
<main id="main"></main>
<script id="data" type="application/json">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script>
const data = JSON.parse(document.getElementById("data").textContent);
const LEVELS = [["all","All"],["L1","L1"],["L2","L2"],["L3","L3"],["guest","Guests"]];
let view = "after", level = "all";
document.getElementById("title").textContent = data.title;
document.getElementById("sub").textContent = "Delivered, edited in " + (data.style || "your style") + ": " + data.delivered + " of " + data.raw;
const filters = document.getElementById("filters");
for (const [id, label] of LEVELS) { const b = document.createElement("button"); b.textContent = label + (id === "all" ? "" : " · " + (data.byLevel[id] ?? 0)); b.setAttribute("aria-pressed", String(id === level)); b.onclick = () => { level = id; draw(); }; filters.append(b); }
for (const v of ["before","after"]) document.getElementById(v).onclick = () => { view = v; draw(); };
function draw() {
  for (const v of ["before","after"]) document.getElementById(v).setAttribute("aria-pressed", String(view === v));
  for (const b of filters.children) b.setAttribute("aria-pressed", String(b.textContent.startsWith(LEVELS.find(l => l[0] === level)[1])));
  const main = document.getElementById("main"); main.replaceChildren();
  const groups = new Map();
  for (const it of data.items) { if (level !== "all" && it.level !== level) continue; if (!groups.has(it.segment)) groups.set(it.segment, []); groups.get(it.segment).push(it); }
  for (const [seg, items] of groups) {
    const h = document.createElement("div"); h.className = "seg"; h.textContent = data.segments[seg] || "Photos"; main.append(h);
    const grid = document.createElement("div"); grid.className = "grid";
    for (const it of items) {
      const f = document.createElement("figure");
      const img = document.createElement("img"); img.loading = "lazy"; img.src = view === "after" ? it.after : it.before; img.alt = it.name;
      const cap = document.createElement("figcaption");
      const a = document.createElement("a"); a.href = it.full; a.textContent = "Full size"; a.download = "";
      const badge = document.createElement("span"); badge.className = "badge"; badge.textContent = it.level === "guest" ? "Guest" : it.level;
      cap.append(a, badge); f.append(img, cap); grid.append(f);
    }
    main.append(grid);
  }
}
draw();
</script></body></html>
`;
