/** One face found in a photo, with the vector that identifies whose it is. */
export interface FaceObservation {
  /** The photo it was found in. */
  photoId: string;
  /** Face embedding; normalised before use. */
  embedding: ArrayLike<number>;
  /** Box as fractions of the photo (0–1): left, top, width, height. */
  box: [number, number, number, number];
  /** How sure the detector was (0–1). */
  score: number;
  /** 0 (shut) to 1 (wide open), when the landmarks allowed it. */
  eyesOpen?: number;
}

export interface FaceCluster {
  /** Indices into the observations given to `clusterFaces`. */
  members: number[];
  centroid: Float32Array;
}

export interface ClusterOptions {
  /** Cosine similarity at or above which a face joins a person (default 0.55; lower merges more). */
  threshold?: number;
  /** Faces narrower than this fraction of the photo's width are too small to identify and are skipped (default 0.03). */
  minFaceWidth?: number;
  /** Detector confidence below which a face is skipped (default 0.6). */
  minScore?: number;
}

const normalize = (v: ArrayLike<number>): Float32Array => {
  const out = new Float32Array(v.length);
  let norm = 0;
  for (let i = 0; i < v.length; i++) norm += v[i]! * v[i]!;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm;
  return out;
};

const dot = (a: Float32Array, b: Float32Array): number => {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
};

/**
 * Groups face observations into people: each face joins the most similar existing person if it is similar enough,
 * otherwise starts a new one, and the person's centroid moves to include it. Simple, one pass, and good enough for an
 * event where the same few people appear hundreds of times. Clusters come back largest first.
 */
export function clusterFaces(faces: readonly FaceObservation[], opts: ClusterOptions = {}): FaceCluster[] {
  const threshold = opts.threshold ?? 0.55;
  const minWidth = opts.minFaceWidth ?? 0.03;
  const minScore = opts.minScore ?? 0.6;
  const clusters: (FaceCluster & { sum: Float32Array })[] = [];

  faces.forEach((face, index) => {
    if (face.score < minScore || face.box[2] < minWidth) return;
    const e = normalize(face.embedding);
    let best: (typeof clusters)[number] | undefined;
    let bestSim = threshold;
    for (const c of clusters) {
      const sim = dot(c.centroid, e);
      if (sim >= bestSim) {
        bestSim = sim;
        best = c;
      }
    }
    if (best) {
      best.members.push(index);
      for (let i = 0; i < e.length; i++) best.sum[i]! += e[i]!;
      best.centroid = normalize(best.sum);
    } else {
      clusters.push({ members: [index], centroid: e, sum: Float32Array.from(e) });
    }
  });

  return clusters.sort((a, b) => b.members.length - a.members.length).map(({ members, centroid }) => ({ members, centroid }));
}
