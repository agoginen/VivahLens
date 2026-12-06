const escapeAttribute = (value: string): string => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The page's skeleton: the token in a meta tag (no inline script), the step bar and the one section the script fills in. */
export function page(token: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="vivah-token" content="${escapeAttribute(token)}">
<title>VivahLens</title>
<link rel="stylesheet" href="/assets/app.css">
</head><body>
<header class="bar">
  <div class="brand"><span class="brand-mark" aria-hidden="true"></span><div><h1>VivahLens</h1><span class="tagline">Dump to delivered gallery</span></div></div>
  <nav class="steps" id="steps" aria-label="Steps"></nav>
  <div class="tools" id="tools"></div>
</header>
<p class="status" id="status" role="status" aria-live="polite"></p>
<main id="main"></main>
<footer class="foot" id="foot"></footer>
<dialog id="detail"></dialog>
<script type="module" src="/assets/app.js"></script>
</body></html>`;
}
