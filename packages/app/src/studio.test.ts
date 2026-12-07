import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { envWithKeys, settingsView, Studio } from "./studio.js";

const dir = mkdtempSync(path.join(tmpdir(), "vivah-studio-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the studio's settings", () => {
  it("keeps service keys from the page, lets .env win, and never shows their values back", async () => {
    const studio = new Studio(dir);
    await studio.remember({ keys: { GEMINI_API_KEY: "from-settings", AWS_REGION: "ap-south-1" } });
    const env = { GEMINI_API_KEY: "from-env", HOME: "x" };
    const merged = envWithKeys(env, (await studio.settings()).keys);
    expect(merged.GEMINI_API_KEY).toBe("from-env");
    expect(merged.AWS_REGION).toBe("ap-south-1");
    expect(merged.AWS_ACCESS_KEY_ID).toBeUndefined();
    const view = settingsView(await studio.settings(), env);
    expect(JSON.stringify(view)).not.toMatch(/from-settings|ap-south-1/);
    expect(view.keys).toMatchObject({ GEMINI_API_KEY: "env", AWS_REGION: "settings", IMAGEN_API_KEY: "none" });
  });

  it("remembers the last ten jobs, newest first, one entry per folder", async () => {
    const studio = new Studio(path.join(dir, "jobs"));
    for (let i = 0; i < 12; i++) await studio.rememberJob({ output: `D:\\out${i}`, input: `D:\\in${i}`, eventType: "wedding" });
    await studio.rememberJob({ output: "D:\\out5", input: "D:\\in5", eventType: "wedding" });
    const recent = (await studio.settings()).recentJobs!;
    expect(recent).toHaveLength(10);
    expect(recent[0]!.output).toBe("D:\\out5");
    expect(recent.filter((j) => j.output === "D:\\out5")).toHaveLength(1);
    expect((await studio.settings()).lastOutput).toBe("D:\\out5");
  });
});
