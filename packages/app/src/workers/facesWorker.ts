import { parentPort } from "node:worker_threads";
import { createFaceDetector, type DetectedFace, type FaceDetector } from "@vivahlens/faces";

/** The face detector on its own thread: model inference is CPU-bound and would otherwise freeze the page's server. */
export type FacesRequest = { id: number; op: "start" } | { id: number; op: "detect"; width: number; height: number; data: Uint8Array };

export type FacesReply = { id: number; ok: true; result: { backend: string } | DetectedFace[] } | { id: number; ok: false; message: string };

let detector: FaceDetector | undefined;

parentPort?.on("message", async (request: FacesRequest) => {
  try {
    if (request.op === "start") {
      detector ??= await createFaceDetector();
      parentPort!.postMessage({ id: request.id, ok: true, result: { backend: detector.backend } } satisfies FacesReply);
      return;
    }
    if (!detector) throw new Error("The face detector has not been started");
    const faces = await detector.detect({ width: request.width, height: request.height, data: request.data });
    parentPort!.postMessage({ id: request.id, ok: true, result: faces } satisfies FacesReply);
  } catch (err) {
    parentPort!.postMessage({ id: request.id, ok: false, message: err instanceof Error ? err.message : String(err) } satisfies FacesReply);
  }
});
