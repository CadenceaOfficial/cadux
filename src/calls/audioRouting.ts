import type { AndroidAudioRouteKind, AndroidAudioRouteOption } from "../native/android";

export type AudioSinkCapableElement = HTMLMediaElement & {
  setSinkId?: (sinkId: string) => Promise<void>;
};

export function isWebAudioSinkSupported(element?: HTMLMediaElement | null): boolean {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return false;
  }
  if (element && typeof (element as AudioSinkCapableElement).setSinkId === "function") {
    return true;
  }
  return typeof HTMLMediaElement !== "undefined"
    && typeof (HTMLMediaElement.prototype as unknown as { setSinkId?: unknown }).setSinkId === "function";
}

export function inferWebAudioRouteKind(label: string, deviceId: string): AndroidAudioRouteKind {
  const lower = label.toLowerCase();
  if (/bluetooth|airpods|buds|wh-|wf-|bose|beats|hands-free|hfp|sco/.test(lower)) {
    return "bluetooth";
  }
  if (/headset|headphone|earphone|usb|wired|jack|dac|line out/.test(lower)) {
    return "wired";
  }
  if (/speaker|built-in|internal|default/.test(lower) || deviceId === "default" || deviceId === "") {
    return deviceId === "default" || deviceId === "" ? "system" : "speaker";
  }
  return "system";
}

export interface WebAudioOutputsInspection {
  supported: boolean;
  permitted: boolean;
  outputs: AndroidAudioRouteOption[];
}

export async function inspectPermittedWebAudioOutputs(
  element?: HTMLMediaElement | null,
): Promise<WebAudioOutputsInspection> {
  const supported = isWebAudioSinkSupported(element);
  if (!supported || typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) {
    return { supported: false, permitted: false, outputs: [] };
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const rawOutputs = devices.filter((device) => device.kind === "audiooutput");
    const hasLabeledOutput = rawOutputs.some((device) => Boolean(device.label?.trim()) && Boolean(device.deviceId));
    if (!hasLabeledOutput) {
      // Browser blocks output labels or exposes no selectable sink; keep honest default fallback.
      return { supported, permitted: false, outputs: [] };
    }

    const seen = new Set<string>();
    const outputs: AndroidAudioRouteOption[] = [];
    for (const device of rawOutputs) {
      const id = device.deviceId || "default";
      if (seen.has(id)) continue;
      const cleanLabel = device.label?.trim();
      if (!cleanLabel && id !== "default") continue;
      seen.add(id);
      outputs.push({
        id,
        kind: id === "default" ? "system" : inferWebAudioRouteKind(cleanLabel || "System default", id),
        label: id === "default"
          ? (cleanLabel || "System default")
          : cleanLabel,
      });
    }

    return {
      supported: outputs.length > 0,
      permitted: outputs.length > 0,
      outputs,
    };
  } catch {
    return { supported, permitted: false, outputs: [] };
  }
}

export async function applyWebAudioSinkId(
  element: HTMLAudioElement | null,
  sinkId: string,
): Promise<{ ok: boolean; appliedSinkId: string; errorMessage?: string }> {
  if (!element || typeof (element as AudioSinkCapableElement).setSinkId !== "function") {
    return {
      ok: false,
      appliedSinkId: "",
      errorMessage: "This browser only supports system default audio output.",
    };
  }
  const sinkCapable = element as AudioSinkCapableElement;
  try {
    await sinkCapable.setSinkId!(sinkId);
    const verifiedSinkId = typeof sinkCapable.sinkId === "string" && sinkCapable.sinkId
      ? sinkCapable.sinkId
      : sinkId;
    return { ok: true, appliedSinkId: verifiedSinkId };
  } catch (error) {
    const errName = typeof error === "object" && error !== null && "name" in error
      ? String((error as { name?: unknown }).name ?? "")
      : "";
    const message = errName === "NotAllowedError"
      ? "Browser denied permission to switch the audio output device."
      : errName === "NotFoundError"
        ? "That audio output device is no longer connected."
        : "Could not switch audio output on this browser.";
    return {
      ok: false,
      appliedSinkId: typeof sinkCapable.sinkId === "string" ? sinkCapable.sinkId : "",
      errorMessage: message,
    };
  }
}
