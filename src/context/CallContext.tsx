import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useInRouterContext, useLocation, useNavigate } from "react-router-dom";
import type { Unsubscribe } from "firebase/firestore";
import { useAuth } from "../context/AuthContext";
import type { CallRecord, CallStatus, CallType, UserProfile } from "../domain/models";
import {
  CALL_CONNECT_TIMEOUT_MS,
  CALL_RECONNECT_GRACE_MS,
  CALL_RING_TIMEOUT_MS,
  isCallActive,
  isCallTerminal,
  mapMediaPermissionError,
} from "../domain/calls";
import { isValidGooglePhotoUrl } from "../domain/avatars";
import { findProfileById } from "../firebase/firestore";
import * as firestoreMod from "../firebase/firestore";
import { recordConnectionDiagnostic } from "../firebase/connection";
import {
  acceptCallRecord,
  allocateCallId,
  cancelCallRecord,
  clearCallHistoryForUser,
  createCallRecord,
  endCallRecord,
  getCallRecord,
  hideCallHistoryEntry,
  publishCallIceCandidate,
  rejectCallRecord,
  subscribeCallRecord,
  subscribeRemoteIceCandidates,
  subscribeCallHistoryVisibility,
  subscribeUserCalls,
  updateCallRestartAnswer,
  updateCallRestartOffer,
} from "../calls/callSignaling";
import { resolveIceServers } from "../calls/iceServers";
import { notifyCallStatusPush, notifyIncomingCallPush } from "../calls/pushNotifier";
import {
  createWebRtcCallSession,
  requestCallMedia,
  type CameraFacingMode,
  type SerializedIceCandidate,
  type WebRtcCallSession,
  type WebRtcConnectionPhase,
} from "../calls/webrtcEngine";
import { playCallTone } from "../calls/ringtone";
import { applyWebAudioSinkId, inspectPermittedWebAudioOutputs, isWebAudioSinkSupported } from "../calls/audioRouting";
import { isLocallyMuted, loadNotificationPreferences } from "../notifications/messageNotifications";
import {
  addAndroidActiveCallActionListener,
  addAndroidAudioRouteListener,
  addAndroidBackgroundCallLifecycleListener,
  addAndroidCallActionListener,
  addAndroidPipModeListener,
  clearAndroidIncomingCallNotification,
  consumePendingAndroidCallAction,
  ensureAndroidCallMediaPermissions,
  enterAndroidCallPictureInPicture,
  finishAndroidCallOnlyScreen,
  getAndroidCallAudioRouteState,
  isAndroidNative,
  requestAndroidCallBluetoothPermission,
  setAndroidCallAudioRoute,
  setAndroidVideoPipEligible,
  showAndroidIncomingCallNotification,
  startOrUpdateAndroidCallService,
  stopAndroidCallService,
  type AndroidAudioRouteKind,
  type AndroidAudioRouteOption,
  type AndroidAudioRouteState,
  type AndroidCallIntentPayload,
} from "../native/android";

export type ActiveCallUiState = "calling" | "ringing" | "connecting" | "connected" | "reconnecting" | "failed" | "ended";

export interface StartOneToOneCallInput {
  conversationId: string;
  peerId: string;
  peerName: string;
  peerProfile: UserProfile | null;
  callType: CallType;
}

export interface CallPeerIdentityHint {
  callerName?: string;
  callerAvatarEmoji?: string;
  callerAvatarUrl?: string;
}

export interface CallPeerInfo {
  uid: string;
  name: string;
  customNickname?: string;
  profile: UserProfile | null;
}

interface CallSessionUi {
  callId: string;
  conversationId: string;
  callType: CallType;
  role: "caller" | "callee";
  peer: CallPeerInfo;
  uiState: ActiveCallUiState;
  durationSec: number;
  micMuted: boolean;
  cameraEnabled: boolean;
  remoteMicMuted: boolean;
  remoteCameraEnabled: boolean;
  remoteStateSynced: boolean;
  videoPausedForBackground: boolean;
  speakerEnabled: boolean;
  audioRoute: AndroidAudioRouteKind;
  audioOutputs: AndroidAudioRouteOption[];
  selectedAudioSinkId: string;
  audioOutputSupported: boolean;
  bluetoothPermissionNeeded: boolean;
  facingMode: CameraFacingMode;
  canFlipCamera: boolean;
  turnConfigured: boolean;
  errorMessage: string;
  errorCode: string;
  minimized: boolean;
}

interface CallContextValue {
  callHistory: CallRecord[];
  visibleCallHistory: CallRecord[];
  callHistoryVisibilityLoaded: boolean;
  callHistoryError: string;
  peerProfiles: Record<string, UserProfile>;
  incomingCall: CallRecord | null;
  incomingCaller: CallPeerInfo | null;
  incomingError: string;
  acceptingCallId: string | null;
  activeCall: CallSessionUi | null;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  inAndroidPip: boolean;
  androidPipSupported: boolean;
  startCall: (input: StartOneToOneCallInput) => Promise<void>;
  deleteCallHistoryEntry: (callId: string) => Promise<void>;
  clearCallHistory: () => Promise<void>;
  acceptIncomingCall: (call?: CallRecord) => Promise<void>;
  rejectIncomingCall: (callId?: string) => Promise<void>;
  messageIncomingCall: (callId?: string, conversationId?: string) => Promise<void>;
  endActiveCall: () => Promise<void>;
  dismissEndedCall: () => void;
  toggleMic: () => void;
  toggleCamera: () => Promise<void>;
  switchCamera: () => Promise<void>;
  toggleSpeaker: () => Promise<void>;
  selectAudioOutput: (routeOrSinkId: string) => Promise<void>;
  requestBluetoothPermission: () => Promise<boolean>;
  bindRemoteAudioElement: (element: HTMLAudioElement | null) => void;
  setCallMinimized: (minimized: boolean) => void;
  enterPictureInPicture: () => Promise<boolean>;
  retryCallPermissions: () => Promise<void>;
}

const CallContext = createContext<CallContextValue | null>(null);

export function useOptionalCall(): CallContextValue | null {
  return useContext(CallContext);
}

export function useCall(): CallContextValue {
  const value = useContext(CallContext);
  if (!value) throw new Error("useCall must be used inside CallProvider.");
  return value;
}

function formatPeerLabel(profile: UserProfile | null | undefined, fallbackId: string): string {
  if (profile?.username) return `@${profile.username}`;
  if (profile?.displayName?.trim()) return profile.displayName.trim();
  return fallbackId === "deleted-account" ? "Deleted Account" : "Cadux member";
}

function buildProvisionalPeerProfile(peerId: string, hint?: CallPeerIdentityHint): UserProfile | null {
  if (!hint) return null;
  const cleanName = typeof hint.callerName === "string" ? hint.callerName.trim() : "";
  const cleanUrl = typeof hint.callerAvatarUrl === "string" ? hint.callerAvatarUrl.trim() : "";
  const hasPhoto = isValidGooglePhotoUrl(cleanUrl);
  const cleanEmoji = typeof hint.callerAvatarEmoji === "string" ? hint.callerAvatarEmoji.trim() : "";
  const hasMeaningfulName = Boolean(cleanName) && cleanName !== "Cadux member";
  const hasMeaningfulEmoji = Boolean(cleanEmoji) && cleanEmoji !== "🙂";
  if (!hasPhoto && !hasMeaningfulName && !hasMeaningfulEmoji) {
    return null;
  }
  return {
    uid: peerId,
    username: cleanName.startsWith("@") ? cleanName.slice(1) : "",
    displayName: hasMeaningfulName ? cleanName : "",
    profileAvatar: cleanEmoji || "🙂",
    avatarSource: hasPhoto ? "google" : "emoji",
    googlePhotoUrl: hasPhoto ? cleanUrl : undefined,
  } as unknown as UserProfile;
}

function resolveCallPeerSnapshot(
  peerId: string,
  conversationId: string,
  peerProfilesMap: Record<string, UserProfile>,
  peerNicknamesMap: Record<string, string>,
  hint?: CallPeerIdentityHint,
): CallPeerInfo {
  const realProfile = peerProfilesMap[peerId] ?? null;
  const provisionalProfile = !realProfile ? buildProvisionalPeerProfile(peerId, hint) : null;
  const profile = realProfile ?? provisionalProfile;
  const nicknameKey = conversationId ? `${conversationId}:${peerId}` : "";
  const customNickname = nicknameKey ? (peerNicknamesMap[nicknameKey]?.trim() || undefined) : undefined;
  const hintName = hint?.callerName?.trim();
  const fallbackLabel = formatPeerLabel(profile, peerId);
  const resolvedName = customNickname
    || (fallbackLabel !== "Cadux member" ? fallbackLabel : (hintName && hintName !== "Cadux member" ? hintName : fallbackLabel));
  return {
    uid: peerId,
    name: resolvedName,
    customNickname,
    profile,
  };
}

function CallRouterSearchWatcher({ onCallIdParam }: { onCallIdParam: (callId: string) => void }) {
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const rawCallId = params.get("callId")?.trim() ?? "";
    if (!rawCallId) return;
    params.delete("callId");
    const nextSearch = params.toString();
    navigate(`${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash}`, { replace: true });
    onCallIdParam(rawCallId);
  }, [location.search, location.pathname, location.hash, navigate, onCallIdParam]);

  return null;
}

function isOngoingCallUiState(uiState: ActiveCallUiState | undefined | null): boolean {
  return uiState === "calling"
    || uiState === "ringing"
    || uiState === "connecting"
    || uiState === "connected"
    || uiState === "reconnecting";
}

function getCallCreatedMs(call: Pick<CallRecord, "createdAt"> | null | undefined): number | null {
  const ms = call?.createdAt?.toMillis?.();
  return typeof ms === "number" && Number.isFinite(ms) ? ms : null;
}

function measureCallStartupStage<T>(callId: string, stage: string, operation: Promise<T>): Promise<T> {
  const startedAt = Date.now();
  return operation.then(
    (result) => {
      console.info(JSON.stringify({
        event: "call_delivery_stage",
        stage,
        callId,
        wallMs: Date.now(),
        durationMs: Date.now() - startedAt,
      }));
      return result;
    },
    (error: unknown) => {
      const durationMs = Date.now() - startedAt;
      recordConnectionDiagnostic({
        stage: "webrtc-call",
        status: "error",
        attempt: 1,
        durationMs,
        code: `startup-${stage}`,
        message: error instanceof Error ? error.message : "Unknown call startup error.",
      });
      console.warn(JSON.stringify({
        event: "call_delivery_stage",
        stage,
        callId,
        wallMs: Date.now(),
        status: "error",
      }));
      throw error;
    },
  );
}

function stopMediaStreamTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Stopping acquired tracks during abort/cleanup must never throw.
    }
  }
}

function createBufferedIcePublisher(
  callId: string,
  side: "callerCandidates" | "calleeCandidates",
  senderId: string,
  isStillValid: () => boolean,
): {
  onIceCandidate: (candidate: SerializedIceCandidate) => void;
  markReadyAndFlush: () => void;
  dispose: () => void;
  whenSettled: () => Promise<void>;
} {
  const MAX_CONCURRENT_WRITES = 2;
  let ready = false;
  let disposed = false;
  const pending: SerializedIceCandidate[] = [];
  const inFlight = new Set<Promise<void>>();
  const settledResolvers: Array<() => void> = [];

  const notifySettledIfIdle = () => {
    if (inFlight.size > 0) return;
    if (ready && !disposed && pending.length > 0) return;
    const waiters = settledResolvers.splice(0, settledResolvers.length);
    for (const resolve of waiters) resolve();
  };

  const dispose = () => {
    disposed = true;
    pending.length = 0;
    notifySettledIfIdle();
  };

  const pump = () => {
    while (ready && !disposed && isStillValid() && inFlight.size < MAX_CONCURRENT_WRITES && pending.length > 0) {
      const next = pending.shift();
      if (!next) continue;
      let task!: Promise<void>;
      task = publishCallIceCandidate(callId, side, senderId, next)
        .catch((error: unknown) => {
          const code = typeof error === "object" && error !== null && "code" in error
            ? String((error as { code?: unknown }).code ?? "")
            : "";
          if (code === "permission-denied") {
            disposed = true;
            pending.length = 0;
          }
        })
        .finally(() => {
          inFlight.delete(task);
          if (!disposed && ready && isStillValid() && pending.length > 0) {
            pump();
          } else {
            if (!isStillValid()) {
              pending.length = 0;
            }
            notifySettledIfIdle();
          }
        });
      inFlight.add(task);
    }
    if (!isStillValid()) {
      pending.length = 0;
    }
    notifySettledIfIdle();
  };

  return {
    onIceCandidate: (candidate) => {
      if (disposed || !isStillValid()) return;
      pending.push(candidate);
      if (ready) {
        pump();
      }
    },
    markReadyAndFlush: () => {
      if (disposed || !isStillValid()) {
        pending.length = 0;
        notifySettledIfIdle();
        return;
      }
      ready = true;
      pump();
    },
    dispose,
    whenSettled: () => {
      if (inFlight.size === 0 && (disposed || !ready || pending.length === 0)) {
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        settledResolvers.push(resolve);
      });
    },
  };
}

