import { describe, expect, it } from "vitest";
import { sha256Text, TERMS_POLICY_CONTENT, TERMS_POLICY_HASH, TERMS_POLICY_VERSION } from "../../src/domain/policies";

describe("shared policy registry", () => {
  it("keeps the onboarding Terms hash tied to the exact placeholder content", async () => {
    expect(await sha256Text(TERMS_POLICY_CONTENT)).toBe(TERMS_POLICY_HASH);
    expect(TERMS_POLICY_VERSION).toBe("terms-draft-1");
  });
});
