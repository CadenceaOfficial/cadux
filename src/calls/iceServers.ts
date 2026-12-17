import type { User } from "firebase/auth";
import { httpsCallable } from "firebase/functions";
import { functions } from "../firebase/client";
import { recordConnectionDiagnostic } from "../firebase/connection";
import { parseStunServerUrls, sanitizeIceServers } from "../domain/calls";

export interface ResolvedIceConfig {
  iceServers: RTCIceServer[];
  turnConfigured: boolean;
  source: "broker" | "functions" | "stun-only";
}

interface TurnBrokerPayload {
  iceServers?: unknown;
  turnConfigured?: unknown;
}

const ICE_FETCH_TIMEOUT_MS = 3500;

function isSafeBrokerUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "https:"
      || ((parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost") && parsed.protocol === "http:");
  } catch {
    return false;
  }
}

async function fetchFromCustomBroker(brokerUrl: string, user: User): Promise<ResolvedIceConfig | null> {
  if (!isSafeBrokerUrl(brokerUrl)) return null;
  const controller = new AbortController();
  let timer: number | null = null;
  let tokenTimer: number | null = null;
  try {
    const token = await Promise.race([
      user.getIdToken(),
      new Promise<string>((_, reject) => {
        tokenTimer = window.setTimeout(() => reject(new Error("TURN broker authentication timed out")), ICE_FETCH_TIMEOUT_MS);
      }),
    ]);
    if (tokenTimer !== null) {
      window.clearTimeout(tokenTimer);
      tokenTimer = null;
    }
    timer = window.setTimeout(() => controller.abort(), ICE_FETCH_TIMEOUT_MS);
    const response = await fetch(brokerUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ purpose: "webrtc-call" }),
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as TurnBrokerPayload;
    const iceServers = sanitizeIceServers(payload.iceServers);
    if (iceServers.length === 0) return null;
    const hasTurn = iceServers.some((server) => {
      const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
      return urls.some((entry) => /^turns?:/i.test(entry));
    });
    return {
      iceServers,
      turnConfigured: Boolean(payload.turnConfigured) || hasTurn,
      source: "broker",
    };
  } catch (error) {
    recordConnectionDiagnostic({
      stage: "webrtc-ice",
      status: "error",
      attempt: 1,
      durationMs: 0,
      code: "turn-broker",
      message: error instanceof Error ? error.message : "TURN broker unavailable; using STUN fallback.",
    });
    return null;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
    if (tokenTimer !== null) window.clearTimeout(tokenTimer);
  }
}

async function fetchFromCloudFunctions(): Promise<ResolvedIceConfig | null> {
  if (!functions) return null;
  let timer: number | null = null;
  try {
    const getTurnCredentials = httpsCallable<Record<string, never>, TurnBrokerPayload>(
      functions,
      "getCaduxTurnCredentials",
    );
    const result = await Promise.race([
      getTurnCredentials({}),
      new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("TURN lookup timed out")), ICE_FETCH_TIMEOUT_MS);
      }),
    ]);
    const iceServers = sanitizeIceServers(result.data?.iceServers);
    if (iceServers.length === 0) return null;
    return {
      iceServers,
      turnConfigured: Boolean(result.data?.turnConfigured),
      source: result.data?.turnConfigured ? "functions" : "stun-only",
    };
  } catch (error) {
    recordConnectionDiagnostic({
      stage: "webrtc-ice",
      status: "error",
      attempt: 1,
      durationMs: 0,
      code: "turn-functions",
      message: error instanceof Error ? error.message : "Cloud Functions TURN broker unavailable; using STUN fallback.",
    });
    return null;
  } finally {
    if (timer !== null) window.clearTimeout(timer);
  }
}

export async function resolveIceServers(user: User | null): Promise<ResolvedIceConfig> {
  const stunUrls = parseStunServerUrls(import.meta.env.VITE_WEBRTC_STUN_URLS);
  const stunFallback: ResolvedIceConfig = {
    iceServers: stunUrls.map((urls) => ({ urls })),
    turnConfigured: false,
    source: "stun-only",
  };

  if (!user) return stunFallback;

  const brokerUrl = import.meta.env.VITE_TURN_BROKER_URL?.trim();
  if (brokerUrl) {
    const brokerConfig = await fetchFromCustomBroker(brokerUrl, user);
    if (brokerConfig) return brokerConfig;
  }

  const functionConfig = await fetchFromCloudFunctions();
  if (functionConfig) return functionConfig;

  return stunFallback;
}
