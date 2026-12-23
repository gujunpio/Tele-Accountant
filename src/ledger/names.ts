import type { Alias, Person } from "./types";

/**
 * Normalize a Vietnamese person name for exact/alias lookup:
 * lowercase, strip accents, convert đ->d, keep alphanumeric + single spaces.
 */
export function normalizeName(input: string): string {
  return input
    .trim()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/Đ/g, "d")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  const prev = new Array<number>(b.length + 1);
  const curr = new Array<number>(b.length + 1);

  for (let j = 0; j <= b.length; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(
        (prev[j] ?? 0) + 1,
        (curr[j - 1] ?? 0) + 1,
        (prev[j - 1] ?? 0) + cost,
      );
    }
    for (let j = 0; j <= b.length; j++) {
      prev[j] = curr[j] ?? 0;
    }
  }

  return prev[b.length] ?? 0;
}

const HONORIFIC_PREFIXES = new Set([
  "a",
  "anh",
  "c",
  "chi",
  "e",
  "em",
  "ban",
  "chu",
  "co",
  "bac",
  "ong",
  "ba",
  "mr",
  "ms",
  "mrs",
  "be",
  "thang",
  "con",
]);

function stripHonorifics(norm: string): string {
  const parts = norm.split(" ").filter(Boolean);
  while (parts.length > 1 && HONORIFIC_PREFIXES.has(parts[0]!)) {
    parts.shift();
  }
  return parts.join(" ");
}

function isSimilarNorm(inputNorm: string, candidateNorm: string): number | null {
  if (!inputNorm || !candidateNorm || inputNorm === candidateNorm) {
    return null;
  }

  // Honorific match (e.g. "anh nam" vs "nam")
  const inputCore = stripHonorifics(inputNorm);
  const candCore = stripHonorifics(candidateNorm);
  if (inputCore === candCore && inputCore.length >= 2) {
    return 1;
  }

  // Whole-token containment (e.g. "minh" vs "minh anh", "huy" vs "quang huy")
  const inputTokens = inputCore.split(" ").filter(Boolean);
  const candTokens = candCore.split(" ").filter(Boolean);
  const shorter = inputTokens.length <= candTokens.length ? inputTokens : candTokens;
  const longer = inputTokens.length <= candTokens.length ? candTokens : inputTokens;
  if (
    shorter.length >= 1 &&
    longer.length > shorter.length &&
    shorter.every((t) => t.length >= 2 && longer.includes(t))
  ) {
    return 2;
  }

  // Levenshtein distance for typos / minor spelling differences
  const maxLen = Math.max(inputCore.length, candCore.length);
  const minLen = Math.min(inputCore.length, candCore.length);
  if (minLen >= 3) {
    const dist = levenshtein(inputCore, candCore);
    if (dist === 1 || (maxLen >= 5 && dist <= 2)) {
      return 2 + dist;
    }
  }

  return null;
}

export type NameMatchResult =
  | { status: "exact"; person: Person }
  | { status: "similar"; inputName: string; candidates: Person[] }
  | { status: "new"; inputName: string };

/**
 * Match an input person name against known people and aliases:
 * 1. Exact normalized match on people or aliases -> use it
 * 2. Similar match -> return top candidates (up to 3) for user confirmation
 * 3. Otherwise -> new person
 */
export function matchPersonName(
  rawInput: string,
  people: Person[],
  aliases: Alias[],
): NameMatchResult {
  const inputName = rawInput.trim().replace(/\s+/g, " ");
  const inputNorm = normalizeName(inputName);
  if (!inputNorm) {
    return { status: "new", inputName };
  }

  const byId = new Map<number, Person>();
  for (const p of people) {
    byId.set(p.id, p);
    if (p.name_norm === inputNorm) {
      return { status: "exact", person: p };
    }
  }

  for (const a of aliases) {
    if (a.alias_norm === inputNorm) {
      const person = byId.get(a.person_id);
      if (person) {
        return { status: "exact", person };
      }
    }
  }

  // Score similarity across people and aliases
  const scores = new Map<number, number>();
  for (const p of people) {
    const score = isSimilarNorm(inputNorm, p.name_norm);
    if (score !== null) {
      const prev = scores.get(p.id);
      if (prev === undefined || score < prev) {
        scores.set(p.id, score);
      }
    }
  }
  for (const a of aliases) {
    const score = isSimilarNorm(inputNorm, a.alias_norm);
    if (score !== null && byId.has(a.person_id)) {
      const prev = scores.get(a.person_id);
      if (prev === undefined || score < prev) {
        scores.set(a.person_id, score);
      }
    }
  }

  if (scores.size > 0) {
    const candidates = Array.from(scores.entries())
      .sort((a, b) => a[1] - b[1])
      .slice(0, 3)
      .map(([id]) => byId.get(id)!)
      .filter(Boolean);
    if (candidates.length > 0) {
      return { status: "similar", inputName, candidates };
    }
  }

  return { status: "new", inputName };
}
