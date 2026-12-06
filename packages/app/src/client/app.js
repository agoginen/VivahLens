// @ts-check
// The five steps: dump → people → style → run → gallery. The server holds the job; this page shows it and sends choices back.
import { $, h } from "./dom.js";
import { openFolderPicker } from "./picker.js";

const token = /** @type {HTMLMetaElement} */ (document.querySelector('meta[name="vivah-token"]')).content;
const withToken = (/** @type {string} */ path) => `${path}${path.includes("?") ? "&" : "?"}t=${encodeURIComponent(token)}`;
const get = (/** @type {string} */ path) => fetch(withToken(path), { cache: "no-store" });
const post = (/** @type {string} */ path, /** @type {unknown} */ body) =>
  fetch(withToken(path), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });

const STEPS = ["Upload dump", "Set VIP levels", "Your style", "Auto cull + edit", "Delivered"];
const LEVELS = [
  ["L1", "L1", "Every good frame kept and edited first."],
  ["L2", "L2", "Strong coverage: most good frames kept."],
  ["L3", "L3", "Best frames only."],
  ["guest", "Guest", "Kept only when the frame is strong."],
];
const STAGES = [
  ["ingest", "Ingest", "Merge every camera, time-sync, read metadata"],
  ["cull", "Cull", "Blur, closed eyes, duplicate bursts"],
  ["rank", "Rank by VIP level", "Who matters decides what is kept"],
  ["edit", "Edit to your style", "Every frame finished to the look you taught"],
  ["qc", "Quality check", "Skin, exposure, style match"],
  ["deliver", "Deliver", "Full-res export and client gallery"],
];
const CUT_REASONS = { blurry: "Blurry", duplicate: "Duplicate burst", "closed-eyes": "Eyes shut", "not-selected": "Not selected for this VIP level" };

/** @type {any} */
let state = { job: null, busy: false, adobe: { configured: false, signedIn: false }, faces: { ok: false }, styles: [], settings: {} };
/** @type {any[]} */
let photos = [];
let step = 1;
let stepChosen = false;
/** The step-1 form, kept between redraws. */
const form = { eventType: "wedding", input: "", output: "", outputTouched: false };
const styleForm = { folder: "", name: "My style" };
const view = { mode: "after", filter: "all", select: false, /** @type {Set<string>} */ selected: new Set(), showCut: false };
let lastPhotosKey = "";
let pollTimer = 0;
/** @type {Record<string, boolean>} */
const peopleDirty = {};

function status(/** @type {string} */ text, error = false) {
  const el = $("status");
  el.textContent = text;
  el.classList.toggle("error", error);
}

async function call(/** @type {string} */ path, /** @type {unknown} */ [body] = []) {
  try {
    const res = await post(path, body);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      status(data.error ?? `Request failed (${res.status})`, true);
      return undefined;
    }
    status("");
    if (data && typeof data === "object" && "job" in data) {
      state = data;
      await refreshPhotos(true);
      draw();
    }
    return data;
  } catch (err) {
    status(err instanceof Error ? err.message : String(err), true);
    return undefined;
  }
}

async function refreshState() {
  try {
    const res = await get("/api/state");
    if (!res.ok) return;
    state = await res.json();
  } catch {
    status("The VivahLens server is not answering. Is it still running?", true);
  }
}

async function refreshPhotos(force = false) {
  const job = state.job;
  if (!job) {
    photos = [];
    lastPhotosKey = "";
    return;
  }
  const key = `${job.id}:${job.phase}:${job.progress.stage}:${job.progress.done}:${job.counts.edited}:${job.counts.cut}:${job.counts.flagged}:${job.counts.approved}`;
  if (!force && key === lastPhotosKey) return;
  lastPhotosKey = key;
  try {
    const res = await get("/api/photos");
    if (res.ok) photos = (await res.json()).photos;
  } catch {
    // keep what we had
  }
}

function schedule() {
  clearTimeout(pollTimer);
  const quick = state.busy || state.job?.phase === "scanning" || state.job?.phase === "running";
  pollTimer = window.setTimeout(tick, quick ? 1500 : 6000);
}

let lastSignature = "";
const typing = () => {
  const el = document.activeElement;
  return el instanceof HTMLInputElement ? el.type === "text" : el instanceof HTMLTextAreaElement;
};

/** Polls, and redraws only when something changed and the person is not in the middle of typing. */
async function tick() {
  const phaseBefore = state.job?.phase;
  await refreshState();
  await refreshPhotos();
  const signature = JSON.stringify(state) + lastPhotosKey;
  const changed = signature !== lastSignature;
  if (changed && (!typing() || state.job?.phase !== phaseBefore)) {
    lastSignature = signature;
    draw();
  }
  schedule();
}

