import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { User } from "firebase/auth";
import type { CallRecord } from "../../src/domain/models";
import {
  buildFallbackCallPalette,
  clearCallPaletteCache,
  extractPaletteFromPhotoUrl,
  extractPaletteFromRgbaPixels,
  rgbToHsl,
} from "../../src/domain/callTheme";
import { CallSlideControl } from "../../src/components/CallSlideControl";

const mocks = vi.hoisted(() => ({
  currentUser: { uid: "viewer-uid", displayName: "Viewer", getIdToken: vi.fn(async () => "fake-token") } as unknown as User,
  callsCallback: null as null | ((calls: CallRecord[]) => void),
  createCallRecord: vi.fn(async () => "call-redesign-01"),
  rejectCallRecord: vi.fn(async () => undefined),
  cancelCallRecord: vi.fn(async () => undefined),
  endCallRecord: vi.fn(async () => undefined),
  acceptCallRecord: vi.fn(async () => undefined),
  findConversationNickname: vi.fn(async () => "Brother"),
  findProfileById: vi.fn(async (_uid: string) => ({
    displayName: "Remote Profile Name",
    username: "remote_user",
    profileAvatar: "🌟",
    createdAt: { toMillis: () => 1000 },
    updatedAt: { toMillis: () => 1000 },
  })),
  requestCallMedia: vi.fn(async (type: string) => {
    const audioTrack = { kind: "audio", enabled: true, readyState: "live", stop: vi.fn(), id: "a1" };
    const videoTrack = { kind: "video", enabled: true, readyState: "live", stop: vi.fn(), id: "v1" };
    const tracks = type === "video" ? [audioTrack, videoTrack] : [audioTrack];
    return {
      getTracks: () => tracks,
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => (type === "video" ? [videoTrack] : []),
    } as unknown as MediaStream;
  }),
}));

vi.mock("firebase/functions", () => ({
  httpsCallable: () => async () => ({
    data: { iceServers: [{ urls: "stun:stun.l.google.com:19302" }], turnConfigured: false },
  }),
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
  findConversationNickname: () => mocks.findConversationNickname(),
}));

vi.mock("../../src/calls/callSignaling", () => ({
  allocateCallId: () => "call-redesign-01",
  createCallRecord: mocks.createCallRecord,
  acceptCallRecord: mocks.acceptCallRecord,
  rejectCallRecord: mocks.rejectCallRecord,
  cancelCallRecord: mocks.cancelCallRecord,
  endCallRecord: mocks.endCallRecord,
  getCallRecord: vi.fn(async () => null),
  updateCallRestartOffer: vi.fn(async () => undefined),
  updateCallRestartAnswer: vi.fn(async () => undefined),
  publishCallIceCandidate: vi.fn(async () => undefined),
  subscribeUserCalls: (_uid: string, onValue: (calls: CallRecord[]) => void) => {
    mocks.callsCallback = onValue;
    onValue([]);
    return () => { mocks.callsCallback = null; };
  },
  subscribeCallHistoryVisibility: (
    _uid: string,
    onValue: (visibility: { clearedAtMs: null; hiddenCallIds: Set<string>; loaded: boolean }) => void,
  ) => {
    onValue({ clearedAtMs: null, hiddenCallIds: new Set(), loaded: true });
    return () => undefined;
  },
  hideCallHistoryEntry: vi.fn(async () => undefined),
  clearCallHistoryForUser: vi.fn(async () => undefined),
  subscribeCallRecord: () => () => undefined,
  subscribeRemoteIceCandidates: () => () => undefined,
}));

vi.mock("../../src/calls/webrtcEngine", () => ({
  isWebRtcSupported: () => true,
  requestCallMedia: mocks.requestCallMedia,
  createWebRtcCallSession: () => {
    const empty = { getTracks: () => [], getAudioTracks: () => [], getVideoTracks: () => [] } as unknown as MediaStream;
    return {
      peerConnection: {} as RTCPeerConnection,
      getLocalStream: () => empty,
      getRemoteStream: () => empty,
      attachLocalStream: vi.fn(async () => undefined),
      createInitialOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\n" })),
      acceptOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\n" })),
      applyRemoteAnswer: vi.fn(async () => undefined),
      applyRestartOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\no=- 3 3 IN IP4 127.0.0.1\r\n" })),
      triggerIceRestart: vi.fn(async () => null),
      addRemoteIceCandidate: vi.fn(async () => undefined),
      syncLocalState: vi.fn(),
      setMicMuted: vi.fn(),
      setCameraEnabled: vi.fn(async (enabled: boolean) => enabled),
      switchCamera: vi.fn(async (facing: "user" | "environment") => facing),
      canSwitchCamera: vi.fn(async () => true),
      close: vi.fn(),
    };
  },
}));

