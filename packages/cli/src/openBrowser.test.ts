import { describe, expect, it } from "vitest";
import { buildOpenCommand, isLocalPageUrl, openInBrowser, type Runner } from "./openBrowser.js";

const URL_OK = "http://127.0.0.1:4321/?t=abc_DEF-123";

const scripted = (reply: Awaited<ReturnType<Runner>>) => {
  const calls: { command: string; args: string[] }[] = [];
  const run: Runner = async (command, args) => {
    calls.push({ command, args });
    return reply;
  };
  return { run, calls };
};

describe("opening the page", () => {
  it("hands the address to the system's own opener as a single argument, with no shell", () => {
    expect(buildOpenCommand("win32", URL_OK)).toEqual({ command: "rundll32.exe", args: ["url.dll,FileProtocolHandler", URL_OK] });
    expect(buildOpenCommand("darwin", URL_OK)).toEqual({ command: "/usr/bin/open", args: [URL_OK] });
    expect(buildOpenCommand("linux", URL_OK)).toEqual({ command: "xdg-open", args: [URL_OK] });
    expect(buildOpenCommand("freebsd", URL_OK)).toBeUndefined();
  });

  it("opens only the local page", () => {
    expect(isLocalPageUrl(URL_OK)).toBe(true);
    expect(isLocalPageUrl("http://localhost:1/")).toBe(true);
    for (const bad of ["https://127.0.0.1:1/", "http://example.com/", "http://127.0.0.1.evil.example/", "file:///C:/Windows/System32/calc.exe", "javascript:alert(1)", "calc.exe", ""]) {
      expect(isLocalPageUrl(bad), bad).toBe(false);
    }
  });

  it("refuses anything else without starting a program", async () => {
    const { run, calls } = scripted({ code: 0 });
    expect(await openInBrowser("http://example.com/", { platform: "win32", run })).toEqual({ opened: false, reason: "only the local page can be opened this way" });
    expect(calls).toEqual([]);
  });

  it("reports opened when the system's opener succeeds, and says why when it does not", async () => {
    const ok = scripted({ code: 0 });
    expect(await openInBrowser(URL_OK, { platform: "linux", run: ok.run })).toEqual({ opened: true });
    expect(ok.calls[0]).toMatchObject({ command: "xdg-open", args: [URL_OK] });
    expect((await openInBrowser(URL_OK, { platform: "linux", run: scripted({ code: null, startError: "spawn xdg-open ENOENT" }).run })).reason).toContain("could not be started");
    expect((await openInBrowser(URL_OK, { platform: "darwin", run: scripted({ code: 3 }).run })).reason).toContain("exited with 3");
    expect((await openInBrowser(URL_OK, { platform: "win32", run: scripted({ code: null, timedOut: true }).run })).reason).toContain("did not finish");
    expect((await openInBrowser(URL_OK, { platform: "freebsd" })).reason).toContain("not supported on freebsd");
  });

  it("never throws, even when the runner does", async () => {
    const run: Runner = async () => {
      throw new Error("boom");
    };
    expect(await openInBrowser(URL_OK, { platform: "win32", run })).toEqual({ opened: false, reason: "boom" });
  });
});
