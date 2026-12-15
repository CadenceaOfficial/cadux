import type { AvatarSource, UserProfile } from "../domain/models";
import { PROFILE_AVATARS, type ProfileAvatar } from "../domain/usernames";

const GOOGLE_PHOTO_PATTERN = /^https:\/\/[a-z0-9-]+\.googleusercontent\.com\/[^\s"<>]+$/i;

export function isValidGooglePhotoUrl(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 512 && GOOGLE_PHOTO_PATTERN.test(value);
}

export function resolveAvatarSource(profile: Partial<Pick<UserProfile, "avatarSource" | "googlePhotoUrl">> | null | undefined): AvatarSource {
  if (profile?.avatarSource === "google" && isValidGooglePhotoUrl(profile.googlePhotoUrl)) {
    return "google";
  }
  return "emoji";
}

export function resolveEmojiAvatar(profile: Partial<Pick<UserProfile, "profileAvatar" | "accountStatus">> | null | undefined, fallback = "🙂"): string {
  if (profile?.accountStatus === "deleted") return "⚪";
  if (profile?.profileAvatar && PROFILE_AVATARS.includes(profile.profileAvatar as ProfileAvatar)) {
    return profile.profileAvatar;
  }
  return profile?.profileAvatar || fallback;
}
