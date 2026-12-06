export type EventType = "wedding" | "birthday";

/** How much a person matters to the album. */
export type VipLevel = "L1" | "L2" | "L3" | "guest";

export const VIP_LEVELS: readonly VipLevel[] = ["L1", "L2", "L3", "guest"];

export const VIP_RULES: Record<VipLevel, string> = {
  L1: "Every good frame kept and edited first.",
  L2: "Strong coverage: most good frames kept.",
  L3: "Best frames only.",
  guest: "Kept only when the frame is strong.",
};

/** Roles an event usually has, most photographed first, with the level each starts at. The person can rename and change any. */
export const EVENT_ROLES: Record<EventType, { label: string; level: VipLevel }[]> = {
  wedding: [
    { label: "Bride", level: "L1" },
    { label: "Groom", level: "L1" },
    { label: "Bride's mother", level: "L2" },
    { label: "Bride's father", level: "L2" },
    { label: "Groom's mother", level: "L2" },
    { label: "Groom's father", level: "L2" },
    { label: "Bride's sister", level: "L2" },
    { label: "Cousins", level: "L3" },
    { label: "Close friends", level: "L3" },
  ],
  birthday: [
    { label: "Birthday person", level: "L1" },
    { label: "Mother", level: "L2" },
    { label: "Father", level: "L2" },
    { label: "Siblings", level: "L2" },
    { label: "Grandparents", level: "L2" },
    { label: "Close friends", level: "L3" },
  ],
};

/** The parts of the day an event usually has, for labelling the timeline. */
export const EVENT_PARTS: Record<EventType, string[]> = {
  wedding: ["Haldi", "Mehendi", "Sangeet", "Baraat", "Pheras", "Reception", "Portraits", "Details"],
  birthday: ["Arrivals", "Cake", "Games", "Portraits", "Details"],
};

/** The default name and level for the n-th most photographed person (0-based) at an event. */
export function defaultRole(event: EventType, rank: number): { label: string; level: VipLevel } {
  return EVENT_ROLES[event][rank] ?? { label: `Person ${rank + 1}`, level: "guest" };
}

const RANK: Record<VipLevel, number> = { L1: 0, L2: 1, L3: 2, guest: 3 };

/** The highest level among the people in a frame; a frame with nobody known in it counts as a guest frame. */
export function frameLevel(levels: readonly VipLevel[]): VipLevel {
  let best: VipLevel = "guest";
  for (const l of levels) if (RANK[l] < RANK[best]) best = l;
  return best;
}

/**
 * Whether a sharp, non-duplicate frame is selected for editing, by the level of the most important person in it and how
 * its sharpness ranks among all kept frames (0 = softest, 1 = sharpest). L1 keeps everything; L2 drops the softest
 * quarter; L3 keeps the sharper half; guests only the sharpest quarter.
 */
export function selectForLevel(level: VipLevel, sharpnessRank: number): boolean {
  switch (level) {
    case "L1":
      return true;
    case "L2":
      return sharpnessRank >= 0.25;
    case "L3":
      return sharpnessRank >= 0.5;
    default:
      return sharpnessRank >= 0.75;
  }
}

/** Order frames so the most important people are edited and delivered first. */
export const levelOrder = (level: VipLevel): number => RANK[level];