/** The furthest step the job allows. */
function maxStep() {
  const job = state.job;
  if (!job) return 1;
  if (job.phase === "scanning" || job.phase === "failed") return 1;
  if (job.phase === "done") return 5;
  return 4;
}

function autoStep() {
  const job = state.job;
  if (!job) return 1;
  if (job.phase === "scanning" || job.phase === "failed") return 1;
  if (job.phase === "running") return 4;
  if (job.phase === "done") return 5;
  if (!job.style) return job.people.length || !job.faces.available ? 2 : 2;
  return 4;
}

function go(/** @type {number} */ to) {
  step = Math.max(1, Math.min(maxStep(), to));
  stepChosen = true;
  view.selected.clear();
  draw();
  window.scrollTo({ top: 0 });
}

function draw() {
  if (!stepChosen) step = autoStep();
  else step = Math.min(step, maxStep());
  if (state.job?.phase === "running" && step !== 4 && !stepChosen) step = 4;
  drawSteps();
  drawTools();
  const main = $("main");
  main.replaceChildren([drawStep1, drawStep2, drawStep3, drawStep4, drawStep5][step - 1]());
  drawFoot();
}

function drawSteps() {
  const limit = maxStep();
  $("steps").replaceChildren(
    ...STEPS.map((name, i) =>
      h("button", { type: "button", class: i + 1 < step ? "done" : "", "aria-current": i + 1 === step ? "step" : undefined, disabled: i + 1 > limit, onclick: () => go(i + 1) }, h("span", { class: "n" }, String(i + 1)), name),
    ),
  );
}

function drawTools() {
  const a = state.adobe;
  const adobe = !a.configured
    ? h("span", { class: "pill warn", title: "Put ADOBE_CLIENT_ID in .env to enable Lightroom editing" }, "Adobe: not configured")
    : a.signedIn
      ? h("span", { class: "pill ok" }, "Adobe: signed in")
      : h("a", { class: "pill", href: withToken("/adobe/signin") }, "Sign in to Adobe");
  const faces = state.faces.ok ? h("span", { class: "pill ok" }, "Faces: on") : h("span", { class: "pill warn", title: state.faces.reason ?? "" }, "Faces: off");
  $("tools").replaceChildren(adobe, faces, h("span", { class: "pill" }, state.job ? "Job open" : "No job"));
}

function drawFoot() {
  const job = state.job;
  const back = h("button", { type: "button", disabled: step === 1, onclick: () => go(step - 1) }, "← Back");
  /** @type {HTMLElement[]} */
  const right = [];
  if (step < 5) {
    const canNext = step < maxStep() && !(step === 3 && !job?.style) && !(step === 4 && job?.phase !== "done");
    right.push(h("button", { type: "button", class: "primary", disabled: !canNext, onclick: () => go(step + 1) }, step === 4 ? "See the gallery →" : "Next →"));
  } else {
    right.push(h("button", { type: "button", onclick: startOver }, "Start over"));
  }
  $("foot").replaceChildren(back, h("span", { class: "spacer" }), h("span", { class: "pill" }, `Step ${step} of 5`), ...right);
}

async function startOver() {
  if (!confirm("Close this job and start a new one? Nothing on disk is deleted.")) return;
  stepChosen = false;
  await call("/api/reset");
  step = 1;
  draw();
}

// ---------- Step 1: upload dump ----------

function folderField(/** @type {{ label: string, id?: string, value: string, hint?: string, placeholder?: string, canCreate?: boolean, onChange: (v: string) => void }} */ opts) {
  const input = /** @type {HTMLInputElement} */ (h("input", { type: "text", id: opts.id, value: opts.value, placeholder: opts.placeholder ?? "C:\\Photos\\…", spellcheck: "false", oninput: (/** @type {Event} */ e) => opts.onChange(/** @type {HTMLInputElement} */ (e.target).value) }));
  return h(
    "div",
    { class: "field" },
    h("label", {}, opts.label),
    h("div", { class: "row" }, input, h("button", { type: "button", onclick: () => openFolderPicker({ get, post, title: opts.label, start: opts.value || undefined, canCreate: opts.canCreate ?? false, onPick: (p) => { opts.onChange(p); draw(); } }) }, "Browse…")),
    opts.hint ? h("p", { class: "hint" }, opts.hint) : null,
  );
}

const defaultOutput = (/** @type {string} */ input) => {
  const clean = input.replace(/[\\/]+$/, "");
  return clean ? `${clean} - VivahLens` : "";
};

