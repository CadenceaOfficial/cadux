export const USERNAME_MIN_LENGTH = 3;
export const USERNAME_MAX_LENGTH = 20;
export const USERNAME_PATTERN = /^[a-z0-9][a-z0-9_@]{1,18}[a-z0-9]$/;

export const RESERVED_USERNAMES = new Set([
  "admin", "administrator", "cadux", "deletedaccount", "deleted_account",
  "cadencea", "help", "moderator", "official", "security", "staff", "support", "system",
]);

const RESERVED_PREFIXES = ["admin", "administrator", "cadencea", "cadux", "deletedaccount", "deleted_account", "moderator", "official", "security", "staff", "support", "system"];

export const PROFILE_AVATARS = [
  "🙂", "😀", "😎", "🥳", "😊", "🤓", "🤗", "😺", "🐼", "🦊", "🐸", "🐙",
  "🦋", "🌻", "🌙", "⭐", "🍀", "🌈", "🎨", "🎧", "📚", "☕", "🍓", "⚽",
  "🤩", "😇", "🤠", "👾", "🤖", "🐱", "🐶", "🦁", "🐯", "🐨", "🦉", "🦄",
  "🐝", "🐬", "🌸", "🌵", "🔥", "⚡", "💎", "🎮", "🎸", "🚀", "🌍", "🍕",
] as const;

export type ProfileAvatar = typeof PROFILE_AVATARS[number];

export function normalizeUsername(value: string): string {
  return value.normalize("NFKC").trim().toLowerCase();
}

export function usernameValidationError(value: string): string | null {
  const username = normalizeUsername(value);
  if (username.length < USERNAME_MIN_LENGTH || username.length > USERNAME_MAX_LENGTH) {
    return `Use ${USERNAME_MIN_LENGTH} to ${USERNAME_MAX_LENGTH} characters.`;
  }
  if (!USERNAME_PATTERN.test(username)) {
    return "Use letters, numbers, underscores, or @. Start and end with a letter or number.";
  }
  if (RESERVED_USERNAMES.has(username) || RESERVED_PREFIXES.some((prefix) => username.startsWith(prefix))) {
    return "That username is reserved. Choose another one.";
  }
  return null;
}

export function suggestUsernames(value: string): string[] {
  const base = normalizeUsername(value).replace(/[^a-z0-9_@]/g, "").replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, "").slice(0, 12);
  if (base.length < 2) return [];

  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const suffix = (length: number) => Array.from({ length }, () => alphabet[Math.floor(Math.random() * alphabet.length)]).join("");
  const candidates = [`${base}${suffix(4)}`, `${base.slice(0, 8)}_${suffix(3)}`, `${base.slice(0, 7)}@${suffix(3)}`];
  return Array.from(new Set(candidates.map(normalizeUsername))).filter((candidate) => !usernameValidationError(candidate));
}