async function awaitWithTimeout(promise: Promise<void> | null, timeoutMs: number): Promise<void> {
  if (!promise) return;
  let timer: number | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        if (typeof window !== "undefined") {
          timer = window.setTimeout(resolve, timeoutMs);
        } else {
          timer = setTimeout(resolve, timeoutMs) as unknown as number;
        }
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      if (typeof window !== "undefined") {
        window.clearTimeout(timer);
      } else {
        clearTimeout(timer as unknown as ReturnType<typeof setTimeout>);
      }
    }
  }
}

class PreAcceptTerminationError extends Error {
  readonly code: string;
  readonly uiState: "ended" | "failed";

  constructor(code: string, message: string, uiState: "ended" | "failed" = "ended") {
    super(message);
    this.name = "PreAcceptTerminationError";
    this.code = code;
    this.uiState = uiState;
  }
}

function mapPreAcceptCallStatus(status: CallStatus): PreAcceptTerminationError {
  if (status === "accepted") {
    return new PreAcceptTerminationError("answered-elsewhere", "This call was answered on another device.", "ended");
  }
  if (status === "cancelled") {
    return new PreAcceptTerminationError("cancelled", "Caller cancelled the call.", "ended");
  }
  if (status === "missed") {
    return new PreAcceptTerminationError("missed", "This call has expired.", "ended");
  }
  if (status === "rejected") {
    return new PreAcceptTerminationError("rejected", "This call was declined.", "ended");
  }
  if (status === "failed") {
    return new PreAcceptTerminationError("failed", "Call ended before it could connect.", "failed");
  }
  return new PreAcceptTerminationError("ended", "Call ended before it could connect.", "ended");
}