function drawStep1() {
  const job = state.job;
  if (!form.input && state.settings.lastInput && !job) form.input = state.settings.lastInput;
  if (!form.outputTouched) form.output = defaultOutput(form.input);
  const scanning = job?.phase === "scanning";

  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Upload dump"),
    h("p", { class: "lead" }, "Point VivahLens at the full card dump: RAW or JPEG, every camera, no pre-sorting. Sub-folders are read too."),
    h("div", { class: "field" }, h("label", {}, "Event type"), h("div", { class: "choices" }, ["wedding", "birthday"].map((t) => h("button", { type: "button", "aria-pressed": String(form.eventType === t), disabled: scanning, onclick: () => { form.eventType = t; draw(); } }, t === "wedding" ? "Wedding" : "Birthday")))),
    folderField({ label: "Dump folder", id: "input-folder", value: form.input, hint: "The folder with all the photos from the event.", onChange: (v) => { form.input = v; if (!form.outputTouched) form.output = defaultOutput(v); syncStep1(); } }),
    folderField({ label: "Deliver to", id: "output-folder", value: form.output, hint: "Edited photos, the gallery and the job's own files go here. Made for you if it does not exist.", canCreate: true, onChange: (v) => { form.output = v; form.outputTouched = true; } }),
    h("div", { class: form.input ? "drop ready" : "drop", id: "drop" }, h("strong", {}, form.input ? form.input : "No folder chosen yet"), form.input ? "Ready to read. Nothing is copied or changed in this folder." : "Choose the dump folder above."),
    job && job.phase !== "scanning" && job.phase !== "failed" ? h("p", { class: "notice ok" }, `Open job: ${job.counts.raw} files from ${job.input}. Reading a new folder replaces it on this page (its files stay on disk).`) : null,
    job?.failure ? h("p", { class: "notice bad" }, job.failure) : null,
    scanning ? progressBlock(job) : null,
    h(
      "div",
      { class: "row mt16" },
      h("button", { type: "button", class: "primary", id: "read-dump", disabled: !form.input || scanning || state.busy, onclick: readDump }, scanning ? "Reading…" : "Read the dump →"),
      scanning ? h("button", { type: "button", onclick: () => call("/api/cancel") }, "Stop") : null,
      !job && state.settings.lastOutput ? h("button", { type: "button", onclick: () => call("/api/job/open", [{ output: state.settings.lastOutput }]) }, "Resume last job") : null,
    ),
  );

  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "The whole job is three inputs"),
    h("ol", {}, h("li", {}, h("strong", {}, "The dump."), " Every file, as it came off the cards."), h("li", {}, h("strong", {}, "Who matters."), " VIP levels for the people the dump shows you."), h("li", {}, h("strong", {}, "Your style."), " 30–50 finished photos; no sliders, no presets.")),
    h("p", {}, "Everything else is automatic: cull, rank, edit, check, deliver."),
    h("h3", { class: "mt14" }, "Editing engine"),
    state.adobe.signedIn ? h("p", {}, "Adobe Lightroom is signed in: every photo is developed by Lightroom's engine in the cloud and exported at full size.") : state.adobe.configured ? h("p", {}, h("a", { href: withToken("/adobe/signin") }, "Sign in to Adobe"), " to develop with Lightroom. Without it the built-in editor finishes photos from the camera's preview.") : h("p", {}, "Add ", h("code", {}, "ADOBE_CLIENT_ID"), " to ", h("code", {}, ".env"), " and restart to develop with Lightroom. The built-in editor works without it."),
    h("h3", { class: "mt14" }, "Face grouping"),
    state.faces.ok ? h("p", {}, "On. People are found and grouped from the dump, on this computer.") : h("p", {}, "Off. ", state.faces.reason ?? "", " Without it, every frame is treated as L1."),
  );
  return h("div", { class: "layout" }, main, aside);
}

/** Keeps the parts of step 1 that depend on the dump folder in step with it while the person types, without a redraw. */
function syncStep1() {
  const out = /** @type {HTMLInputElement | null} */ (document.getElementById("output-folder"));
  if (out && !form.outputTouched) out.value = form.output;
  const read = /** @type {HTMLButtonElement | null} */ (document.getElementById("read-dump"));
  if (read) read.disabled = !form.input || state.busy;
  const drop = document.getElementById("drop");
  if (drop) {
    drop.className = form.input ? "drop ready" : "drop";
    drop.replaceChildren(h("strong", {}, form.input ? form.input : "No folder chosen yet"), form.input ? "Ready to read. Nothing is copied or changed in this folder." : "Choose the dump folder above.");
  }
}

async function readDump() {
  stepChosen = false;
  await call("/api/job", [{ eventType: form.eventType, input: form.input, ...(form.output && { output: form.output }) }]);
}

