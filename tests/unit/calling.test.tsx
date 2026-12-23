import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router-dom";
import type { User } from "firebase/auth";
import type { CallRecord } from "../../src/domain/models";
import {
  CALL_RING_TIMEOUT_MS,
  classifyCallHistoryStatus,
  formatCallDuration,
  mapMediaPermissionError,
  parseStunServerUrls,
  sanitizeIceServers,
} from "../../src/domain/calls";

const mocks = vi.hoisted(() => ({
  currentUser: { uid: "caller-uid", displayName: "Caller", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User,
  callsCallback: null as null | ((calls: CallRecord[]) => void),
  callDocCallback: null as null | ((call: CallRecord | null) => void),
  remoteIceCallback: null as null | ((candidates: Array<{ id: string; senderId: string; candidate: string; sdpMid: string | null; sdpMLineIndex: number | null }>) => void),
  phaseCallback: null as null | ((phase: string) => void),
  remoteStreamCallback: null as null | ((stream: MediaStream) => void),
  remoteParticipantStateCallback: null as null | ((state: { micMuted: boolean | null; cameraEnabled: boolean | null; stateSynced: boolean }) => void),
  androidAudioRouteListener: null as null | ((state: unknown) => void),
  androidActiveCallActionListener: null as null | ((payload: { callId: string; conversationId?: string; action: "toggleMute" | "end" | "focus" }) => void),
  androidPipModeListener: null as null | ((payload: { inPip: boolean }) => void),
  androidBackgroundLifecycleListener: null as null | ((payload: { backgrounded: boolean; inPip: boolean; cameraAllowed: boolean }) => void),
  createCallRecord: vi.fn(async () => "call-001"),
  acceptCallRecord: vi.fn(async () => undefined),
  rejectCallRecord: vi.fn(async () => undefined),
  cancelCallRecord: vi.fn(async () => undefined),
  endCallRecord: vi.fn(async () => undefined),
  getCallRecord: vi.fn(async (_callId: string) => null as CallRecord | null),
  publishCallIceCandidate: vi.fn(async () => undefined),
  findProfileById: vi.fn(async (uid: string): Promise<{
    displayName: string;
    username: string;
    profileAvatar: string;
    googlePhotoUrl?: string;
    createdAt: { toMillis: () => number };
    updatedAt: { toMillis: () => number };
  }> => ({
    displayName: uid === "callee-uid" ? "Callee Member" : "Caller Member",
    username: uid === "callee-uid" ? "callee_user" : "caller_user",
    profileAvatar: "🙂",
    createdAt: { toMillis: () => 1000 },
    updatedAt: { toMillis: () => 1000 },
  })),
  findConversationNickname: vi.fn(async (_cid: string, _uid: string, _peerId: string) => ""),
  playCallTone: vi.fn((..._args: unknown[]) => vi.fn()),
  androidNative: false,
  ensureAndroidCallMediaPermissions: vi.fn(async (_video?: boolean) => ({ audioGranted: true, videoGranted: true, granted: true })),
  setAndroidCallAudioRoute: vi.fn(async (..._args: unknown[]) => null as unknown),
  getAndroidCallAudioRouteState: vi.fn(async () => null as unknown),
  requestAndroidCallBluetoothPermission: vi.fn(async () => true),
  startOrUpdateAndroidCallService: vi.fn(async (..._args: unknown[]) => ({ running: true, detail: "microphone" })),
  stopAndroidCallService: vi.fn(async (..._args: unknown[]) => undefined),
  setAndroidVideoPipEligible: vi.fn(async (eligible: boolean) => ({ supported: true, eligible })),
  enterAndroidCallPictureInPicture: vi.fn(async () => ({ supported: true, entered: true })),
  showIncomingCallNotification: vi.fn(async (..._args: unknown[]) => undefined),
  clearCallNotification: vi.fn(async (..._args: unknown[]) => undefined),
  consumePendingCallAction: vi.fn(async () => null as { callId: string; conversationId?: string; action?: "view" | "accept" | "reject" | "message" } | null),
  httpsCallableResult: { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], turnConfigured: false } as Record<string, unknown>,
  httpsCallableError: null as Error | null,
  requestCallMedia: vi.fn(),
  switchCamera: vi.fn(async (facing: "user" | "environment") => facing),
  setMicMuted: vi.fn(),
  setCameraEnabled: vi.fn(async (enabled: boolean) => enabled),
  sessionClose: vi.fn(),
  canSwitchCamera: vi.fn(async () => true),
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: () => async () => {
    if (mocks.httpsCallableError) throw mocks.httpsCallableError;
    return { data: mocks.httpsCallableResult };
  },
}));

vi.mock("../../src/firebase/client", () => ({
  app: null,
  auth: null,
  db: null,
  functions: {},
  appCheckStatus: "not-configured",
  emulatorRequested: false,
  firebaseReady: true,
  firebaseConfigError: null,
  firebaseWebConfig: null,
  requireAuth: () => ({}),
  requireFirestore: () => ({}),
  requireFunctions: () => ({}),
}));

vi.mock("../../src/context/AuthContext", () => ({
  useAuth: () => ({
    user: mocks.currentUser,
    accountStatus: "active",
    accountError: "",
    firebaseAvailable: true,
    isOnline: true,
    refreshAccount: async () => undefined,
    signIn: async () => undefined,
    signOut: async () => undefined,
  }),
}));

vi.mock("../../src/firebase/firestore", () => ({
  findProfileById: (...args: unknown[]) => mocks.findProfileById(args[0] as string),
  findConversationNickname: (...args: unknown[]) => mocks.findConversationNickname(args[0] as string, args[1] as string, args[2] as string),
}));

vi.mock("../../src/calls/callSignaling", () => ({
  allocateCallId: () => "call-001",
  createCallRecord: mocks.createCallRecord,
  acceptCallRecord: mocks.acceptCallRecord,
  rejectCallRecord: mocks.rejectCallRecord,
  cancelCallRecord: mocks.cancelCallRecord,
  endCallRecord: mocks.endCallRecord,
  getCallRecord: mocks.getCallRecord,
  updateCallRestartOffer: vi.fn(async () => undefined),
  updateCallRestartAnswer: vi.fn(async () => undefined),
  publishCallIceCandidate: mocks.publishCallIceCandidate,
  subscribeUserCalls: (_uid: string, onValue: (calls: CallRecord[]) => void) => {
    mocks.callsCallback = onValue;
    onValue([]);
    return () => { mocks.callsCallback = null; };
  },
  subscribeCallHistoryVisibility: (
    _uid: string,
    onValue: (visibility: { clearedAtMs: number | null; hiddenCallIds: Set<string>; loaded: boolean }) => void,
  ) => {
    onValue({ clearedAtMs: null, hiddenCallIds: new Set(), loaded: true });
    return () => undefined;
  },
  hideCallHistoryEntry: vi.fn(async () => undefined),
  clearCallHistoryForUser: vi.fn(async () => undefined),
  subscribeCallRecord: (_id: string, onValue: (call: CallRecord | null) => void) => {
    mocks.callDocCallback = onValue;
    return () => { mocks.callDocCallback = null; };
  },
  subscribeRemoteIceCandidates: (_id: string, _side: string, onCand: typeof mocks.remoteIceCallback) => {
    mocks.remoteIceCallback = onCand;
    return () => { mocks.remoteIceCallback = null; };
  },
}));

vi.mock("../../src/calls/webrtcEngine", () => ({
  isWebRtcSupported: () => true,
  requestCallMedia: mocks.requestCallMedia,
  createWebRtcCallSession: (
    _type: string,
    _ice: RTCIceServer[],
    stream: MediaStream,
    callbacks: {
      onLocalStream?: (s: MediaStream) => void;
      onConnectionPhase: (p: string) => void;
      onRemoteStream?: (s: MediaStream) => void;
      onRemoteParticipantState?: (s: { micMuted: boolean | null; cameraEnabled: boolean | null; stateSynced: boolean }) => void;
    },
  ) => {
    mocks.phaseCallback = callbacks.onConnectionPhase;
    mocks.remoteStreamCallback = callbacks.onRemoteStream ?? null;
    mocks.remoteParticipantStateCallback = callbacks.onRemoteParticipantState ?? null;
    let localStream = stream;
    return {
      peerConnection: {} as RTCPeerConnection,
      getLocalStream: () => localStream,
      getRemoteStream: () => localStream,
      attachLocalStream: vi.fn(async (nextStream: MediaStream) => {
        localStream = nextStream;
        callbacks.onLocalStream?.(nextStream);
      }),
      createInitialOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" })),
      acceptOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" })),
      applyRemoteAnswer: vi.fn(async () => undefined),
      applyRestartOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\n" })),
      triggerIceRestart: vi.fn(async () => null),
      addRemoteIceCandidate: vi.fn(async () => undefined),
      syncLocalState: vi.fn(),
      setMicMuted: mocks.setMicMuted,
      setCameraEnabled: mocks.setCameraEnabled,
      switchCamera: mocks.switchCamera,
      canSwitchCamera: mocks.canSwitchCamera,
      close: mocks.sessionClose,
    };
  },
}));

vi.mock("../../src/calls/ringtone", () => ({
  playCallTone: (...args: unknown[]) => mocks.playCallTone(...args),
}));

