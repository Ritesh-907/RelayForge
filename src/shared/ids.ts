import { ulid } from "ulid";

export type IdPrefix =
  | "ten"
  | "usr"
  | "mem"
  | "rtk"
  | "key"
  | "end"
  | "sec"
  | "evt"
  | "dlv"
  | "att"
  | "obx"
  | "req";

/**
 * Generates a time-ordered, prefixed ULID identifier (e.g. `end_01J...`).
 */
export function generateId(prefix: IdPrefix): string {
  return `${prefix}_${ulid().toLowerCase()}`;
}
