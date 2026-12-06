// @ts-check
// A folder chooser. A web page cannot open the system's folder window and learn the full path from it, so the server lists
// the folders (names only) and this walks through them.
import { h } from "./dom.js";

/**
 * @typedef {{ name: string, path: string }} Folder
 * @typedef {Folder & { kind: string }} Place
 * @typedef {{ path: string, parent: string | null, folders: Folder[], truncated: boolean }} Listing
 * @typedef {{
 *   get: (path: string) => Promise<Response>,
 *   post: (path: string, body: unknown) => Promise<Response>,
 *   title: string,
 *   start: string | undefined,
 *   canCreate: boolean,
 *   onPick: (folder: string) => void,
 * }} PickerOptions
 */

const PLACE_NAMES = { home: "Home", desktop: "Desktop", documents: "Documents", downloads: "Downloads", pictures: "Pictures", onedrive: "OneDrive" };
const ERRORS = {
  RELATIVE: "Enter the full path of a folder.",
  MISSING: "That folder was not found.",
  NOT_A_FOLDER: "That is not a folder.",
  DENIED: "That folder cannot be opened.",
  BAD_NAME: "That name cannot be used for a folder.",
  EXISTS: "A folder with that name already exists.",
  FAILED: "The folder could not be read.",
};

/** @param {{ code?: string, error?: string }} body */
export function reasonText(body) {
  return (body.code && ERRORS[/** @type {keyof ERRORS} */ (body.code)]) || body.error || ERRORS.FAILED;
}

/**
 * Opens the chooser in a dialog. `onPick` gets the full path of the folder the person confirms.
 * @param {PickerOptions} options
 */
export function openFolderPicker(options) {
  const { get, post, canCreate } = options;
  /** @type {Listing | undefined} */
  let listing;
  /** @type {{ roots: Place[], shortcuts: Place[] }} */
  let places = { roots: [], shortcuts: [] };
  let problem = "";
  let naming = false;
  let loading = true;

  const dialog = /** @type {HTMLDialogElement} */ (h("dialog", { class: "picker", "aria-labelledby": "picker-title" }));
  dialog.addEventListener("close", () => dialog.remove());

  /** @param {string | undefined} target @param {boolean} [retry] */
  async function go(target, retry = true) {
    loading = true;
    problem = "";
    draw();
    try {
      const res = await get(`/api/browse${target ? `?path=${encodeURIComponent(target)}` : ""}`);
      const body = await res.json();
      if (res.ok) listing = body;
      else {
        problem = reasonText(body);
        if (!listing && retry) return go(undefined, false);
      }
    } catch {
      problem = ERRORS.FAILED;
    }
    loading = false;
    draw();
  }

  async function createFolder(/** @type {string} */ name) {
    if (!listing) return;
    try {
      const res = await post("/api/folders", { parent: listing.path, name });
      const body = await res.json();
      if (!res.ok) {
        problem = reasonText(body);
        return draw();
      }
      naming = false;
      await go(body.path);
    } catch {
      problem = ERRORS.FAILED;
      draw();
    }
  }

  function placeButton(/** @type {Place} */ place) {
    const label = PLACE_NAMES[/** @type {keyof PLACE_NAMES} */ (place.kind)] ?? place.name;
    return h("button", { type: "button", "aria-current": listing?.path === place.path ? "true" : undefined, onclick: () => go(place.path) }, label);
  }

  function newFolderForm() {
    const input = h("input", { type: "text", id: "picker-new-name", maxlength: 100, autocomplete: "off" });
    const submit = () => createFolder(/** @type {HTMLInputElement} */ (input).value);
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        submit();
      }
    });
    queueMicrotask(() => input.focus());
    return h(
      "div",
      { class: "new-folder" },
      h("label", { for: "picker-new-name" }, "New folder name"),
      input,
      h("button", { type: "button", class: "primary", onclick: submit }, "Create"),
      h("button", { type: "button", onclick: () => ((naming = false), (problem = ""), draw()) }, "Cancel"),
    );
  }

  function draw() {
    const here = listing;
    const folders = here?.folders ?? [];
    dialog.replaceChildren(
      h("div", { class: "head" }, h("h2", { id: "picker-title" }, options.title), h("button", { type: "button", onclick: () => dialog.close() }, "Close")),
      h(
        "div",
        { class: "picker-body" },
        h("nav", { class: "places", "aria-label": "Places" }, places.shortcuts.map(placeButton), places.roots.map(placeButton)),
        h(
          "div",
          { class: "here" },
          h("button", { type: "button", disabled: !here?.parent, onclick: () => here?.parent && go(here.parent) }, "↑ Up"),
          h("span", { class: "path" }, here?.path ?? ""),
        ),
        problem ? h("p", { class: "problem", role: "alert" }, problem) : null,
        loading && !here ? h("p", { class: "note" }, "Loading…") : null,
        folders.length > 0
          ? h(
              "ul",
              { class: "folders" },
              folders.map((folder) => h("li", {}, h("button", { type: "button", class: "folder", onclick: () => go(folder.path) }, h("span", { class: "folder-icon", "aria-hidden": "true" }), folder.name))),
            )
          : here && !loading
            ? h("p", { class: "note" }, "No folders inside this one.")
            : null,
        here?.truncated ? h("p", { class: "note" }, `Showing the first ${folders.length} folders.`) : null,
        naming ? newFolderForm() : null,
      ),
      h(
        "div",
        { class: "foot" },
        canCreate ? h("button", { type: "button", disabled: !here || naming, onclick: () => ((naming = true), (problem = ""), draw()) }, "New folder") : null,
        h("span", { class: "spacer" }),
        h("button", { type: "button", onclick: () => dialog.close() }, "Cancel"),
        h(
          "button",
          {
            type: "button",
            class: "primary",
            disabled: !here,
            onclick: () => {
              if (!here) return;
              options.onPick(here.path);
              dialog.close();
            },
          },
          "Use this folder",
        ),
      ),
    );
  }

  document.body.append(dialog);
  draw();
  dialog.showModal();
  get("/api/places")
    .then((res) => (res.ok ? res.json() : undefined))
    .then((found) => {
      if (found) places = found;
      draw();
    })
    .catch(() => undefined);
  go(options.start);
  return dialog;
}
