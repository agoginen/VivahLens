import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Rgba } from "@vivahlens/core";

/** One face in a picture, as the detector reports it. */
export interface DetectedFace {
  /** Box as fractions of the picture (0–1): left, top, width, height. */
  box: [number, number, number, number];
  /** Detector confidence, 0–1. */
  score: number;
  /** Identity vector (unit length is not guaranteed; the clusterer normalises). */
  embedding: number[];
  /** 0 (shut) to 1 (wide open), when the landmarks allowed it. */
  eyesOpen?: number;
}

export interface FaceDetector {
  detect(image: Rgba): Promise<DetectedFace[]>;
  close(): Promise<void>;
  /** Which TensorFlow backend is running: "tensorflow" (native), "wasm" or "cpu". */
  backend: string;
}

export interface FaceAvailability {
  ok: boolean;
  /** Why faces cannot run, and what to do about it. */
  reason?: string;
}

const PACKAGE = "@vladmandic/human";
const INSTALL_HINT = `Face grouping needs the optional "${PACKAGE}" package. Run: npm install ${PACKAGE} @tensorflow/tfjs-node  (or @tensorflow/tfjs-backend-wasm when a native build is not possible), then restart VivahLens.`;

const require = createRequire(import.meta.url);

/** Whether the optional face library is installed. Cheap: it only resolves the package, it does not load models. */
export function faceAvailability(): FaceAvailability {
  try {
    require.resolve(`${PACKAGE}/package.json`);
    return { ok: true };
  } catch {
    return { ok: false, reason: INSTALL_HINT };
  }
}

// MediaPipe Face Mesh landmark indices for the eyelids and eye corners.
const LEFT_EYE = { upper: 159, lower: 145, inner: 133, outer: 33 } as const;
const RIGHT_EYE = { upper: 386, lower: 374, inner: 362, outer: 263 } as const;
const EAR_CLOSED = 0.12;
const EAR_OPEN = 0.3;

type Point = [number, number, number?];

/** Eye aspect ratio (lid gap over eye width), mapped to 0 (shut) – 1 (open), averaged over both eyes. */
export function eyesOpenFromMesh(mesh: readonly Point[] | undefined): number | undefined {
  if (!mesh || mesh.length < 468) return undefined;
  const ear = (eye: typeof LEFT_EYE | typeof RIGHT_EYE): number | undefined => {
    const u = mesh[eye.upper];
    const l = mesh[eye.lower];
    const i = mesh[eye.inner];
    const o = mesh[eye.outer];
    if (!u || !l || !i || !o) return undefined;
    const width = Math.hypot(i[0] - o[0], i[1] - o[1]);
    if (width < 1e-6) return undefined;
    return Math.hypot(u[0] - l[0], u[1] - l[1]) / width;
  };
  const values = [ear(LEFT_EYE), ear(RIGHT_EYE)].filter((v): v is number => v !== undefined);
  if (values.length === 0) return undefined;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return Math.max(0, Math.min(1, (mean - EAR_CLOSED) / (EAR_OPEN - EAR_CLOSED)));
}

interface HumanLike {
  load(): Promise<void>;
  warmup?(): Promise<unknown>;
  detect(input: unknown): Promise<{ face?: HumanFace[] }>;
  tf: { tensor(values: ArrayLike<number>, shape: number[], dtype?: string): { dispose(): void }; getBackend(): string; setBackend?(name: string): Promise<boolean>; ready?(): Promise<void> };
}

interface HumanFace {
  score?: number;
  boxScore?: number;
  faceScore?: number;
  boxRaw?: [number, number, number, number];
  box?: [number, number, number, number];
  mesh?: Point[];
  embedding?: number[];
}

type HumanCtor = new (config: Record<string, unknown>) => HumanLike;

