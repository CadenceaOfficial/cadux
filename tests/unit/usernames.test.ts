import { describe, expect, it } from "vitest";
import { normalizeUsername, suggestUsernames, usernameValidationError } from "../../src/domain/usernames";

describe("Cadux username policy", () => {
  it("normalizes usernames case-insensitively", () => {
    expect(normalizeUsername("  Kanha_2050 ")).toBe("kanha_2050");
    expect(normalizeUsername("kanha_2050")).toBe("kanha_2050");
  });

  it("accepts the documented letters, numbers, underscore and at-sign policy", () => {
    expect(usernameValidationError("kanha@2050")).toBeNull();
    expect(usernameValidationError("kanha_2050")).toBeNull();
  });

  it("rejects invalid length, punctuation and reserved identities", () => {
    expect(usernameValidationError("ab")).toContain("3 to 20");
    expect(usernameValidationError("cadux")).toContain("reserved");
    expect(usernameValidationError("cadux_support2050")).toContain("reserved");
    expect(usernameValidationError("deleted_account2050")).toContain("reserved");
    expect(usernameValidationError("not-valid")).toContain("letters, numbers");
    expect(usernameValidationError("_private_")).toContain("Start and end");
  });

  it("suggests alternatives without assigning them", () => {
    const suggestions = suggestUsernames("kanha@2050");
    expect(suggestions).toHaveLength(3);
    expect(new Set(suggestions).size).toBe(3);
    expect(suggestions.every((value) => usernameValidationError(value) === null)).toBe(true);
  });
});
