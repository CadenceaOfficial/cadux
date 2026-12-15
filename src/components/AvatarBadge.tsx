import { useEffect, useState } from "react";
import type { UserProfile } from "../domain/models";
import { isValidGooglePhotoUrl, resolveAvatarSource, resolveEmojiAvatar } from "../domain/avatars";

export interface AvatarBadgeProps {
  profile?: Partial<Pick<UserProfile, "profileAvatar" | "avatarSource" | "googlePhotoUrl" | "accountStatus">> | null;
  emoji?: string;
  googlePhotoUrl?: string;
  avatarSource?: "emoji" | "google";
  groupLabel?: string;
  className?: string;
}

export function AvatarBadge({
  profile,
  emoji,
  googlePhotoUrl,
  avatarSource,
  groupLabel,
  className = "",
}: AvatarBadgeProps) {
  const effectiveSource = profile
    ? resolveAvatarSource(profile)
    : avatarSource === "google" && isValidGooglePhotoUrl(googlePhotoUrl)
      ? "google"
      : "emoji";
  const effectivePhotoUrl = profile?.googlePhotoUrl ?? googlePhotoUrl ?? "";
  const [imageFailed, setImageFailed] = useState(false);

  useEffect(() => {
    setImageFailed(false);
  }, [effectivePhotoUrl, effectiveSource]);

  if (groupLabel) {
    return <span className={className} aria-hidden="true">{groupLabel}</span>;
  }

  const fallbackEmoji = resolveEmojiAvatar(profile, emoji ?? "🙂");
  const showPhoto = effectiveSource === "google" && isValidGooglePhotoUrl(effectivePhotoUrl) && !imageFailed && profile?.accountStatus !== "deleted";

  return (
    <span className={className} aria-hidden="true">
      {showPhoto ? (
        <img
          className="cadux-avatar-photo"
          src={effectivePhotoUrl}
          alt=""
          referrerPolicy="no-referrer"
          loading="lazy"
          decoding="async"
          onError={() => setImageFailed(true)}
        />
      ) : (
        fallbackEmoji
      )}
    </span>
  );
}
