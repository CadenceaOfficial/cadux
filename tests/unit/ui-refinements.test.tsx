import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import type { User } from "firebase/auth";
import type { CallRecord, UserProfile } from "../../src/domain/models";
import { computeAccountMenuPosition } from "../../src/domain/accountMenuPosition";
import {
  CHAT_THEME_PRESETS,
  getChatThemeCssVars,
  loadConversationChatTheme,
  saveConversationChatTheme,
} from "../../src/domain/chatThemes";
import {
  applySwipeEdgeResistance,
  computeHeaderCollapseProgress,
  isSwipeOriginExcluded,
  resolveSwipeSectionIndex,
  resolveTouchAxisLock,
} from "../../src/domain/sidebarGestures";
import { CallSlideControl } from "../../src/components/CallSlideControl";

const mocks = vi.hoisted(() => ({
  currentUser: {
    uid: "viewer-uid",
    displayName: "Viewer",
    getIdToken: vi.fn(async () => "fake-token"),
  } as unknown as User,
  getCallRecord: vi.fn(),
  acceptCallRecord: vi.fn(async () => undefined),
  rejectCallRecord: vi.fn(async () => undefined),
  endCallRecord: vi.fn(async () => undefined),
  findProfileById: vi.fn(),
  findConversationNickname: vi.fn(async (_cid: string, _uid: string, _peerId: string) => ""),
  subscribeCallRecord: vi.fn((_id: string) => () => undefined),
  subscribeRemoteIceCandidates: vi.fn((_id: string) => () => undefined),
  requestCallMedia: vi.fn(async () => {
    const audioTrack = { kind: "audio", enabled: true, readyState: "live", stop: vi.fn(), id: "a1" };
    return {
      getTracks: () => [audioTrack],
      getAudioTracks: () => [audioTrack],
      getVideoTracks: () => [],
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
  findConversationNickname: (...args: unknown[]) =>
    mocks.findConversationNickname(args[0] as string, args[1] as string, args[2] as string),
}));

vi.mock("../../src/calls/callSignaling", () => ({
  allocateCallId: () => "call-identity-test",
  createCallRecord: vi.fn(async () => "call-identity-test"),
  acceptCallRecord: mocks.acceptCallRecord,
  rejectCallRecord: mocks.rejectCallRecord,
  cancelCallRecord: vi.fn(async () => undefined),
  endCallRecord: mocks.endCallRecord,
  getCallRecord: (...args: unknown[]) => mocks.getCallRecord(args[0] as string),
  updateCallRestartOffer: vi.fn(async () => undefined),
  updateCallRestartAnswer: vi.fn(async () => undefined),
  publishCallIceCandidate: vi.fn(async () => undefined),
  subscribeUserCalls: (_uid: string, onValue: (calls: CallRecord[]) => void) => {
    onValue([]);
    return () => undefined;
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
  subscribeCallRecord: (...args: unknown[]) => mocks.subscribeCallRecord(args[0] as string),
  subscribeRemoteIceCandidates: (...args: unknown[]) => mocks.subscribeRemoteIceCandidates(args[0] as string),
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
      createInitialOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0\r\n" })),
      acceptOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\n" })),
      applyRemoteAnswer: vi.fn(async () => undefined),
      applyRestartOfferAndCreateAnswer: vi.fn(async () => ({ type: "answer", sdp: "v=0\r\n" })),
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

import { CallProvider } from "../../src/context/CallContext";
import { CallOverlay } from "../../src/components/CallOverlay";

beforeEach(() => {
  window.localStorage.clear();
  vi.stubGlobal("MediaStream", class FakeMediaStream {
    getTracks() { return []; }
    getAudioTracks() { return []; }
    getVideoTracks() { return []; }
  });
  mocks.getCallRecord.mockReset();
  mocks.acceptCallRecord.mockClear();
  mocks.findProfileById.mockReset();
  mocks.findConversationNickname.mockReset();
  mocks.findConversationNickname.mockResolvedValue("");
});

describe("Incoming call rounded slider structure", () => {
  it("isolates pill glass blur & fill inside .cadux-call-slider-surface outside the thumb transform layer", () => {
    render(
      <CallSlideControl
        variant="answer"
        label="Slide to answer"
        ariaLabel="Accept call"
        onTrigger={vi.fn()}
      />,
    );

    const slider = screen.getByTestId("call-slider-answer");
    const surface = slider.querySelector(".cadux-call-slider-surface");
    const fill = surface?.querySelector(".cadux-call-slider-fill");
    const thumb = slider.querySelector(".cadux-call-slider-thumb");

    expect(surface).not.toBeNull();
    expect(fill).not.toBeNull();
    expect(thumb).not.toBeNull();
    expect(surface?.contains(thumb ?? null)).toBe(false);
  });
});

describe("Active call caller identity preservation after accept", () => {
  it("preserves caller photo and name on cold-start/Android accept and upgrades cleanly when Firestore profile resolves", async () => {
    let resolveProfile!: (profile: UserProfile | null) => void;
    const delayedProfile = new Promise<UserProfile | null>((resolve) => {
      resolveProfile = resolve;
    });
    mocks.findProfileById.mockReturnValue(delayedProfile);

    const nowTs = { toMillis: () => Date.now() };
    mocks.getCallRecord.mockResolvedValue({
      id: "call_identity_preserve_1",
      conversationId: "dm_identity_1",
      callerId: "caller-uid-9",
      calleeId: "viewer-uid",
      participantIds: ["caller-uid-9", "viewer-uid"],
      callType: "audio",
      status: "ringing",
      offer: { type: "offer", sdp: "v=0\r\n" },
      createdAt: nowTs,
      updatedAt: nowTs,
    });

    render(
      <MemoryRouter>
        <CallProvider>
          <CallOverlay />
        </CallProvider>
      </MemoryRouter>,
    );

    // Simulate accepting from native Android IncomingCallActivity with caller identity hint
    // BEFORE Firestore findProfileById resolves.
    await act(async () => {
      window.dispatchEvent(new CustomEvent("cadux:open-call", {
        detail: {
          callId: "call_identity_preserve_1",
          conversationId: "dm_identity_1",
          action: "accept",
          callerName: "Ms. Y",
          callerAvatarEmoji: "🌸",
          callerAvatarUrl: "https://lh3.googleusercontent.com/a/msy-photo=s128-c",
        },
      }));
    });

    const stage = await screen.findByTestId("call-stage");
    expect(stage).toHaveTextContent("Ms. Y");
    expect(stage).not.toHaveTextContent("Cadux member");
    const provisionalImg = stage.querySelector("img.cadux-avatar-photo") as HTMLImageElement | null;
    expect(provisionalImg?.src).toContain("https://lh3.googleusercontent.com/a/msy-photo=s128-c");

    // Now resolve Firestore UserProfile cleanly with the canonical photo & handle
    await act(async () => {
      resolveProfile({
        displayName: "Ms. Y",
        username: "ms_y",
        profileAvatar: "🌸",
        avatarSource: "google",
        googlePhotoUrl: "https://lh3.googleusercontent.com/a/msy-canonical=s256-c",
        createdAt: nowTs as UserProfile["createdAt"],
        updatedAt: nowTs as UserProfile["updatedAt"],
      });
    });

    await waitFor(() => {
      const upgradedImg = stage.querySelector("img.cadux-avatar-photo") as HTMLImageElement | null;
      expect(upgradedImg?.src).toContain("https://lh3.googleusercontent.com/a/msy-canonical=s256-c");
    });
    expect(stage).toHaveTextContent("Ms. Y");
    expect(stage).not.toHaveTextContent("Cadux member");
    expect(stage).not.toHaveTextContent("🙂");
  });
});

describe("Account dropdown viewport positioning", () => {
  it("clamps popover inside narrow mobile viewports (320px, 360px) and flips upward near bottom edge", () => {
    const mobileNarrow = computeAccountMenuPosition({
      anchor: { left: 224, top: 14, right: 258, bottom: 48, width: 34, height: 34 },
      viewportWidth: 320,
      viewportHeight: 568,
      menuWidth: 276,
      menuHeight: 310,
      compactViewport: true,
    });
    expect(mobileNarrow.left).toBeGreaterThanOrEqual(10);
    expect(mobileNarrow.left + mobileNarrow.width).toBeLessThanOrEqual(310);
    expect(mobileNarrow.top).toBeGreaterThanOrEqual(10);
    expect(mobileNarrow.placement).toBe("below");

    const nearBottom = computeAccountMenuPosition({
      anchor: { left: 268, top: 580, right: 302, bottom: 614, width: 34, height: 34 },
      viewportWidth: 360,
      viewportHeight: 640,
      menuWidth: 276,
      menuHeight: 280,
      compactViewport: true,
    });
    expect(nearBottom.placement).toBe("above");
    expect(nearBottom.top).toBeGreaterThanOrEqual(10);
    expect(nearBottom.top + 280).toBeLessThanOrEqual(630);

    const desktopRail = computeAccountMenuPosition({
      anchor: { left: 16, top: 790, right: 56, bottom: 830, width: 40, height: 40 },
      viewportWidth: 1440,
      viewportHeight: 900,
      menuWidth: 290,
      menuHeight: 320,
      compactViewport: false,
    });
    expect(desktopRail.placement).toBe("rail-right");
    expect(desktopRail.left).toBeGreaterThanOrEqual(70);
  });
});

describe("Per-conversation Liquid Glass themes", () => {
  it("persists isolated themes per (user, conversation) across sessions and generates dark/light CSS variables", () => {
    saveConversationChatTheme("u1", "conv-a", "rose");
    saveConversationChatTheme("u1", "conv-b", "ocean");

    expect(loadConversationChatTheme("u1", "conv-a")).toBe("rose");
    expect(loadConversationChatTheme("u1", "conv-b")).toBe("ocean");
    expect(loadConversationChatTheme("u1", "conv-c")).toBe("default");
    expect(loadConversationChatTheme("u2", "conv-a")).toBe("default");

    saveConversationChatTheme("u1", "conv-a", "default");
    expect(loadConversationChatTheme("u1", "conv-a")).toBe("default");
    expect(loadConversationChatTheme("u1", "conv-b")).toBe("ocean");

    expect(getChatThemeCssVars("default", "dark")).toBeUndefined();
    for (const preset of CHAT_THEME_PRESETS) {
      if (preset.id === "default") continue;
      const darkVars = getChatThemeCssVars(preset.id, "dark") as Record<string, string>;
      const lightVars = getChatThemeCssVars(preset.id, "light") as Record<string, string>;
      expect(darkVars["--chat-glass-backdrop"]).toBeTruthy();
      expect(darkVars["--chat-glass-own-bg"]).toBeTruthy();
      expect(lightVars["--chat-glass-backdrop"]).toBeTruthy();
      expect(lightVars["--chat-glass-peer-bg"]).toBeTruthy();
    }
  });
});

describe("Scroll-linked collapsing header and horizontal section swiping", () => {
  it("interpolates collapse progress smoothly from 0 to 1 and disables under reduced motion", () => {
    expect(computeHeaderCollapseProgress(0, 92, false)).toBe(0);
    expect(computeHeaderCollapseProgress(46, 92, false)).toBe(0.5);
    expect(computeHeaderCollapseProgress(140, 92, false)).toBe(1);
    expect(computeHeaderCollapseProgress(80, 92, true)).toBe(0);
  });

  it("distinguishes horizontal swipes from vertical list scrolling and resolves next/prev section accurately", () => {
    expect(resolveTouchAxisLock(3, 18)).toBe("vertical");
    expect(resolveTouchAxisLock(22, 6)).toBe("horizontal");
    expect(resolveTouchAxisLock(4, 3)).toBe("pending");

    expect(resolveSwipeSectionIndex({
      currentIndex: 0,
      sectionCount: 4,
      deltaX: -95,
      velocityPxPerMs: -0.2,
      containerWidth: 360,
    })).toBe(1);

    expect(resolveSwipeSectionIndex({
      currentIndex: 1,
      sectionCount: 4,
      deltaX: -32,
      velocityPxPerMs: -0.55,
      containerWidth: 360,
    })).toBe(2);

    expect(resolveSwipeSectionIndex({
      currentIndex: 3,
      sectionCount: 4,
      deltaX: -120,
      velocityPxPerMs: -0.8,
      containerWidth: 360,
    })).toBe(3);

    expect(resolveSwipeSectionIndex({
      currentIndex: 2,
      sectionCount: 4,
      deltaX: 90,
      velocityPxPerMs: 0.3,
      containerWidth: 360,
    })).toBe(1);

    expect(applySwipeEdgeResistance(100, 0, 4)).toBeCloseTo(28);
    expect(applySwipeEdgeResistance(-100, 3, 4)).toBeCloseTo(-28);
    expect(applySwipeEdgeResistance(-100, 1, 4)).toBe(-100);

    const strip = document.createElement("div");
    strip.className = "cadux-notes-strip";
    const child = document.createElement("button");
    strip.appendChild(child);
    expect(isSwipeOriginExcluded(child)).toBe(true);
  });
});
