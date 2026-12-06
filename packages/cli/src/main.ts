#!/usr/bin/env node
import { loadDotEnv, startServer } from "@vivahlens/app";
import { openInBrowser } from "./openBrowser.js";

/**
 * `vivah` starts the local page and opens it in the browser.
 *   vivah [--port 8787] [--resume "C:\path\to\output"] [--no-open]
 */
async function main(argv: string[]): Promise<void> {
  const args = new Map<string, string>();
  let open = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--no-open") open = false;
    else if (a === "--help" || a === "-h") {
      console.log("Usage: vivah [--port 8787] [--resume <output folder>] [--no-open]");
      return;
    } else if (a.startsWith("--")) args.set(a.slice(2), argv[++i] ?? "");
  }
  await loadDotEnv();
  const port = args.has("port") ? Number(args.get("port")) : undefined;
  const server = await startServer({ ...(port && { port }), ...(args.get("resume") && { resume: args.get("resume") }) });
  console.log(`VivahLens is running at ${server.url}`);
  const on = ["AWS_ACCESS_KEY_ID", "GEMINI_API_KEY", "IMAGEN_API_KEY", "ADOBE_CLIENT_ID"].filter((k) => process.env[k]).map((k) => k.replace(/_.*/, ""));
  console.log(`Services configured: ${on.length ? on.join(", ") : "none"} (see .env.example; the page header shows what each one is doing).`);
  if (open) {
    const outcome = await openInBrowser(server.url);
    if (!outcome.opened) console.log(`Open the address above in your browser (${outcome.reason}).`);
  }
  const stop = async () => {
    console.log("\nStopping…");
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

main(process.argv.slice(2)).catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