/** Loads the library: the native TensorFlow build when it is installed, else the WebAssembly one. */
async function loadHuman(): Promise<{ Human: HumanCtor; backend: "tensorflow" | "wasm"; wasmPath?: string }> {
  const root = path.dirname(require.resolve(`${PACKAGE}/package.json`));
  let hasNative = false;
  try {
    require.resolve("@tensorflow/tfjs-node");
    hasNative = true;
  } catch {
    hasNative = false;
  }
  if (hasNative) {
    const mod = (await import(pathToFileURL(path.join(root, "dist", "human.node.js")).href)) as { default?: HumanCtor; Human?: HumanCtor };
    return { Human: mod.Human ?? mod.default!, backend: "tensorflow" };
  }
  let wasmPath: string | undefined;
  try {
    wasmPath = `${pathToFileURL(path.dirname(require.resolve("@tensorflow/tfjs-backend-wasm/package.json"))).href}/dist/`;
  } catch {
    wasmPath = undefined;
  }
  const mod = (await import(pathToFileURL(path.join(root, "dist", "human.node-wasm.js")).href)) as { default?: HumanCtor; Human?: HumanCtor };
  return { Human: mod.Human ?? mod.default!, backend: "wasm", ...(wasmPath && { wasmPath }) };
}

export interface FaceDetectorOptions {
  /** Most faces reported per picture (default 24). */
  maxFaces?: number;
}

/**
 * Starts the face detector. Models are loaded from the package itself, so nothing is downloaded and no picture leaves the
 * machine. Throws with an installation hint when the optional library is missing.
 */
export async function createFaceDetector(opts: FaceDetectorOptions = {}): Promise<FaceDetector> {
  const available = faceAvailability();
  if (!available.ok) throw new Error(available.reason);
  const { Human, backend, wasmPath } = await loadHuman();
  const root = path.dirname(require.resolve(`${PACKAGE}/package.json`));
  const human = new Human({
    backend,
    modelBasePath: `${pathToFileURL(path.join(root, "models")).href}/`,
    ...(wasmPath && { wasmPath }),
    debug: false,
    async: false,
    cacheSensitivity: 0,
    filter: { enabled: false },
    face: {
      enabled: true,
      detector: { rotation: false, maxDetected: opts.maxFaces ?? 24, minConfidence: 0.3, return: false },
      mesh: { enabled: true },
      iris: { enabled: false },
      description: { enabled: true },
      emotion: { enabled: false },
      antispoof: { enabled: false },
      liveness: { enabled: false },
    },
    body: { enabled: false },
    hand: { enabled: false },
    object: { enabled: false },
    gesture: { enabled: false },
    segmentation: { enabled: false },
  });
  await human.load();
  await human.tf.ready?.();

  return {
    backend: human.tf.getBackend(),
    async detect(image) {
      const rgb = new Int32Array(image.width * image.height * 3);
      for (let p = 0, i = 0; p < image.width * image.height; p++, i += 3) {
        rgb[i] = image.data[p * 4]!;
        rgb[i + 1] = image.data[p * 4 + 1]!;
        rgb[i + 2] = image.data[p * 4 + 2]!;
      }
      const tensor = human.tf.tensor(rgb, [image.height, image.width, 3], "int32");
      try {
        const result = await human.detect(tensor);
        return (result.face ?? []).flatMap((face): DetectedFace[] => {
          if (!face.embedding || face.embedding.length === 0) return [];
          const raw = face.boxRaw ?? (face.box ? [face.box[0] / image.width, face.box[1] / image.height, face.box[2] / image.width, face.box[3] / image.height] : undefined);
          if (!raw) return [];
          const eyesOpen = eyesOpenFromMesh(face.mesh);
          return [{ box: [raw[0], raw[1], raw[2], raw[3]], score: face.faceScore ?? face.boxScore ?? face.score ?? 0, embedding: face.embedding, ...(eyesOpen !== undefined && { eyesOpen }) }];
        });
      } finally {
        tensor.dispose();
      }
    },
    async close() {},
  };
}