export function CallProvider({ children }: { children: ReactNode }) {
  const { user, accountStatus } = useAuth();
  const [callHistory, setCallHistory] = useState<CallRecord[]>([]);
  const [callHistoryVisibility, setCallHistoryVisibility] = useState<{
    clearedAtMs: number | null;
    hiddenCallIds: Set<string>;
    loaded: boolean;
  }>({ clearedAtMs: null, hiddenCallIds: new Set(), loaded: false });
  const [callHistoryError, setCallHistoryError] = useState("");
  const [peerProfiles, setPeerProfiles] = useState<Record<string, UserProfile>>({});
  const [peerNicknames, setPeerNicknames] = useState<Record<string, string>>({});
  const peerProfilesRef = useRef<Record<string, UserProfile>>({});
  peerProfilesRef.current = peerProfiles;
  const peerNicknamesRef = useRef<Record<string, string>>({});
  peerNicknamesRef.current = peerNicknames;
  const [activeCall, setActiveCall] = useState<CallSessionUi | null>(null);
  const [incomingError, setIncomingError] = useState("");
  const [acceptingCallId, setAcceptingCallId] = useState<string | null>(null);
  const [expiredIncomingIds, setExpiredIncomingIds] = useState<string[]>([]);
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);
  const [inAndroidPip, setInAndroidPip] = useState(false);
  const [androidPipSupported, setAndroidPipSupported] = useState(false);
  const inRouter = useInRouterContext();

  const sessionRef = useRef<WebRtcCallSession | null>(null);
  const callDocUnsubRef = useRef<Unsubscribe | null>(null);
  const preAcceptUnsubRef = useRef<Unsubscribe | null>(null);
  const candidatesUnsubRef = useRef<Unsubscribe | null>(null);
  const ringTimeoutRef = useRef<number | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const durationTimerRef = useRef<number | null>(null);
  const incomingExpiryTimerRef = useRef<number | null>(null);
  const stopToneRef = useRef<(() => void) | null>(null);
  const activeCallRef = useRef<CallSessionUi | null>(null);
  const callHistoryRef = useRef<CallRecord[]>([]);
  callHistoryRef.current = callHistory;
  const expiredIncomingIdsRef = useRef<Set<string>>(new Set());
  const incomingFirstSeenMsRef = useRef<Map<string, number>>(new Map());
  const acceptInFlightCallIdRef = useRef<string | null>(null);
  const acceptAbortStateRef = useRef<{
    callId: string;
    aborted: boolean;
    code: string;
    message: string;
    uiState: "ended" | "failed";
  } | null>(null);
  const startInFlightAbortRef = useRef<{
    callId: string;
    aborted: boolean;
    recordCommitted: boolean;
  } | null>(null);
  const connectedAtMsRef = useRef<number | null>(null);
  const lastAppliedOfferSdpRef = useRef<string>("");
  const lastAppliedAnswerSdpRef = useRef<string>("");
  const notifiedCallIdsRef = useRef<Set<string>>(new Set());
  const requestedProfilesRef = useRef<Set<string>>(new Set());
  const requestedNicknamesRef = useRef<Set<string>>(new Set());
  const webNotificationRef = useRef<Notification | null>(null);
  const remoteAudioElementRef = useRef<HTMLAudioElement | null>(null);
  const pendingRetryInputRef = useRef<{ mode: "start"; input: StartOneToOneCallInput } | { mode: "accept"; call: CallRecord; callerHint?: CallPeerIdentityHint } | null>(null);
  const pendingCallIntentRef = useRef<AndroidCallIntentPayload | null>(null);
  const pendingDeepLinkCallIdRef = useRef<string>("");
  const handledCallIntentsRef = useRef<Set<string>>(new Set());
  const handledDeepLinkIdsRef = useRef<Set<string>>(new Set());
  const busyRejectedIdsRef = useRef<Set<string>>(new Set());
  const iceRestartInFlightRef = useRef(false);
  const lastIceRestartAtRef = useRef(0);
  const pausedVideoForBackgroundRef = useRef(false);
  const activeIcePublisherRef = useRef<ReturnType<typeof createBufferedIcePublisher> | null>(null);
  const lastIceSettledRef = useRef<Promise<void> | null>(null);

  const setActiveCallSynced = useCallback((
    updater: CallSessionUi | null | ((prev: CallSessionUi | null) => CallSessionUi | null),
  ) => {
    const next = typeof updater === "function" ? updater(activeCallRef.current) : updater;
    activeCallRef.current = next;
    setActiveCall(next);
  }, []);

  const clearTimers = useCallback(() => {
    for (const ref of [ringTimeoutRef, connectTimeoutRef, reconnectTimerRef, durationTimerRef]) {
      if (ref.current !== null && typeof window !== "undefined") {
        window.clearTimeout(ref.current);
        window.clearInterval(ref.current);
        ref.current = null;
      }
    }
  }, []);

  const stopRingingTone = useCallback(() => {
    stopToneRef.current?.();
    stopToneRef.current = null;
  }, []);

  const startCallTone = useCallback((kind: "incoming" | "ringback") => {
    stopToneRef.current?.();
    stopToneRef.current = playCallTone(kind);
  }, []);

  const closeActiveWebNotification = useCallback(() => {
    try {
      webNotificationRef.current?.close();
    } catch {
      // Ignore notification close failures.
    }
    webNotificationRef.current = null;
  }, []);

  const cleanupMediaAndSignaling = useCallback((callId?: string) => {
    clearTimers();
    stopRingingTone();
    closeActiveWebNotification();
    preAcceptUnsubRef.current?.();
    preAcceptUnsubRef.current = null;
    callDocUnsubRef.current?.();
    callDocUnsubRef.current = null;
    candidatesUnsubRef.current?.();
    candidatesUnsubRef.current = null;
    activeIcePublisherRef.current?.dispose();
    activeIcePublisherRef.current = null;
    sessionRef.current?.close();
    sessionRef.current = null;
    connectedAtMsRef.current = null;
    lastAppliedOfferSdpRef.current = "";
    lastAppliedAnswerSdpRef.current = "";
    setLocalStream(null);
    setRemoteStream(null);
    iceRestartInFlightRef.current = false;
    lastIceRestartAtRef.current = 0;
    pausedVideoForBackgroundRef.current = false;
    setInAndroidPip(false);
    if (callId) void clearAndroidIncomingCallNotification(callId);
    void stopAndroidCallService(callId);
    void setAndroidVideoPipEligible(false);
    void setAndroidCallAudioRoute({ speaker: false, active: false });
  }, [clearTimers, closeActiveWebNotification, stopRingingTone]);

  const applyAndroidRouteState = useCallback((state: AndroidAudioRouteState | null) => {
    if (!state) return;
    setActiveCallSynced((prev) => prev
      ? {
          ...prev,
          audioRoute: state.selectedRoute || (state.speaker ? "speaker" : "earpiece"),
          speakerEnabled: state.speaker,
          audioOutputs: Array.isArray(state.availableRoutes) ? state.availableRoutes : prev.audioOutputs,
          audioOutputSupported: true,
          bluetoothPermissionNeeded: state.bluetoothPermissionGranted === false,
        }
      : prev);
  }, [setActiveCallSynced]);

  const refreshWebAudioOutputs = useCallback(async () => {
    if (isAndroidNative()) return;
    const current = activeCallRef.current;
    if (!current || !isOngoingCallUiState(current.uiState)) return;
    const inspection = await inspectPermittedWebAudioOutputs(remoteAudioElementRef.current);
    const activeSinkId = activeCallRef.current?.selectedAudioSinkId ?? "default";
    let nextSinkId = activeSinkId;
    let nextRoute: AndroidAudioRouteKind = "system";
    let notice = "";
    if (inspection.permitted && activeSinkId !== "default") {
      const matched = inspection.outputs.find((item) => item.id === activeSinkId);
      if (matched) {
        nextRoute = matched.kind;
      } else {
        await applyWebAudioSinkId(remoteAudioElementRef.current, "");
        nextSinkId = "default";
        nextRoute = "system";
        notice = "Selected audio device disconnected — switched to system default.";
      }
    } else if (!inspection.permitted) {
      nextSinkId = "default";
      nextRoute = "system";
    } else {
      const matchedDefault = inspection.outputs.find((item) => item.id === nextSinkId);
      nextRoute = matchedDefault?.kind ?? "system";
    }
    setActiveCallSynced((prev) => {
      if (!prev || prev.callId !== current.callId) return prev;
      return {
        ...prev,
        audioOutputs: inspection.outputs,
        audioOutputSupported: inspection.supported && inspection.permitted,
        selectedAudioSinkId: nextSinkId,
        audioRoute: nextRoute,
        speakerEnabled: nextRoute !== "earpiece",
        ...(notice ? { errorMessage: notice, errorCode: "audio-route-disconnected" } : {}),
      };
    });
  }, [setActiveCallSynced]);

  useEffect(() => () => {
    if (incomingExpiryTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(incomingExpiryTimerRef.current);
      incomingExpiryTimerRef.current = null;
    }
    cleanupMediaAndSignaling();
  }, [cleanupMediaAndSignaling]);

  const markIncomingCallExpired = useCallback((callId: string, force = false) => {
    if (!callId) return;
    if (!force && (activeCallRef.current?.callId === callId || acceptInFlightCallIdRef.current === callId)) {
      return;
    }
    if (expiredIncomingIdsRef.current.has(callId)) return;
    expiredIncomingIdsRef.current.add(callId);
    setExpiredIncomingIds((prev) => (prev.includes(callId) ? prev : [...prev.slice(-39), callId]));
  }, []);

  const ensurePeerProfile = useCallback((peerId: string) => {
    if (!peerId || peerId === user?.uid) return;
    const cached = peerProfilesRef.current[peerId];
    if (cached) {
      setActiveCallSynced((prev) => {
        if (!prev || prev.peer.uid !== peerId || prev.peer.profile === cached) return prev;
        const nextName = prev.peer.customNickname || formatPeerLabel(cached, peerId);
        return { ...prev, peer: { ...prev.peer, name: nextName, profile: cached } };
      });
      return;
    }
    if (requestedProfilesRef.current.has(peerId)) return;
    requestedProfilesRef.current.add(peerId);
    void findProfileById(peerId).then((profile) => {
      if (!profile) return;
      peerProfilesRef.current = { ...peerProfilesRef.current, [peerId]: profile };
      setPeerProfiles((current) => ({ ...current, [peerId]: profile }));
      setActiveCallSynced((prev) => {
        if (!prev || prev.peer.uid !== peerId) return prev;
        const nextName = prev.peer.customNickname || formatPeerLabel(profile, peerId);
        return { ...prev, peer: { ...prev.peer, name: nextName, profile } };
      });
    }).catch(() => {
      requestedProfilesRef.current.delete(peerId);
    });
  }, [setActiveCallSynced, user?.uid]);

  const ensurePeerNickname = useCallback((conversationId: string, peerId: string) => {
    if (!conversationId || !peerId || !user?.uid || peerId === user.uid) return;
    let lookupFn: ((cid: string, uid: string, peerUid: string) => Promise<string>) | undefined;
    try {
      const candidate = (firestoreMod as Record<string, unknown>).findConversationNickname;
      if (typeof candidate === "function") {
        lookupFn = candidate as (cid: string, uid: string, peerUid: string) => Promise<string>;
      }
    } catch {
      return;
    }
    if (!lookupFn) return;
    const cacheKey = `${conversationId}:${peerId}`;
    const existingNick = peerNicknamesRef.current[cacheKey];
    if (existingNick) {
      setActiveCallSynced((prev) => {
        if (!prev || prev.conversationId !== conversationId || prev.peer.uid !== peerId) return prev;
        if (prev.peer.customNickname === existingNick && prev.peer.name === existingNick) return prev;
        return { ...prev, peer: { ...prev.peer, name: existingNick, customNickname: existingNick } };
      });
      return;
    }
    if (requestedNicknamesRef.current.has(cacheKey)) return;
    requestedNicknamesRef.current.add(cacheKey);
    void lookupFn(conversationId, user.uid, peerId).then((nickname) => {
      const cleaned = nickname.trim();
      if (!cleaned) return;
      peerNicknamesRef.current = { ...peerNicknamesRef.current, [cacheKey]: cleaned };
      setPeerNicknames((current) => (current[cacheKey] === cleaned ? current : { ...current, [cacheKey]: cleaned }));
      setActiveCallSynced((prev) => {
        if (!prev || prev.conversationId !== conversationId || prev.peer.uid !== peerId) return prev;
        if (prev.peer.customNickname === cleaned && prev.peer.name === cleaned) return prev;
        return { ...prev, peer: { ...prev.peer, name: cleaned, customNickname: cleaned } };
      });
    }).catch(() => {
      requestedNicknamesRef.current.delete(cacheKey);
    });
  }, [setActiveCallSynced, user?.uid]);

  useEffect(() => {
    if (!user || accountStatus !== "active") {
      setCallHistory([]);
      setCallHistoryVisibility({ clearedAtMs: null, hiddenCallIds: new Set(), loaded: false });
      setCallHistoryError("");
      setActiveCallSynced(null);
      setAcceptingCallId(null);
      acceptInFlightCallIdRef.current = null;
      acceptAbortStateRef.current = null;
      expiredIncomingIdsRef.current.clear();
      setExpiredIncomingIds([]);
      incomingFirstSeenMsRef.current.clear();
      notifiedCallIdsRef.current.clear();
      busyRejectedIdsRef.current.clear();
      cleanupMediaAndSignaling();
      return;
    }

    const unsubscribeCalls = subscribeUserCalls(
      user.uid,
      (calls) => {
        const now = Date.now();
        const activeRingingIds = new Set<string>();
        const ongoingCallIdNow = activeCallRef.current && isOngoingCallUiState(activeCallRef.current.uiState)
          ? activeCallRef.current.callId
          : acceptInFlightCallIdRef.current;

        for (const call of calls) {
          if (call.calleeId === user.uid && call.status === "ringing") {
            const createdMs = getCallCreatedMs(call);
            const expiredNow = (createdMs !== null && now - createdMs >= CALL_RING_TIMEOUT_MS)
              || expiredIncomingIdsRef.current.has(call.id);

            // Consistent busy-call policy: when already on another ongoing call, reject simultaneous
            // second incoming ringing calls with endReason="busy" without interrupting active call state.
            if (
              ongoingCallIdNow
              && call.id !== ongoingCallIdNow
              && !expiredNow
              && !busyRejectedIdsRef.current.has(call.id)
            ) {
              busyRejectedIdsRef.current.add(call.id);
              if (busyRejectedIdsRef.current.size > 50) {
                const oldest = busyRejectedIdsRef.current.values().next().value;
                if (typeof oldest === "string") busyRejectedIdsRef.current.delete(oldest);
              }
              void rejectCallRecord(call.id, "busy")
                .then(() => notifyCallStatusPush(user, call.id))
                .catch(() => undefined);
              void clearAndroidIncomingCallNotification(call.id);
              continue;
            }

            activeRingingIds.add(call.id);
            if (createdMs === null && !incomingFirstSeenMsRef.current.has(call.id)) {
              incomingFirstSeenMsRef.current.set(call.id, now);
            }
          }
          const peerId = call.callerId === user.uid ? call.calleeId : call.callerId;
          ensurePeerProfile(peerId);
          if (call.conversationId) {
            ensurePeerNickname(call.conversationId, peerId);
          }
        }
        for (const trackedId of incomingFirstSeenMsRef.current.keys()) {
          if (!activeRingingIds.has(trackedId)) {
            incomingFirstSeenMsRef.current.delete(trackedId);
          }
        }
        setCallHistory(calls);
        setCallHistoryError("");
      },
      (error) => {
        setCallHistoryError(error.message || "Call history could not be loaded.");
      },
    );
    const unsubscribeVisibility = subscribeCallHistoryVisibility(
      user.uid,
      setCallHistoryVisibility,
      (error) => {
        setCallHistoryError(error.message || "Call history visibility could not be loaded.");
      },
    );
    return () => {
      unsubscribeCalls();
      unsubscribeVisibility();
    };
  }, [user, accountStatus, ensurePeerProfile, cleanupMediaAndSignaling, setActiveCallSynced]);

  const visibleCallHistory = useMemo(() => {
    if (!callHistoryVisibility.loaded) return [];
    return callHistory.filter((call) => {
      if (callHistoryVisibility.hiddenCallIds.has(call.id)) return false;
      const createdAtMs = getCallCreatedMs(call);
      return callHistoryVisibility.clearedAtMs === null
        || createdAtMs === null
        || createdAtMs > callHistoryVisibility.clearedAtMs;
    });
  }, [callHistory, callHistoryVisibility]);
  const deleteCallHistoryEntry = useCallback(async (callId: string) => {
    if (!user) throw new Error("Sign in to manage call history.");
    await hideCallHistoryEntry(user.uid, callId);
  }, [user]);
  const clearCallHistory = useCallback(async () => {
    if (!user) throw new Error("Sign in to manage call history.");
    await clearCallHistoryForUser(user.uid);
  }, [user]);

  const expiredIncomingSet = useMemo(() => new Set(expiredIncomingIds), [expiredIncomingIds]);

  const incomingCall = useMemo(() => {
    if (!user || activeCall) return null;
    const now = Date.now();
    return callHistory.find((call) => {
      if (call.calleeId !== user.uid || call.status !== "ringing") return false;
      if (expiredIncomingSet.has(call.id)) return false;
      const createdMs = getCallCreatedMs(call);
      if (createdMs !== null && now - createdMs >= CALL_RING_TIMEOUT_MS) {
        return false;
      }
      const firstSeenMs = incomingFirstSeenMsRef.current.get(call.id);
      if (createdMs === null && firstSeenMs !== undefined && now - firstSeenMs >= CALL_RING_TIMEOUT_MS) {
        return false;
      }
      return true;
    }) ?? null;
  }, [callHistory, user, activeCall, expiredIncomingSet]);

  const incomingCaller = useMemo<CallPeerInfo | null>(() => {
    if (!incomingCall) return null;
    const profile = peerProfiles[incomingCall.callerId] ?? null;
    const nicknameKey = incomingCall.conversationId ? `${incomingCall.conversationId}:${incomingCall.callerId}` : "";
    const customNickname = nicknameKey ? (peerNicknames[nicknameKey]?.trim() || undefined) : undefined;
    return {
      uid: incomingCall.callerId,
      name: customNickname || formatPeerLabel(profile, incomingCall.callerId),
      customNickname,
      profile,
    };
  }, [incomingCall, peerProfiles, peerNicknames]);

  const latestIncomingSnapshotRef = useRef<{
    call: CallRecord | null;
    caller: CallPeerInfo | null;
  }>({ call: null, caller: null });
  latestIncomingSnapshotRef.current = { call: incomingCall, caller: incomingCaller };

  const incomingCallId = incomingCall?.id ?? "";
  const incomingCallCreatedAt = incomingCall?.createdAt;

  // Explicit ringing expiry timer and resume stale-call guard using CALL_RING_TIMEOUT_MS.
  useEffect(() => {
    if (incomingExpiryTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(incomingExpiryTimerRef.current);
      incomingExpiryTimerRef.current = null;
    }
    const snapshot = latestIncomingSnapshotRef.current.call;
    if (
      !incomingCallId
      || !snapshot
      || snapshot.id !== incomingCallId
      || snapshot.status !== "ringing"
      || activeCall?.callId === incomingCallId
    ) {
      return undefined;
    }

    const createdMs = getCallCreatedMs(snapshot);
    if (createdMs === null && !incomingFirstSeenMsRef.current.has(incomingCallId)) {
      incomingFirstSeenMsRef.current.set(incomingCallId, Date.now());
    }
    const baselineMs = createdMs ?? incomingFirstSeenMsRef.current.get(incomingCallId) ?? Date.now();
    const expiresAtMs = baselineMs + CALL_RING_TIMEOUT_MS;

    const evaluateExpiry = () => {
      if (activeCallRef.current?.callId === incomingCallId || acceptInFlightCallIdRef.current === incomingCallId) {
        return;
      }
      if (Date.now() >= expiresAtMs) {
        markIncomingCallExpired(incomingCallId);
      }
    };

    const remainingMs = Math.min(CALL_RING_TIMEOUT_MS, expiresAtMs - Date.now());
    if (remainingMs <= 0) {
      evaluateExpiry();
      return undefined;
    }

    if (typeof window !== "undefined") {
      incomingExpiryTimerRef.current = window.setTimeout(() => {
        incomingExpiryTimerRef.current = null;
        evaluateExpiry();
      }, remainingMs);
      window.addEventListener("cadux:app-resume", evaluateExpiry);
      window.addEventListener("focus", evaluateExpiry);
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", evaluateExpiry);
    }

    return () => {
      if (incomingExpiryTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(incomingExpiryTimerRef.current);
        incomingExpiryTimerRef.current = null;
      }
      if (typeof window !== "undefined") {
        window.removeEventListener("cadux:app-resume", evaluateExpiry);
        window.removeEventListener("focus", evaluateExpiry);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", evaluateExpiry);
      }
    };
  }, [incomingCallId, incomingCallCreatedAt, activeCall?.callId, markIncomingCallExpired]);

  // Incoming ring alerts keyed strictly on incoming call lifecycle identity (incomingCallId + user uid),
  // so asynchronous caller profile resolution or unrelated call metadata updates never flicker/restart ringing.
  useEffect(() => {
    const uid = user?.uid ?? "";
    const call = latestIncomingSnapshotRef.current.call;
    if (!incomingCallId || !uid || !call || call.id !== incomingCallId) {
      stopRingingTone();
      closeActiveWebNotification();
      return undefined;
    }

    const caller = latestIncomingSnapshotRef.current.caller;
    const callerName = caller?.customNickname?.trim() || caller?.profile?.displayName?.trim() || caller?.name || "Cadux member";
    const callerAvatarEmoji = caller?.profile?.profileAvatar ?? "🙂";
    const callerAvatarUrl = caller?.profile?.googlePhotoUrl ?? "";
    const createdAtMs = getCallCreatedMs(call);
    const expiresAtMs = (createdAtMs ?? incomingFirstSeenMsRef.current.get(incomingCallId) ?? Date.now()) + CALL_RING_TIMEOUT_MS;
    const callLabel = call.callType === "video" ? "Incoming video call" : "Incoming voice call";

    if (!notifiedCallIdsRef.current.has(incomingCallId)) {
      const prefs = loadNotificationPreferences(uid);
      const conversationMuted = isLocallyMuted(uid, call.conversationId);
      if (prefs.notificationsEnabled && !conversationMuted) {
        notifiedCallIdsRef.current.add(incomingCallId);
        if (notifiedCallIdsRef.current.size > 50) {
          const oldest = notifiedCallIdsRef.current.values().next().value;
          if (typeof oldest === "string") notifiedCallIdsRef.current.delete(oldest);
        }
        if (isAndroidNative()) {
          void showAndroidIncomingCallNotification({
            callId: incomingCallId,
            conversationId: call.conversationId,
            callerName,
            callerAvatarEmoji,
            callerAvatarUrl,
            callType: call.callType,
            expiresAtMs,
          });
        } else if (
          typeof document !== "undefined"
          && document.hidden
          && typeof Notification !== "undefined"
          && Notification.permission === "granted"
        ) {
          try {
            const notif = new Notification(callerName, {
              body: callLabel,
              tag: `cadux-call-${incomingCallId}`,
              requireInteraction: true,
            });
            notif.onclick = () => {
              window.focus();
              notif.close();
            };
            webNotificationRef.current = notif;
          } catch {
            // Browser notifications may fail inside restricted contexts.
          }
        }
      }
    }

    if (!isAndroidNative() && !stopToneRef.current) {
      startCallTone("incoming");
    }

    return () => {
      stopRingingTone();
      void clearAndroidIncomingCallNotification(incomingCallId);
      closeActiveWebNotification();
    };
  }, [incomingCallId, user?.uid, startCallTone, stopRingingTone, closeActiveWebNotification]);

  const finalizeCallFailure = useCallback((message: string, code: string) => {
    const current = activeCallRef.current;
    cleanupMediaAndSignaling(current?.callId);
    setActiveCallSynced((prev) => prev
      ? {
          ...prev,
          uiState: "failed",
          errorMessage: message,
          errorCode: code,
          minimized: false,
        }
      : null);
  }, [cleanupMediaAndSignaling, setActiveCallSynced]);

  const startDurationClock = useCallback(() => {
    if (durationTimerRef.current !== null) return;
    connectedAtMsRef.current = Date.now();
    durationTimerRef.current = window.setInterval(() => {
      if (!connectedAtMsRef.current) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - connectedAtMsRef.current) / 1000));
      setActiveCallSynced((prev) => prev ? { ...prev, durationSec: elapsed } : prev);
    }, 1000);
  }, [setActiveCallSynced]);

  const attachCallStateAndMediaMonitors = useCallback((
    callId: string,
    role: "caller" | "callee",
    session: WebRtcCallSession,
    turnConfigured: boolean,
  ) => {
    const remoteSide = role === "caller" ? "calleeCandidates" : "callerCandidates";
    candidatesUnsubRef.current = subscribeRemoteIceCandidates(
      callId,
      remoteSide,
      (candidates) => {
        for (const item of candidates) {
          void session.addRemoteIceCandidate({
            candidate: item.candidate,
            sdpMid: item.sdpMid ?? null,
            sdpMLineIndex: item.sdpMLineIndex ?? null,
          });
        }
      },
      (error) => {
        recordConnectionDiagnostic({
          stage: "webrtc-call",
          status: "error",
          attempt: 1,
          durationMs: 0,
          code: "ice-listener",
          message: error.message,
        });
      },
    );

    callDocUnsubRef.current = subscribeCallRecord(
      callId,
      async (record) => {
        if (!record) return;
        if (isCallTerminal(record.status)) {
          const rejectedMessage = record.endReason === "busy"
            ? "User is busy on another call."
            : "Call was declined.";
          const reasonMap: Record<string, string> = {
            rejected: rejectedMessage,
            cancelled: "Caller cancelled the call.",
            missed: "No answer.",
            ended: "Call ended.",
            failed: record.endReason || "Call could not connect.",
          };
          const wasError = record.status === "failed";
          const current = activeCallRef.current;
          cleanupMediaAndSignaling(callId);
          setActiveCallSynced(current
            ? {
                ...current,
                uiState: wasError ? "failed" : "ended",
                durationSec: record.durationSec || current.durationSec,
                errorMessage: reasonMap[record.status] ?? "Call ended.",
                errorCode: record.status,
              }
            : null);
          return;
        }

        if (record.status === "accepted") {
          stopRingingTone();
          if (ringTimeoutRef.current !== null) {
            window.clearTimeout(ringTimeoutRef.current);
            ringTimeoutRef.current = null;
          }
          if (role === "caller" && record.answer?.sdp && record.answer.sdp !== lastAppliedAnswerSdpRef.current) {
            lastAppliedAnswerSdpRef.current = record.answer.sdp;
            setActiveCallSynced((prev) => prev && prev.uiState !== "connected" ? { ...prev, uiState: "connecting" } : prev);
            if (connectTimeoutRef.current === null) {
              connectTimeoutRef.current = window.setTimeout(() => {
                const state = activeCallRef.current;
                if (state && (state.uiState === "connecting" || state.uiState === "reconnecting")) {
                  const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
                  void endCallRecord(callId, "failed", elapsed, "connection_timeout")
                    .then(() => notifyCallStatusPush(user, callId))
                    .catch(() => undefined);
                  finalizeCallFailure(
                    turnConfigured
                      ? "The media connection timed out. Check your network and try again."
                      : "Could not establish a peer-to-peer connection on this network. A TURN relay server may be required across different networks.",
                    "connection-timeout",
                  );
                }
              }, CALL_CONNECT_TIMEOUT_MS);
            }
            try {
              await session.applyRemoteAnswer(record.answer);
            } catch (error) {
              finalizeCallFailure(error instanceof Error ? error.message : "Failed to apply call answer.", "sdp-error");
            }
          } else if (role === "callee" && record.offer?.sdp && record.offer.sdp !== lastAppliedOfferSdpRef.current) {
            lastAppliedOfferSdpRef.current = record.offer.sdp;
            try {
              const restartAnswer = await session.applyRestartOfferAndCreateAnswer(record.offer);
              await updateCallRestartAnswer(callId, restartAnswer);
              session.syncLocalState?.();
            } catch {
              // Ignore failed restart renegotiation; connection monitor handles fallback.
            }
          }
        }
      },
      (error) => {
        if (activeCallRef.current?.callId !== callId) return;
        finalizeCallFailure(error.message || "Call signalling connection lost.", "signalling-error");
      },
    );
  }, [cleanupMediaAndSignaling, finalizeCallFailure, stopRingingTone]);

  const handleWebRtcPhase = useCallback((
    callId: string,
    role: "caller" | "callee",
    phase: WebRtcConnectionPhase,
    turnConfigured: boolean,
  ) => {
    const current = activeCallRef.current;
    if (!current || current.callId !== callId) return;

    if (phase === "connected") {
      iceRestartInFlightRef.current = false;
      if (connectTimeoutRef.current !== null) {
        window.clearTimeout(connectTimeoutRef.current);
        connectTimeoutRef.current = null;
      }
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      startDurationClock();
      sessionRef.current?.syncLocalState?.();
      setActiveCallSynced((prev) => prev
        ? {
            ...prev,
            uiState: "connected",
            errorMessage: prev.errorCode.startsWith("audio-route") || prev.errorCode === "bluetooth-permission" ? prev.errorMessage : "",
            errorCode: prev.errorCode.startsWith("audio-route") || prev.errorCode === "bluetooth-permission" ? prev.errorCode : "",
          }
        : prev);
      return;
    }

    if (phase === "connecting") {
      setActiveCallSynced((prev) => prev && prev.uiState !== "connected" ? { ...prev, uiState: "connecting" } : prev);
      return;
    }

    const triggerDebouncedRestart = () => {
      if (role !== "caller" || !sessionRef.current || iceRestartInFlightRef.current) return;
      const now = Date.now();
      if (now - lastIceRestartAtRef.current < 2500) return;
      iceRestartInFlightRef.current = true;
      lastIceRestartAtRef.current = now;
      void sessionRef.current.triggerIceRestart()
        .then((offer) => {
          if (offer) {
            lastAppliedOfferSdpRef.current = offer.sdp;
            return updateCallRestartOffer(callId, offer);
          }
          return undefined;
        })
        .catch(() => undefined)
        .finally(() => {
          iceRestartInFlightRef.current = false;
        });
    };

    const scheduleReconnectDeadline = () => {
      if (reconnectTimerRef.current !== null) return;
      reconnectTimerRef.current = window.setTimeout(() => {
        reconnectTimerRef.current = null;
        const latest = activeCallRef.current;
        if (latest && latest.callId === callId && latest.uiState === "reconnecting") {
          const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
          void endCallRecord(callId, "failed", elapsed, "network_interrupted")
            .then(() => notifyCallStatusPush(user, callId))
            .catch(() => undefined);
          finalizeCallFailure("Call dropped because the network connection could not recover.", "network-interrupted");
        }
      }, CALL_RECONNECT_GRACE_MS);
    };

    if (phase === "reconnecting") {
      setActiveCallSynced((prev) => prev ? { ...prev, uiState: "reconnecting", errorMessage: "Network interrupted — reconnecting…", errorCode: "reconnecting" } : prev);
      triggerDebouncedRestart();
      scheduleReconnectDeadline();
      return;
    }

    if (phase === "failed") {
      // If a connected call hits ICE failure mid-call, attempt one ICE restart grace window before terminating.
      if (
        connectedAtMsRef.current !== null
        && Date.now() - lastIceRestartAtRef.current > 3500
        && reconnectTimerRef.current === null
      ) {
        setActiveCallSynced((prev) => prev ? { ...prev, uiState: "reconnecting", errorMessage: "Connection interrupted — attempting recovery…", errorCode: "reconnecting" } : prev);
        triggerDebouncedRestart();
        scheduleReconnectDeadline();
        return;
      }
      const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
      void endCallRecord(callId, "failed", elapsed, "ice_failed")
        .then(() => notifyCallStatusPush(user, callId))
        .catch(() => undefined);
      finalizeCallFailure(
        turnConfigured
          ? "Call connection failed. Check your internet connection and try again."
          : "Media connection failed between networks. Configure a TURN relay server for strict NAT/cellular networks.",
        "ice-failed",
      );
    }
  }, [finalizeCallFailure, setActiveCallSynced, startDurationClock]);

  const startCall = useCallback(async (input: StartOneToOneCallInput) => {
    if (!user || accountStatus !== "active") return;
    if (acceptInFlightCallIdRef.current !== null) return;
    const existingActive = activeCallRef.current;
    if (existingActive && isOngoingCallUiState(existingActive.uiState)) {
      return;
    }
    if (existingActive) {
      cleanupMediaAndSignaling(existingActive.callId);
    }
    setIncomingError("");
    pendingRetryInputRef.current = { mode: "start", input };

    if (input.peerProfile) {
      setPeerProfiles((current) => ({ ...current, [input.peerId]: input.peerProfile as UserProfile }));
    } else {
      ensurePeerProfile(input.peerId);
    }
    ensurePeerNickname(input.conversationId, input.peerId);
    const cachedNickname = peerNicknames[`${input.conversationId}:${input.peerId}`]?.trim() || "";
    const profileDisplayName = input.peerProfile?.displayName?.trim() || "";
    const profileHandle = input.peerProfile?.username ? `@${input.peerProfile.username}` : "";
    const passedTrimmed = input.peerName.trim();
    const inferredCustomNickname = cachedNickname
      || (passedTrimmed && passedTrimmed !== profileDisplayName && passedTrimmed !== profileHandle && passedTrimmed !== "Cadux member" && input.peerProfile
        ? passedTrimmed
        : "");

    const callId = allocateCallId();
    const callPressedWallMs = Date.now();
    console.info(JSON.stringify({ event: "call_delivery_stage", stage: "call_button_pressed", callId, wallMs: callPressedWallMs }));
    const defaultSpeaker = !isAndroidNative() || input.callType === "video";
    setActiveCallSynced({
      callId,
      conversationId: input.conversationId,
      callType: input.callType,
      role: "caller",
      peer: {
        uid: input.peerId,
        name: inferredCustomNickname || input.peerName,
        ...(inferredCustomNickname ? { customNickname: inferredCustomNickname } : {}),
        profile: input.peerProfile,
      },
      uiState: "calling",
      durationSec: 0,
      micMuted: false,
      cameraEnabled: input.callType === "video",
      remoteMicMuted: false,
      remoteCameraEnabled: input.callType === "video",
      remoteStateSynced: false,
      videoPausedForBackground: false,
      speakerEnabled: defaultSpeaker,
      audioRoute: isAndroidNative() ? (defaultSpeaker ? "speaker" : "earpiece") : "system",
      audioOutputs: [],
      selectedAudioSinkId: "default",
      audioOutputSupported: isAndroidNative(),
      bluetoothPermissionNeeded: false,
      facingMode: "user",
      canFlipCamera: false,
      turnConfigured: false,
      errorMessage: "",
      errorCode: "",
      minimized: false,
    });

    let acquiredStream: MediaStream | null = null;
    let createdSession: WebRtcCallSession | null = null;
    let icePublisher: ReturnType<typeof createBufferedIcePublisher> | null = null;
    const startAttempt = {
      callId,
      aborted: false,
      recordCommitted: false,
    };
    startInFlightAbortRef.current = startAttempt;
    const isStartCancelled = () => {
      const current = activeCallRef.current;
      return startAttempt.aborted
        || !current
        || current.callId !== callId
        || !isOngoingCallUiState(current.uiState);
    };

    const cleanupUncommittedStart = () => {
      icePublisher?.dispose();
      icePublisher = null;
      if (createdSession) {
        if (sessionRef.current === createdSession) {
          cleanupMediaAndSignaling(callId);
        } else {
          createdSession.close();
        }
        createdSession = null;
      }
      stopMediaStreamTracks(acquiredStream);
      acquiredStream = null;
    };

    try {
      const { iceServers, turnConfigured } = await measureCallStartupStage(
        callId,
        "ice_config",
        resolveIceServers(user),
      );
      if (isStartCancelled()) {
        cleanupUncommittedStart();
        return;
      }
      const localSide = "callerCandidates";
      icePublisher = createBufferedIcePublisher(
        callId,
        localSide,
        user.uid,
        () => !startAttempt.aborted
          && activeCallRef.current?.callId === callId
          && isOngoingCallUiState(activeCallRef.current.uiState),
      );
      const priorIceSettled = lastIceSettledRef.current;
      activeIcePublisherRef.current = icePublisher;
      lastIceSettledRef.current = icePublisher.whenSettled();
      createdSession = createWebRtcCallSession(input.callType, iceServers, new MediaStream(), {
        onLocalStream: (next) => setLocalStream(new MediaStream(next.getTracks())),
        onRemoteStream: (next) => setRemoteStream(new MediaStream(next.getTracks())),
        onIceCandidate: (candidate) => icePublisher?.onIceCandidate(candidate),
        onConnectionPhase: (phase) => handleWebRtcPhase(callId, "caller", phase, turnConfigured),
        onRemoteParticipantState: (peerState) => {
          setActiveCallSynced((prev) => {
            if (!prev || prev.callId !== callId) return prev;
            return {
              ...prev,
              remoteMicMuted: peerState.micMuted !== null ? peerState.micMuted : prev.remoteMicMuted,
              remoteCameraEnabled: peerState.cameraEnabled !== null ? peerState.cameraEnabled : prev.remoteCameraEnabled,
              remoteStateSynced: peerState.stateSynced || prev.remoteStateSynced,
            };
          });
        },
      });

      const offer = await measureCallStartupStage(
        callId,
        "create_offer",
        createdSession.createInitialOffer(),
      );
      if (isStartCancelled()) {
        cleanupUncommittedStart();
        return;
      }
      lastAppliedOfferSdpRef.current = offer.sdp;
      await measureCallStartupStage(
        callId,
        "publish_call_invite",
        createCallRecord(callId, {
          conversationId: input.conversationId,
          callerId: user.uid,
          calleeId: input.peerId,
          callType: input.callType,
          offer,
        }),
      );
      console.info(JSON.stringify({ event: "call_delivery_stage", stage: "firestore_record_created", callId, wallMs: Date.now(), sinceButtonMs: Date.now() - callPressedWallMs }));
      startAttempt.recordCommitted = true;

      if (isStartCancelled()) {
        cleanupUncommittedStart();
        void cancelCallRecord(callId, "cancelled", "cancelled")
          .then(() => notifyCallStatusPush(user, callId))
          .catch(() => undefined);
        return;
      }

      void notifyIncomingCallPush(user, callId).then((ok) => {
        console.info(JSON.stringify({ event: "call_delivery_stage", stage: "worker_request_completed", callId, wallMs: Date.now(), sinceButtonMs: Date.now() - callPressedWallMs, ok }));
      });

      sessionRef.current = createdSession;
      icePublisher.markReadyAndFlush();

      setActiveCallSynced((prev) => prev && prev.callId === callId
        ? { ...prev, uiState: "ringing", turnConfigured }
        : prev);
      startCallTone("ringback");
      attachCallStateAndMediaMonitors(callId, "caller", createdSession, turnConfigured);

      const routeStartedAt = Date.now();
      void setAndroidCallAudioRoute({ route: "auto", callType: input.callType, active: true }).then((routeState) => {
        if (activeCallRef.current?.callId !== callId) return;
        applyAndroidRouteState(routeState);
        console.info(JSON.stringify({
          event: "call_delivery_stage",
          stage: "audio_route_ready",
          callId,
          wallMs: Date.now(),
          durationMs: Date.now() - routeStartedAt,
        }));
      }).catch((error) => {
        recordConnectionDiagnostic({
          stage: "webrtc-call",
          status: "error",
          attempt: 1,
          durationMs: Date.now() - routeStartedAt,
          code: "audio-route",
          message: error instanceof Error ? error.message : "Could not configure the call audio route.",
        });
      });
      void awaitWithTimeout(priorIceSettled, 2000).catch((error) => {
        recordConnectionDiagnostic({
          stage: "webrtc-call",
          status: "error",
          attempt: 1,
          durationMs: 2000,
          code: "previous-call-ice-cleanup",
          message: error instanceof Error ? error.message : "Previous call ICE cleanup timed out.",
        });
      });
      if (!isAndroidNative()) {
        void refreshWebAudioOutputs();
      }

      ringTimeoutRef.current = window.setTimeout(() => {
        const current = activeCallRef.current;
        if (current && current.callId === callId && (current.uiState === "ringing" || current.uiState === "calling")) {
          cleanupMediaAndSignaling(callId);
          void cancelCallRecord(callId, "missed", "no_answer")
            .then(() => notifyCallStatusPush(user, callId))
            .catch(() => undefined);
          setActiveCallSynced({
            ...current,
            uiState: "ended",
            errorMessage: "No answer.",
            errorCode: "missed",
          });
        }
      }, CALL_RING_TIMEOUT_MS);

      const nativePerms = await measureCallStartupStage(
        callId,
        "media_permissions",
        ensureAndroidCallMediaPermissions(input.callType === "video"),
      );
      if (isStartCancelled()) {
        cleanupUncommittedStart();
        return;
      }
      if (!nativePerms.audioGranted || (input.callType === "video" && !nativePerms.videoGranted)) {
        const mapped = mapMediaPermissionError(new DOMException("Permission denied", "NotAllowedError"), input.callType);
        void endCallRecord(callId, "failed", 0, mapped.code)
          .then(() => notifyCallStatusPush(user, callId))
          .catch(() => undefined);
        cleanupUncommittedStart();
        finalizeCallFailure(mapped.message, mapped.code);
        return;
      }

      acquiredStream = await measureCallStartupStage(
        callId,
        "local_media",
        requestCallMedia(input.callType, "user"),
      );
      if (isStartCancelled()) {
        cleanupUncommittedStart();
        return;
      }
      await createdSession.attachLocalStream(acquiredStream);
      if (isStartCancelled()) {
        cleanupUncommittedStart();
        return;
      }
      setLocalStream(acquiredStream);
      const cameraEnabled = input.callType === "video"
        && createdSession.getLocalStream().getVideoTracks().some((track) => track.enabled);
      setActiveCallSynced((prev) => prev?.callId === callId
        ? { ...prev, cameraEnabled }
        : prev);

      const cameraDiscoveryStartedAt = Date.now();
      void createdSession.canSwitchCamera().then((canFlip) => {
        if (activeCallRef.current?.callId !== callId) return;
        setActiveCallSynced((prev) => prev?.callId === callId ? { ...prev, canFlipCamera: canFlip } : prev);
        console.info(JSON.stringify({
          event: "call_delivery_stage",
          stage: "camera_switch_ready",
          callId,
          wallMs: Date.now(),
          durationMs: Date.now() - cameraDiscoveryStartedAt,
        }));
      }).catch((error) => {
        recordConnectionDiagnostic({
          stage: "webrtc-call",
          status: "error",
          attempt: 1,
          durationMs: Date.now() - cameraDiscoveryStartedAt,
          code: "camera-enumeration",
          message: error instanceof Error ? error.message : "Could not enumerate cameras.",
        });
      });
    } catch (error) {
      cleanupUncommittedStart();
      if (isStartCancelled()) {
        return;
      }
      const mapped = mapMediaPermissionError(error, input.callType);
      if (startAttempt.recordCommitted) {
        void endCallRecord(callId, "failed", 0, mapped.code)
          .then(() => notifyCallStatusPush(user, callId))
          .catch(() => undefined);
      }
      finalizeCallFailure(mapped.message, mapped.code);
    } finally {
      if (startInFlightAbortRef.current === startAttempt) {
        startInFlightAbortRef.current = null;
      }
    }
  }, [accountStatus, applyAndroidRouteState, attachCallStateAndMediaMonitors, cleanupMediaAndSignaling, ensurePeerProfile, finalizeCallFailure, handleWebRtcPhase, refreshWebAudioOutputs, setActiveCallSynced, startCallTone, user]);

  const acceptIncomingCall = useCallback(async (explicitCall?: CallRecord, callerHint?: CallPeerIdentityHint) => {
    const target = explicitCall ?? incomingCall;
    if (!user || !target || !isCallActive(target.status)) return;

    // Synchronous re-entrancy & active-call guards:
    // 1. Multiple rapid taps / concurrent intents produce a single acceptance attempt.
    // 2. A second incoming call never overwrites an existing active call.
    if (acceptInFlightCallIdRef.current !== null) return;
    const existingActive = activeCallRef.current;
    if (existingActive && isOngoingCallUiState(existingActive.uiState)) {
      return;
    }

    const createdMs = getCallCreatedMs(target);
    const baselineMs = createdMs ?? incomingFirstSeenMsRef.current.get(target.id) ?? Date.now();
    const expiresAtMs = baselineMs + CALL_RING_TIMEOUT_MS;
    if (Date.now() >= expiresAtMs || expiredIncomingIdsRef.current.has(target.id)) {
      stopRingingTone();
      closeActiveWebNotification();
      void clearAndroidIncomingCallNotification(target.id);
      markIncomingCallExpired(target.id);
      setIncomingError("This call has expired.");
      return;
    }

    if (existingActive) {
      cleanupMediaAndSignaling(existingActive.callId);
    }

    acceptInFlightCallIdRef.current = target.id;
    setAcceptingCallId(target.id);
    setIncomingError("");
    stopRingingTone();
    closeActiveWebNotification();
    void clearAndroidIncomingCallNotification(target.id);
    pendingRetryInputRef.current = { mode: "accept", call: target, callerHint };

    const peer = resolveCallPeerSnapshot(
      target.callerId,
      target.conversationId,
      peerProfilesRef.current,
      peerNicknamesRef.current,
      callerHint,
    );
    ensurePeerProfile(target.callerId);
    if (target.conversationId) {
      ensurePeerNickname(target.conversationId, target.callerId);
    }
    const defaultSpeaker = !isAndroidNative() || target.callType === "video";

    setActiveCallSynced({
      callId: target.id,
      conversationId: target.conversationId,
      callType: target.callType,
      role: "callee",
      peer,
      uiState: "connecting",
      durationSec: 0,
      micMuted: false,
      cameraEnabled: target.callType === "video",
      remoteMicMuted: false,
      remoteCameraEnabled: target.callType === "video",
      remoteStateSynced: false,
      videoPausedForBackground: false,
      speakerEnabled: defaultSpeaker,
      audioRoute: isAndroidNative() ? (defaultSpeaker ? "speaker" : "earpiece") : "system",
      audioOutputs: [],
      selectedAudioSinkId: "default",
      audioOutputSupported: isAndroidNative(),
      bluetoothPermissionNeeded: false,
      facingMode: "user",
      canFlipCamera: false,
      turnConfigured: false,
      errorMessage: "",
      errorCode: "",
      minimized: false,
    });

    let acquiredStream: MediaStream | null = null;
    let createdSession: WebRtcCallSession | null = null;
    let icePublisher: ReturnType<typeof createBufferedIcePublisher> | null = null;
    let ownAnswerCommitted = false;
    const attemptAbort = {
      callId: target.id,
      aborted: false,
      code: "",
      message: "",
      uiState: "ended" as "ended" | "failed",
    };
    acceptAbortStateRef.current = attemptAbort;

    const abortFromRecord = (record: CallRecord) => {
      if (ownAnswerCommitted || attemptAbort.aborted) return;
      if (record.status !== "ringing") {
        const mapped = mapPreAcceptCallStatus(record.status);
        attemptAbort.aborted = true;
        attemptAbort.code = mapped.code;
        attemptAbort.message = mapped.message;
        attemptAbort.uiState = mapped.uiState;
      }
    };

    preAcceptUnsubRef.current?.();
    preAcceptUnsubRef.current = subscribeCallRecord(
      target.id,
      (liveRecord) => {
        if (liveRecord) abortFromRecord(liveRecord);
      },
      () => undefined,
    );

    const ensureStillAccepting = () => {
      if (attemptAbort.aborted) {
        throw new PreAcceptTerminationError(
          attemptAbort.code || "cancelled",
          attemptAbort.message || "Call ended before it could connect.",
          attemptAbort.uiState,
        );
      }
      if (activeCallRef.current?.callId !== target.id) {
        throw new PreAcceptTerminationError("local-hangup", "Call ended.", "ended");
      }
      if (Date.now() >= expiresAtMs) {
        markIncomingCallExpired(target.id, true);
        throw new PreAcceptTerminationError("missed", "This call has expired.", "ended");
      }
    };

    try {
      const initialLatest = await getCallRecord(target.id).catch(() => null);
      if (initialLatest) abortFromRecord(initialLatest);
      ensureStillAccepting();

      const nativePerms = await ensureAndroidCallMediaPermissions(target.callType === "video");
      ensureStillAccepting();
      if (!nativePerms.audioGranted || (target.callType === "video" && !nativePerms.videoGranted)) {
        const mapped = mapMediaPermissionError(new DOMException("Permission denied", "NotAllowedError"), target.callType);
        throw new PreAcceptTerminationError(mapped.code, mapped.message, "failed");
      }

      acquiredStream = await requestCallMedia(target.callType, "user");
      ensureStillAccepting();

      const { iceServers, turnConfigured } = await resolveIceServers(user);
      ensureStillAccepting();

      icePublisher = createBufferedIcePublisher(
        target.id,
        "calleeCandidates",
        user.uid,
        () => !attemptAbort.aborted
          && activeCallRef.current?.callId === target.id
          && isOngoingCallUiState(activeCallRef.current.uiState),
      );
      activeIcePublisherRef.current = icePublisher;
      lastIceSettledRef.current = icePublisher.whenSettled();
      createdSession = createWebRtcCallSession(target.callType, iceServers, acquiredStream, {
        onLocalStream: (next) => setLocalStream(new MediaStream(next.getTracks())),
        onRemoteStream: (next) => setRemoteStream(new MediaStream(next.getTracks())),
        onIceCandidate: (candidate) => icePublisher?.onIceCandidate(candidate),
        onConnectionPhase: (phase) => handleWebRtcPhase(target.id, "callee", phase, turnConfigured),
        onRemoteParticipantState: (peerState) => {
          setActiveCallSynced((prev) => {
            if (!prev || prev.callId !== target.id) return prev;
            return {
              ...prev,
              remoteMicMuted: peerState.micMuted !== null ? peerState.micMuted : prev.remoteMicMuted,
              remoteCameraEnabled: peerState.cameraEnabled !== null ? peerState.cameraEnabled : prev.remoteCameraEnabled,
              remoteStateSynced: peerState.stateSynced || prev.remoteStateSynced,
            };
          });
        },
      });

      lastAppliedOfferSdpRef.current = target.offer.sdp;
      const answer = await createdSession.acceptOfferAndCreateAnswer(target.offer);
      ensureStillAccepting();

      const preWriteLatest = await getCallRecord(target.id).catch(() => null);
      if (preWriteLatest) abortFromRecord(preWriteLatest);
      ensureStillAccepting();

      lastAppliedAnswerSdpRef.current = answer.sdp;
      ownAnswerCommitted = true;
      try {
        await acceptCallRecord(target.id, answer);
        void notifyCallStatusPush(user, target.id);
      } catch (writeError) {
        ownAnswerCommitted = false;
        const postFailRecord = await getCallRecord(target.id).catch(() => null);
        if (postFailRecord && postFailRecord.status !== "ringing") {
          const mapped = mapPreAcceptCallStatus(postFailRecord.status);
          throw new PreAcceptTerminationError(mapped.code, mapped.message, mapped.uiState);
        }
        throw writeError;
      }

      // Unsubscribe pre-accept watcher BEFORE attaching post-accept call monitor.
      preAcceptUnsubRef.current?.();
      preAcceptUnsubRef.current = null;
      ensureStillAccepting();

      sessionRef.current = createdSession;
      setLocalStream(acquiredStream);
      icePublisher.markReadyAndFlush();
      const canFlip = await createdSession.canSwitchCamera();
      const routeState = await setAndroidCallAudioRoute({ route: "auto", callType: target.callType, active: true });
      applyAndroidRouteState(routeState);
      if (!isAndroidNative()) {
        void refreshWebAudioOutputs();
      }
      if (activeCallRef.current?.callId !== target.id) {
        throw new PreAcceptTerminationError("local-hangup", "Call ended.", "ended");
      }

      setActiveCallSynced((prev) => prev && prev.callId === target.id
        ? { ...prev, uiState: "connecting", canFlipCamera: canFlip, turnConfigured }
        : prev);
      attachCallStateAndMediaMonitors(target.id, "callee", createdSession, turnConfigured);

      connectTimeoutRef.current = window.setTimeout(() => {
        const current = activeCallRef.current;
        if (current && current.callId === target.id && (current.uiState === "connecting" || current.uiState === "reconnecting")) {
          const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
          void endCallRecord(target.id, "failed", elapsed, "connection_timeout")
            .then(() => notifyCallStatusPush(user, target.id))
            .catch(() => undefined);
          finalizeCallFailure(
            turnConfigured
              ? "Call connection timed out. Check your internet connection and try again."
              : "Could not establish media connection across networks without a TURN relay server.",
            "connection-timeout",
          );
        }
      }, CALL_CONNECT_TIMEOUT_MS);
    } catch (error) {
      icePublisher?.dispose();
      icePublisher = null;
      preAcceptUnsubRef.current?.();
      preAcceptUnsubRef.current = null;
      if (createdSession) {
        createdSession.close();
        createdSession = null;
      }
      stopMediaStreamTracks(acquiredStream);
      acquiredStream = null;
      cleanupMediaAndSignaling(target.id);

      // If caller cancelled / another device answered / call expired while permissions or media
      // prompt was throwing or completing, surface the accurate call status rather than a false permission error.
      if (attemptAbort.aborted && !(error instanceof PreAcceptTerminationError)) {
        if (attemptAbort.code === "local-hangup" || activeCallRef.current?.callId !== target.id) {
          return;
        }
        pendingRetryInputRef.current = null;
        if (attemptAbort.uiState === "ended") {
          markIncomingCallExpired(target.id, true);
        }
        setActiveCallSynced((prev) => prev && prev.callId === target.id
          ? {
              ...prev,
              uiState: attemptAbort.uiState,
              errorMessage: attemptAbort.message,
              errorCode: attemptAbort.code,
              minimized: false,
            }
          : prev);
        return;
      }

      if (error instanceof PreAcceptTerminationError) {
        if (error.code === "local-hangup" || activeCallRef.current?.callId !== target.id) {
          return;
        }
        if (error.uiState === "failed") {
          finalizeCallFailure(error.message, error.code);
        } else {
          pendingRetryInputRef.current = null;
          markIncomingCallExpired(target.id, true);
          setActiveCallSynced((prev) => prev && prev.callId === target.id
            ? { ...prev, uiState: "ended", errorMessage: error.message, errorCode: error.code, minimized: false }
            : prev);
        }
        return;
      }

      const mapped = mapMediaPermissionError(error, target.callType);
      finalizeCallFailure(mapped.message, mapped.code);
    } finally {
      preAcceptUnsubRef.current?.();
      preAcceptUnsubRef.current = null;
      if (acceptAbortStateRef.current === attemptAbort) {
        acceptAbortStateRef.current = null;
      }
      if (acceptInFlightCallIdRef.current === target.id) {
        acceptInFlightCallIdRef.current = null;
      }
      setAcceptingCallId((current) => (current === target.id ? null : current));
    }
  }, [
    applyAndroidRouteState,
    attachCallStateAndMediaMonitors,
    cleanupMediaAndSignaling,
    closeActiveWebNotification,
    finalizeCallFailure,
    handleWebRtcPhase,
    incomingCall,
    markIncomingCallExpired,
    peerProfiles,
    refreshWebAudioOutputs,
    setActiveCallSynced,
    stopRingingTone,
    user,
  ]);

  const rejectIncomingCall = useCallback(async (explicitId?: string) => {
    const callId = explicitId ?? incomingCall?.id;
    if (!callId) return;
    stopRingingTone();
    closeActiveWebNotification();
    void clearAndroidIncomingCallNotification(callId);
    try {
      await rejectCallRecord(callId, "rejected");
      void notifyCallStatusPush(user, callId);
    } catch (error) {
      setIncomingError(error instanceof Error ? error.message : "Could not reject call.");
    }
  }, [closeActiveWebNotification, incomingCall?.id, stopRingingTone, user]);

  const messageIncomingCall = useCallback(async (explicitCallId?: string, explicitConversationId?: string) => {
    const targetCall = (explicitCallId ? callHistoryRef.current.find((item) => item.id === explicitCallId) : null) ?? incomingCall;
    const callId = explicitCallId ?? targetCall?.id ?? "";
    const conversationId = explicitConversationId ?? targetCall?.conversationId ?? "";
    if (callId) {
      stopRingingTone();
      closeActiveWebNotification();
      void clearAndroidIncomingCallNotification(callId);
      if (!targetCall || targetCall.status === "ringing") {
        await rejectCallRecord(callId, "rejected")
          .then(() => {
            void notifyCallStatusPush(user, callId);
          })
          .catch(() => undefined);
      }
    }
    if (conversationId && typeof window !== "undefined") {
      window.__caduxPendingChatId = conversationId;
      window.__caduxFocusComposerChatId = conversationId;
      window.dispatchEvent(new CustomEvent("cadux:open-chat", {
        detail: { conversationId, focusComposer: true },
      }));
    }
  }, [closeActiveWebNotification, incomingCall, stopRingingTone]);

  const endActiveCall = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current) return;
    const activeStart = startInFlightAbortRef.current;
    if (activeStart && activeStart.callId === current.callId) {
      activeStart.aborted = true;
    }
    if (acceptAbortStateRef.current && acceptAbortStateRef.current.callId === current.callId) {
      acceptAbortStateRef.current.aborted = true;
      acceptAbortStateRef.current.code = "local-hangup";
    }
    const elapsed = connectedAtMsRef.current
      ? Math.max(0, Math.floor((Date.now() - connectedAtMsRef.current) / 1000))
      : current.durationSec;
    cleanupMediaAndSignaling(current.callId);
    setActiveCallSynced(null);

    const finishCallOnlyScreen = () => {
      if (typeof window !== "undefined" && window.__caduxCallLockScreenOnly) {
        void finishAndroidCallOnlyScreen();
      }
    };
    if (!current.callId) {
      finishCallOnlyScreen();
      return;
    }
    if (current.role === "caller" && (current.uiState === "calling" || current.uiState === "ringing")) {
      if (activeStart && activeStart.callId === current.callId && !activeStart.recordCommitted) {
        finishCallOnlyScreen();
        return;
      }
      await cancelCallRecord(current.callId, "cancelled", "cancelled")
        .then(() => {
          void notifyCallStatusPush(user, current.callId);
        })
        .catch(() => undefined);
      finishCallOnlyScreen();
      return;
    }
    if (current.role === "callee" && acceptInFlightCallIdRef.current === current.callId) {
      finishCallOnlyScreen();
      return;
    }
    if (current.uiState === "connecting" || current.uiState === "connected" || current.uiState === "reconnecting") {
      await endCallRecord(current.callId, "ended", elapsed, "hangup")
        .then(() => {
          void notifyCallStatusPush(user, current.callId);
        })
        .catch(() => undefined);
    }
    finishCallOnlyScreen();
  }, [cleanupMediaAndSignaling, setActiveCallSynced, user]);

  const dismissEndedCall = useCallback(() => {
    cleanupMediaAndSignaling(activeCallRef.current?.callId);
    setActiveCallSynced(null);
    if (typeof window !== "undefined" && window.__caduxCallLockScreenOnly) {
      void finishAndroidCallOnlyScreen();
    }
  }, [cleanupMediaAndSignaling, setActiveCallSynced]);

  const toggleMic = useCallback(() => {
    setActiveCallSynced((prev) => {
      if (!prev) return prev;
      const nextMuted = !prev.micMuted;
      sessionRef.current?.setMicMuted(nextMuted);
      return { ...prev, micMuted: nextMuted };
    });
  }, [setActiveCallSynced]);

  const toggleCamera = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current || current.callType !== "video" || !sessionRef.current) return;
    pausedVideoForBackgroundRef.current = false;
    const targetEnabled = !current.cameraEnabled;
    try {
      const nextEnabled = await sessionRef.current.setCameraEnabled(targetEnabled, current.facingMode);
      setActiveCallSynced((prev) => prev
        ? {
            ...prev,
            cameraEnabled: nextEnabled,
            videoPausedForBackground: false,
            errorMessage: prev.errorCode === "camera-switch-failed" || prev.errorCode === "background-camera-paused" ? "" : prev.errorMessage,
            errorCode: prev.errorCode === "camera-switch-failed" || prev.errorCode === "background-camera-paused" ? "" : prev.errorCode,
          }
        : prev);
    } catch (error) {
      const mapped = mapMediaPermissionError(error, "video");
      setActiveCallSynced((prev) => prev ? { ...prev, errorMessage: mapped.message, errorCode: mapped.code } : prev);
    }
  }, [setActiveCallSynced]);

  const switchCamera = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current || current.callType !== "video" || !sessionRef.current) return;
    const nextFacing: CameraFacingMode = current.facingMode === "user" ? "environment" : "user";
    try {
      const applied = await sessionRef.current.switchCamera(nextFacing);
      const hasLiveVideo = sessionRef.current.getLocalStream().getVideoTracks().some(
        (track) => track.enabled && track.readyState === "live",
      );
      setActiveCallSynced((prev) => prev
        ? {
            ...prev,
            facingMode: applied,
            cameraEnabled: hasLiveVideo,
            errorMessage: prev.errorCode === "camera-switch-failed" ? "" : prev.errorMessage,
            errorCode: prev.errorCode === "camera-switch-failed" ? "" : prev.errorCode,
          }
        : prev);
    } catch (error) {
      const stillHasCamera = sessionRef.current?.getLocalStream().getVideoTracks().some(
        (track) => track.enabled && track.readyState === "live",
      ) ?? false;
      setActiveCallSynced((prev) => prev ? {
        ...prev,
        cameraEnabled: stillHasCamera,
        errorMessage: error instanceof Error ? error.message : "Could not switch cameras on this device.",
        errorCode: "camera-switch-failed",
      } : prev);
    }
  }, [setActiveCallSynced]);

  const selectAudioOutput = useCallback(async (routeOrSinkId: string) => {
    const current = activeCallRef.current;
    if (!current || !isOngoingCallUiState(current.uiState)) return;

    if (isAndroidNative()) {
      const requestedRoute: AndroidAudioRouteKind | "auto" = (
        routeOrSinkId === "earpiece"
        || routeOrSinkId === "speaker"
        || routeOrSinkId === "bluetooth"
        || routeOrSinkId === "wired"
      ) ? routeOrSinkId : "auto";

      if (requestedRoute === "bluetooth" && current.bluetoothPermissionNeeded) {
        const granted = await requestAndroidCallBluetoothPermission();
        if (!granted) {
          const latest = await getAndroidCallAudioRouteState();
          if (latest) {
            applyAndroidRouteState(latest);
          }
          setActiveCallSynced((prev) => prev && prev.callId === current.callId
            ? {
                ...prev,
                bluetoothPermissionNeeded: true,
                errorMessage: "Allow Nearby devices permission to route call audio to Bluetooth.",
                errorCode: "bluetooth-permission",
              }
            : prev);
          return;
        }
      }

      const state = await setAndroidCallAudioRoute({
        route: requestedRoute,
        callType: current.callType,
        active: true,
      });
      if (!state) {
        setActiveCallSynced((prev) => prev && prev.callId === current.callId
          ? {
              ...prev,
              errorMessage: "Could not switch audio output on this device.",
              errorCode: "audio-route-failed",
            }
          : prev);
        return;
      }

      applyAndroidRouteState(state);
      if (requestedRoute !== "auto" && state.selectedRoute !== requestedRoute) {
        const fallbackMessage = requestedRoute === "bluetooth" && state.bluetoothPermissionGranted === false
          ? "Allow Nearby devices permission to route call audio to Bluetooth."
          : `Could not switch to ${requestedRoute} — using ${state.selectedRoute}.`;
        setActiveCallSynced((prev) => prev && prev.callId === current.callId
          ? {
              ...prev,
              errorMessage: fallbackMessage,
              errorCode: requestedRoute === "bluetooth" && state.bluetoothPermissionGranted === false
                ? "bluetooth-permission"
                : "audio-route-fallback",
            }
          : prev);
      } else {
        setActiveCallSynced((prev) => prev && prev.callId === current.callId && (
          prev.errorCode.startsWith("audio-route") || prev.errorCode === "bluetooth-permission"
        )
          ? { ...prev, errorMessage: "", errorCode: "" }
          : prev);
      }
      return;
    }

    if (!isWebAudioSinkSupported(remoteAudioElementRef.current)) {
      setActiveCallSynced((prev) => prev && prev.callId === current.callId
        ? {
            ...prev,
            audioOutputSupported: false,
            selectedAudioSinkId: "default",
            audioRoute: "system",
            errorMessage: "This browser only supports system default audio output.",
            errorCode: "audio-route-unsupported",
          }
        : prev);
      return;
    }

    const result = await applyWebAudioSinkId(remoteAudioElementRef.current, routeOrSinkId);
    if (!result.ok) {
      setActiveCallSynced((prev) => prev && prev.callId === current.callId
        ? {
            ...prev,
            selectedAudioSinkId: result.appliedSinkId || prev.selectedAudioSinkId,
            errorMessage: result.errorMessage ?? "Could not switch audio output on this browser.",
            errorCode: "audio-route-failed",
          }
        : prev);
      void refreshWebAudioOutputs();
      return;
    }

    const appliedId = result.appliedSinkId || routeOrSinkId || "default";
    setActiveCallSynced((prev) => {
      if (!prev || prev.callId !== current.callId) return prev;
      const matched = prev.audioOutputs.find((item) => item.id === appliedId)
        ?? prev.audioOutputs.find((item) => item.id === routeOrSinkId);
      const nextRoute: AndroidAudioRouteKind = matched?.kind ?? "system";
      return {
        ...prev,
        selectedAudioSinkId: matched?.id ?? appliedId,
        audioRoute: nextRoute,
        speakerEnabled: nextRoute !== "earpiece",
        ...(prev.errorCode.startsWith("audio-route")
          ? { errorMessage: "", errorCode: "" }
          : {}),
      };
    });
  }, [applyAndroidRouteState, refreshWebAudioOutputs, setActiveCallSynced]);

  const requestBluetoothPermission = useCallback(async () => {
    if (!isAndroidNative()) return true;
    const granted = await requestAndroidCallBluetoothPermission();
    const latest = await getAndroidCallAudioRouteState();
    if (latest) {
      applyAndroidRouteState(latest);
    } else {
      setActiveCallSynced((prev) => prev ? { ...prev, bluetoothPermissionNeeded: !granted } : prev);
    }
    const currentId = activeCallRef.current?.callId;
    if (!granted && currentId) {
      setActiveCallSynced((prev) => prev && prev.callId === currentId
        ? {
            ...prev,
            bluetoothPermissionNeeded: true,
            errorMessage: "Allow Nearby devices permission to use a Bluetooth headset.",
            errorCode: "bluetooth-permission",
          }
        : prev);
    } else if (granted && currentId) {
      setActiveCallSynced((prev) => prev && prev.callId === currentId && prev.errorCode === "bluetooth-permission"
        ? { ...prev, bluetoothPermissionNeeded: false, errorMessage: "", errorCode: "" }
        : prev);
    }
    return granted;
  }, [applyAndroidRouteState, setActiveCallSynced]);

  const bindRemoteAudioElement = useCallback((element: HTMLAudioElement | null) => {
    if (remoteAudioElementRef.current === element) return;
    remoteAudioElementRef.current = element;
    if (!element || isAndroidNative()) return;
    const current = activeCallRef.current;
    if (current && current.selectedAudioSinkId && current.selectedAudioSinkId !== "default") {
      void applyWebAudioSinkId(element, current.selectedAudioSinkId).then((res) => {
        if (!res.ok) {
          setActiveCallSynced((prev) => prev && prev.callId === current.callId
            ? {
                ...prev,
                selectedAudioSinkId: "default",
                audioRoute: "system",
                speakerEnabled: true,
                errorMessage: res.errorMessage ?? "Audio output reverted to system default.",
                errorCode: "audio-route-fallback",
              }
            : prev);
        }
      });
    }
    if (current && isOngoingCallUiState(current.uiState)) {
      void refreshWebAudioOutputs();
    }
  }, [refreshWebAudioOutputs, setActiveCallSynced]);

  const toggleSpeaker = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current || !isOngoingCallUiState(current.uiState)) return;
    if (isAndroidNative()) {
      const targetRoute: AndroidAudioRouteKind = current.speakerEnabled
        ? (current.audioOutputs.some((item) => item.kind === "bluetooth")
            ? "bluetooth"
            : current.audioOutputs.some((item) => item.kind === "wired")
              ? "wired"
              : "earpiece")
        : "speaker";
      await selectAudioOutput(targetRoute);
      return;
    }
    if (current.audioOutputSupported && current.audioOutputs.length > 1) {
      const idx = current.audioOutputs.findIndex((item) => item.id === current.selectedAudioSinkId);
      const nextOption = current.audioOutputs[(idx + 1) % current.audioOutputs.length];
      if (nextOption) {
        await selectAudioOutput(nextOption.id);
      }
    }
  }, [selectAudioOutput]);

  const setCallMinimized = useCallback((minimized: boolean) => {
    setActiveCallSynced((prev) => prev ? { ...prev, minimized } : prev);
  }, [setActiveCallSynced]);

  const retryCallPermissions = useCallback(async () => {
    const pending = pendingRetryInputRef.current;
    setActiveCallSynced(null);
    if (!pending) return;
    if (pending.mode === "start") {
      await startCall(pending.input);
    } else {
      await acceptIncomingCall(pending.call, pending.callerHint);
    }
  }, [acceptIncomingCall, setActiveCallSynced, startCall]);

  const processCallIntent = useCallback(async (rawDetail: unknown) => {
    if (!rawDetail || typeof rawDetail !== "object") return;
    const detail = rawDetail as {
      callId?: unknown;
      conversationId?: unknown;
      action?: unknown;
      callerName?: unknown;
      callerAvatarEmoji?: unknown;
      callerAvatarUrl?: unknown;
    };
    const callId = typeof detail.callId === "string" ? detail.callId.trim() : "";
    if (!callId) return;
    const rawAction = typeof detail.action === "string" ? detail.action.trim() : "view";
    const action: "view" | "accept" | "reject" | "message" = (
      rawAction === "accept" || rawAction === "reject" || rawAction === "message"
    ) ? rawAction : "view";
    const conversationId = typeof detail.conversationId === "string" ? detail.conversationId.trim() : "";
    const callerHint: CallPeerIdentityHint = {
      callerName: typeof detail.callerName === "string" ? detail.callerName.trim() : undefined,
      callerAvatarEmoji: typeof detail.callerAvatarEmoji === "string" ? detail.callerAvatarEmoji.trim() : undefined,
      callerAvatarUrl: typeof detail.callerAvatarUrl === "string" ? detail.callerAvatarUrl.trim() : undefined,
    };

    if (!user || accountStatus !== "active") {
      pendingCallIntentRef.current = {
        callId,
        conversationId,
        action,
        callerName: callerHint.callerName,
        callerAvatarEmoji: callerHint.callerAvatarEmoji,
        callerAvatarUrl: callerHint.callerAvatarUrl,
      };
      return;
    }

    const dedupeKey = `${callId}:${action}`;
    if (handledCallIntentsRef.current.has(dedupeKey)) return;
    handledCallIntentsRef.current.add(dedupeKey);
    if (handledCallIntentsRef.current.size > 40) {
      const oldest = handledCallIntentsRef.current.values().next().value;
      if (typeof oldest === "string") handledCallIntentsRef.current.delete(oldest);
    }

    if (action !== "view") {
      void clearAndroidIncomingCallNotification(callId);
    }

    let targetCall = callHistoryRef.current.find((item) => item.id === callId) ?? null;
    if (!targetCall || (action === "accept" && targetCall.status === "ringing")) {
      const fresh = await getCallRecord(callId).catch(() => null);
      if (fresh) {
        targetCall = fresh;
      }
    }
    if (targetCall?.callerId) {
      ensurePeerProfile(targetCall.callerId);
      if (targetCall.conversationId) {
        ensurePeerNickname(targetCall.conversationId, targetCall.callerId);
      }
    }

    if (action === "message") {
      if (targetCall && targetCall.status === "ringing") {
        await rejectCallRecord(callId)
          .then(() => {
            void notifyCallStatusPush(user, callId);
          })
          .catch(() => undefined);
      }
      const targetConversationId = conversationId || targetCall?.conversationId || "";
      if (targetConversationId && typeof window !== "undefined") {
        window.__caduxPendingChatId = targetConversationId;
        window.__caduxFocusComposerChatId = targetConversationId;
        window.dispatchEvent(new CustomEvent("cadux:open-chat", {
          detail: { conversationId: targetConversationId, focusComposer: true },
        }));
      }
      return;
    }

    if (action === "reject") {
      if (targetCall && targetCall.status === "ringing") {
        await rejectIncomingCall(callId);
      }
      return;
    }

    if (!targetCall) {
      if (action === "accept") {
        setIncomingError("This call is no longer available.");
      }
      return;
    }

    if (targetCall.status !== "ringing") {
      if (action === "accept") {
        setIncomingError(mapPreAcceptCallStatus(targetCall.status).message);
      }
      return;
    }

    const targetCreatedMs = getCallCreatedMs(targetCall);
    if (targetCreatedMs !== null && Date.now() - targetCreatedMs >= CALL_RING_TIMEOUT_MS) {
      markIncomingCallExpired(targetCall.id);
      if (action === "accept") {
        setIncomingError("This call has expired.");
      }
      return;
    }

    if (action === "view") {
      setCallHistory((current) => (current.some((item) => item.id === targetCall.id) ? current : [targetCall, ...current]));
      return;
    }

    if (acceptInFlightCallIdRef.current !== null || (activeCallRef.current && isOngoingCallUiState(activeCallRef.current.uiState))) {
      return;
    }
    await acceptIncomingCall(targetCall, callerHint);
  }, [user, accountStatus, ensurePeerProfile, ensurePeerNickname, acceptIncomingCall, markIncomingCallExpired, rejectIncomingCall]);

  useEffect(() => {
    if (!user || accountStatus !== "active" || !pendingCallIntentRef.current) return;
    const queued = pendingCallIntentRef.current;
    pendingCallIntentRef.current = null;
    void processCallIntent(queued);
  }, [user, accountStatus, processCallIntent]);

  // Handle Android cadux://open-call intents & native IncomingCallActivity actions (cold start + warm resume)
  useEffect(() => {
    let active = true;
    const listener = (event: Event) => {
      const custom = event as CustomEvent;
      if (typeof window !== "undefined") window.__caduxPendingCallIntent = undefined;
      if (isAndroidNative()) {
        void consumePendingAndroidCallAction();
      }
      void processCallIntent(custom.detail);
    };

    if (typeof window !== "undefined" && window.__caduxPendingCallIntent) {
      const initial = window.__caduxPendingCallIntent;
      window.__caduxPendingCallIntent = undefined;
      if (isAndroidNative()) {
        void consumePendingAndroidCallAction();
      }
      void processCallIntent(initial);
    }

    const pollPendingCallAction = () => {
      if (!active || !isAndroidNative()) return;
      void consumePendingAndroidCallAction().then((pending) => {
        if (active && pending) {
          void processCallIntent(pending);
        }
      });
    };
    pollPendingCallAction();

    if (typeof window !== "undefined") {
      window.addEventListener("cadux:open-call", listener);
      window.addEventListener("cadux:app-resume", pollPendingCallAction);
    }
    let nativeHandle: { remove: () => Promise<void> } | null = null;
    void addAndroidCallActionListener((payload) => {
      if (active) void processCallIntent(payload);
    }).then((handle) => {
      if (!active) {
        void handle?.remove().catch(() => undefined);
      } else {
        nativeHandle = handle;
      }
    });

    return () => {
      active = false;
      if (typeof window !== "undefined") {
        window.removeEventListener("cadux:open-call", listener);
        window.removeEventListener("cadux:app-resume", pollPendingCallAction);
      }
      void nativeHandle?.remove().catch(() => undefined);
    };
  }, [processCallIntent]);

  const ongoingCallId = activeCall && isOngoingCallUiState(activeCall.uiState) ? activeCall.callId : "";

  // Synchronize Android hardware audio route & device hotplug events while a call is active.
  useEffect(() => {
    if (!ongoingCallId || !isAndroidNative()) return undefined;
    let active = true;
    let handle: { remove: () => Promise<void> } | null = null;

    void getAndroidCallAudioRouteState().then((state) => {
      if (active && state && activeCallRef.current?.callId === ongoingCallId) {
        applyAndroidRouteState(state);
      }
    });

    void addAndroidAudioRouteListener((state) => {
      if (!active || activeCallRef.current?.callId !== ongoingCallId) return;
      applyAndroidRouteState(state);
    }).then((listenerHandle) => {
      if (!active) {
        void listenerHandle?.remove().catch(() => undefined);
      } else {
        handle = listenerHandle;
      }
    });

    return () => {
      active = false;
      void handle?.remove().catch(() => undefined);
    };
  }, [ongoingCallId, applyAndroidRouteState]);

  // Synchronize Web audiooutput sinks after permission unlock and on device hotplug.
  useEffect(() => {
    if (!ongoingCallId || isAndroidNative()) return undefined;
    void refreshWebAudioOutputs();
    const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!mediaDevices || typeof mediaDevices.addEventListener !== "function") {
      return undefined;
    }
    const onDeviceChange = () => {
      if (activeCallRef.current?.callId === ongoingCallId) {
        void refreshWebAudioOutputs();
      }
    };
    mediaDevices.addEventListener("devicechange", onDeviceChange);
    return () => {
      mediaDevices.removeEventListener("devicechange", onDeviceChange);
    };
  }, [ongoingCallId, localStream, refreshWebAudioOutputs]);

  const enterPictureInPicture = useCallback(async (): Promise<boolean> => {
    const current = activeCallRef.current;
    if (!current || !isOngoingCallUiState(current.uiState) || current.callType !== "video" || !isAndroidNative()) {
      return false;
    }
    const result = await enterAndroidCallPictureInPicture();
    if (result?.supported) setAndroidPipSupported(true);
    return Boolean(result?.entered);
  }, []);

  const handleDeepLinkCallId = useCallback(async (rawCallId: string) => {
    const cleanId = rawCallId.trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(cleanId)) return;

    if (!user || accountStatus !== "active") {
      pendingDeepLinkCallIdRef.current = cleanId;
      return;
    }

    if (handledDeepLinkIdsRef.current.has(cleanId)) return;
    handledDeepLinkIdsRef.current.add(cleanId);
    if (handledDeepLinkIdsRef.current.size > 40) {
      const oldest = handledDeepLinkIdsRef.current.values().next().value;
      if (typeof oldest === "string") handledDeepLinkIdsRef.current.delete(oldest);
    }

    const record = await getCallRecord(cleanId).catch(() => null);
    if (!record) {
      setIncomingError("This call is no longer available.");
      return;
    }
    if (record.calleeId !== user.uid && record.callerId !== user.uid) {
      return;
    }
    if (record.status !== "ringing") {
      setIncomingError(mapPreAcceptCallStatus(record.status).message);
      return;
    }
    const createdMs = getCallCreatedMs(record);
    if (createdMs !== null && Date.now() - createdMs >= CALL_RING_TIMEOUT_MS) {
      markIncomingCallExpired(record.id);
      setIncomingError("This call has expired.");
      return;
    }

    if (
      acceptInFlightCallIdRef.current !== null
      || (activeCallRef.current && isOngoingCallUiState(activeCallRef.current.uiState))
    ) {
      const activeIdNow = activeCallRef.current?.callId || acceptInFlightCallIdRef.current;
      if (record.id !== activeIdNow && record.calleeId === user.uid && !busyRejectedIdsRef.current.has(record.id)) {
        busyRejectedIdsRef.current.add(record.id);
        void rejectCallRecord(record.id, "busy")
          .then(() => notifyCallStatusPush(user, record.id))
          .catch(() => undefined);
      }
      return;
    }

    if (record.calleeId === user.uid) {
      ensurePeerProfile(record.callerId);
      setCallHistory((current) => (current.some((item) => item.id === record.id) ? current : [record, ...current]));
    }
  }, [user, accountStatus, ensurePeerProfile, markIncomingCallExpired]);

  useEffect(() => {
    if (!user || accountStatus !== "active" || !pendingDeepLinkCallIdRef.current) return;
    const queuedId = pendingDeepLinkCallIdRef.current;
    pendingDeepLinkCallIdRef.current = "";
    void handleDeepLinkCallId(queuedId);
  }, [user, accountStatus, handleDeepLinkCallId]);

  const toggleMicRef = useRef(toggleMic);
  toggleMicRef.current = toggleMic;
  const endActiveCallRef = useRef(endActiveCall);
  endActiveCallRef.current = endActiveCall;

  // Synchronize Android Foreground Service, notification controls, Picture-in-Picture, and background camera policy.
  useEffect(() => {
    if (!isAndroidNative()) return undefined;
    if (!ongoingCallId || !activeCall) {
      void stopAndroidCallService();
      void setAndroidVideoPipEligible(false);
      setAndroidPipSupported(false);
      return undefined;
    }

    const peerLabel = activeCall.peer.profile?.displayName?.trim() || activeCall.peer.name;
    const statusLabel = activeCall.uiState === "calling"
      ? "Calling…"
      : activeCall.uiState === "ringing"
        ? "Ringing…"
        : activeCall.uiState === "connecting"
          ? "Connecting…"
          : activeCall.uiState === "reconnecting"
            ? "Reconnecting…"
            : "Connected";

    void startOrUpdateAndroidCallService({
      callId: activeCall.callId,
      conversationId: activeCall.conversationId,
      peerName: peerLabel,
      callType: activeCall.callType,
      connected: activeCall.uiState === "connected",
      connectedAtMs: connectedAtMsRef.current ?? 0,
      micMuted: activeCall.micMuted,
      cameraEnabled: activeCall.cameraEnabled,
      statusLabel,
    });

    const pipEligible = activeCall.callType === "video" && !activeCall.minimized;
    void setAndroidVideoPipEligible(pipEligible).then((res) => {
      if (res) setAndroidPipSupported(Boolean(res.supported));
    });
    return undefined;
  }, [
    ongoingCallId,
    activeCall?.callId,
    activeCall?.conversationId,
    activeCall?.callType,
    activeCall?.uiState,
    activeCall?.micMuted,
    activeCall?.cameraEnabled,
    activeCall?.minimized,
    activeCall?.peer.name,
    activeCall?.peer.profile?.displayName,
  ]);

  useEffect(() => {
    if (!isAndroidNative()) return undefined;
    let active = true;
    let actionHandle: { remove: () => Promise<void> } | null = null;
    let pipHandle: { remove: () => Promise<void> } | null = null;
    let bgHandle: { remove: () => Promise<void> } | null = null;

    void addAndroidActiveCallActionListener((payload) => {
      if (!active) return;
      const current = activeCallRef.current;
      if (!current || (payload.callId && payload.callId !== current.callId)) return;
      if (payload.action === "toggleMute") {
        toggleMicRef.current();
      } else if (payload.action === "end") {
        void endActiveCallRef.current();
      } else if (payload.action === "focus") {
        setActiveCallSynced((prev) => (prev ? { ...prev, minimized: false } : prev));
      }
    }).then((handle) => {
      if (!active) void handle?.remove().catch(() => undefined);
      else actionHandle = handle;
    });

    void addAndroidPipModeListener((payload) => {
      if (!active) return;
      setInAndroidPip(Boolean(payload.inPip));
      if (payload.inPip) {
        setActiveCallSynced((prev) => (prev ? { ...prev, minimized: false } : prev));
      }
    }).then((handle) => {
      if (!active) void handle?.remove().catch(() => undefined);
      else pipHandle = handle;
    });

    void addAndroidBackgroundCallLifecycleListener((payload) => {
      if (!active) return;
      const current = activeCallRef.current;
      if (!current || !isOngoingCallUiState(current.uiState) || current.callType !== "video" || !sessionRef.current) {
        return;
      }
      if (payload.backgrounded && !payload.inPip && !payload.cameraAllowed && current.cameraEnabled) {
        pausedVideoForBackgroundRef.current = true;
        void sessionRef.current.setCameraEnabled(false, current.facingMode).then((enabled) => {
          setActiveCallSynced((prev) => prev && prev.callId === current.callId
            ? {
                ...prev,
                cameraEnabled: enabled,
                videoPausedForBackground: true,
                errorMessage: "Camera paused while backgrounded — audio remains active.",
                errorCode: "background-camera-paused",
              }
            : prev);
        }).catch(() => undefined);
      } else if (!payload.backgrounded && payload.cameraAllowed && pausedVideoForBackgroundRef.current) {
        pausedVideoForBackgroundRef.current = false;
        void sessionRef.current.setCameraEnabled(true, current.facingMode).then((enabled) => {
          setActiveCallSynced((prev) => prev && prev.callId === current.callId
            ? {
                ...prev,
                cameraEnabled: enabled,
                videoPausedForBackground: false,
                errorMessage: prev.errorCode === "background-camera-paused" ? "" : prev.errorMessage,
                errorCode: prev.errorCode === "background-camera-paused" ? "" : prev.errorCode,
              }
            : prev);
        }).catch(() => undefined);
      }
    }).then((handle) => {
      if (!active) void handle?.remove().catch(() => undefined);
      else bgHandle = handle;
    });

    return () => {
      active = false;
      void actionHandle?.remove().catch(() => undefined);
      void pipHandle?.remove().catch(() => undefined);
      void bgHandle?.remove().catch(() => undefined);
    };
  }, [setActiveCallSynced]);

  const value = useMemo<CallContextValue>(() => ({
    callHistory,
    visibleCallHistory,
    callHistoryVisibilityLoaded: callHistoryVisibility.loaded,
    callHistoryError,
    peerProfiles,
    incomingCall,
    incomingCaller,
    incomingError,
    acceptingCallId,
    activeCall,
    localStream,
    remoteStream,
    inAndroidPip,
    androidPipSupported,
    startCall,
    deleteCallHistoryEntry,
    clearCallHistory,
    acceptIncomingCall,
    rejectIncomingCall,
    messageIncomingCall,
    endActiveCall,
    dismissEndedCall,
    toggleMic,
    toggleCamera,
    switchCamera,
    toggleSpeaker,
    selectAudioOutput,
    requestBluetoothPermission,
    bindRemoteAudioElement,
    setCallMinimized,
    enterPictureInPicture,
    retryCallPermissions,
  }), [
    callHistory,
    visibleCallHistory,
    callHistoryVisibility.loaded,
    callHistoryError,
    peerProfiles,
    incomingCall,
    incomingCaller,
    incomingError,
    acceptingCallId,
    activeCall,
    localStream,
    remoteStream,
    inAndroidPip,
    androidPipSupported,
    startCall,
    deleteCallHistoryEntry,
    clearCallHistory,
    acceptIncomingCall,
    rejectIncomingCall,
    messageIncomingCall,
    endActiveCall,
    dismissEndedCall,
    toggleMic,
    toggleCamera,
    switchCamera,
    toggleSpeaker,
    selectAudioOutput,
    requestBluetoothPermission,
    bindRemoteAudioElement,
    setCallMinimized,
    enterPictureInPicture,
    retryCallPermissions,
  ]);

  return (
    <CallContext.Provider value={value}>
      {inRouter ? <CallRouterSearchWatcher onCallIdParam={handleDeepLinkCallId} /> : null}
      {children}
    </CallContext.Provider>
  );
}
