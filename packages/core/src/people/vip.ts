export type EventType = "wedding" | "engagement" | "reception" | "anniversary" | "birthday" | "corporate" | "other";

export const EVENT_TYPES: readonly { id: EventType; label: string }[] = [
  { id: "wedding", label: "Wedding" },
  { id: "engagement", label: "Engagement / pre-wedding" },
  { id: "reception", label: "Reception" },
  { id: "anniversary", label: "Anniversary" },
  { id: "birthday", label: "Birthday" },
  { id: "corporate", label: "Corporate event" },
  { id: "other", label: "Other" },
];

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
  engagement: [
    { label: "Bride-to-be", level: "L1" },
    { label: "Groom-to-be", level: "L1" },
    { label: "Family", level: "L2" },
    { label: "Close friends", level: "L3" },
  ],
  reception: [
    { label: "Bride", level: "L1" },
    { label: "Groom", level: "L1" },
    { label: "Parents", level: "L2" },
    { label: "Family", level: "L2" },
    { label: "Close friends", level: "L3" },
  ],
  anniversary: [
    { label: "Wife", level: "L1" },
    { label: "Husband", level: "L1" },
    { label: "Children", level: "L2" },
    { label: "Grandchildren", level: "L2" },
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
  corporate: [
    { label: "Host", level: "L1" },
    { label: "Speaker", level: "L2" },
    { label: "Organisers", level: "L2" },
    { label: "Attendees", level: "L3" },
  ],
  other: [
    { label: "Main person", level: "L1" },
    { label: "Family", level: "L2" },
    { label: "Friends", level: "L3" },
  ],
};

/** The parts of the day an event usually has, for labelling the timeline. */
export const EVENT_PARTS: Record<EventType, string[]> = {
  wedding: ["Haldi", "Mehendi", "Sangeet", "Baraat", "Pheras", "Reception", "Portraits", "Details"],
  engagement: ["Getting ready", "Ring ceremony", "Portraits", "Celebration", "Details"],
  reception: ["Arrivals", "Entrance", "Speeches", "Cake", "Dance", "Portraits", "Details"],
  anniversary: ["Arrivals", "Portraits", "Speeches", "Cake", "Dance", "Details"],
  birthday: ["Arrivals", "Cake", "Games", "Portraits", "Details"],
  corporate: ["Registration", "Keynote", "Sessions", "Networking", "Awards", "Portraits", "Details"],
  other: ["Arrivals", "Main event", "Portraits", "Details"],
};

/** The default name and level for the n-th most photographed person (0-based) at an event. */
export function defaultRole(event: EventType, rank: number): { label: string; level: VipLevel } {
  return EVENT_ROLES[event][rank] ?? { label: `Person ${rank + 1}`, level: "guest" };
}

/** What the faces said about a person, for suggesting a role without calling a child "Mother". */
export interface PersonFacts {
  id: string;
  /** Photos the person appears in. */
  count: number;
  /** Median of the face service's age estimates, when it gave any. */
  age?: number;
  gender?: "male" | "female";
}

const ADULT = 18;
/** A parent is at least this much older than the couple or the birthday person. */
const GENERATION = 15;

/**
 * Suggests a role and level for each person from how often they appear and what the faces say about age and gender.
 * The most photographed adults are the couple (or the birthday person); adults a generation older are parents; children
 * are children; everyone else is family or a friend. Nothing is certain, so these are suggestions the photographer accepts.
 */