function progressBlock(/** @type {any} */ job) {
  const p = job.progress;
  const finished = job.phase === "done" || job.phase === "scanned";
  const pct = finished ? 100 : p.total ? Math.round((100 * p.done) / p.total) : 0;
  const label = { scan: "Reading photos", faces: "Grouping people", edit: "Editing", cull: "Culling", rank: "Ranking", deliver: "Delivering", ingest: "Reading", qc: "Checking", idle: "Working" }[/** @type {string} */ (p.stage)] ?? "Working";
  const seconds = p.startedAt && p.finishedAt ? Math.round((p.finishedAt - p.startedAt) / 1000) : 0;
  const log = h("pre", { class: "log" }, p.log.slice(-12).join("\n"));
  queueMicrotask(() => { log.scrollTop = log.scrollHeight; });
  return h(
    "div",
    {},
    h("p", { class: "hint" }, finished ? `Finished${seconds ? ` in ${seconds} s` : ""}.` : `${label}: ${p.done} of ${p.total || "…"} (${pct}%)`),
    h("div", { class: "progress", role: "progressbar", "aria-valuenow": pct }, h("span", { style: { width: `${pct}%` } })),
    log,
  );
}

// ---------- Step 2: VIP levels ----------

function drawStep2() {
  const job = state.job;
  const people = job.people;
  const cards = people.map((/** @type {any} */ person) =>
    h(
      "div",
      { class: "person" },
      h("img", { class: "face", src: withToken(`/api/face/${person.id}`), alt: "" }),
      h("input", { type: "text", value: person.label, "aria-label": "Name", maxlength: 60, oninput: (/** @type {Event} */ e) => { person.label = /** @type {HTMLInputElement} */ (e.target).value; peopleDirty[person.id] = true; } }),
      h("div", { class: "count" }, `${person.count} photo${person.count === 1 ? "" : "s"}`),
      h("div", { class: "levels" }, LEVELS.map(([id, label]) => h("button", { type: "button", "aria-pressed": String(person.level === id), onclick: () => { person.level = id; peopleDirty[person.id] = true; savePeople(); draw(); } }, label))),
    ),
  );
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Set VIP levels"),
    h("p", { class: "lead" }, "Faces grouped from the dump. Names are guessed from how often each person appears — rename anyone, and set how much coverage they get."),
    !job.faces.available ? h("p", { class: "notice warn" }, "Face grouping is off on this computer. ", job.faces.reason ?? "", " Every frame will be treated as L1 (keep every good frame).") : null,
    job.faces.available && people.length === 0 ? h("p", { class: "notice" }, "No person appeared in two or more photos, so there are no cards. Every frame is treated as L1.") : null,
    h("div", { class: "people" }, cards),
    people.length ? h("div", { class: "row mt16" }, h("button", { type: "button", onclick: () => savePeople(true) }, "Save names")) : null,
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "What the levels mean"),
    h("div", { class: "legend" }, LEVELS.map(([id, label, text]) => h("div", {}, h("span", { class: "lv" }, label), text))),
    h("p", { class: "mt12" }, `Pre-filled for a ${job.eventType}. Cut frames stay recoverable later.`),
  );
  return h("div", { class: "layout" }, main, aside);
}

let peopleSaveTimer = 0;
function savePeople(now = false) {
  clearTimeout(peopleSaveTimer);
  const send = () => post("/api/people", { people: state.job.people.map((/** @type {any} */ p) => ({ id: p.id, label: p.label, level: p.level })) }).then(() => status(now ? "Names saved." : "")).catch(() => status("Could not save people.", true));
  if (now) send();
  else peopleSaveTimer = window.setTimeout(send, 600);
}

// ---------- Step 3: style ----------