vi.mock("../../src/native/android", async () => {
  const actual = await vi.importActual<typeof import("../../src/native/android")>("../../src/native/android");
  return {
    ...actual,
    isAndroidNative: () => mocks.androidNative,
    ensureAndroidCallMediaPermissions: (...args: unknown[]) => mocks.ensureAndroidCallMediaPermissions(Boolean(args[0])),
    setAndroidCallAudioRoute: (...args: unknown[]) => mocks.setAndroidCallAudioRoute(...args),
    getAndroidCallAudioRouteState: () => mocks.getAndroidCallAudioRouteState(),
    requestAndroidCallBluetoothPermission: () => mocks.requestAndroidCallBluetoothPermission(),
    addAndroidAudioRouteListener: vi.fn(async (listener: (state: unknown) => void) => {
      mocks.androidAudioRouteListener = listener;
      return { remove: vi.fn(async () => { mocks.androidAudioRouteListener = null; }) };
    }),
    startOrUpdateAndroidCallService: (...args: unknown[]) => mocks.startOrUpdateAndroidCallService(...args),
    stopAndroidCallService: (...args: unknown[]) => mocks.stopAndroidCallService(...args),
    setAndroidVideoPipEligible: (eligible: boolean) => mocks.setAndroidVideoPipEligible(eligible),
    enterAndroidCallPictureInPicture: () => mocks.enterAndroidCallPictureInPicture(),
    addAndroidActiveCallActionListener: vi.fn(async (listener: NonNullable<typeof mocks.androidActiveCallActionListener>) => {
      mocks.androidActiveCallActionListener = listener;
      return { remove: vi.fn(async () => { mocks.androidActiveCallActionListener = null; }) };
    }),
    addAndroidPipModeListener: vi.fn(async (listener: NonNullable<typeof mocks.androidPipModeListener>) => {
      mocks.androidPipModeListener = listener;
      return { remove: vi.fn(async () => { mocks.androidPipModeListener = null; }) };
    }),
    addAndroidBackgroundCallLifecycleListener: vi.fn(async (listener: NonNullable<typeof mocks.androidBackgroundLifecycleListener>) => {
      mocks.androidBackgroundLifecycleListener = listener;
      return { remove: vi.fn(async () => { mocks.androidBackgroundLifecycleListener = null; }) };
    }),
    showAndroidIncomingCallNotification: (...args: unknown[]) => mocks.showIncomingCallNotification(...args),
    clearAndroidIncomingCallNotification: (...args: unknown[]) => mocks.clearCallNotification(...args),
    consumePendingAndroidCallAction: () => mocks.consumePendingCallAction(),
    addAndroidCallActionListener: vi.fn(async () => null),
  };
});

import { resolveIceServers } from "../../src/calls/iceServers";
import { CallProvider, useCall } from "../../src/context/CallContext";
import { CallOverlay, clampPipGeometry } from "../../src/components/CallOverlay";
import { CallHistoryPanel } from "../../src/components/CallHistoryPanel";

function createFakeStream(hasVideo: boolean): MediaStream {
  const audioTrack = { kind: "audio", enabled: true, readyState: "live", stop: vi.fn(), id: "audio-1" };
  const videoTrack = { kind: "video", enabled: true, readyState: "live", stop: vi.fn(), id: "video-1" };
  const tracks = hasVideo ? [audioTrack, videoTrack] : [audioTrack];
  return {
    getTracks: () => tracks,
    getAudioTracks: () => [audioTrack],
    getVideoTracks: () => (hasVideo ? [videoTrack] : []),
  } as unknown as MediaStream;
}

function CallHarness() {
  const { startCall } = useCall();
  return (
    <div>
      <button
        type="button"
        onClick={() => void startCall({
          conversationId: "dm_test",
          peerId: "callee-uid",
          peerName: "@callee_user",
          peerProfile: {
            displayName: "Callee Member",
            username: "callee_user",
            profileAvatar: "🙂",
            createdAt: { toMillis: () => 1000 } as CallRecord["createdAt"],
            updatedAt: { toMillis: () => 1000 } as CallRecord["updatedAt"],
          },
          callType: "audio",
        })}
      >
        Start Voice
      </button>
      <button
        type="button"
        onClick={() => void startCall({
          conversationId: "dm_test",
          peerId: "callee-uid",
          peerName: "@callee_user",
          peerProfile: null,
          callType: "video",
        })}
      >
        Start Video
      </button>
      <CallHistoryPanel
        currentUserId={mocks.currentUser.uid}
        profiles={{}}
        profileNames={{ "callee-uid": "@callee_user" }}
        onOpenConversation={() => undefined}
        onBackToMessages={() => undefined}
      />
      <CallOverlay />
    </div>
  );
}

beforeEach(() => {
  vi.stubGlobal("MediaStream", class FakeMediaStream {
    private tracks: unknown[];
    constructor(tracks: unknown[] = []) { this.tracks = tracks; }
    getTracks() { return this.tracks; }
    getAudioTracks() { return this.tracks.filter((t) => (t as { kind?: string }).kind === "audio"); }
    getVideoTracks() { return this.tracks.filter((t) => (t as { kind?: string }).kind === "video"); }
  });
  mocks.currentUser = { uid: "caller-uid", displayName: "Caller", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
  mocks.phaseCallback = null;
  mocks.remoteStreamCallback = null;
  mocks.remoteParticipantStateCallback = null;
  mocks.androidAudioRouteListener = null;
  mocks.androidActiveCallActionListener = null;
  mocks.androidPipModeListener = null;
  mocks.androidBackgroundLifecycleListener = null;
  mocks.httpsCallableError = null;
  mocks.httpsCallableResult = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], turnConfigured: false };
  mocks.createCallRecord.mockClear();
  mocks.acceptCallRecord.mockClear();
  mocks.rejectCallRecord.mockClear();
  mocks.cancelCallRecord.mockClear();
  mocks.endCallRecord.mockClear();
  mocks.getCallRecord.mockReset();
  mocks.getCallRecord.mockResolvedValue(null);
  mocks.playCallTone.mockClear();
  mocks.androidNative = false;
  mocks.setAndroidCallAudioRoute.mockReset();
  mocks.setAndroidCallAudioRoute.mockResolvedValue(null);
  mocks.getAndroidCallAudioRouteState.mockReset();
  mocks.getAndroidCallAudioRouteState.mockResolvedValue(null);
  mocks.requestAndroidCallBluetoothPermission.mockReset();
  mocks.requestAndroidCallBluetoothPermission.mockResolvedValue(true);
  mocks.startOrUpdateAndroidCallService.mockClear();
  mocks.stopAndroidCallService.mockClear();
  mocks.setAndroidVideoPipEligible.mockClear();
  mocks.enterAndroidCallPictureInPicture.mockClear();
  mocks.findProfileById.mockReset();
  mocks.findProfileById.mockImplementation(async (uid: string) => ({
    displayName: uid === "callee-uid" ? "Callee Member" : "Caller Member",
    username: uid === "callee-uid" ? "callee_user" : "caller_user",
    profileAvatar: "🙂",
    createdAt: { toMillis: () => 1000 },
    updatedAt: { toMillis: () => 1000 },
  }));
  mocks.findConversationNickname.mockReset();
  mocks.findConversationNickname.mockResolvedValue("");
  mocks.ensureAndroidCallMediaPermissions.mockReset();
  mocks.ensureAndroidCallMediaPermissions.mockResolvedValue({ audioGranted: true, videoGranted: true, granted: true });
  mocks.showIncomingCallNotification.mockClear();
  mocks.clearCallNotification.mockClear();
  delete window.__caduxPendingCallIntent;
  delete window.__caduxPendingChatId;
  delete window.__caduxFocusComposerChatId;
  mocks.requestCallMedia.mockReset();
  mocks.requestCallMedia.mockImplementation(async (type: string) => createFakeStream(type === "video"));
  mocks.switchCamera.mockClear();
  mocks.setMicMuted.mockClear();
  mocks.setCameraEnabled.mockClear();
  mocks.sessionClose.mockClear();
});

describe("Calling domain & ICE security", () => {
  it("classifies call history statuses and formats durations accurately", () => {
    expect(classifyCallHistoryStatus({ callerId: "me", calleeId: "peer", status: "ended" }, "me")).toBe("outgoing");
    expect(classifyCallHistoryStatus({ callerId: "peer", calleeId: "me", status: "ended" }, "me")).toBe("incoming");
    expect(classifyCallHistoryStatus({ callerId: "peer", calleeId: "me", status: "missed" }, "me")).toBe("missed");
    expect(classifyCallHistoryStatus({ callerId: "peer", calleeId: "me", status: "cancelled" }, "me")).toBe("missed");
    expect(classifyCallHistoryStatus({ callerId: "me", calleeId: "peer", status: "cancelled" }, "me")).toBe("outgoing");
    expect(classifyCallHistoryStatus({ callerId: "me", calleeId: "peer", status: "rejected" }, "me")).toBe("rejected");

    expect(formatCallDuration(0)).toBe("0:00");
    expect(formatCallDuration(42)).toBe("0:42");
    expect(formatCallDuration(725)).toBe("12:05");
    expect(formatCallDuration(3730)).toBe("1:02:10");
    expect(formatCallDuration(-5)).toBe("0:00");
  });

  it("validates STUN/TURN URLs and falls back cleanly to STUN when TURN broker is unavailable", async () => {
    expect(parseStunServerUrls("")).toEqual(["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"]);
    expect(parseStunServerUrls("stun:stun.example.org:3478, https://evil.example")).toEqual(["stun:stun.example.org:3478"]);
    expect(sanitizeIceServers([
      { urls: "turns:turn.example.com:5349", username: "123:u", credential: "ephemeral" },
      { urls: "javascript:alert(1)", username: "bad" },
    ])).toEqual([{ urls: "turns:turn.example.com:5349", username: "123:u", credential: "ephemeral" }]);

    mocks.httpsCallableError = new Error("Functions unavailable on Spark");
    const resolved = await resolveIceServers(mocks.currentUser);
    expect(resolved.turnConfigured).toBe(false);
    expect(resolved.source).toBe("stun-only");
    expect(resolved.iceServers.length).toBeGreaterThanOrEqual(2);
  });

  it("maps denied permissions into clear actionable errors", () => {
    const denied = mapMediaPermissionError(new DOMException("Permission denied", "NotAllowedError"), "video");
    expect(denied.code).toBe("permission-denied");
    expect(denied.message).toContain("camera and microphone");

    const signalingDenied = mapMediaPermissionError(
      Object.assign(new Error("Missing or insufficient permissions."), {
        name: "FirebaseError",
        code: "permission-denied",
      }),
      "video",
    );
    expect(signalingDenied.code).toBe("signaling-denied");
    expect(signalingDenied.message).toContain("start or answer this call");
  });
});

