import { matchPersonName } from "./names";
import type {
  Alias,
  PendingDraftItem,
  Person,
  ResolvedEntryInput,
} from "./types";

/**
 * Deterministic equal-split integer division in VND.
 * - If includeMe is true: divisor = peopleCount + 1; remainder stays with the user's share,
 *   so every named person owes floor(total / (peopleCount + 1)).
 * - If includeMe is false: divisor = peopleCount; remainder goes to the first person.
 */
export function computeEqualSplit(
  totalAmount: number,
  peopleCount: number,
  includeMe: boolean,
): number[] {
  if (peopleCount <= 0) return [];
  const total = Math.round(totalAmount);
  if (total <= 0) return [];

  if (includeMe) {
    const divisor = peopleCount + 1;
    const share = Math.floor(total / divisor);
    return new Array<number>(peopleCount).fill(share);
  }

  const divisor = peopleCount;
  const base = Math.floor(total / divisor);
  const remainder = total - base * divisor;
  return Array.from({ length: peopleCount }, (_, idx) =>
    idx === 0 ? base + remainder : base,
  );
}

/**
 * Deterministic detector for Vietnamese bank SMS / app notifications.
 * Forwarded bank notifications must always be confirmed as a draft before saving.
 */
export function looksLikeBankNotification(text: string): boolean {
  const lower = text.toLowerCase();

  const strongPatterns: RegExp[] = [
    /\bbi[eế]n\s*[đd][oộ]ng\s*s[oố]\s*d[uư]\b/i,
    /\bsd\s*tk\b/i,
    /\bs[oố]\s*d[uư]\s*(?:tk|t[aà]i\s*kho[aả]n)\b/i,
    /\bgd\s*:\s*[+-]?\s*[\d.,]+\s*(?:vnd|vnđ|đ)/i,
    /\btk\s+\d{4,}[^\n]*[+-]\s*[\d.,]+\s*(?:vnd|vnđ|đ)/i,
    /[+-]\s*\d{1,3}(?:[.,]\d{3})+\s*(?:vnd|vnđ)\b/i,
    /\b(?:vcb\s*digibank|vietcombank|mbbank|mb\s*bank|techcombank|vietinbank|bidv|tpbank|vpbank|acb|sacombank|agribank|hdbank|ocb|shb|msb|vib|timo|cake)\b.*(?:\d{1,3}[.,]\d{3}|\btk\b|\bs[oố]\s*d[uư]\b|\bgd\b)/is,
    /\bs[oố]\s*ti[eề]n\s*giao\s*d[iị]ch\b/i,
    /\bchuy[eể]n\s*ti[eề]n\s*th[aà]nh\s*c[oô]ng\b/i,
  ];

  return strongPatterns.some((re) => re.test(lower));
}

export type ClarificationNeeded =
  | {
      kind: "confirm_bank";
      previewEntries: ResolvedEntryInput[];
    }
  | {
      kind: "pick_direction";
      itemIndex: number;
      item: PendingDraftItem;
    }
  | {
      kind: "pick_split_include_me";
      itemIndex: number;
      item: PendingDraftItem;
      amountWithMe: number;
      amountWithoutMe: number;
      divisorWithMe: number;
      divisorWithoutMe: number;
    }
  | {
      kind: "pick_similar_person";
      itemIndex: number;
      personIndex: number;
      inputName: string;
      candidates: Person[];
    };

export type PipelineResolution =
  | { status: "ready"; entries: ResolvedEntryInput[] }
  | { status: "clarify"; question: ClarificationNeeded };

/**
 * Normalize split_divisor into include_me when unambiguously implied by the message
 * (e.g., "Nam, Lan 150k chia 3" -> 2 people + me = 3 -> include_me = true).
 */
export function normalizeDraftItem(item: PendingDraftItem): PendingDraftItem {
  const people = item.people.map((p) => p.trim()).filter(Boolean);
  let split = item.split;
  let includeMe = item.include_me;

  if (split === "equal" && includeMe === null && item.split_divisor) {
    if (item.split_divisor === people.length + 1) {
      includeMe = true;
    } else if (item.split_divisor === people.length && people.length >= 2) {
      includeMe = false;
    }
  }

  // If multiple people are given with amount_is_total=true and split="none",
  // require clarification as an equal split unless explicitly per-person.
  if (split === "none" && people.length > 1 && item.amount_is_total) {
    split = "equal";
  }

  return {
    ...item,
    people,
    split,
    include_me: includeMe,
  };
}