function drawStep3() {
  const job = state.job;
  if (!styleForm.folder && state.settings.lastReferences) styleForm.folder = state.settings.lastReferences;
  const current = job.style;
  const learning = state.busy && job.phase === "scanned" && !current;
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Your style"),
    h("p", { class: "lead" }, "Drop in 30–50 finished photos you are proud of. VivahLens reads their look — tone, colour, contrast — and finishes every frame to match. If they were exported from Lightroom with metadata, their exact develop settings are used."),
    current ? h("p", { class: "notice ok" }, h("strong", {}, current.name), ` — ${current.summary}`) : h("p", { class: "notice" }, "No style chosen yet."),
    folderField({ label: "Folder of finished reference photos (JPEG)", id: "refs-folder", value: styleForm.folder, hint: "Only this folder is read, up to 80 photos.", onChange: (v) => { styleForm.folder = v; syncStep3(); } }),
    h("div", { class: "field" }, h("label", {}, "Name this style"), h("input", { type: "text", value: styleForm.name, maxlength: 60, oninput: (/** @type {Event} */ e) => { styleForm.name = /** @type {HTMLInputElement} */ (e.target).value; syncStep3(); } })),
    h(
      "div",
      { class: "row" },
      h("button", { type: "button", class: "primary", id: "learn-style", disabled: !styleForm.folder || !styleForm.name.trim() || state.busy, onclick: learnStyle }, state.busy ? "Learning…" : "Learn this style"),
      h("button", { type: "button", disabled: state.busy, onclick: () => call("/api/style", [{ mode: "sample" }]) }, "Load sample style"),
    ),
    learning ? progressBlock(job) : null,
    state.styles.length ? h("h3", { class: "mt20" }, "Saved in your studio") : null,
    h(
      "div",
      { class: "styles" },
      state.styles.map((/** @type {any} */ s) =>
        h(
          "div",
          { class: current?.id === s.id ? "style-item current" : "style-item" },
          h("div", { class: "grow" }, h("div", { class: "name" }, s.name), h("div", { class: "sum" }, s.summary)),
          h("button", { type: "button", class: "small", disabled: state.busy, onclick: () => call("/api/style", [{ mode: "saved", id: s.id }]) }, "Use"),
        ),
      ),
    ),
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "No sliders. No presets."),
    h("p", {}, "The references define the look. Each frame is then corrected for its own exposure and white balance toward that look, so a dark dance floor and a sunny lawn both end up in your style."),
    h("p", {}, "Learned styles are saved to your studio and offered on future jobs."),
  );
  return h("div", { class: "layout" }, main, aside);
}

function syncStep3() {
  const learn = /** @type {HTMLButtonElement | null} */ (document.getElementById("learn-style"));
  if (learn) learn.disabled = !styleForm.folder || !styleForm.name.trim() || state.busy;
}

async function learnStyle() {
  await call("/api/style", [{ mode: "folder", folder: styleForm.folder, name: styleForm.name.trim(), save: true }]);
}

// ---------- Step 4: run ----------

function drawStep4() {
  const job = state.job;
  const running = job.phase === "running";
  const done = job.phase === "done";
  const c = job.counts;
  const edited = photos.filter((p) => p.state === "edited").sort((a, b) => (a.capturedAt ?? 0) - (b.capturedAt ?? 0));
  const cut = photos.filter((p) => p.state === "cut");
  const engineRow = h(
    "div",
    { class: "field" },
    h("label", {}, "Editing engine"),
    h(
      "div",
      { class: "choices" },
      h("button", { type: "button", "aria-pressed": String(job.engine === "adobe"), disabled: running || !state.adobe.signedIn, title: state.adobe.signedIn ? "" : "Sign in to Adobe first", onclick: () => call("/api/engine", [{ engine: "adobe" }]) }, "Adobe Lightroom (cloud)"),
      h("button", { type: "button", "aria-pressed": String(job.engine === "local"), disabled: running, onclick: () => call("/api/engine", [{ engine: "local" }]) }, "Built-in editor (this computer)"),
    ),
    h("p", { class: "hint" }, job.engine === "adobe" ? "Each selected photo is uploaded to your Lightroom catalog, developed with your style, and exported at full size." : "Photos are finished from the camera's full-size preview on this computer; nothing is uploaded."),
  );
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Auto cull + edit"),
    h("p", { class: "lead" }, "Press start. Walk away."),
    !job.style ? h("p", { class: "notice warn" }, "Choose a style in step 3 first.") : null,
    engineRow,
    h(
      "div",
      { class: "row" },
      h("button", { type: "button", class: "primary", disabled: running || state.busy || !job.style, onclick: () => { stepChosen = true; call("/api/run"); } }, done ? "Run again" : c.edited ? "Continue" : "Start"),
      running ? h("button", { type: "button", onclick: () => call("/api/cancel") }, "Stop") : null,
      job.failure ? h("span", { class: "notice bad m0" }, job.failure) : null,
    ),
    h("div", { class: "counters" }, counter(c.raw, "Raw files"), counter(c.cut, "Cut automatically"), counter(c.edited, running ? "Edited so far" : "Edited and delivering")),
    running || done ? progressBlock(job) : null,
    h("h3", { class: "row mt16" }, running ? "Edited so far" : done ? "Edited" : "Nothing edited yet"),
    edited.length ? photoGrid(edited.slice(-120), { after: true }) : h("p", { class: "empty" }, "Edited photos appear here as they finish."),
    h(
      "div",
      { class: "row mt12" },
      h("p", { class: "hint grow" }, `Cut frames stay recoverable${cut.length ? ` — ${cut.length} set aside.` : "."}`),
      cut.length ? h("button", { type: "button", class: "small", onclick: () => { view.showCut = !view.showCut; draw(); } }, view.showCut ? "Hide cut frames" : "Show cut frames") : null,
    ),
    view.showCut && cut.length ? cutGrid(cut) : null,
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "What runs"),
    h(
      "div",
      { class: "stages" },
      STAGES.map(([id, name, what]) => {
        const st = job.stages[id];
        const icon = st === "done" ? "✓" : st === "failed" ? "!" : st === "running" ? "…" : String(STAGES.findIndex((s) => s[0] === id) + 1);
        return h("div", { class: `stage ${st}` }, h("span", { class: "dot" }, icon), h("div", {}, h("div", { class: "name" }, name), h("div", { class: "what" }, what)), h("span", { class: "what" }, st === "pending" ? "" : st));
      }),
    ),
  );
  return h("div", { class: "layout" }, main, aside);
}

