import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { ImagenClient } from "./client.js";

const dir = mkdtempSync(path.join(tmpdir(), "vivah-imagen-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Call = { method: string; url: string; headers: Record<string, string>; body?: unknown };

describe("ImagenClient", () => {
  it("lists profiles, creates a project, uploads through temporary links, edits, polls and downloads the XMPs, then exports", async () => {
    const calls: Call[] = [];
    let statusPolls = 0;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(Object.entries((init?.headers as Record<string, string>) ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
      const call: Call = { method: init?.method ?? "GET", url, headers, ...(init?.body && typeof init.body === "string" && { body: JSON.parse(init.body) }) };
      calls.push(call);
      const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
      if (url.startsWith("https://storage.test/")) {
        if (call.method === "PUT") return new Response("", { status: 200 });
        if (url.includes("xmp")) return new Response(`<x:xmpmeta crs:Exposure2012="+0.30" name="${url.split("/").pop()}"/>`, { status: 200 });
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), { status: 200 });
      }
      const route = url.replace("https://imagen.test/v1", "");
      if (route === "/profiles") return json([{ profile_key: 7, profile_name: "My wedding look", profile_type: "Personal", image_type: "RAW" }]);
      if (route === "/projects/" && call.method === "POST") return json({ project_uuid: "proj-1" });
      if (route === "/projects/proj-1/get_temporary_upload_links") return json({ files_list: (call.body as { files_list: { file_name: string }[] }).files_list.map((f) => ({ file_name: f.file_name, upload_link: `https://storage.test/up/${f.file_name}` })) });
      if (route === "/projects/proj-1/edit") return json({});
      if (route === "/projects/proj-1/edit/status") return json({ status: ++statusPolls < 3 ? "In Progress" : "Completed" });
      if (route === "/projects/proj-1/edit/get_temporary_download_links") return json({ files_list: [{ file_name: "a.xmp", download_link: "https://storage.test/xmp/a.xmp" }, { file_name: "b.xmp", download_link: "https://storage.test/xmp/b.xmp" }] });
      if (route === "/projects/proj-1/export" && call.method === "POST") return json({ project_uuid: "proj-1", message: "ok" });
      if (route === "/projects/proj-1/export/status") return json({ project_uuid: "proj-1", status: "Completed" });
      if (route === "/projects/proj-1/export/get_temporary_download_links") return json({ files_list: [{ file_name: "a.jpg", download_link: "https://storage.test/jpg/a.jpg" }] });
      return json({ detail: "not scripted " + route }, 404);
    }) as typeof fetch;

    const client = new ImagenClient({ apiKey: "key", baseUrl: "https://imagen.test/v1", fetch: fetchImpl, sleep: async () => undefined });
    expect(await client.profiles()).toEqual([{ key: 7, name: "My wedding look", type: "Personal", imageType: "RAW" }]);
    const uuid = await client.createProject("Sharma wedding");
    writeFileSync(path.join(dir, "a.cr3"), "raw-a");
    writeFileSync(path.join(dir, "b.cr3"), "raw-b");
    const progress: string[] = [];
    await client.upload(uuid, [{ name: "a.cr3", path: path.join(dir, "a.cr3") }, { name: "b.cr3", path: path.join(dir, "b.cr3") }], (u) => progress.push(`${u.stage}:${u.done}/${u.total}`));
    const xmps = await client.edit(uuid, { profileKey: 7, photographyType: "WEDDING" }, (u) => progress.push(u.stage));
    expect([...xmps.keys()]).toEqual(["a.xmp", "b.xmp"]);
    expect(xmps.get("a.xmp")).toContain("Exposure2012");
    const exported = await client.export(uuid, path.join(dir, "out"));
    expect(readFileSync(exported.get("a.jpg")!)[0]).toBe(0xff);

    const api = calls.filter((c) => c.url.startsWith("https://imagen.test"));
    expect(api.every((c) => c.headers["x-api-key"] === "key")).toBe(true);
    expect(api.find((c) => c.url.endsWith("/edit"))!.body).toEqual({ profile_key: 7, photography_type: "WEDDING", crop: false, straighten: false, smooth_skin: false, subject_mask: false });
    expect(calls.filter((c) => c.method === "PUT").map((c) => c.headers["content-md5"]).every(Boolean)).toBe(true);
    expect(progress.filter((p) => p.startsWith("upload"))).toEqual(["upload:1/2", "upload:2/2"]);
    expect(statusPolls).toBe(3);
  });

  it("explains a refused key and a failed edit", async () => {
    const refused = new ImagenClient({ apiKey: "bad", baseUrl: "https://imagen.test/v1", fetch: (async () => new Response("", { status: 401 })) as typeof fetch });
    await expect(refused.profiles()).rejects.toThrow(/refused the API key/);
    const failing = new ImagenClient({
      apiKey: "k",
      baseUrl: "https://imagen.test/v1",
      sleep: async () => undefined,
      fetch: (async (input: string | URL | Request) => new Response(JSON.stringify(String(input).endsWith("/status") ? { status: "Failed" } : {}), { status: 200 })) as typeof fetch,
    });
    await expect(failing.edit("p", { profileKey: 1 })).rejects.toThrow(/reported the edit as failed/);
  });
});
