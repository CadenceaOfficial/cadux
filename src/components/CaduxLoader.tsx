import caduxLogo from "../../assets/cadux-logo.png";

/** Unified transparent Cadux logo loading indicator preserving page background. */
export function CaduxLoader({ label = "Loading Cadux", fullScreen = false }: { label?: string; fullScreen?: boolean }) {
  return (
    <div className={`app-loading${fullScreen ? " app-loading--fullscreen" : ""}`} role="status" aria-label={label}>
      <img className="cadux-loading-logo" src={caduxLogo} alt="" />
      <span className="sr-only">{label}</span>
    </div>
  );
}