const counter = (/** @type {number} */ n, /** @type {string} */ label) => h("div", { class: "counter" }, h("div", { class: "big" }, n.toLocaleString()), h("div", { class: "lbl" }, label));

function cutGrid(/** @type {any[]} */ cut) {
  return h(
    "ul",
    { class: "grid" },
    cut.slice(0, 200).map((p) =>
      h(
        "li",
        { class: "tile" },
        h("img", { src: withToken(`/api/thumb/${p.id}`), alt: p.name, loading: "lazy", onclick: () => openDetail(p) }),
        h("div", { class: "reason" }, CUT_REASONS[/** @type {keyof CUT_REASONS} */ (p.cutReason)] ?? p.cutReason ?? ""),
        h("div", { class: "meta" }, h("span", { class: "name", title: p.name }, p.name.split("/").pop()), h("button", { type: "button", class: "small", disabled: state.busy, onclick: () => call("/api/restore", [{ ids: [p.id] }]) }, "Bring back")),
      ),
    ),
  );
}

/** @param {any[]} list @param {{ after: boolean, select?: boolean }} opts */
function photoGrid(list, opts) {
  const segments = state.job.segments ?? [];
  /** @type {HTMLElement[]} */
  const out = [];
  let lastSeg = -2;
  let ul = null;
  for (const p of list) {
    const seg = p.segment ?? -1;
    if (seg !== lastSeg || !ul) {
      lastSeg = seg;
      out.push(h("div", { class: "segment" }, segments[seg]?.label ?? (seg === -1 ? "Photos" : `Part ${seg + 1}`)));
      ul = h("ul", { class: "grid" });
      out.push(ul);
    }
    ul.append(tile(p, opts));
  }
  return h("div", {}, out);
}

/** @param {any} p @param {{ after: boolean, select?: boolean }} opts */
function tile(p, opts) {
  const src = opts.after && p.after ? `/api/after/${p.id}` : `/api/thumb/${p.id}`;
  const selected = view.selected.has(p.id);
  const level = p.level ?? "guest";
  return h(
    "li",
    { class: selected ? "tile selected" : "tile", "data-id": p.id },
    h("img", { src: withToken(src), alt: p.name, loading: "lazy", onclick: () => (opts.select ? toggleSelect(p.id) : openDetail(p)) }),
    h("span", { class: `badge ${level}` }, level === "guest" ? "Guest" : level),
    h("span", { class: "flags" }, p.approved ? h("span", { class: "flag ok", title: "Approved" }, "✓") : null, p.retouch ? h("span", { class: "flag warn", title: (p.qc?.flags ?? []).join(", ") || p.retouchNote || "Flagged for retouch" }, "Retouch") : null, p.restored ? h("span", { class: "flag", title: "Brought back after the cull" }, "Restored") : null),
    opts.select ? h("input", { type: "checkbox", class: "pick", checked: selected, "aria-label": `Select ${p.name}`, onchange: () => toggleSelect(p.id) }) : null,
    h("div", { class: "meta" }, h("span", { class: "name", title: p.name }, p.name.split("/").pop()), h("span", {}, p.engine === "adobe" ? "LR" : "")),
  );
}

function toggleSelect(/** @type {string} */ id) {
  if (view.selected.has(id)) view.selected.delete(id);
  else view.selected.add(id);
  draw();
}

// ---------- Step 5: delivered ----------

