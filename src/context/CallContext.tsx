import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Unsubscribe } from "firebase/firestore";
import { useAuth } from "../context/AuthContext";
import type { CallRecord, CallType, UserProfile } from "../domain/models";
import {
  CALL_CONNECT_TIMEOUT_MS,
  CALL_RECONNECT_GRACE_MS,
  CALL_RING_TIMEOUT_MS,
  isCallActive,
  isCallTerminal,
  mapMediaPermissionError,
} from "../domain/calls";
import { findProfileById } from "../firebase/firestore";
import { recordConnectionDiagnostic } from "../firebase/connection";
import {
  acceptCallRecord,
  allocateCallId,
  cancelCallRecord,
  createCallRecord,
  endCallRecord,
  publishCallIceCandidate,
  rejectCallRecord,
  subscribeCallRecord,
  subscribeRemoteIceCandidates,
  subscribeUserCalls,
  updateCallRestartAnswer,
  updateCallRestartOffer,
} from "../calls/callSignaling";
import { resolveIceServers } from "../calls/iceServers";
import {
  createWebRtcCallSession,
  requestCallMedia,
  type CameraFacingMode,
  type WebRtcCallSession,
  type WebRtcConnectionPhase,
} from "../calls/webrtcEngine";
import { playCallTone } from "../calls/ringtone";
import { isLocallyMuted, loadNotificationPreferences } from "../notifications/messageNotifications";
import {
  clearAndroidIncomingCallNotification,
  ensureAndroidCallMediaPermissions,
  isAndroidNative,
  setAndroidCallAudioRoute,
  showAndroidIncomingCallNotification,
} from "../native/android";

export type ActiveCallUiState = "calling" | "ringing" | "connecting" | "connected" | "reconnecting" | "failed" | "ended";

export interface StartOneToOneCallInput {
  conversationId: string;
  peerId: string;
  peerName: string;
  peerProfile: UserProfile | null;
  callType: CallType;
}

export interface CallPeerInfo {
  uid: string;
  name: string;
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
  speakerEnabled: boolean;
  facingMode: CameraFacingMode;
  canFlipCamera: boolean;
  turnConfigured: boolean;
  errorMessage: string;
  errorCode: string;
  minimized: boolean;
}