vi.mock("../../src/calls/ringtone", () => ({
  playCallTone: () => () => undefined,
}));

import { CallProvider, useCall } from "../../src/context/CallContext";
import { CallOverlay } from "../../src/components/CallOverlay";

function makeSolidPixels(r: number, g: number, b: number, a = 255, size = 12): Uint8ClampedArray {
  const out = new Uint8ClampedArray(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    out[i * 4] = r;
    out[i * 4 + 1] = g;
    out[i * 4 + 2] = b;
    out[i * 4 + 3] = a;
  }
  return out;
}

function OutgoingHarness({ customName }: { customName: string }) {
  const { startCall } = useCall();
  return (
    <div>
      <button
        type="button"
        onClick={() => void startCall({
          conversationId: "dm_family",
          peerId: "peer-uid",
          peerName: customName,
          peerProfile: {
            displayName: "Remote Real Name",
            username: "remote_user",
            profileAvatar: "🌟",
            createdAt: { toMillis: () => 1000 } as CallRecord["createdAt"],
            updatedAt: { toMillis: () => 1000 } as CallRecord["updatedAt"],
          },
          callType: "audio",
        })}
      >
        Call Peer
      </button>
      <CallOverlay />
    </div>
  );
}

beforeEach(() => {
  if (typeof globalThis.PointerEvent === "undefined") {
    class PolyfillPointerEvent extends MouseEvent {
      pointerId: number;
      pointerType: string;
      constructor(type: string, params: PointerEventInit = {}) {
        super(type, params);
        this.pointerId = params.pointerId ?? 0;
        this.pointerType = params.pointerType ?? "mouse";
      }
    }
    vi.stubGlobal("PointerEvent", PolyfillPointerEvent);
  }
  clearCallPaletteCache();
  vi.stubGlobal("MediaStream", class FakeMediaStream {
    getTracks() { return []; }
    getAudioTracks() { return []; }
    getVideoTracks() { return []; }
  });
  mocks.callsCallback = null;
  mocks.createCallRecord.mockClear();
  mocks.rejectCallRecord.mockClear();
  mocks.cancelCallRecord.mockClear();
  mocks.endCallRecord.mockClear();
  mocks.acceptCallRecord.mockClear();
  mocks.findConversationNickname.mockReset();
  mocks.findConversationNickname.mockResolvedValue("Brother");
});