function drawStep5() {
  const job = state.job;
  const c = job.counts;
  const minutes = job.deliveredAt && job.createdAt ? Math.max(1, Math.round((job.deliveredAt - job.createdAt) / 60000)) : null;
  const edited = photos.filter((p) => p.state === "edited").sort((a, b) => (a.capturedAt ?? 0) - (b.capturedAt ?? 0));
  const cut = photos.filter((p) => p.state === "cut");
  const list = view.filter === "all" ? edited : view.filter === "flagged" ? edited.filter((p) => p.retouch) : view.filter === "cut" ? cut : edited.filter((p) => (p.level ?? "guest") === view.filter);
  const filters = [
    ["all", `All · ${c.edited}`],
    ["L1", `L1 · ${c.byLevel.L1}`],
    ["L2", `L2 · ${c.byLevel.L2}`],
    ["L3", `L3 · ${c.byLevel.L3}`],
    ["guest", `Guests · ${c.byLevel.guest}`],
    ["flagged", `Flagged · ${c.flagged}`],
    ["cut", `Cut · ${c.cut}`],
  ];
  const ids = [...view.selected];
  const main = h(
    "section",
    { class: "card" },
    h("h2", {}, "Delivered"),
    h("p", { class: "lead" }, minutes ? `Gallery ready ${minutes} minute${minutes === 1 ? "" : "s"} after upload.` : "Gallery ready."),
    h(
      "div",
      { class: "toolbar" },
      h("span", { class: "hint" }, "Show"),
      h("div", { class: "choices" }, ["before", "after"].map((m) => h("button", { type: "button", "aria-pressed": String(view.mode === m), onclick: () => { view.mode = m; draw(); } }, m === "before" ? "Before" : "After"))),
      h("span", { class: "spacer" }),
      h("button", { type: "button", onclick: copyGalleryPath }, "Copy gallery link"),
      h("button", { type: "button", class: "primary", disabled: state.busy || !c.edited, onclick: downloadZip }, "Download full-res (zip)"),
    ),
    h("nav", { class: "filters" }, filters.map(([id, label]) => h("button", { type: "button", "aria-pressed": String(view.filter === id), onclick: () => { view.filter = id; view.selected.clear(); draw(); } }, label))),
    view.filter !== "cut"
      ? h(
          "div",
          { class: "toolbar" },
          h("button", { type: "button", "aria-pressed": String(view.select), onclick: () => { view.select = !view.select; if (!view.select) view.selected.clear(); draw(); } }, view.select ? "Done selecting" : "Select"),
          view.select ? h("button", { type: "button", class: "small", onclick: () => { for (const p of list) view.selected.add(p.id); draw(); } }, "Select all shown") : null,
          view.select ? h("button", { type: "button", class: "small", disabled: !ids.length, onclick: () => { view.selected.clear(); draw(); } }, "Clear") : null,
          h("span", { class: "spacer" }),
          view.select ? h("span", { class: "hint" }, `${ids.length} selected`) : null,
          h("button", { type: "button", class: "small", disabled: !ids.length || state.busy, onclick: () => act("/api/approve", { ids, on: true }) }, "Approve selected"),
          h("button", { type: "button", class: "small", disabled: !ids.length || state.busy, onclick: flagSelected }, "Flag for retouch"),
          h("button", { type: "button", class: "small", disabled: !ids.length || state.busy, onclick: () => act("/api/retouch", { ids, on: false }) }, "Clear flag"),
          h("button", { type: "button", class: "small", disabled: !c.edited || state.busy, onclick: () => act("/api/approve", { ids: "all", on: true }) }, "Approve all"),
        )
      : null,
    job.zip?.length ? h("p", { class: "notice ok" }, `Archive: ${job.zip.join(", ")}`) : null,
    list.length ? (view.filter === "cut" ? cutGrid(list) : photoGrid(list, { after: view.mode === "after", select: view.select })) : h("p", { class: "empty" }, "Nothing here."),
  );
  const aside = h(
    "aside",
    { class: "card aside" },
    h("h3", {}, "Delivered, edited in your style"),
    h("p", {}, h("strong", {}, `${c.edited.toLocaleString()} of ${c.raw.toLocaleString()}`)),
    h("h3", { class: "mt12" }, "By VIP level"),
    h("div", { class: "legend" }, LEVELS.map(([id, label]) => h("div", {}, h("span", { class: "lv" }, label), String(c.byLevel[id] ?? 0)))),
    h("h3", { class: "mt12" }, "Review"),
    h("p", {}, `${c.approved} approved · ${c.flagged} flagged for retouch · ${c.failed} failed`),
    h("h3", { class: "mt12" }, "Files"),
    h("p", { class: "break" }, h("code", {}, job.output)),
    h("p", {}, "Full-size JPEGs are in ", h("code", {}, "edited\\"), "; the client gallery is ", h("code", {}, "gallery\\index.html"), "."),
  );
  return h("div", { class: "layout" }, main, aside);
}

