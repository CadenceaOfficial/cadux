import { activeFirebaseProjectId, emulatorRequested } from "../firebase/client";

export function CaduxTestModeBanner({ compact = false }: { compact?: boolean }) {
  if (import.meta.env.VITE_USE_FIREBASE_EMULATORS !== "true" || !emulatorRequested) {
    return null;
  }
  return (
    <div
      className={`cadux-test-mode-banner${compact ? " is-compact" : ""}`}
      data-testid="test-mode-banner"
      aria-label="Test mode active"
    >
      <span className="cadux-test-mode-pill">TEST MODE</span>
      <span>Local Firebase Emulators ({activeFirebaseProjectId}) — separate from production accounts</span>
    </div>
  );
}
