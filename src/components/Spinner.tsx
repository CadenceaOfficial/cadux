export function Spinner({ label }: { label: string }) {
  return <div className="app-loading" role="status"><span className="loading-ring" aria-hidden="true" /><span>{label}</span></div>;
}