interface CallContextValue {
  callHistory: CallRecord[];
  callHistoryError: string;
  peerProfiles: Record<string, UserProfile>;
  incomingCall: CallRecord | null;
  incomingCaller: CallPeerInfo | null;
  incomingError: string;
  activeCall: CallSessionUi | null;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
  startCall: (input: StartOneToOneCallInput) => Promise<void>;
  acceptIncomingCall: (call?: CallRecord) => Promise<void>;
  rejectIncomingCall: (callId?: string) => Promise<void>;
  endActiveCall: () => Promise<void>;
  dismissEndedCall: () => void;
  toggleMic: () => void;
  toggleCamera: () => Promise<void>;
  switchCamera: () => Promise<void>;
  toggleSpeaker: () => Promise<void>;
  setCallMinimized: (minimized: boolean) => void;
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

export function CallProvider({ children }: { children: ReactNode }) {
  const { user, accountStatus } = useAuth();
  const [callHistory, setCallHistory] = useState<CallRecord[]>([]);
  const [callHistoryError, setCallHistoryError] = useState("");
  const [peerProfiles, setPeerProfiles] = useState<Record<string, UserProfile>>({});
  const [activeCall, setActiveCall] = useState<CallSessionUi | null>(null);
  const [incomingError, setIncomingError] = useState("");
  const [localStream, setLocalStream] = useState<MediaStream | null>(null);
  const [remoteStream, setRemoteStream] = useState<MediaStream | null>(null);

  const sessionRef = useRef<WebRtcCallSession | null>(null);
  const callDocUnsubRef = useRef<Unsubscribe | null>(null);
  const candidatesUnsubRef = useRef<Unsubscribe | null>(null);
  const ringTimeoutRef = useRef<number | null>(null);
  const connectTimeoutRef = useRef<number | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const durationTimerRef = useRef<number | null>(null);
  const stopToneRef = useRef<(() => void) | null>(null);
  const activeCallRef = useRef<CallSessionUi | null>(null);
  activeCallRef.current = activeCall;
  const connectedAtMsRef = useRef<number | null>(null);
  const lastAppliedOfferSdpRef = useRef<string>("");
  const lastAppliedAnswerSdpRef = useRef<string>("");
  const notifiedCallIdsRef = useRef<Set<string>>(new Set());
  const requestedProfilesRef = useRef<Set<string>>(new Set());
  const webNotificationRef = useRef<Notification | null>(null);
  const pendingRetryInputRef = useRef<{ mode: "start"; input: StartOneToOneCallInput } | { mode: "accept"; call: CallRecord } | null>(null);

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
    callDocUnsubRef.current?.();
    callDocUnsubRef.current = null;
    candidatesUnsubRef.current?.();
    candidatesUnsubRef.current = null;
    sessionRef.current?.close();
    sessionRef.current = null;
    connectedAtMsRef.current = null;
    lastAppliedOfferSdpRef.current = "";
    lastAppliedAnswerSdpRef.current = "";
    setLocalStream(null);
    setRemoteStream(null);
    if (callId) void clearAndroidIncomingCallNotification(callId);
    void setAndroidCallAudioRoute(false, false);
  }, [clearTimers, closeActiveWebNotification, stopRingingTone]);

  useEffect(() => () => cleanupMediaAndSignaling(), [cleanupMediaAndSignaling]);

  const ensurePeerProfile = useCallback((peerId: string) => {
    if (!peerId || peerId === user?.uid || requestedProfilesRef.current.has(peerId)) return;
    requestedProfilesRef.current.add(peerId);
    void findProfileById(peerId).then((profile) => {
      if (!profile) return;
      setPeerProfiles((current) => ({ ...current, [peerId]: profile }));
    }).catch(() => {
      requestedProfilesRef.current.delete(peerId);
    });
  }, [user?.uid]);

  useEffect(() => {
    if (!user || accountStatus !== "active") {
      setCallHistory([]);
      setCallHistoryError("");
      setActiveCall(null);
      cleanupMediaAndSignaling();
      return;
    }

    const unsubscribe = subscribeUserCalls(
      user.uid,
      (calls) => {
        setCallHistory(calls);
        setCallHistoryError("");
        for (const call of calls) {
          const peerId = call.callerId === user.uid ? call.calleeId : call.callerId;
          ensurePeerProfile(peerId);
        }
      },
      (error) => {
        setCallHistoryError(error.message || "Call history could not be loaded.");
      },
    );
    return () => unsubscribe();
  }, [user, accountStatus, ensurePeerProfile, cleanupMediaAndSignaling]);

  const incomingCall = useMemo(() => {
    if (!user || activeCall) return null;
    const now = Date.now();
    return callHistory.find((call) => {
      if (call.calleeId !== user.uid || call.status !== "ringing") return false;
      const createdMs = call.createdAt?.toMillis?.();
      return !createdMs || now - createdMs < CALL_RING_TIMEOUT_MS + 10_000;
    }) ?? null;
  }, [callHistory, user, activeCall]);

  const incomingCaller = useMemo<CallPeerInfo | null>(() => {
    if (!incomingCall) return null;
    const profile = peerProfiles[incomingCall.callerId] ?? null;
    return {
      uid: incomingCall.callerId,
      name: formatPeerLabel(profile, incomingCall.callerId),
      profile,
    };
  }, [incomingCall, peerProfiles]);

  // Incoming ring alerts (deduped by callId) for foreground + background notifications
  useEffect(() => {
    if (!incomingCall) {
      stopRingingTone();
      closeActiveWebNotification();
      return;
    }
    const callId = incomingCall.id;
    const callerName = incomingCaller?.name ?? "Cadux member";
    const callLabel = incomingCall.callType === "video" ? "Incoming video call" : "Incoming voice call";

    if (!notifiedCallIdsRef.current.has(callId)) {
      notifiedCallIdsRef.current.add(callId);
      const uid = user?.uid ?? "";
      const prefs = loadNotificationPreferences(uid);
      const conversationMuted = isLocallyMuted(uid, incomingCall.conversationId);
      if (prefs.notificationsEnabled && !conversationMuted) {
        if (isAndroidNative()) {
          void showAndroidIncomingCallNotification({
            callId,
            conversationId: incomingCall.conversationId,
            callerName,
            callType: incomingCall.callType,
          });
        } else if (typeof document !== "undefined" && document.hidden && typeof Notification !== "undefined" && Notification.permission === "granted") {
          try {
            const notif = new Notification(callerName, {
              body: callLabel,
              tag: `cadux-call-${callId}`,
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

    stopRingingTone();
    stopToneRef.current = playCallTone("incoming");
    return () => {
      stopRingingTone();
      void clearAndroidIncomingCallNotification(callId);
      closeActiveWebNotification();
    };
  }, [incomingCall?.id, incomingCaller?.name, user?.uid, stopRingingTone, closeActiveWebNotification]);

  const finalizeCallFailure = useCallback((message: string, code: string) => {
    const current = activeCallRef.current;
    cleanupMediaAndSignaling(current?.callId);
    setActiveCall((prev) => prev
      ? {
          ...prev,
          uiState: "failed",
          errorMessage: message,
          errorCode: code,
          minimized: false,
        }
      : {
          callId: "",
          conversationId: "",
          callType: "audio",
          role: "caller",
          peer: { uid: "", name: "Cadux member", profile: null },
          uiState: "failed",
          durationSec: 0,
          micMuted: false,
          cameraEnabled: false,
          speakerEnabled: false,
          facingMode: "user",
          canFlipCamera: false,
          turnConfigured: false,
          errorMessage: message,
          errorCode: code,
          minimized: false,
        });
  }, [cleanupMediaAndSignaling]);

  const startDurationClock = useCallback(() => {
    if (durationTimerRef.current !== null) return;
    connectedAtMsRef.current = Date.now();
    durationTimerRef.current = window.setInterval(() => {
      if (!connectedAtMsRef.current) return;
      const elapsed = Math.max(0, Math.floor((Date.now() - connectedAtMsRef.current) / 1000));
      setActiveCall((prev) => prev ? { ...prev, durationSec: elapsed } : prev);
    }, 1000);
  }, []);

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
          const reasonMap: Record<string, string> = {
            rejected: "Call was declined.",
            cancelled: "Caller cancelled the call.",
            missed: "No answer.",
            ended: "Call ended.",
            failed: record.endReason || "Call could not connect.",
          };
          const wasError = record.status === "failed";
          const current = activeCallRef.current;
          cleanupMediaAndSignaling(callId);
          setActiveCall(current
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
            setActiveCall((prev) => prev && prev.uiState !== "connected" ? { ...prev, uiState: "connecting" } : prev);
            if (connectTimeoutRef.current === null) {
              connectTimeoutRef.current = window.setTimeout(() => {
                const state = activeCallRef.current;
                if (state && (state.uiState === "connecting" || state.uiState === "reconnecting")) {
                  const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
                  void endCallRecord(callId, "failed", elapsed, "connection_timeout").catch(() => undefined);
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
            } catch {
              // Ignore failed restart renegotiation; connection monitor handles fallback.
            }
          }
        }
      },
      (error) => {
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
      if (connectTimeoutRef.current !== null) {
        window.clearTimeout(connectTimeoutRef.current);
        connectTimeoutRef.current = null;
      }
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      startDurationClock();
      setActiveCall((prev) => prev ? { ...prev, uiState: "connected", errorMessage: "", errorCode: "" } : prev);
      return;
    }

    if (phase === "connecting") {
      setActiveCall((prev) => prev && prev.uiState !== "connected" ? { ...prev, uiState: "connecting" } : prev);
      return;
    }

    if (phase === "reconnecting") {
      setActiveCall((prev) => prev ? { ...prev, uiState: "reconnecting", errorMessage: "Network interrupted — reconnecting…" } : prev);
      if (role === "caller" && sessionRef.current) {
        void sessionRef.current.triggerIceRestart().then((offer) => {
          if (offer) void updateCallRestartOffer(callId, offer).catch(() => undefined);
        }).catch(() => undefined);
      }
      if (reconnectTimerRef.current === null) {
        reconnectTimerRef.current = window.setTimeout(() => {
          const latest = activeCallRef.current;
          if (latest && latest.callId === callId && latest.uiState === "reconnecting") {
            const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
            void endCallRecord(callId, "failed", elapsed, "network_interrupted").catch(() => undefined);
            finalizeCallFailure("Call dropped because the network connection could not recover.", "network-interrupted");
          }
        }, CALL_RECONNECT_GRACE_MS);
      }
      return;
    }

    if (phase === "failed") {
      const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
      void endCallRecord(callId, "failed", elapsed, "ice_failed").catch(() => undefined);
      finalizeCallFailure(
        turnConfigured
          ? "Call connection failed. Check your internet connection and try again."
          : "Media connection failed between networks. Configure a TURN relay server for strict NAT/cellular networks.",
        "ice-failed",
      );
    }
  }, [finalizeCallFailure, startDurationClock]);

  const startCall = useCallback(async (input: StartOneToOneCallInput) => {
    if (!user || accountStatus !== "active") return;
    if (activeCallRef.current && (activeCallRef.current.uiState === "calling" || activeCallRef.current.uiState === "ringing" || activeCallRef.current.uiState === "connecting" || activeCallRef.current.uiState === "connected" || activeCallRef.current.uiState === "reconnecting")) {
      return;
    }
    setIncomingError("");
    pendingRetryInputRef.current = { mode: "start", input };

    if (input.peerProfile) {
      setPeerProfiles((current) => ({ ...current, [input.peerId]: input.peerProfile as UserProfile }));
    } else {
      ensurePeerProfile(input.peerId);
    }

    const callId = allocateCallId();
    const defaultSpeaker = !isAndroidNative() || input.callType === "video";
    setActiveCall({
      callId,
      conversationId: input.conversationId,
      callType: input.callType,
      role: "caller",
      peer: { uid: input.peerId, name: input.peerName, profile: input.peerProfile },
      uiState: "calling",
      durationSec: 0,
      micMuted: false,
      cameraEnabled: input.callType === "video",
      speakerEnabled: defaultSpeaker,
      facingMode: "user",
      canFlipCamera: false,
      turnConfigured: false,
      errorMessage: "",
      errorCode: "",
      minimized: false,
    });

    try {
      const nativePerms = await ensureAndroidCallMediaPermissions(input.callType === "video");
      if (!nativePerms.audioGranted || (input.callType === "video" && !nativePerms.videoGranted)) {
        const mapped = mapMediaPermissionError(new DOMException("Permission denied", "NotAllowedError"), input.callType);
        finalizeCallFailure(mapped.message, mapped.code);
        return;
      }

      const stream = await requestCallMedia(input.callType, "user");
      const { iceServers, turnConfigured } = await resolveIceServers(user);
      const localSide = "callerCandidates";
      const session = createWebRtcCallSession(input.callType, iceServers, stream, {
        onLocalStream: (next) => setLocalStream(new MediaStream(next.getTracks())),
        onRemoteStream: (next) => setRemoteStream(new MediaStream(next.getTracks())),
        onIceCandidate: (candidate) => {
          void publishCallIceCandidate(callId, localSide, user.uid, candidate).catch(() => undefined);
        },
        onConnectionPhase: (phase) => handleWebRtcPhase(callId, "caller", phase, turnConfigured),
      });

      sessionRef.current = session;
      setLocalStream(stream);
      const canFlip = await session.canSwitchCamera();
      await setAndroidCallAudioRoute(defaultSpeaker, true);

      const offer = await session.createInitialOffer();
      lastAppliedOfferSdpRef.current = offer.sdp;
      await createCallRecord(callId, {
        conversationId: input.conversationId,
        callerId: user.uid,
        calleeId: input.peerId,
        callType: input.callType,
        offer,
      });

      setActiveCall((prev) => prev && prev.callId === callId
        ? { ...prev, uiState: "ringing", canFlipCamera: canFlip, turnConfigured }
        : prev);
      stopToneRef.current = playCallTone("ringback");
      attachCallStateAndMediaMonitors(callId, "caller", session, turnConfigured);

      ringTimeoutRef.current = window.setTimeout(() => {
        const current = activeCallRef.current;
        if (current && current.callId === callId && (current.uiState === "ringing" || current.uiState === "calling")) {
          cleanupMediaAndSignaling(callId);
          void cancelCallRecord(callId, "missed", "no_answer").catch(() => undefined);
          setActiveCall({
            ...current,
            uiState: "ended",
            errorMessage: "No answer.",
            errorCode: "missed",
          });
        }
      }, CALL_RING_TIMEOUT_MS);
    } catch (error) {
      const mapped = mapMediaPermissionError(error, input.callType);
      finalizeCallFailure(mapped.message, mapped.code);
    }
  }, [accountStatus, attachCallStateAndMediaMonitors, cleanupMediaAndSignaling, ensurePeerProfile, finalizeCallFailure, handleWebRtcPhase, user]);

  const acceptIncomingCall = useCallback(async (explicitCall?: CallRecord) => {
    const target = explicitCall ?? incomingCall;
    if (!user || !target || !isCallActive(target.status)) return;

    setIncomingError("");
    stopRingingTone();
    closeActiveWebNotification();
    void clearAndroidIncomingCallNotification(target.id);
    pendingRetryInputRef.current = { mode: "accept", call: target };

    const profile = peerProfiles[target.callerId] ?? null;
    const peerName = formatPeerLabel(profile, target.callerId);
    const defaultSpeaker = !isAndroidNative() || target.callType === "video";

    setActiveCall({
      callId: target.id,
      conversationId: target.conversationId,
      callType: target.callType,
      role: "callee",
      peer: { uid: target.callerId, name: peerName, profile },
      uiState: "connecting",
      durationSec: 0,
      micMuted: false,
      cameraEnabled: target.callType === "video",
      speakerEnabled: defaultSpeaker,
      facingMode: "user",
      canFlipCamera: false,
      turnConfigured: false,
      errorMessage: "",
      errorCode: "",
      minimized: false,
    });

    try {
      const nativePerms = await ensureAndroidCallMediaPermissions(target.callType === "video");
      if (!nativePerms.audioGranted || (target.callType === "video" && !nativePerms.videoGranted)) {
        const mapped = mapMediaPermissionError(new DOMException("Permission denied", "NotAllowedError"), target.callType);
        finalizeCallFailure(mapped.message, mapped.code);
        return;
      }

      const stream = await requestCallMedia(target.callType, "user");
      const { iceServers, turnConfigured } = await resolveIceServers(user);
      const session = createWebRtcCallSession(target.callType, iceServers, stream, {
        onLocalStream: (next) => setLocalStream(new MediaStream(next.getTracks())),
        onRemoteStream: (next) => setRemoteStream(new MediaStream(next.getTracks())),
        onIceCandidate: (candidate) => {
          void publishCallIceCandidate(target.id, "calleeCandidates", user.uid, candidate).catch(() => undefined);
        },
        onConnectionPhase: (phase) => handleWebRtcPhase(target.id, "callee", phase, turnConfigured),
      });

      sessionRef.current = session;
      setLocalStream(stream);
      const canFlip = await session.canSwitchCamera();
      await setAndroidCallAudioRoute(defaultSpeaker, true);

      lastAppliedOfferSdpRef.current = target.offer.sdp;
      const answer = await session.acceptOfferAndCreateAnswer(target.offer);
      lastAppliedAnswerSdpRef.current = answer.sdp;
      await acceptCallRecord(target.id, answer);

      setActiveCall((prev) => prev && prev.callId === target.id
        ? { ...prev, uiState: "connecting", canFlipCamera: canFlip, turnConfigured }
        : prev);
      attachCallStateAndMediaMonitors(target.id, "callee", session, turnConfigured);

      connectTimeoutRef.current = window.setTimeout(() => {
        const current = activeCallRef.current;
        if (current && current.callId === target.id && (current.uiState === "connecting" || current.uiState === "reconnecting")) {
          const elapsed = connectedAtMsRef.current ? Math.floor((Date.now() - connectedAtMsRef.current) / 1000) : 0;
          void endCallRecord(target.id, "failed", elapsed, "connection_timeout").catch(() => undefined);
          finalizeCallFailure(
            turnConfigured
              ? "Call connection timed out. Check your internet connection and try again."
              : "Could not establish media connection across networks without a TURN relay server.",
            "connection-timeout",
          );
        }
      }, CALL_CONNECT_TIMEOUT_MS);
    } catch (error) {
      const mapped = mapMediaPermissionError(error, target.callType);
      finalizeCallFailure(mapped.message, mapped.code);
    }
  }, [attachCallStateAndMediaMonitors, closeActiveWebNotification, finalizeCallFailure, handleWebRtcPhase, incomingCall, peerProfiles, stopRingingTone, user]);

  const rejectIncomingCall = useCallback(async (explicitId?: string) => {
    const callId = explicitId ?? incomingCall?.id;
    if (!callId) return;
    stopRingingTone();
    closeActiveWebNotification();
    void clearAndroidIncomingCallNotification(callId);
    try {
      await rejectCallRecord(callId);
    } catch (error) {
      setIncomingError(error instanceof Error ? error.message : "Could not reject call.");
    }
  }, [closeActiveWebNotification, incomingCall?.id, stopRingingTone]);

  const endActiveCall = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current) return;
    const elapsed = connectedAtMsRef.current
      ? Math.max(0, Math.floor((Date.now() - connectedAtMsRef.current) / 1000))
      : current.durationSec;
    cleanupMediaAndSignaling(current.callId);
    setActiveCall(null);

    if (!current.callId) return;
    if (current.role === "caller" && (current.uiState === "calling" || current.uiState === "ringing")) {
      await cancelCallRecord(current.callId, "cancelled", "cancelled").catch(() => undefined);
      return;
    }
    if (current.uiState === "connecting" || current.uiState === "connected" || current.uiState === "reconnecting") {
      await endCallRecord(current.callId, "ended", elapsed, "hangup").catch(() => undefined);
    }
  }, [cleanupMediaAndSignaling]);

  const dismissEndedCall = useCallback(() => {
    cleanupMediaAndSignaling(activeCallRef.current?.callId);
    setActiveCall(null);
  }, [cleanupMediaAndSignaling]);

  const toggleMic = useCallback(() => {
    setActiveCall((prev) => {
      if (!prev) return prev;
      const nextMuted = !prev.micMuted;
      sessionRef.current?.setMicMuted(nextMuted);
      return { ...prev, micMuted: nextMuted };
    });
  }, []);

  const toggleCamera = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current || current.callType !== "video" || !sessionRef.current) return;
    const targetEnabled = !current.cameraEnabled;
    try {
      const nextEnabled = await sessionRef.current.setCameraEnabled(targetEnabled, current.facingMode);
      setActiveCall((prev) => prev ? { ...prev, cameraEnabled: nextEnabled } : prev);
    } catch (error) {
      const mapped = mapMediaPermissionError(error, "video");
      setActiveCall((prev) => prev ? { ...prev, errorMessage: mapped.message, errorCode: mapped.code } : prev);
    }
  }, []);

  const switchCamera = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current || current.callType !== "video" || !sessionRef.current) return;
    const nextFacing: CameraFacingMode = current.facingMode === "user" ? "environment" : "user";
    try {
      const applied = await sessionRef.current.switchCamera(nextFacing);
      setActiveCall((prev) => prev ? { ...prev, facingMode: applied, cameraEnabled: true } : prev);
    } catch (error) {
      setActiveCall((prev) => prev ? {
        ...prev,
        errorMessage: error instanceof Error ? error.message : "Could not switch cameras on this device.",
      } : prev);
    }
  }, []);

  const toggleSpeaker = useCallback(async () => {
    const current = activeCallRef.current;
    if (!current) return;
    const nextSpeaker = !current.speakerEnabled;
    await setAndroidCallAudioRoute(nextSpeaker, true);
    setActiveCall((prev) => prev ? { ...prev, speakerEnabled: nextSpeaker } : prev);
  }, []);

  const setCallMinimized = useCallback((minimized: boolean) => {
    setActiveCall((prev) => prev ? { ...prev, minimized } : prev);
  }, []);

  const retryCallPermissions = useCallback(async () => {
    const pending = pendingRetryInputRef.current;
    setActiveCall(null);
    if (!pending) return;
    if (pending.mode === "start") {
      await startCall(pending.input);
    } else {
      await acceptIncomingCall(pending.call);
    }
  }, [acceptIncomingCall, startCall]);

  // Handle Android cadux://open-call intents from high-priority call notifications
  useEffect(() => {
    const handleCallIntent = (rawDetail: unknown) => {
      if (!rawDetail || typeof rawDetail !== "object") return;
      const detail = rawDetail as { callId?: string; action?: string };
      const callId = typeof detail.callId === "string" ? detail.callId : "";
      if (!callId) return;
      const matchingCall = callHistory.find((item) => item.id === callId && item.status === "ringing");
      if (!matchingCall) return;
      if (detail.action === "accept") {
        void acceptIncomingCall(matchingCall);
      } else if (detail.action === "reject") {
        void rejectIncomingCall(matchingCall.id);
      }
    };

    const listener = (event: Event) => {
      const custom = event as CustomEvent;
      if (typeof window !== "undefined") window.__caduxPendingCallIntent = undefined;
      handleCallIntent(custom.detail);
    };

    if (typeof window !== "undefined" && window.__caduxPendingCallIntent) {
      const initial = window.__caduxPendingCallIntent;
      window.__caduxPendingCallIntent = undefined;
      handleCallIntent(initial);
    }

    window.addEventListener("cadux:open-call", listener);
    return () => window.removeEventListener("cadux:open-call", listener);
  }, [acceptIncomingCall, callHistory, rejectIncomingCall]);

  const value = useMemo<CallContextValue>(() => ({
    callHistory,
    callHistoryError,
    peerProfiles,
    incomingCall,
    incomingCaller,
    incomingError,
    activeCall,
    localStream,
    remoteStream,
    startCall,
    acceptIncomingCall,
    rejectIncomingCall,
    endActiveCall,
    dismissEndedCall,
    toggleMic,
    toggleCamera,
    switchCamera,
    toggleSpeaker,
    setCallMinimized,
    retryCallPermissions,
  }), [
    callHistory,
    callHistoryError,
    peerProfiles,
    incomingCall,
    incomingCaller,
    incomingError,
    activeCall,
    localStream,
    remoteStream,
    startCall,
    acceptIncomingCall,
    rejectIncomingCall,
    endActiveCall,
    dismissEndedCall,
    toggleMic,
    toggleCamera,
    switchCamera,
    toggleSpeaker,
    setCallMinimized,
    retryCallPermissions,
  ]);

  return <CallContext.Provider value={value}>{children}</CallContext.Provider>;
}