async function act(/** @type {string} */ path, /** @type {unknown} */ body) {
  const res = await call(path, [body]);
  if (res) {
    view.selected.clear();
    await refreshState();
    await refreshPhotos(true);
    draw();
  }
}

async function flagSelected() {
  const note = prompt("Note for the retoucher (optional):", "") ?? "";
  await act("/api/retouch", { ids: [...view.selected], on: true, ...(note && { note }) });
}

async function downloadZip() {
  status("Packing the archive…");
  const res = await call("/api/zip");
  if (res?.archives) {
    status(`Archive written: ${res.archives.join(", ")}`);
    await refreshState();
    draw();
  }
}

async function copyGalleryPath() {
  const file = state.job.galleryFile;
  try {
    await navigator.clipboard.writeText(file);
    status(`Copied: ${file} — send the whole "${state.job.output}" folder to the client; the gallery opens in any browser.`);
  } catch {
    status(`Gallery: ${file}`);
  }
}

// ---------- Detail dialog ----------

function openDetail(/** @type {any} */ p) {
  const dialog = /** @type {HTMLDialogElement} */ ($("detail"));
  let mode = p.after ? "after" : "before";
  const img = h("img", { alt: p.name });
  const draw2 = () => {
    img.setAttribute("src", withToken(mode === "after" ? `/api/after/${p.id}` : `/api/thumb/${p.id}`));
    for (const b of dialog.querySelectorAll(".choices button")) b.setAttribute("aria-pressed", String(b.textContent?.toLowerCase() === mode));
  };
  const adj = p.recipe ?? {};
  const rows = Object.entries(adj).flatMap(([k, v]) => (typeof v === "object" && v ? Object.entries(v).map(([k2, v2]) => [`${k}.${k2}`, String(v2)]) : [[k, String(v)]]));
  dialog.replaceChildren(
    h(
      "div",
      { class: "head" },
      h("div", {}, h("h3", {}, p.name), h("span", { class: "hint" }, [p.camera, p.capturedAt ? new Date(p.capturedAt).toLocaleString() : "", p.width && p.height ? `${p.width}×${p.height}` : ""].filter(Boolean).join(" · "))),
      h("div", { class: "row" }, p.after ? h("div", { class: "choices" }, ["before", "after"].map((m) => h("button", { type: "button", class: "small", "aria-pressed": String(mode === m), onclick: () => { mode = m; draw2(); } }, m === "before" ? "Before" : "After"))) : null, p.after ? h("a", { class: "pill", href: withToken(`/api/file/${p.id}`), download: "" }, "Full size") : null, h("button", { type: "button", onclick: () => dialog.close() }, "Close")),
    ),
    h(
      "div",
      { class: "body" },
      img,
      h(
        "div",
        {},
        h("h3", {}, "Edit"),
        rows.length ? h("dl", {}, rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)])) : h("p", { class: "hint" }, "Not edited yet."),
        p.qc ? h("p", { class: p.qc.ok ? "notice ok" : "notice warn" }, `Quality check: ${p.qc.ok ? "passed" : p.qc.flags.join(", ")} · style match ${p.qc.styleMatch}%`) : null,
        p.cutReason ? h("p", { class: "notice" }, `Cut: ${CUT_REASONS[/** @type {keyof CUT_REASONS} */ (p.cutReason)] ?? p.cutReason}`) : null,
        p.error ? h("p", { class: "notice bad" }, p.error) : null,
        p.state === "edited"
          ? h(
              "div",
              { class: "row mt10 wrap" },
              h("button", { type: "button", class: "small", onclick: () => { dialog.close(); act("/api/approve", { ids: [p.id], on: !p.approved }); } }, p.approved ? "Un-approve" : "Approve"),
              h("button", { type: "button", class: "small", onclick: () => { dialog.close(); view.selected = new Set([p.id]); flagSelected(); } }, "Flag for retouch"),
              p.retouch ? h("button", { type: "button", class: "small", onclick: () => { dialog.close(); act("/api/retouch", { ids: [p.id], on: false }); } }, "Clear flag") : null,
            )
          : null,
        p.state === "cut" ? h("button", { type: "button", class: "small mt10", onclick: () => { dialog.close(); call("/api/restore", [{ ids: [p.id] }]); } }, "Bring back and edit") : null,
      ),
    ),
  );
  draw2();
  dialog.showModal();
}

// ---------- Boot ----------

(async () => {
  if (location.hash === "#adobe-ok") {
    history.replaceState(null, "", location.pathname + location.search);
    status("Signed in to Adobe.");
  }
  await refreshState();
  await refreshPhotos(true);
  lastSignature = JSON.stringify(state) + lastPhotosKey;
  draw();
  schedule();
})();