describe("Calling UI, permissions, controls, and history", () => {
  it("does not request media on mount, starts video calls, supports controls, and records call history", async () => {
    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    expect(mocks.requestCallMedia).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Start Video" }));
    await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));
    expect(mocks.requestCallMedia).toHaveBeenCalledWith("video", "user");

    act(() => {
      mocks.phaseCallback?.("connected");
    });

    await waitFor(() => expect(screen.getByTestId("call-status-text")).toHaveTextContent("0:00"));

    fireEvent.click(screen.getByRole("button", { name: "Mute microphone" }));
    expect(mocks.setMicMuted).toHaveBeenCalledWith(true);

    fireEvent.click(screen.getByRole("button", { name: "Turn camera off" }));
    await waitFor(() => expect(mocks.setCameraEnabled).toHaveBeenCalledWith(false, "user"));
    expect(screen.getByRole("button", { name: "Switch camera" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Turn camera on" }));
    await waitFor(() => expect(mocks.setCameraEnabled).toHaveBeenCalledWith(true, "user"));
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch camera" })).toBeEnabled());

    fireEvent.click(screen.getByRole("button", { name: "Switch camera" }));
    await waitFor(() => expect(mocks.switchCamera).toHaveBeenCalledWith("environment"));
    expect(mocks.sessionClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "End call" }));
    await waitFor(() => expect(mocks.endCallRecord).toHaveBeenCalledTimes(1));
    expect(mocks.sessionClose).toHaveBeenCalledTimes(1);
  });

  it("rings before waiting for local media, camera discovery, or audio-route setup", async () => {
    let finishLocalMedia!: (stream: MediaStream) => void;
    let finishCameraDiscovery!: (canSwitch: boolean) => void;
    let finishAudioRoute!: (state: null) => void;
    mocks.requestCallMedia.mockImplementationOnce(() => new Promise((resolve) => {
      finishLocalMedia = resolve;
    }));
    mocks.canSwitchCamera.mockImplementationOnce(() => new Promise((resolve) => {
      finishCameraDiscovery = resolve;
    }));
    mocks.setAndroidCallAudioRoute.mockImplementationOnce(() => new Promise((resolve) => {
      finishAudioRoute = resolve;
    }));

    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Start Video" }));

    await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));
    expect(screen.getByTestId("call-status-text")).toHaveTextContent("Ringing…");
    expect(mocks.requestCallMedia).toHaveBeenCalledTimes(1);
    expect(mocks.canSwitchCamera).not.toHaveBeenCalled();
    expect(mocks.setAndroidCallAudioRoute).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishLocalMedia(createFakeStream(true));
      finishAudioRoute(null);
    });
    await waitFor(() => expect(mocks.canSwitchCamera).toHaveBeenCalledTimes(1));
    await act(async () => {
      finishCameraDiscovery(true);
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch camera" })).toBeEnabled());
  });

  it("shows permission guidance on denial without creating a ringing call record", async () => {
    mocks.requestCallMedia.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Start Video" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/camera and microphone access/i));
    expect(mocks.createCallRecord).toHaveBeenCalledTimes(1);
    expect(mocks.endCallRecord).toHaveBeenCalledWith(expect.any(String), "failed", 0, "permission-denied");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("renders incoming call alerts with Accept and Reject controls and displays call history entries", async () => {
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    const nowTs = { toMillis: () => Date.now() };
    act(() => {
      mocks.callsCallback?.([
        {
          id: "call-incoming-01",
          conversationId: "dm_test",
          callerId: "caller-uid",
          calleeId: "callee-uid",
          participantIds: ["caller-uid", "callee-uid"],
          callType: "audio",
          status: "ringing",
          offer: { type: "offer", sdp: "v=0\r\n" },
          answer: null,
          createdAt: nowTs as CallRecord["createdAt"],
          answeredAt: null,
          endedAt: null,
          durationSec: 0,
          updatedAt: nowTs as CallRecord["updatedAt"],
        },
        {
          id: "call-past-01",
          conversationId: "dm_test",
          callerId: "caller-uid",
          calleeId: "callee-uid",
          participantIds: ["caller-uid", "callee-uid"],
          callType: "video",
          status: "missed",
          offer: { type: "offer", sdp: "v=0\r\n" },
          answer: null,
          createdAt: nowTs as CallRecord["createdAt"],
          answeredAt: null,
          endedAt: nowTs as CallRecord["endedAt"],
          durationSec: 0,
          updatedAt: nowTs as CallRecord["updatedAt"],
        },
      ]);
    });

    await waitFor(() => expect(screen.getByRole("alertdialog", { name: "Incoming call" })).toBeInTheDocument());
    expect(screen.getByText("Incoming voice call")).toBeInTheDocument();
    expect(screen.getByRole("list", { name: "Call history" })).toHaveTextContent("Missed");

    fireEvent.click(screen.getByRole("button", { name: "Decline call" }));
    await waitFor(() => expect(mocks.rejectCallRecord).toHaveBeenCalledWith("call-incoming-01", "rejected"));
    expect(mocks.requestCallMedia).not.toHaveBeenCalled();
  });

  it("defers incoming ringtone to native RingtoneManager on Android and handles cold-start accept/message intents once", async () => {
    mocks.androidNative = true;
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    const nowTs = { toMillis: () => Date.now() };
    const coldCall: CallRecord = {
      id: "call-cold-01",
      conversationId: "dm_cold",
      callerId: "caller-uid",
      calleeId: "callee-uid",
      participantIds: ["caller-uid", "callee-uid"],
      callType: "audio",
      status: "ringing",
      offer: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
      answer: null,
      createdAt: nowTs as CallRecord["createdAt"],
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      updatedAt: nowTs as CallRecord["updatedAt"],
    };
    mocks.getCallRecord.mockResolvedValue(coldCall);

    // Cold-start Accept intent queued on window before React mounts
    window.__caduxPendingCallIntent = {
      callId: "call-cold-01",
      conversationId: "dm_cold",
      action: "accept",
    };

    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    await waitFor(() => expect(mocks.acceptCallRecord).toHaveBeenCalledTimes(1));
    expect(mocks.clearCallNotification).toHaveBeenCalledWith("call-cold-01");
    expect(mocks.playCallTone).not.toHaveBeenCalled();

    // Duplicate accept intent for the same callId must be ignored
    act(() => {
      window.dispatchEvent(new CustomEvent("cadux:open-call", {
        detail: { callId: "call-cold-01", conversationId: "dm_cold", action: "accept" },
      }));
    });
    expect(mocks.acceptCallRecord).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "End call" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /call with/i })).not.toBeInTheDocument());

    // Incoming call ringing update skips WebAudio ringtone on Android native
    act(() => {
      mocks.callsCallback?.([{
        ...coldCall,
        id: "call-ring-android",
        status: "ringing",
      }]);
    });
    await waitFor(() => expect(mocks.showIncomingCallNotification).toHaveBeenCalledWith(expect.objectContaining({
      callId: "call-ring-android",
      conversationId: "dm_cold",
      callType: "audio",
    })));
    expect(mocks.playCallTone).not.toHaveBeenCalled();

    // Message quick-reply intent rejects ringing call and dispatches cadux:open-chat with focusComposer=true
    const openChatEvents: unknown[] = [];
    const onOpenChat = (event: Event) => {
      openChatEvents.push((event as CustomEvent).detail);
    };
    window.addEventListener("cadux:open-chat", onOpenChat);
    mocks.getCallRecord.mockResolvedValue({ ...coldCall, id: "call-msg-01" });

    act(() => {
      window.dispatchEvent(new CustomEvent("cadux:open-call", {
        detail: { callId: "call-msg-01", conversationId: "dm_cold", action: "message" },
      }));
    });

    await waitFor(() => expect(mocks.rejectCallRecord).toHaveBeenCalledWith("call-msg-01"));
    await waitFor(() => expect(openChatEvents).toEqual([{ conversationId: "dm_cold", focusComposer: true }]));
    expect(window.__caduxFocusComposerChatId).toBe("dm_cold");
    window.removeEventListener("cadux:open-chat", onOpenChat);
  });

  it("keeps notification and ringtone stable when caller profile resolves asynchronously", async () => {
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    const stopToneSpy = vi.fn();
    mocks.playCallTone.mockImplementation(() => stopToneSpy);

    let resolveProfile!: (value: {
      displayName: string;
      username: string;
      profileAvatar: string;
      googlePhotoUrl?: string;
      createdAt: { toMillis: () => number };
      updatedAt: { toMillis: () => number };
    }) => void;
    mocks.findProfileById.mockImplementationOnce(() => new Promise((resolve) => {
      resolveProfile = resolve;
    }));

    const callRecord: CallRecord = {
      id: "call-stable-notif-01",
      conversationId: "dm_stable",
      callerId: "caller-uid",
      calleeId: "callee-uid",
      participantIds: ["caller-uid", "callee-uid"],
      callType: "audio",
      status: "ringing",
      offer: { type: "offer", sdp: "v=0\r\n" },
      answer: null,
      createdAt: { toMillis: () => Date.now() } as CallRecord["createdAt"],
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      updatedAt: { toMillis: () => Date.now() } as CallRecord["updatedAt"],
    };

    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    act(() => {
      mocks.callsCallback?.([callRecord]);
    });
    await waitFor(() => expect(mocks.playCallTone).toHaveBeenCalledTimes(1));
    expect(stopToneSpy).not.toHaveBeenCalled();

    // Resolve caller profile metadata afterwards — must update banner text without restarting ringtone.
    await act(async () => {
      resolveProfile({
        displayName: "Updated Caller",
        username: "updated_caller",
        profileAvatar: "🦊",
        googlePhotoUrl: "https://lh3.googleusercontent.com/a/updated-photo",
        createdAt: { toMillis: () => 1000 },
        updatedAt: { toMillis: () => 2000 },
      });
    });

    await waitFor(() => expect(screen.getByRole("alertdialog", { name: "Incoming call" })).toHaveTextContent("@updated_caller"));
    expect(mocks.playCallTone).toHaveBeenCalledTimes(1);
    expect(stopToneSpy).not.toHaveBeenCalled();
    expect(mocks.clearCallNotification).not.toHaveBeenCalled();

    // Android notification stability: unrelated call updates must not clear or re-trigger notification.
    mocks.androidNative = true;
    mocks.playCallTone.mockClear();
    mocks.showIncomingCallNotification.mockClear();
    mocks.clearCallNotification.mockClear();

    let resolveAndroidProfile!: (value: {
      displayName: string;
      username: string;
      profileAvatar: string;
      createdAt: { toMillis: () => number };
      updatedAt: { toMillis: () => number };
    }) => void;
    mocks.findProfileById.mockImplementationOnce(() => new Promise((resolve) => {
      resolveAndroidProfile = resolve;
    }));

    act(() => {
      mocks.callsCallback?.([{
        ...callRecord,
        id: "call-stable-android-02",
        callerId: "caller-2",
      }]);
    });

    await waitFor(() => expect(mocks.showIncomingCallNotification).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveAndroidProfile({
        displayName: "Android Caller",
        username: "android_caller",
        profileAvatar: "🦉",
        createdAt: { toMillis: () => 1000 },
        updatedAt: { toMillis: () => 2000 },
      });
    });
    act(() => {
      mocks.callsCallback?.([{
        ...callRecord,
        id: "call-stable-android-02",
        callerId: "caller-2",
        createdAt: { toMillis: () => Date.now() } as CallRecord["createdAt"],
      }]);
    });

    expect(mocks.showIncomingCallNotification).toHaveBeenCalledTimes(1);
    expect(mocks.clearCallNotification).not.toHaveBeenCalledWith("call-stable-android-02");

    // Genuine rejection clears the incoming notification.
    act(() => {
      mocks.callsCallback?.([{
        ...callRecord,
        id: "call-stable-android-02",
        callerId: "caller-2",
        status: "rejected",
      }]);
    });
    await waitFor(() => expect(mocks.clearCallNotification).toHaveBeenCalledWith("call-stable-android-02"));
  });

  it("blocks rapid duplicate Accept clicks, protects ongoing calls, and releases guard after errors", async () => {
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    const nowTs = { toMillis: () => Date.now() };
    const callOne: CallRecord = {
      id: "call-race-01",
      conversationId: "dm_race",
      callerId: "caller-uid",
      calleeId: "callee-uid",
      participantIds: ["caller-uid", "callee-uid"],
      callType: "audio",
      status: "ringing",
      offer: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
      answer: null,
      createdAt: nowTs as CallRecord["createdAt"],
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      updatedAt: nowTs as CallRecord["updatedAt"],
    };

    let rejectFirstMedia!: (err: Error) => void;
    let resolveSecondMedia!: (stream: MediaStream) => void;
    mocks.requestCallMedia
      .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirstMedia = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveSecondMedia = resolve; }));

    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    act(() => {
      mocks.callsCallback?.([callOne]);
    });
    const acceptBtn = await screen.findByRole("button", { name: "Accept call" });

    // Rapid double click during pending media permission must produce only ONE attempt.
    fireEvent.click(acceptBtn);
    fireEvent.click(acceptBtn);
    await waitFor(() => expect(mocks.requestCallMedia).toHaveBeenCalledTimes(1));

    // Reject first attempt -> guard releases so user can retry cleanly.
    await act(async () => {
      rejectFirstMedia(new DOMException("Permission denied", "NotAllowedError"));
    });
    const tryAgainBtn = await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(tryAgainBtn);
    await waitFor(() => expect(mocks.requestCallMedia).toHaveBeenCalledTimes(2));

    // Concurrent incoming call accept intent for a different call must NOT overwrite active call-race-01.
    const secondCall: CallRecord = { ...callOne, id: "call-race-02", callerId: "caller-2" };
    mocks.getCallRecord.mockResolvedValue(secondCall);
    act(() => {
      window.dispatchEvent(new CustomEvent("cadux:open-call", {
        detail: { callId: "call-race-02", conversationId: "dm_other", action: "accept" },
      }));
    });
    expect(mocks.requestCallMedia).toHaveBeenCalledTimes(2);

    await act(async () => {
      resolveSecondMedia(createFakeStream(false));
    });
    await waitFor(() => expect(mocks.acceptCallRecord).toHaveBeenCalledTimes(1));
    expect(mocks.acceptCallRecord).toHaveBeenCalledWith("call-race-01", expect.anything());
  });

  it("expires ringing incoming calls after CALL_RING_TIMEOUT_MS, handles stale calls on resume, and keeps accepted calls alive", async () => {
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    const stopToneSpy = vi.fn();
    mocks.playCallTone.mockImplementation(() => stopToneSpy);

    vi.useFakeTimers();
    try {
      const startTime = 1_700_000_000_000;
      vi.setSystemTime(startTime);

      render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

      // 1. Fresh incoming call expires automatically after CALL_RING_TIMEOUT_MS without callHistory re-emitting.
      act(() => {
        mocks.callsCallback?.([{
          id: "call-expire-01",
          conversationId: "dm_exp",
          callerId: "caller-uid",
          calleeId: "callee-uid",
          participantIds: ["caller-uid", "callee-uid"],
          callType: "audio",
          status: "ringing",
          offer: { type: "offer", sdp: "v=0\r\n" },
          answer: null,
          createdAt: { toMillis: () => startTime } as CallRecord["createdAt"],
          answeredAt: null,
          endedAt: null,
          durationSec: 0,
          updatedAt: { toMillis: () => startTime } as CallRecord["updatedAt"],
        }]);
      });

      expect(screen.getByRole("alertdialog", { name: "Incoming call" })).toBeInTheDocument();
      expect(mocks.playCallTone).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(CALL_RING_TIMEOUT_MS);
      });

      expect(screen.queryByRole("alertdialog", { name: "Incoming call" })).not.toBeInTheDocument();
      expect(stopToneSpy).toHaveBeenCalled();

      // 2. Stale ringing call received on app resume is immediately ignored.
      act(() => {
        mocks.callsCallback?.([{
          id: "call-stale-resume",
          conversationId: "dm_exp",
          callerId: "caller-uid",
          calleeId: "callee-uid",
          participantIds: ["caller-uid", "callee-uid"],
          callType: "audio",
          status: "ringing",
          offer: { type: "offer", sdp: "v=0\r\n" },
          answer: null,
          createdAt: { toMillis: () => Date.now() - CALL_RING_TIMEOUT_MS - 1000 } as CallRecord["createdAt"],
          answeredAt: null,
          endedAt: null,
          durationSec: 0,
          updatedAt: { toMillis: () => Date.now() } as CallRecord["updatedAt"],
        }]);
      });
      expect(screen.queryByRole("alertdialog", { name: "Incoming call" })).not.toBeInTheDocument();

      // 3. Accepted call must NEVER be expired by incoming ring timer.
      const now2 = Date.now();
      act(() => {
        mocks.callsCallback?.([{
          id: "call-keep-accepted",
          conversationId: "dm_exp",
          callerId: "caller-uid",
          calleeId: "callee-uid",
          participantIds: ["caller-uid", "callee-uid"],
          callType: "audio",
          status: "ringing",
          offer: { type: "offer", sdp: "v=0\r\n" },
          answer: null,
          createdAt: { toMillis: () => now2 } as CallRecord["createdAt"],
          answeredAt: null,
          endedAt: null,
          durationSec: 0,
          updatedAt: { toMillis: () => now2 } as CallRecord["updatedAt"],
        }]);
      });

      fireEvent.click(screen.getByRole("button", { name: "Accept call" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();

      act(() => {
        vi.advanceTimersByTime(CALL_RING_TIMEOUT_MS + 5_000);
      });
      expect(screen.getByRole("dialog")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("handles caller cancellation and answered-elsewhere mid-acceptance cleanly and stops acquired media tracks without leaks", async () => {
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    const nowTs = { toMillis: () => Date.now() };
    const incomingVideoCall: CallRecord = {
      id: "call-cancel-mid-accept",
      conversationId: "dm_cancel",
      callerId: "caller-uid",
      calleeId: "callee-uid",
      participantIds: ["caller-uid", "callee-uid"],
      callType: "video",
      status: "ringing",
      offer: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
      answer: null,
      createdAt: nowTs as CallRecord["createdAt"],
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      updatedAt: nowTs as CallRecord["updatedAt"],
    };

    const acquiredStream = createFakeStream(true);
    const audioStopSpy = acquiredStream.getAudioTracks()[0].stop as ReturnType<typeof vi.fn>;
    const videoStopSpy = acquiredStream.getVideoTracks()[0].stop as ReturnType<typeof vi.fn>;

    let resolveMedia!: (stream: MediaStream) => void;
    mocks.requestCallMedia.mockImplementationOnce(() => new Promise((resolve) => {
      resolveMedia = resolve;
    }));

    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    act(() => {
      mocks.callsCallback?.([incomingVideoCall]);
    });

    fireEvent.click(await screen.findByRole("button", { name: "Accept call" }));
    await waitFor(() => expect(mocks.callDocCallback).not.toBeNull());

    // Caller cancels while device is obtaining media permissions/stream.
    act(() => {
      mocks.callDocCallback?.({ ...incomingVideoCall, status: "cancelled" });
    });

    await act(async () => {
      resolveMedia(acquiredStream);
    });

    await waitFor(() => expect(screen.getByTestId("call-status-text")).toHaveTextContent("Caller cancelled the call."));
    expect(mocks.acceptCallRecord).not.toHaveBeenCalled();
    expect(audioStopSpy).toHaveBeenCalled();
    expect(videoStopSpy).toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("alertdialog", { name: "Incoming call" })).not.toBeInTheDocument();

    // Answered-elsewhere race right at acceptCallRecord write shows accurate status instead of permission error.
    const secondStream = createFakeStream(false);
    const secondAudioStop = secondStream.getAudioTracks()[0].stop as ReturnType<typeof vi.fn>;
    mocks.requestCallMedia.mockResolvedValueOnce(secondStream);
    mocks.acceptCallRecord.mockRejectedValueOnce(
      Object.assign(new Error("Missing or insufficient permissions."), { name: "FirebaseError", code: "permission-denied" }),
    );
    const answeredElsewhereCall: CallRecord = { ...incomingVideoCall, id: "call-answered-elsewhere", callType: "audio" };
    mocks.getCallRecord
      .mockResolvedValueOnce(answeredElsewhereCall)
      .mockResolvedValueOnce(answeredElsewhereCall)
      .mockResolvedValueOnce({ ...answeredElsewhereCall, status: "accepted" });

    act(() => {
      mocks.callsCallback?.([answeredElsewhereCall]);
    });
    fireEvent.click(await screen.findByRole("button", { name: "Accept call" }));

    await waitFor(() => expect(screen.getByTestId("call-status-text")).toHaveTextContent("This call was answered on another device."));
    expect(secondAudioStop).toHaveBeenCalled();
  });

  it("orders subscribeUserCalls by createdAt desc before limit(50) so older calls cannot hide new incoming calls", async () => {
    const queryConstraints: unknown[] = [];
    vi.resetModules();
    vi.doMock("firebase/firestore", () => ({
      collection: (_db: unknown, path: string) => ({ path }),
      doc: vi.fn(),
      getDoc: vi.fn(),
      getDocFromServer: vi.fn(),
      limit: (count: number) => ({ kind: "limit", count }),
      onSnapshot: vi.fn(() => vi.fn()),
      orderBy: (...args: unknown[]) => ({ kind: "orderBy", args }),
      query: (_ref: unknown, ...constraints: unknown[]) => {
        queryConstraints.push(...constraints);
        return { constraints };
      },
      serverTimestamp: vi.fn(),
      setDoc: vi.fn(),
      updateDoc: vi.fn(),
      where: (...args: unknown[]) => ({ kind: "where", args }),
    }));
    vi.doMock("../../src/firebase/client", () => ({
      requireFirestore: () => ({ name: "mock-db" }),
    }));
    vi.doUnmock("../../src/calls/callSignaling");

    const { subscribeUserCalls: realSubscribeUserCalls } = await import("../../src/calls/callSignaling");
    const unsub = realSubscribeUserCalls("user-order-check", vi.fn(), vi.fn());
    unsub();

    expect(queryConstraints).toEqual([
      { kind: "where", args: ["participantIds", "array-contains", "user-order-check"] },
      { kind: "orderBy", args: ["createdAt", "desc"] },
      { kind: "limit", count: 50 },
    ]);
  });

  it("renders full-screen voice call UI, keeps one invariant remote audio element across minimize/restore, and cleans up srcObject", async () => {
    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Start Voice" }));
    await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));

    const stage = screen.getByTestId("call-stage");
    expect(stage).toHaveClass("is-audio");
    expect(stage.parentElement).toHaveClass("call-modal-backdrop", "is-audio");
    expect(stage).toHaveTextContent("Callee Member");
    expect(screen.getByTestId("call-status-text")).toHaveTextContent("Ringing…");
    expect(screen.getByRole("button", { name: "End call" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Message caller" })).toBeInTheDocument();

    const remoteStream = createFakeStream(false);
    act(() => {
      mocks.remoteStreamCallback?.(remoteStream);
      mocks.phaseCallback?.("connected");
    });

    await waitFor(() => expect(screen.getByTestId("call-status-text")).toHaveTextContent("0:00"));
    expect(stage).toHaveTextContent("Connected");

    // Unsupported browser exposes an honest disabled System default output rather than fake mute toggling.
    const defaultOutputBtn = screen.getByRole("button", { name: "Audio output: System default" });
    expect(defaultOutputBtn).toBeDisabled();
    expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: System default");

    const audioElsBeforeMinimize = screen.getAllByTestId("call-remote-audio") as HTMLAudioElement[];
    expect(audioElsBeforeMinimize).toHaveLength(1);
    const audioEl = audioElsBeforeMinimize[0];
    expect(audioEl.muted).toBe(false);
    expect(audioEl.srcObject).not.toBeNull();

    // Minimize via More menu -> audio element stays the exact same mounted node (zero restart/duplication).
    fireEvent.click(screen.getByRole("button", { name: "More call actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Minimize call" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Return to call" })).toBeInTheDocument());
    expect(screen.queryByTestId("call-stage")).not.toBeInTheDocument();

    const audioElsMinimized = screen.getAllByTestId("call-remote-audio") as HTMLAudioElement[];
    expect(audioElsMinimized).toHaveLength(1);
    expect(audioElsMinimized[0]).toBe(audioEl);
    expect(audioEl.srcObject).not.toBeNull();

    // Restore full-screen stage -> audio element still identical.
    fireEvent.click(screen.getByRole("button", { name: "Return to call" }));
    await waitFor(() => expect(screen.getByTestId("call-stage")).toHaveClass("is-audio"));
    expect(screen.getAllByTestId("call-remote-audio")[0]).toBe(audioEl);

    // Remote termination clears srcObject cleanly while ended dialog remains visible.
    const endedTs = { toMillis: () => Date.now() };
    act(() => {
      mocks.callDocCallback?.({
        id: "call-001",
        conversationId: "dm_test",
        participantIds: ["caller-uid", "callee-uid"],
        callerId: "caller-uid",
        calleeId: "callee-uid",
        callType: "audio",
        status: "ended",
        offer: { type: "offer", sdp: "v=0" },
        answer: null,
        createdAt: endedTs as CallRecord["createdAt"],
        answeredAt: endedTs as CallRecord["answeredAt"],
        endedAt: endedTs as CallRecord["endedAt"],
        durationSec: 5,
        updatedAt: endedTs as CallRecord["updatedAt"],
        endReason: "hangup",
      });
    });

    await waitFor(() => expect(screen.getByTestId("call-status-text")).toHaveTextContent("Call ended."));
    expect(audioEl.srcObject).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("call-remote-audio")).not.toBeInTheDocument();
  });

  it("keeps remote video element strictly muted during video calls so audio plays from only one sink", async () => {
    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Start Video" }));
    await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));

    const remoteAvStream = createFakeStream(true);
    act(() => {
      mocks.remoteStreamCallback?.(remoteAvStream);
      mocks.phaseCallback?.("connected");
    });

    const remoteAudio = screen.getByTestId("call-remote-audio") as HTMLAudioElement;
    const remoteVideo = screen.getByTestId("call-remote-video") as HTMLVideoElement;

    await waitFor(() => expect(remoteAudio.srcObject).not.toBeNull());
    expect(remoteAudio.muted).toBe(false);
    expect(remoteVideo.muted).toBe(true);
    expect(remoteVideo.defaultMuted).toBe(true);
    expect(screen.getAllByTestId("call-remote-audio")).toHaveLength(1);
  });

  it("enumerates permitted Web setSinkId outputs, switches sink honestly, and falls back when a device disconnects", async () => {
    const originalMediaDevices = navigator.mediaDevices;
    const originalSetSinkId = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, "setSinkId");
    const listeners = new Set<() => void>();
    let currentDevices: Array<{ kind: string; deviceId: string; label: string }> = [
      { kind: "audiooutput", deviceId: "default", label: "System default" },
      { kind: "audiooutput", deviceId: "bt-buds-1", label: "Bluetooth Earbuds" },
    ];
    const setSinkMock = vi.fn(async function (this: HTMLMediaElement & { sinkId?: string }, sinkId: string) {
      this.sinkId = sinkId;
    });

    Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", {
      configurable: true,
      writable: true,
      value: setSinkMock,
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        enumerateDevices: vi.fn(async () => currentDevices),
        addEventListener: vi.fn((event: string, fn: () => void) => {
          if (event === "devicechange") listeners.add(fn);
        }),
        removeEventListener: vi.fn((event: string, fn: () => void) => {
          if (event === "devicechange") listeners.delete(fn);
        }),
      },
    });

    try {
      render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

      fireEvent.click(screen.getByRole("button", { name: "Start Voice" }));
      await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));
      act(() => {
        mocks.phaseCallback?.("connected");
      });

      const chooseBtn = await screen.findByRole("button", { name: "Choose audio output" });
      fireEvent.click(chooseBtn);
      const budsOption = await screen.findByRole("menuitemradio", { name: "Bluetooth Earbuds" });
      fireEvent.click(budsOption);

      await waitFor(() => expect(setSinkMock).toHaveBeenCalledWith("bt-buds-1"));
      await waitFor(() => expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: Bluetooth Earbuds"));

      // Rejecting setSinkId shows an honest error without claiming the failing device became active.
      setSinkMock.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
      fireEvent.click(screen.getByRole("button", { name: "Choose audio output" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "System default" }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/denied permission to switch/i));
      expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: Bluetooth Earbuds");

      // Unplugging the selected Bluetooth device emits devicechange and falls back cleanly to system default.
      currentDevices = [{ kind: "audiooutput", deviceId: "default", label: "System default" }];
      act(() => {
        for (const cb of listeners) cb();
      });

      await waitFor(() => expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: System default"));
      expect(screen.getByRole("alert")).toHaveTextContent(/disconnected/i);
    } finally {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: originalMediaDevices });
      if (originalSetSinkId) {
        Object.defineProperty(HTMLMediaElement.prototype, "setSinkId", originalSetSinkId);
      } else {
        delete (HTMLMediaElement.prototype as unknown as { setSinkId?: unknown }).setSinkId;
      }
    }
  });

  it("handles Android multi-route audio selection, Bluetooth permission denial, honest fallback, and hotplug updates", async () => {
    mocks.androidNative = true;
    const baseRoutes = [
      { id: "bluetooth", kind: "bluetooth", label: "Pixel Buds Pro" },
      { id: "wired", kind: "wired", label: "USB-C Headset" },
      { id: "speaker", kind: "speaker", label: "Speaker" },
      { id: "earpiece", kind: "earpiece", label: "Earpiece" },
    ];
    mocks.getAndroidCallAudioRouteState.mockResolvedValue({
      active: true,
      selectedRoute: "earpiece",
      speaker: false,
      availableRoutes: baseRoutes,
      bluetoothPermissionGranted: false,
    });
    mocks.setAndroidCallAudioRoute.mockImplementation(async (rawOpts: unknown) => {
      const opts = (rawOpts && typeof rawOpts === "object" ? rawOpts : {}) as { route?: string; active?: boolean };
      if (opts.active === false) {
        return { active: false, selectedRoute: "earpiece", speaker: false, availableRoutes: [], bluetoothPermissionGranted: true };
      }
      if (opts.route === "wired") {
        // Honest fallback test: caller asked for wired, OS settled on speaker.
        return {
          active: true,
          selectedRoute: "speaker",
          speaker: true,
          availableRoutes: [
            { id: "speaker", kind: "speaker", label: "Speaker" },
            { id: "earpiece", kind: "earpiece", label: "Earpiece" },
          ],
          bluetoothPermissionGranted: true,
        };
      }
      const route = opts.route === "bluetooth" ? "bluetooth" : opts.route === "speaker" ? "speaker" : "earpiece";
      return {
        active: true,
        selectedRoute: route,
        speaker: route === "speaker",
        availableRoutes: baseRoutes,
        bluetoothPermissionGranted: route === "bluetooth" ? true : false,
      };
    });

    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Start Voice" }));
    await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));
    act(() => {
      mocks.phaseCallback?.("connected");
    });
    await waitFor(() => expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: Earpiece"));

    // Denied Bluetooth permission must refuse to pretend Bluetooth is selected.
    mocks.requestAndroidCallBluetoothPermission.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole("button", { name: "Choose audio output" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Pixel Buds Pro" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/Nearby devices permission/i));
    expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: Earpiece");

    // Granting permission allows switching to Bluetooth and updates badge honestly.
    mocks.requestAndroidCallBluetoothPermission.mockResolvedValueOnce(true);
    fireEvent.click(screen.getByRole("button", { name: "Choose audio output" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Pixel Buds Pro" }));
    await waitFor(() => expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: Pixel Buds Pro"));

    // Hardware disconnect / fallback from Android reports the actual selected route instead of lying.
    fireEvent.click(screen.getByRole("button", { name: "Choose audio output" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "USB-C Headset" }));
    await waitFor(() => expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: Speaker"));
    expect(screen.getByRole("alert")).toHaveTextContent(/using speaker/i);

    // Hotplug event from Android synchronizes UI immediately.
    act(() => {
      mocks.androidAudioRouteListener?.({
        active: true,
        selectedRoute: "wired",
        speaker: false,
        availableRoutes: baseRoutes,
        bluetoothPermissionGranted: true,
      });
    });
    await waitFor(() => expect(screen.getByTestId("call-audio-route-badge")).toHaveTextContent("Audio: USB-C Headset"));
  });

  it("supports full-screen video fit modes, remote camera/mic sync, draggable bounded PiP, and auto-hiding HUD", async () => {
    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Start Video" }));
    await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));

    const remoteVideoStream = createFakeStream(true);
    act(() => {
      mocks.remoteStreamCallback?.(remoteVideoStream);
      mocks.phaseCallback?.("connected");
    });

    const stage = screen.getByTestId("call-stage");
    expect(stage).toHaveClass("is-video");
    const remoteVideo = screen.getByTestId("call-remote-video");
    expect(remoteVideo).toHaveClass("is-cover", "is-ready");

    // Toggle fit mode Cover <-> Contain without losing stream or aspect integrity.
    fireEvent.click(screen.getByRole("button", { name: "Fit full video in frame" }));
    expect(remoteVideo).toHaveClass("is-contain");
    fireEvent.click(screen.getByRole("button", { name: "Fill screen with video" }));
    expect(remoteVideo).toHaveClass("is-cover");

    // Synchronize remote participant mic muted + camera off state -> replaces video with camera-off placeholder cleanly.
    act(() => {
      mocks.remoteParticipantStateCallback?.({
        micMuted: true,
        cameraEnabled: false,
        stateSynced: true,
      });
    });
    expect(screen.getByTestId("call-peer-mic-muted")).toHaveTextContent("Peer muted");
    expect(screen.getByTestId("call-remote-placeholder")).toHaveTextContent(/camera is off/i);
    expect(remoteVideo).not.toHaveClass("is-ready");

    // Restore remote camera and check local PiP clamping + resize button + auto-hiding HUD.
    act(() => {
      mocks.remoteParticipantStateCallback?.({
        micMuted: false,
        cameraEnabled: true,
        stateSynced: true,
      });
    });
    expect(screen.queryByTestId("call-peer-mic-muted")).not.toBeInTheDocument();
    expect(remoteVideo).toHaveClass("is-ready");

    expect(clampPipGeometry({ left: -80, top: 2000, width: 420 }, 400, 800, true)).toEqual({
      left: 12,
      top: 380,
      width: 228,
    });

    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(stage);
      act(() => {
        vi.advanceTimersByTime(4300);
      });
      expect(stage).toHaveClass("is-hud-hidden");
      expect(screen.getByRole("button", { name: "End call" })).toHaveClass("is-end-persistent");

      fireEvent.pointerDown(stage);
      expect(stage).not.toHaveClass("is-hud-hidden");
    } finally {
      vi.useRealTimers();
    }

    fireEvent.click(screen.getByRole("button", { name: "End call" }));
  });

  it("handles Message on web incoming alerts, busy-rejects simultaneous incoming calls, and validates ?callId= deep links", async () => {
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    const nowTs = { toMillis: () => Date.now() };
    const callOne: CallRecord = {
      id: "call-first-01",
      conversationId: "dm_one",
      callerId: "caller-uid",
      calleeId: "callee-uid",
      participantIds: ["caller-uid", "callee-uid"],
      callType: "audio",
      status: "ringing",
      offer: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
      answer: null,
      createdAt: nowTs as CallRecord["createdAt"],
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      updatedAt: nowTs as CallRecord["updatedAt"],
    };
    const callTwo: CallRecord = {
      ...callOne,
      id: "call-second-busy",
      conversationId: "dm_two",
    };

    const openChatDetails: unknown[] = [];
    const onOpenChat = (event: Event) => openChatDetails.push((event as CustomEvent).detail);
    window.addEventListener("cadux:open-chat", onOpenChat);

    render(
      <MemoryRouter initialEntries={["/app/chat?callId=call-stale-99"]}>
        <CallProvider>
          <CallHarness />
        </CallProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(mocks.getCallRecord).toHaveBeenCalledWith("call-stale-99"));

    // 1. Web Message action declines call and focuses chat composer cleanly.
    act(() => {
      mocks.callsCallback?.([callOne]);
    });
    const messageBtn = await screen.findByRole("button", { name: "Message caller" });
    fireEvent.click(messageBtn);
    await waitFor(() => expect(mocks.rejectCallRecord).toHaveBeenCalledWith("call-first-01", "rejected"));
    expect(openChatDetails).toContainEqual({ conversationId: "dm_one", focusComposer: true });
    window.removeEventListener("cadux:open-chat", onOpenChat);

    // 2. While connected on callOne, a second simultaneous incoming call is auto-rejected as busy without overwriting active call.
    mocks.getCallRecord.mockResolvedValue(callOne);
    fireEvent.click(await screen.findByRole("button", { name: "Accept call" }));
    await waitFor(() => expect(mocks.acceptCallRecord).toHaveBeenCalledWith("call-first-01", expect.anything()));
    act(() => {
      mocks.phaseCallback?.("connected");
      mocks.callsCallback?.([callOne, callTwo]);
    });

    await waitFor(() => expect(mocks.rejectCallRecord).toHaveBeenCalledWith("call-second-busy", "busy"));
    expect(screen.getByTestId("call-stage")).toBeInTheDocument();
    expect(screen.getByTestId("call-status-text")).toHaveTextContent("0:00");
  });

  it("preserves active call on public routes cleanly and coordinates Android FGS, PiP, and background video pause", async () => {
    mocks.androidNative = true;

    function SwitchRouteHarness() {
      const location = useLocation();
      const navigate = useNavigate();
      const onPublic = !location.pathname.startsWith("/app");
      const { startCall, activeCall } = useCall();
      return (
        <div>
          <button
            type="button"
            onClick={() => void startCall({
              conversationId: "dm_test",
              peerId: "callee-uid",
              peerName: "@callee_user",
              peerProfile: null,
              callType: "video",
            })}
          >
            Start Android Video
          </button>
          <button type="button" onClick={() => navigate(onPublic ? "/app/chat" : "/terms")}>
            {onPublic ? "Go App" : "Go Terms"}
          </button>
          <span data-testid="call-camera-state">{activeCall?.cameraEnabled ? "on" : "off"}</span>
          <CallOverlay publicRoute={onPublic} />
        </div>
      );
    }

    render(
      <MemoryRouter initialEntries={["/app/chat"]}>
        <CallProvider>
          <SwitchRouteHarness />
        </CallProvider>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Start Android Video" }));
    await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.startOrUpdateAndroidCallService).toHaveBeenCalled());
    expect(mocks.setAndroidVideoPipEligible).toHaveBeenCalledWith(true);

    act(() => {
      mocks.phaseCallback?.("connected");
    });

    const audioEl = screen.getByTestId("call-remote-audio") as HTMLAudioElement;

    // Navigating to /terms during active call preserves the exact <audio> node inside minimized public-route pill.
    fireEvent.click(screen.getByRole("button", { name: "Go Terms" }));
    await waitFor(() => expect(screen.getByRole("region", { name: "Ongoing call" })).toHaveClass("is-public-route"));
    expect(screen.queryByTestId("call-stage")).not.toBeInTheDocument();
    expect(screen.getByTestId("call-remote-audio")).toBe(audioEl);

    fireEvent.click(screen.getByRole("button", { name: "Return to call" }));
    await waitFor(() => expect(screen.getByTestId("call-stage")).toBeInTheDocument());
    expect(screen.getByTestId("call-remote-audio")).toBe(audioEl);

    // Entering Android PiP hides chrome cleanly without stopping remote audio.
    act(() => {
      mocks.androidPipModeListener?.({ inPip: true });
    });
    expect(screen.getByTestId("call-stage")).toHaveClass("is-android-pip");
    act(() => {
      mocks.androidPipModeListener?.({ inPip: false });
    });
    expect(screen.getByTestId("call-stage")).not.toHaveClass("is-android-pip");

    // Backgrounding without PiP pauses camera while preserving voice call, then restores on resume.
    act(() => {
      mocks.androidBackgroundLifecycleListener?.({ backgrounded: true, inPip: false, cameraAllowed: false });
    });
    await waitFor(() => expect(mocks.setCameraEnabled).toHaveBeenCalledWith(false, "user"));
    expect(screen.getByTestId("call-camera-state")).toHaveTextContent("off");

    act(() => {
      mocks.androidBackgroundLifecycleListener?.({ backgrounded: false, inPip: false, cameraAllowed: true });
    });
    await waitFor(() => expect(mocks.setCameraEnabled).toHaveBeenCalledWith(true, "user"));
    await waitFor(() => expect(screen.getByTestId("call-camera-state")).toHaveTextContent("on"));

    // Ongoing notification Mute & End actions drive WebRTC state and stop foreground service cleanly.
    act(() => {
      mocks.androidActiveCallActionListener?.({ callId: "call-001", action: "toggleMute" });
    });
    expect(mocks.setMicMuted).toHaveBeenCalledWith(true);

    act(() => {
      mocks.androidActiveCallActionListener?.({ callId: "call-001", action: "end" });
    });
    await waitFor(() => expect(mocks.stopAndroidCallService).toHaveBeenCalled());
  });

  it("releases previous camera before acquiring next camera on switch, recovers on failure, syncs DataChannel state, and orders ICE candidates chronologically", async () => {
    const events: string[] = [];
    const oldTrack = {
      kind: "video",
      enabled: true,
      readyState: "live",
      id: "front-track",
      stop: vi.fn(() => { events.push("stop-front"); }),
      getSettings: () => ({ deviceId: "front-dev" }),
    };
    const audioTrack = {
      kind: "audio",
      enabled: true,
      readyState: "live",
      id: "mic-track",
      stop: vi.fn(),
    };
    const rearTrack = {
      kind: "video",
      enabled: true,
      readyState: "live",
      id: "rear-track",
      stop: vi.fn(),
      getSettings: () => ({ deviceId: "rear-dev" }),
    };

    const initialTracks = [audioTrack, oldTrack];
    const replaceTrack = vi.fn(async (next: unknown) => {
      events.push(`replace:${next ? (next as { id: string }).id : "null"}`);
    });
    const sentMessages: string[] = [];
    const fakeChannel: {
      label: string;
      readyState: string;
      onopen: null | (() => void);
      onmessage: null | ((e: { data: string }) => void);
      onclose: null | (() => void);
      onerror: null | (() => void);
      send: (msg: string) => void;
      close: () => void;
    } = {
      label: "cadux-call-state",
      readyState: "open",
      onopen: null,
      onmessage: null,
      onclose: null,
      onerror: null,
      send: (msg: string) => sentMessages.push(msg),
      close: vi.fn(),
    };

    const fakePc = {
      connectionState: "connected",
      iceConnectionState: "connected",
      signalingState: "stable",
      remoteDescription: { type: "answer", sdp: "v=0" },
      addTrack: vi.fn(),
      createDataChannel: vi.fn(() => fakeChannel),
      createOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0\r\n" })),
      setLocalDescription: vi.fn(async () => undefined),
      getSenders: () => [{ track: oldTrack, replaceTrack }, { track: audioTrack, replaceTrack: vi.fn() }],
      getTransceivers: () => [],
      close: vi.fn(),
      ondatachannel: null as null | ((e: { channel: typeof fakeChannel }) => void),
      onicecandidate: null,
      ontrack: null,
      onconnectionstatechange: null,
      oniceconnectionstatechange: null,
    };

    vi.stubGlobal("RTCPeerConnection", class {
      constructor() {
        return fakePc;
      }
    });
    vi.stubGlobal("MediaStream", class MockRealMediaStream {
      private list: Array<{ kind: string; id: string; enabled: boolean; readyState: string; stop: () => void }>;
      constructor(items: Array<{ kind: string; id: string; enabled: boolean; readyState: string; stop: () => void }> = []) {
        this.list = [...items];
      }
      getTracks() { return [...this.list]; }
      getAudioTracks() { return this.list.filter((t) => t.kind === "audio"); }
      getVideoTracks() { return this.list.filter((t) => t.kind === "video"); }
      addTrack(t: { kind: string; id: string; enabled: boolean; readyState: string; stop: () => void }) {
        if (!this.list.includes(t)) this.list.push(t);
      }
      removeTrack(t: { kind: string; id: string; enabled: boolean; readyState: string; stop: () => void }) {
        this.list = this.list.filter((item) => item !== t);
      }
    });

    const originalMediaDevices = navigator.mediaDevices;
    const getUserMediaMock = vi.fn(async () => {
      events.push("acquire-new");
      return new MediaStream([rearTrack as unknown as MediaStreamTrack]);
    });
    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: getUserMediaMock,
        enumerateDevices: vi.fn(async () => [
          { kind: "videoinput", deviceId: "front-dev", label: "Front" },
          { kind: "videoinput", deviceId: "rear-dev", label: "Back" },
        ]),
      },
    });

    try {
      vi.resetModules();
      vi.doUnmock("../../src/calls/webrtcEngine");
      const { createWebRtcCallSession: realCreateSession } = await import("../../src/calls/webrtcEngine");
      const remoteStates: Array<{ micMuted: boolean | null; cameraEnabled: boolean | null; stateSynced: boolean }> = [];
      const stream = new MediaStream(initialTracks as unknown as MediaStreamTrack[]);
      const session = realCreateSession("video", [], stream, {
        onIceCandidate: vi.fn(),
        onConnectionPhase: vi.fn(),
        onRemoteParticipantState: (s) => remoteStates.push(s),
      });

      await session.createInitialOffer();
      fakeChannel.onopen?.();
      expect(sentMessages.some((m) => m.includes("\"participant-state\""))).toBe(true);

      // Ignore malformed / invalid seq payloads, accept valid participant state sync.
      fakeChannel.onmessage?.({ data: "{bad-json" });
      fakeChannel.onmessage?.({ data: JSON.stringify({ type: "participant-state", seq: 0, micMuted: true, cameraEnabled: false }) });
      expect(remoteStates).toHaveLength(0);

      fakeChannel.onmessage?.({ data: JSON.stringify({ type: "participant-state", seq: 2, micMuted: true, cameraEnabled: false }) });
      expect(remoteStates.at(-1)).toEqual({
        micMuted: true,
        cameraEnabled: false,
        phase: undefined,
        stateSynced: true,
      });

      // Switch camera: must release old track BEFORE acquiring next camera cleanly.
      const facingResult = await session.switchCamera("environment");
      expect(facingResult).toBe("environment");
      expect(events.indexOf("stop-front")).toBeGreaterThan(-1);
      expect(events.indexOf("stop-front")).toBeLessThan(events.indexOf("acquire-new"));
      expect(events.indexOf("acquire-new")).toBeLessThan(events.indexOf("replace:rear-track"));

      // If subsequent camera acquisition fails, previous camera recovers without losing audio or session.
      getUserMediaMock
        .mockRejectedValueOnce(new Error("exact failed"))
        .mockRejectedValueOnce(new Error("alternate failed"))
        .mockRejectedValueOnce(new Error("ideal failed"))
        .mockResolvedValueOnce(new MediaStream([{ ...rearTrack, id: "restored-track" } as unknown as MediaStreamTrack]));
      await expect(session.switchCamera("user")).rejects.toThrow();
      expect(session.getLocalStream().getAudioTracks()).toHaveLength(1);
      expect(session.getLocalStream().getVideoTracks()[0]?.id).toBe("restored-track");
      session.close();

      // Verify subscribeRemoteIceCandidates orders descending limit(100) then delivers ascending chronologically.
      const iceQueryConstraints: unknown[] = [];
      type FakeIceSnapshot = { docChanges: () => Array<{ type: string; doc: { id: string; data: () => Record<string, unknown> } }> };
      const snapshotCallbacks: Array<(snap: FakeIceSnapshot) => void> = [];
      vi.resetModules();
      vi.doMock("firebase/firestore", () => ({
        collection: (_db: unknown, ...parts: string[]) => ({ path: parts.join("/") }),
        doc: vi.fn(),
        getDoc: vi.fn(),
        getDocFromServer: vi.fn(),
        limit: (count: number) => ({ kind: "limit", count }),
        onSnapshot: (_q: unknown, onNext: (snap: FakeIceSnapshot) => void) => {
          snapshotCallbacks.push(onNext);
          return vi.fn();
        },
        orderBy: (...args: unknown[]) => ({ kind: "orderBy", args }),
        query: (_ref: unknown, ...constraints: unknown[]) => {
          iceQueryConstraints.push(...constraints);
          return { constraints };
        },
        serverTimestamp: vi.fn(),
        setDoc: vi.fn(),
        updateDoc: vi.fn(),
        where: (...args: unknown[]) => ({ kind: "where", args }),
      }));
      vi.doMock("../../src/firebase/client", () => ({
        requireFirestore: () => ({ name: "mock-db" }),
      }));
      vi.doUnmock("../../src/calls/callSignaling");

      const { subscribeRemoteIceCandidates: realSubscribeIce } = await import("../../src/calls/callSignaling");
      const receivedBatches: Array<Array<{ id: string }>> = [];
      const unsubIce = realSubscribeIce("call-ice-01", "calleeCandidates", (list) => receivedBatches.push(list), vi.fn());
      expect(iceQueryConstraints).toEqual([
        { kind: "orderBy", args: ["createdAt", "desc"] },
        { kind: "limit", count: 100 },
      ]);
      snapshotCallbacks[0]?.({
        docChanges: () => [
          { type: "added", doc: { id: "c-late", data: () => ({ candidate: "b", createdAt: { toMillis: () => 200 } }) } },
          { type: "added", doc: { id: "c-early", data: () => ({ candidate: "a", createdAt: { toMillis: () => 100 } }) } },
        ],
      });
      expect(receivedBatches[0]?.map((c) => c.id)).toEqual(["c-early", "c-late"]);
      unsubIce();
    } finally {
      Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: originalMediaDevices });
    }
  });

  it("recovers cold-start incoming call Accept action via consumePendingAndroidCallAction exactly once", async () => {
    mocks.androidNative = true;
    mocks.currentUser = { uid: "callee-uid", displayName: "Callee", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
    mocks.consumePendingCallAction.mockReset();
    mocks.consumePendingCallAction.mockResolvedValueOnce({
      callId: "call-cold-01",
      action: "accept",
      conversationId: "dm-cold-01",
    }).mockResolvedValue(null);

    const incomingRecord: CallRecord = {
      id: "call-cold-01",
      conversationId: "dm-cold-01",
      callerId: "caller-uid",
      calleeId: "callee-uid",
      participantIds: ["caller-uid", "callee-uid"],
      callType: "audio",
      status: "ringing",
      offer: { type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" },
      answer: null,
      answeredAt: null,
      endedAt: null,
      durationSec: 0,
      createdAt: { toMillis: () => Date.now() } as unknown as CallRecord["createdAt"],
      updatedAt: { toMillis: () => Date.now() } as unknown as CallRecord["updatedAt"],
    };
    mocks.getCallRecord.mockResolvedValue(incomingRecord);
    mocks.requestCallMedia.mockResolvedValue(createFakeStream(false));
    mocks.acceptCallRecord.mockClear();

    render(
      <MemoryRouter initialEntries={["/app/chat"]}>
        <CallProvider>
          <CallOverlay />
        </CallProvider>
      </MemoryRouter>,
    );

    await waitFor(() => expect(mocks.acceptCallRecord).toHaveBeenCalledTimes(1));

    // Even if the JS cadux:open-call event also fires after mount for the same intent, it must be deduplicated.
    act(() => {
      window.dispatchEvent(new CustomEvent("cadux:open-call", {
        detail: { callId: "call-cold-01", action: "accept", conversationId: "dm-cold-01" },
      }));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(mocks.acceptCallRecord).toHaveBeenCalledTimes(1);
    expect(mocks.clearCallNotification).toHaveBeenCalledWith("call-cold-01");
  });

  it("exposes Web Picture in Picture and distinct fit/minimize icons during Web video calls", async () => {
    mocks.androidNative = false;
    const origPipEnabled = Object.getOwnPropertyDescriptor(document, "pictureInPictureEnabled");
    const origRequestPip = Object.getOwnPropertyDescriptor(HTMLVideoElement.prototype, "requestPictureInPicture");
    const requestPipSpy = vi.fn(async () => ({}) as PictureInPictureWindow);
    Object.defineProperty(document, "pictureInPictureEnabled", { configurable: true, value: true });
    Object.defineProperty(HTMLVideoElement.prototype, "requestPictureInPicture", { configurable: true, value: requestPipSpy });

    try {
      render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

      fireEvent.click(screen.getByRole("button", { name: "Start Video" }));
      await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));

      act(() => {
        mocks.phaseCallback?.("connected");
        mocks.remoteStreamCallback?.(createFakeStream(true));
      });

      await waitFor(() => expect(screen.getByTestId("call-status-text")).toHaveTextContent("0:00"));
      const fitIcon = screen.getByRole("button", { name: "Fit full video in frame" }).querySelector("use");
      expect(fitIcon?.getAttribute("href")).toContain("#i-minimize");
      const minIcon = screen.getByRole("button", { name: "Minimize call" }).querySelector("use");
      expect(minIcon?.getAttribute("href")).toContain("#i-minus");

      fireEvent.click(screen.getByRole("button", { name: "More call actions" }));
      const pipItem = await screen.findByRole("menuitem", { name: "Picture in Picture" });
      const remoteVideo = screen.getByTestId("call-remote-video") as HTMLVideoElement;
      Object.defineProperty(remoteVideo, "readyState", { configurable: true, value: 2 });
      fireEvent.click(pipItem);
      await waitFor(() => expect(requestPipSpy).toHaveBeenCalledTimes(1));

      fireEvent.click(screen.getByRole("button", { name: "End call" }));
      await waitFor(() => expect(mocks.endCallRecord).toHaveBeenCalledTimes(1));
    } finally {
      if (origPipEnabled) Object.defineProperty(document, "pictureInPictureEnabled", origPipEnabled);
      else delete (document as unknown as Record<string, unknown>).pictureInPictureEnabled;
      if (origRequestPip) Object.defineProperty(HTMLVideoElement.prototype, "requestPictureInPicture", origRequestPip);
      else delete (HTMLVideoElement.prototype as unknown as Record<string, unknown>).requestPictureInPicture;
    }
  });
});
