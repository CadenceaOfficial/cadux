import { useId } from "react";

interface CaduxArchMarkProps {
  className?: string;
}

/**
 * Renders the Cadux arch emblem (semi-ring + two pearls) without the wordmark,
 * tinted smoothly by the active dynamic call palette CSS custom properties.
 */
export function CaduxArchMark({ className = "" }: CaduxArchMarkProps) {
  const gradientId = useId();
  return (
    <svg
      className={`cadux-call-arch-mark ${className}`.trim()}
      viewBox="0 0 226 114"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="30%" x2="100%" y2="85%">
          <stop offset="0%" stopColor="var(--call-dyn-arch-start, rgba(164, 96, 120, 0.9))" />
          <stop offset="100%" stopColor="var(--call-dyn-arch-end, rgba(226, 174, 194, 0.92))" />
        </linearGradient>
      </defs>
      <path
        d="M 0 113 A 113 113 0 0 1 226 113 L 163 113 A 50 50 0 0 0 63 113 Z"
        fill={`url(#${gradientId})`}
      />
      <circle cx="33" cy="80.5" r="10" fill="var(--call-dyn-arch-pearl, #ffffff)" fillOpacity="0.94" />
      <circle cx="162.5" cy="41.5" r="10" fill="var(--call-dyn-arch-pearl, #ffffff)" fillOpacity="0.94" />
    </svg>
  );
}
