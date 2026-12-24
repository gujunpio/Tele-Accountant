export type EntryKind = "lend" | "borrow" | "payment_in" | "payment_out";

export interface Person {
  id: number;
  name: string;
  name_norm: string;
}

export interface Alias {
  alias_norm: string;
  person_id: number;
}

export interface EntryRow {
  id: number;
  person_id: number;
  person_name: string;
  kind: EntryKind;
  amount: number;
  note: string;
  entry_date: string;
  photo_file_id: string | null;
  source_update_id: number | null;
  settlement_id: number | null;
  deleted_at: string | null;
  created_at: string;
}

export interface PersonBalance {
  person_id: number;
  person_name: string;
  lend_total: number;
  borrow_total: number;
  payment_in_total: number;
  payment_out_total: number;
  /** net = lend - borrow - payment_in + payment_out. Positive => they owe me. */
  net: number;
  open_count: number;
}

export interface PendingDraftItem {
  kind: EntryKind | null;
  people: string[];
  /** Explicit per-person resolved IDs (indexed parallel to people) once confirmed. */
  resolved_people?: Array<{
    input_name: string;
    person_id: number | null;
    display_name: string;
    save_alias?: boolean;
    force_new?: boolean;
  }>;
  amount: number;
  amount_is_total: boolean;
  split: "none" | "equal";
  include_me: boolean | null;
  split_divisor?: number | null;
  note: string;
  date: string;
}

export interface ResolvedEntryInput {
  person_id: number | null;
  person_name: string;
  save_alias_from?: string;
  kind: EntryKind;
  amount: number;
  note: string;
  entry_date: string;
  photo_file_id: string | null;
  source_update_id: number | null;
}

export type DraftPayload =
  | {
      type: "card";
      entry_ids: number[];
      new_person_ids: number[];
    }
  | {
      type: "clarify";
      raw_text: string;
      photo_file_id: string | null;
      source_update_id: number | null;
      is_bank_notification: boolean;
      confirmed_bank: boolean;
      items: PendingDraftItem[];
    }
  | {
      type: "photo";
      photo_file_id: string;
      source_update_id: number | null;
    }
  | {
      type: "retry";
      raw_text: string;
      photo_file_id: string | null;
      source_update_id: number | null;
    }
  | {
      type: "edit_input";
      entry_id: number;
      card_draft_id: string | null;
      field: "amount" | "note" | "person";
    }
  | {
      type: "attach_photo";
      entry_id: number;
      card_draft_id: string | null;
    }
  | {
      type: "ocr_pending";
      photo_file_id: string;
      source_update_id: number | null;
      amount: number | null;
      date: string;
      note: string;
      kind: EntryKind | null;
      people: string[];
      is_bank_notification: boolean;
      summary: string;
      awaiting_field: "person" | "note" | "amount" | null;
    };
