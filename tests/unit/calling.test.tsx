import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { User } from "firebase/auth";
import type { CallRecord } from "../../src/domain/models";
import {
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
  createCallRecord: vi.fn(async () => "call-001"),
  acceptCallRecord: vi.fn(async () => undefined),
  rejectCallRecord: vi.fn(async () => undefined),
  cancelCallRecord: vi.fn(async () => undefined),
  endCallRecord: vi.fn(async () => undefined),
  publishCallIceCandidate: vi.fn(async () => undefined),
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
  findProfileById: vi.fn(async (uid: string) => ({
    displayName: uid === "callee-uid" ? "Callee Member" : "Caller Member",
    username: uid === "callee-uid" ? "callee_user" : "caller_user",
    profileAvatar: "🙂",
    createdAt: { toMillis: () => 1000 },
    updatedAt: { toMillis: () => 1000 },
  })),
}));

vi.mock("../../src/calls/callSignaling", () => ({
  allocateCallId: () => "call-001",
  createCallRecord: mocks.createCallRecord,
  acceptCallRecord: mocks.acceptCallRecord,
  rejectCallRecord: mocks.rejectCallRecord,
  cancelCallRecord: mocks.cancelCallRecord,
  endCallRecord: mocks.endCallRecord,
  updateCallRestartOffer: vi.fn(async () => undefined),
  updateCallRestartAnswer: vi.fn(async () => undefined),
  publishCallIceCandidate: mocks.publishCallIceCandidate,
  subscribeUserCalls: (_uid: string, onValue: (calls: CallRecord[]) => void) => {
    mocks.callsCallback = onValue;
    onValue([]);
    return () => { mocks.callsCallback = null; };
  },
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
  createWebRtcCallSession: (_type: string, _ice: RTCIceServer[], stream: MediaStream, callbacks: { onConnectionPhase: (p: string) => void }) => {
    mocks.phaseCallback = callbacks.onConnectionPhase;
    return {
      peerConnection: {} as RTCPeerConnection,
      getLocalStream: () => stream,
      getRemoteStream: () => stream,
      createInitialOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" })),
      acceptOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" })),
      applyRemoteAnswer: vi.fn(async () => undefined),
      applyRestartOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\n" })),
      triggerIceRestart: vi.fn(async () => null),
      addRemoteIceCandidate: vi.fn(async () => undefined),
      setMicMuted: mocks.setMicMuted,
      setCameraEnabled: mocks.setCameraEnabled,
      switchCamera: mocks.switchCamera,
      canSwitchCamera: mocks.canSwitchCamera,
      close: mocks.sessionClose,
    };
  },
}));

vi.mock("../../src/calls/ringtone", () => ({
  playCallTone: () => () => undefined,
}));

vi.mock("../../src/native/android", async () => {
  const actual = await vi.importActual<typeof import("../../src/native/android")>("../../src/native/android");
  return {
    ...actual,
    isAndroidNative: () => false,
    ensureAndroidCallMediaPermissions: vi.fn(async () => ({ audioGranted: true, videoGranted: true, granted: true })),
    setAndroidCallAudioRoute: vi.fn(async () => undefined),
    showAndroidIncomingCallNotification: vi.fn(async () => undefined),
    clearAndroidIncomingCallNotification: vi.fn(async () => undefined),
  };
});

import { resolveIceServers } from "../../src/calls/iceServers";
import { CallProvider, useCall } from "../../src/context/CallContext";
import { CallOverlay } from "../../src/components/CallOverlay";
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
    getAudioTracks() { return []; }
    getVideoTracks() { return []; }
  });
  mocks.currentUser = { uid: "caller-uid", displayName: "Caller", getIdToken: vi.fn(async () => "fake-id-token") } as unknown as User;
  mocks.httpsCallableError = null;
  mocks.httpsCallableResult = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], turnConfigured: false };
  mocks.createCallRecord.mockClear();
  mocks.acceptCallRecord.mockClear();
  mocks.rejectCallRecord.mockClear();
  mocks.cancelCallRecord.mockClear();
  mocks.endCallRecord.mockClear();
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

    fireEvent.click(screen.getByRole("button", { name: "Switch camera" }));
    await waitFor(() => expect(mocks.switchCamera).toHaveBeenCalledWith("environment"));
    expect(mocks.sessionClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "End call" }));
    await waitFor(() => expect(mocks.endCallRecord).toHaveBeenCalledTimes(1));
    expect(mocks.sessionClose).toHaveBeenCalledTimes(1);
  });

  it("shows permission guidance on denial without creating a ringing call record", async () => {
    mocks.requestCallMedia.mockRejectedValueOnce(new DOMException("Permission denied", "NotAllowedError"));
    render(<MemoryRouter><CallProvider><CallHarness /></CallProvider></MemoryRouter>);

    fireEvent.click(screen.getByRole("button", { name: "Start Video" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/camera and microphone access/i));
    expect(mocks.createCallRecord).not.toHaveBeenCalled();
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

    fireEvent.click(screen.getByRole("button", { name: "Reject call" }));
    await waitFor(() => expect(mocks.rejectCallRecord).toHaveBeenCalledWith("call-incoming-01"));
    expect(mocks.requestCallMedia).not.toHaveBeenCalled();
  });
});