export function suggestRoles(event: EventType, people: readonly PersonFacts[]): Map<string, { label: string; level: VipLevel }> {
  const out = new Map<string, { label: string; level: VipLevel }>();
  const byCount = [...people].sort((a, b) => b.count - a.count);
  const adult = (p: PersonFacts) => p.age === undefined || p.age >= ADULT;
  const child = (p: PersonFacts) => p.age !== undefined && p.age < ADULT;
  const parentOf = (ages: number[]) => (p: PersonFacts) => p.age !== undefined && ages.length > 0 && p.age >= Math.min(...ages) + GENERATION;
  const parentLabel = (p: PersonFacts) => (p.gender === "female" ? "Mother" : p.gender === "male" ? "Father" : "Parent");

  if (event === "birthday") {
    const star = byCount[0];
    if (star) out.set(star.id, { label: "Birthday person", level: "L1" });
    const isParent = parentOf(star?.age !== undefined ? [star.age] : []);
    for (const p of byCount.slice(1)) {
      if (isParent(p)) out.set(p.id, { label: parentLabel(p), level: "L2" });
      else if (child(p)) out.set(p.id, { label: "Child", level: "L3" });
      else out.set(p.id, { label: "Family or friend", level: "L3" });
    }
    return out;
  }

  if (event === "corporate" || event === "other") {
    // No couple and no family tree to guess at: the most photographed person leads, the next few matter, the rest attend.
    const [lead, ...rest] = byCount;
    if (lead) out.set(lead.id, { label: event === "corporate" ? "Host" : "Main person", level: "L1" });
    rest.forEach((p, i) => out.set(p.id, { label: event === "corporate" ? (i < 3 ? "Key person" : "Attendee") : child(p) ? "Child" : "Family or friend", level: i < 3 ? "L2" : "L3" }));
    return out;
  }

  // Weddings, engagements, receptions, anniversaries: a couple first.
  const coupleLabels = event === "anniversary" ? { female: "Wife", male: "Husband" } : event === "engagement" ? { female: "Bride-to-be", male: "Groom-to-be" } : { female: "Bride", male: "Groom" };
  const couple = byCount.filter(adult).slice(0, 2);
  if (couple.length === 2 && couple[0]!.gender && couple[1]!.gender && couple[0]!.gender !== couple[1]!.gender) {
    for (const p of couple) out.set(p.id, { label: coupleLabels[p.gender!], level: "L1" });
  } else {
    couple.forEach((p, i) => out.set(p.id, { label: couple.length === 2 ? `Partner ${i + 1}` : "Main person", level: "L1" }));
  }
  const coupleAges = couple.flatMap((p) => (p.age !== undefined ? [p.age] : []));
  const isParent = parentOf(coupleAges);
  let others = 0;
  for (const p of byCount) {
    if (out.has(p.id)) continue;
    if (isParent(p)) out.set(p.id, { label: parentLabel(p), level: "L2" });
    else if (child(p)) out.set(p.id, { label: event === "anniversary" ? "Grandchild" : "Child", level: event === "anniversary" ? "L2" : "L3" });
    else out.set(p.id, { label: event === "anniversary" && coupleAges.length && p.age !== undefined && p.age <= Math.min(...coupleAges) - GENERATION ? "Son or daughter" : "Family or friend", level: others++ < 4 ? "L2" : "L3" });
  }
  return out;
}

const RANK: Record<VipLevel, number> = { L1: 0, L2: 1, L3: 2, guest: 3 };

/** The highest level among the people in a frame; a frame with nobody known in it counts as a guest frame. */
export function frameLevel(levels: readonly VipLevel[]): VipLevel {
  let best: VipLevel = "guest";
  for (const l of levels) if (RANK[l] < RANK[best]) best = l;
  return best;
}

/** The share of each level's sharp, non-duplicate frames that is kept, by strength rank. L1 always keeps everything. */
export type KeepShare = { L2: number; L3: number; guest: number };
export const DEFAULT_KEEP_SHARE: KeepShare = { L2: 0.75, L3: 0.5, guest: 0.25 };

/**
 * Whether a sharp, non-duplicate frame is selected for editing, by the level of the most important person in it and how
 * its strength ranks among all kept frames (0 = weakest, 1 = strongest). L1 keeps everything; the other levels keep their
 * strongest share (by default L2 three quarters, L3 half, guests a quarter).
 */
export function selectForLevel(level: VipLevel, strengthRank: number, share: KeepShare = DEFAULT_KEEP_SHARE): boolean {
  if (level === "L1") return true;
  const kept = Math.min(1, Math.max(0, share[level]));
  return kept >= 1 || strengthRank >= 1 - kept;
}

/** Order frames so the most important people are edited and delivered first. */
export const levelOrder = (level: VipLevel): number => RANK[level];
