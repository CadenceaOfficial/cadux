import { webcrypto } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertChatLockAttemptsAllowed,
  createChatLockCredential,
  verifyChatLockPassword,
} from "../../src/domain/chatLock";

describe("chat password locks", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("crypto", webcrypto);
  });

  it("stores only a salted verifier and verifies the password", async () => {
    const credential = await createChatLockCredential("correct horse battery");
    expect(credential.salt).toMatch(/^[a-f0-9]{32}$/);
    expect(credential.verifier).toMatch(/^[a-f0-9]{64}$/);
    expect(credential.verifier).not.toContain("correct horse battery");
    expect(await verifyChatLockPassword("user-a", "chat-a", "wrong password", credential)).toBe(false);
    expect(await verifyChatLockPassword("user-a", "chat-a", "correct horse battery", credential)).toBe(true);
    expect(() => assertChatLockAttemptsAllowed("user-a", "chat-a")).not.toThrow();
  });

  it("blocks repeated incorrect attempts for that account and conversation", async () => {
    const credential = await createChatLockCredential("correct horse battery");
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(await verifyChatLockPassword("user-a", "chat-a", "incorrect password", credential)).toBe(false);
    }
    expect(() => assertChatLockAttemptsAllowed("user-a", "chat-a")).toThrow(/Too many incorrect attempts/);
    expect(() => assertChatLockAttemptsAllowed("user-b", "chat-a")).not.toThrow();
    expect(() => assertChatLockAttemptsAllowed("user-a", "chat-b")).not.toThrow();
  });
});