describe("Dynamic call colour extraction", () => {
  it("generates distinct dark, light, black-and-white, and chromatic palettes with accessible contrast", () => {
    const blackPalette = extractPaletteFromRgbaPixels(makeSolidPixels(8, 8, 10), 12, 12, "black");
    expect(blackPalette.isLight).toBe(false);
    expect(blackPalette.textPrimary).toBe("#FFFFFF");
    expect(rgbToHsl(blackPalette.accent).s).toBeLessThan(0.15);

    const whitePalette = extractPaletteFromRgbaPixels(makeSolidPixels(248, 249, 252), 12, 12, "white");
    expect(whitePalette.isLight).toBe(true);
    expect(whitePalette.textPrimary).toBe("#14171C");

    const grayPalette = extractPaletteFromRgbaPixels(makeSolidPixels(132, 132, 132), 12, 12, "gray");
    expect(grayPalette.isLight).toBe(false);
    expect(grayPalette.textPrimary).toBe("#FFFFFF");

    const pinkPalette = extractPaletteFromRgbaPixels(makeSolidPixels(236, 122, 166), 12, 12, "pink");
    const pinkHue = rgbToHsl(pinkPalette.accent).h;
    expect(pinkPalette.isLight).toBe(false);
    expect(pinkHue).toBeGreaterThan(310);

    const bluePalette = extractPaletteFromRgbaPixels(makeSolidPixels(38, 118, 224), 12, 12, "blue");
    const blueHue = rgbToHsl(bluePalette.accent).h;
    expect(bluePalette.isLight).toBe(false);
    expect(blueHue).toBeGreaterThan(195);
    expect(blueHue).toBeLessThan(240);

    const goldPalette = extractPaletteFromRgbaPixels(makeSolidPixels(235, 168, 38), 12, 12, "gold");
    const goldHue = rgbToHsl(goldPalette.accent).h;
    expect(goldHue).toBeGreaterThan(25);
    expect(goldHue).toBeLessThan(55);

    // Portrait photo with large dark silhouette against soft pink background must still extract pink palette
    const portraitWithDarkSubject = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < 256; i += 1) {
      const darkCenter = i >= 64 && i < 160;
      portraitWithDarkSubject[i * 4] = darkCenter ? 22 : 210;
      portraitWithDarkSubject[i * 4 + 1] = darkCenter ? 18 : 96;
      portraitWithDarkSubject[i * 4 + 2] = darkCenter ? 20 : 142;
      portraitWithDarkSubject[i * 4 + 3] = 255;
    }
    const pinkPortrait = extractPaletteFromRgbaPixels(portraitWithDarkSubject, 16, 16, "pink-portrait");
    expect(pinkPortrait.isLight).toBe(false);
    expect(rgbToHsl(pinkPortrait.accent).s).toBeGreaterThan(0.4);
    expect(rgbToHsl(pinkPortrait.accent).h).toBeGreaterThan(310);
  });

  it("handles empty/transparent buffers and unavailable Google photo URLs gracefully and caches results", async () => {
    const empty = extractPaletteFromRgbaPixels(makeSolidPixels(0, 0, 0, 0), 12, 12, "deleted");
    expect(empty.isLight).toBe(false);
    expect(empty.textPrimary).toBe("#FFFFFF");

    const fallback = buildFallbackCallPalette("peer-seed");
    expect(fallback.textPrimary).toBe("#FFFFFF");

    const a = await extractPaletteFromPhotoUrl("https://invalid.example/not-google.jpg", "seed-x");
    const b = await extractPaletteFromPhotoUrl("https://invalid.example/not-google.jpg", "seed-x");
    expect(a).toBe(b);
  });
});

describe("Slide controls & gesture protection", () => {
  it("ignores accidental taps and incomplete slides, triggers once above threshold, and supports keyboard access", () => {
    const onTrigger = vi.fn();
    render(
      <CallSlideControl
        variant="answer"
        label="Slide to answer"
        ariaLabel="Accept call"
        onTrigger={onTrigger}
      />,
    );

    const track = screen.getByTestId("call-slider-answer");
    const thumb = screen.getByRole("button", { name: "Accept call" });

    // Accidental tap on thumb (pointerdown -> pointerup without movement -> click): must NOT trigger!
    fireEvent.pointerDown(track, { pointerId: 1, clientX: 20, pointerType: "touch" });
    fireEvent.pointerUp(track, { pointerId: 1, clientX: 21, pointerType: "touch" });
    fireEvent.click(thumb);
    expect(onTrigger).not.toHaveBeenCalled();

    // Incomplete drag (~40% across fallback 200px travel = 80px) -> resets without triggering
    fireEvent.pointerDown(track, { pointerId: 2, clientX: 20, pointerType: "touch" });
    fireEvent.pointerMove(track, { pointerId: 2, clientX: 100, pointerType: "touch" });
    fireEvent.pointerUp(track, { pointerId: 2, clientX: 100, pointerType: "touch" });
    expect(onTrigger).not.toHaveBeenCalled();

    // Cancelled drag beyond threshold -> still must NOT trigger
    fireEvent.pointerDown(track, { pointerId: 3, clientX: 20, pointerType: "touch" });
    fireEvent.pointerMove(track, { pointerId: 3, clientX: 210, pointerType: "touch" });
    fireEvent.pointerCancel(track, { pointerId: 3, clientX: 210, pointerType: "touch" });
    expect(onTrigger).not.toHaveBeenCalled();

    // Completed slide >= 72% (170px of 200px) triggers exactly once even if dragged again
    fireEvent.pointerDown(track, { pointerId: 4, clientX: 20, pointerType: "touch" });
    fireEvent.pointerMove(track, { pointerId: 4, clientX: 195, pointerType: "touch" });
    fireEvent.pointerUp(track, { pointerId: 4, clientX: 195, pointerType: "touch" });
    expect(onTrigger).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(thumb, { key: "ArrowRight" });
    expect(onTrigger).toHaveBeenCalledTimes(1);
  });

  it("supports keyboard activation when not preceded by an un-dragged pointer tap", () => {
    const onReject = vi.fn();
    render(
      <CallSlideControl
        variant="reject"
        label="Slide to reject"
        ariaLabel="Decline call"
        onTrigger={onReject}
      />,
    );

    const thumb = screen.getByRole("button", { name: "Decline call" });
    fireEvent.keyDown(thumb, { key: "ArrowRight" });
    expect(onReject).toHaveBeenCalledTimes(1);
  });
});