/**
 * Evaluate pending draft items against known people/aliases.
 * Returns either the FIRST clarification question needed, or the final
 * list of ResolvedEntryInput ready to be persisted in one batch.
 */
export function evaluateDraftPipeline(params: {
  items: PendingDraftItem[];
  people: Person[];
  aliases: Alias[];
  photoFileId: string | null;
  sourceUpdateId: number | null;
  isBankNotification: boolean;
  confirmedBank: boolean;
}): PipelineResolution {
  const normalizedItems = params.items.map(normalizeDraftItem);

  // 1. Check unknown direction (kind) first
  for (let i = 0; i < normalizedItems.length; i++) {
    const item = normalizedItems[i]!;
    if (!item.kind) {
      return {
        status: "clarify",
        question: {
          kind: "pick_direction",
          itemIndex: i,
          item,
        },
      };
    }
  }

  // 2. Check ambiguous split (include_me === null)
  for (let i = 0; i < normalizedItems.length; i++) {
    const item = normalizedItems[i]!;
    if (
      item.split === "equal" &&
      item.amount_is_total &&
      item.include_me === null &&
      item.people.length >= 1
    ) {
      const divisorWithMe = item.people.length + 1;
      const divisorWithoutMe = item.people.length;
      const withMeShares = computeEqualSplit(
        item.amount,
        item.people.length,
        true,
      );
      const withoutMeShares = computeEqualSplit(
        item.amount,
        item.people.length,
        false,
      );
      return {
        status: "clarify",
        question: {
          kind: "pick_split_include_me",
          itemIndex: i,
          item,
          amountWithMe: withMeShares[0] ?? 0,
          amountWithoutMe: withoutMeShares[0] ?? item.amount,
          divisorWithMe,
          divisorWithoutMe,
        },
      };
    }
  }

  // 3. Check person matching (exact / alias / similar / new)
  const resolvedEntries: ResolvedEntryInput[] = [];

  for (let i = 0; i < normalizedItems.length; i++) {
    const item = normalizedItems[i]!;
    if (!item.kind || item.people.length === 0 || item.amount <= 0) {
      continue;
    }

    const amounts: number[] =
      item.split === "equal" && item.amount_is_total
        ? computeEqualSplit(item.amount, item.people.length, Boolean(item.include_me))
        : item.people.map(() => Math.round(item.amount));

    for (let pIdx = 0; pIdx < item.people.length; pIdx++) {
      const rawName = item.people[pIdx]!;
      const shareAmount = amounts[pIdx] ?? 0;
      if (shareAmount <= 0) continue;

      const preResolved = item.resolved_people?.[pIdx];
      if (preResolved) {
        resolvedEntries.push({
          person_id: preResolved.person_id,
          person_name: preResolved.display_name,
          save_alias_from: preResolved.save_alias
            ? preResolved.input_name
            : undefined,
          kind: item.kind,
          amount: shareAmount,
          note: item.note,
          entry_date: item.date,
          photo_file_id: params.photoFileId,
          source_update_id: params.sourceUpdateId,
        });
        continue;
      }

      const match = matchPersonName(rawName, params.people, params.aliases);
      if (match.status === "similar") {
        return {
          status: "clarify",
          question: {
            kind: "pick_similar_person",
            itemIndex: i,
            personIndex: pIdx,
            inputName: match.inputName,
            candidates: match.candidates,
          },
        };
      }

      if (match.status === "exact") {
        resolvedEntries.push({
          person_id: match.person.id,
          person_name: match.person.name,
          kind: item.kind,
          amount: shareAmount,
          note: item.note,
          entry_date: item.date,
          photo_file_id: params.photoFileId,
          source_update_id: params.sourceUpdateId,
        });
      } else {
        resolvedEntries.push({
          person_id: null,
          person_name: match.inputName,
          kind: item.kind,
          amount: shareAmount,
          note: item.note,
          entry_date: item.date,
          photo_file_id: params.photoFileId,
          source_update_id: params.sourceUpdateId,
        });
      }
    }
  }

  // 4. Bank notifications must always be confirmed as a draft before saving
  if (
    params.isBankNotification &&
    !params.confirmedBank &&
    resolvedEntries.length > 0
  ) {
    return {
      status: "clarify",
      question: {
        kind: "confirm_bank",
        previewEntries: resolvedEntries,
      },
    };
  }

  return { status: "ready", entries: resolvedEntries };
}
