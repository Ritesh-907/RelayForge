import { describe, expect, it } from "vitest";
import { generateId } from "../../src/shared/ids.js";

describe("generateId", () => {
  it("generates prefixed lowercase ULIDs", () => {
    const id1 = generateId("end");
    const id2 = generateId("end");
    expect(id1).toMatch(/^end_[0-9a-z]{26}$/);
    expect(id2).toMatch(/^end_[0-9a-z]{26}$/);
    expect(id1).not.toBe(id2);
  });
});