describe("Redesigned incoming and outgoing call layouts", () => {
  it("prioritizes local contact nickname on incoming calls and presents sliders + message button", async () => {
    render(<MemoryRouter><CallProvider><OutgoingHarness customName="Kanha" /></CallProvider></MemoryRouter>);
    const nowTs = { toMillis: () => Date.now() };
    act(() => {
      mocks.callsCallback?.([{
        id: "call-in-nick-01",
        conversationId: "dm_family",
        callerId: "peer-uid",
        calleeId: "viewer-uid",
        participantIds: ["peer-uid", "viewer-uid"],
        callType: "audio",
        status: "ringing",
        offer: { type: "offer", sdp: "v=0\r\n" },
        answer: null,
        createdAt: nowTs as CallRecord["createdAt"],
        answeredAt: null,
        endedAt: null,
        durationSec: 0,
        updatedAt: nowTs as CallRecord["updatedAt"],
      }]);
    });

    const dialog = await screen.findByRole("alertdialog", { name: "Incoming call" });
    await waitFor(() => expect(dialog).toHaveTextContent("Brother"));
    expect(dialog).not.toHaveTextContent("Remote Profile Name");
    expect(screen.getByText("Slide to answer")).toBeInTheDocument();
    expect(screen.getByText("Slide to reject")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Message caller" })).toBeInTheDocument();
  });

  it("renders outgoing voice layout with saved name, End call button, and Message without ending call", async () => {
    const openChatEvents: unknown[] = [];
    const onOpenChat = (event: Event) => {
      openChatEvents.push((event as CustomEvent).detail);
    };
    window.addEventListener("cadux:open-chat", onOpenChat);

    try {
      render(<MemoryRouter><CallProvider><OutgoingHarness customName="Kanha" /></CallProvider></MemoryRouter>);

      fireEvent.click(screen.getByRole("button", { name: "Call Peer" }));
      await waitFor(() => expect(mocks.createCallRecord).toHaveBeenCalledTimes(1));

      const stage = screen.getByTestId("call-stage");
      expect(stage).toHaveClass("is-outgoing-immersive");
      await waitFor(() => expect(stage).toHaveTextContent("Brother"));
      expect(stage).not.toHaveTextContent("Remote Real Name");
      expect(screen.getByTestId("call-status-text")).toHaveTextContent("Ringing…");
      expect(screen.queryByTestId("call-slider-answer")).not.toBeInTheDocument();
      expect(screen.queryByTestId("call-slider-reject")).not.toBeInTheDocument();

      // Message minimizes the outgoing call and opens the conversation WITHOUT terminating the call
      fireEvent.click(screen.getByRole("button", { name: "Message caller" }));
      expect(mocks.endCallRecord).not.toHaveBeenCalled();
      expect(mocks.cancelCallRecord).not.toHaveBeenCalled();
      expect(openChatEvents).toContainEqual({ conversationId: "dm_family", focusComposer: false });
      await waitFor(() => expect(screen.getByRole("button", { name: "Return to call" })).toBeInTheDocument());

      // Returning & clicking End call actually terminates the call
      fireEvent.click(screen.getByRole("button", { name: "Return to call" }));
      fireEvent.click(await screen.findByRole("button", { name: "End call" }));
      await waitFor(() => expect(mocks.cancelCallRecord).toHaveBeenCalledTimes(1));
    } finally {
      window.removeEventListener("cadux:open-chat", onOpenChat);
    }
  });
});
