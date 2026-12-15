export function playCallTone(kind: "incoming" | "ringback"): () => void {
  if (typeof window === "undefined") return () => undefined;
  const AudioCtx = window.AudioContext
    || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return () => undefined;

  let stopped = false;
  let timer: number | null = null;
  let context: AudioContext | null = null;

  try {
    context = new AudioCtx();
  } catch {
    return () => undefined;
  }

  const playBurst = () => {
    if (stopped || !context) return;
    try {
      if (context.state === "suspended") {
        void context.resume().catch(() => undefined);
      }
      const now = context.currentTime;
      const frequencies = kind === "incoming" ? [440, 480] : [425];
      const duration = kind === "incoming" ? 0.55 : 0.45;
      const gainNode = context.createGain();
      gainNode.gain.setValueAtTime(0.0001, now);
      gainNode.gain.exponentialRampToValueAtTime(0.04, now + 0.04);
      gainNode.gain.exponentialRampToValueAtTime(0.0001, now + duration);
      gainNode.connect(context.destination);

      for (const freq of frequencies) {
        const osc = context.createOscillator();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, now);
        osc.connect(gainNode);
        osc.start(now);
        osc.stop(now + duration + 0.02);
      }
    } catch {
      // Autoplay restrictions may prevent ringing before user gesture; fail silently.
    }
  };

  playBurst();
  timer = window.setInterval(playBurst, kind === "incoming" ? 2200 : 2800);

  return () => {
    stopped = true;
    if (timer !== null) window.clearInterval(timer);
    if (context) {
      void context.close().catch(() => undefined);
      context = null;
    }
  };
}
