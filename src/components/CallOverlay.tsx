import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { createPortal } from "react-dom";
import { useInRouterContext, useNavigate } from "react-router-dom";
import { AvatarBadge } from "./AvatarBadge";
import { CaduxArchMark } from "./CaduxArchMark";
import { CallSlideControl } from "./CallSlideControl";
import { Icon } from "./Icon";
import { useCall } from "../context/CallContext";
import { formatCallDuration } from "../domain/calls";
import { toCallPaletteCssVars, useCallThemePalette } from "../domain/callTheme";
import { isAndroidNative, type AndroidAudioRouteKind, type AndroidAudioRouteOption } from "../native/android";
import { ROUTES } from "../routes";

interface CallOverlayProps {
  publicRoute?: boolean;
}

interface PipGeometry {
  left: number;
  top: number;
  width: number;
}

const PIP_MIN_WIDTH = 96;
const PIP_MAX_WIDTH = 228;
const PIP_ASPECT_RATIO = 4 / 3;
const HUD_AUTO_HIDE_MS = 4200;

function attachStream(element: HTMLMediaElement | null, stream: MediaStream | null) {
  if (!element) return;
  if (element.srcObject !== stream) {
    element.srcObject = stream;
  }
  if (stream && typeof element.play === "function") {
    try {
      const result = element.play();
      if (result && typeof result.catch === "function") {
        void result.catch(() => undefined);
      }
    } catch {
      // Headless/jsdom or autoplay policies may reject programmatic play().
    }
  }
}

function getShortRouteLabel(
  route: AndroidAudioRouteKind,
  native: boolean,
  hasSelectableWebOutputs: boolean,
): string {
  if (route === "bluetooth") return "Bluetooth";
  if (route === "wired") return native ? "Headset" : "Headphones";
  if (route === "speaker") return "Speaker";
  if (route === "earpiece") return "Earpiece";
  return hasSelectableWebOutputs ? "System" : "Default";
}

function getDetailedRouteSummary(
  route: AndroidAudioRouteKind,
  outputs: AndroidAudioRouteOption[],
  selectedSinkId: string,
  native: boolean,
): string {
  if (native) {
    const matched = outputs.find((item) => item.kind === route);
    if (matched?.label) return matched.label;
    if (route === "bluetooth") return "Bluetooth audio";
    if (route === "wired") return "Wired headset";
    if (route === "speaker") return "Speakerphone";
    return "Phone earpiece";
  }
  const matchedSink = outputs.find((item) => item.id === selectedSinkId);
  if (matchedSink?.label) return matchedSink.label;
  if (route === "bluetooth") return "Bluetooth audio";
  if (route === "wired") return "Headphones";
  if (route === "speaker") return "Speaker";
  return "System default";
}

function getRouteIconName(route: AndroidAudioRouteKind): string {
  if (route === "earpiece") return "phone";
  if (route === "bluetooth") return "wifi";
  return "speaker";
}

export function clampPipGeometry(
  candidate: PipGeometry,
  stageWidth: number,
  stageHeight: number,
  hudVisible: boolean,
): PipGeometry {
  const safeWidthLimit = Math.max(PIP_MIN_WIDTH, Math.min(PIP_MAX_WIDTH, stageWidth - 24));
  const width = Math.max(PIP_MIN_WIDTH, Math.min(safeWidthLimit, Math.round(candidate.width)));
  const height = Math.round(width * PIP_ASPECT_RATIO);
  const minLeft = 12;
  const maxLeft = Math.max(minLeft, stageWidth - width - 12);
  const minTop = hudVisible ? 68 : 14;
  const bottomClearance = hudVisible ? 116 : 20;
  const maxTop = Math.max(minTop, stageHeight - height - bottomClearance);
  return {
    left: Math.max(minLeft, Math.min(maxLeft, Math.round(candidate.left))),
    top: Math.max(minTop, Math.min(maxTop, Math.round(candidate.top))),
    width,
  };
}

function OptionalRouterBackButton({
  className,
  onBeforeNavigate,
  targetPath,
  ariaLabel,
  children,
}: {
  className: string;
  onBeforeNavigate: () => void;
  targetPath: string;
  ariaLabel: string;
  children: React.ReactNode;
}) {
  const inRouter = useInRouterContext();
  if (!inRouter) {
    return (
      <button type="button" className={className} onClick={onBeforeNavigate} aria-label={ariaLabel}>
        {children}
      </button>
    );
  }
  return <RouterBackButton className={className} onBeforeNavigate={onBeforeNavigate} targetPath={targetPath} ariaLabel={ariaLabel}>{children}</RouterBackButton>;
}

function RouterBackButton({
  className,
  onBeforeNavigate,
  targetPath,
  ariaLabel,
  children,
}: {
  className: string;
  onBeforeNavigate: () => void;
  targetPath: string;
  ariaLabel: string;
  children: React.ReactNode;
}) {
  const navigate = useNavigate();
  return (
    <button
      type="button"
      className={className}
      aria-label={ariaLabel}
      onClick={() => {
        onBeforeNavigate();
        if (targetPath) navigate(targetPath);
      }}
    >
      {children}
    </button>
  );
}

function CaduxCallBackdrop() {
  return (
    <div className="cadux-call-backdrop-layers" aria-hidden="true">
      <div className="cadux-call-bg-base" />
      <div className="cadux-call-bg-silk is-one" />
      <div className="cadux-call-bg-silk is-two" />
      <div className="cadux-call-bg-silk is-three" />
      <div className="cadux-call-bg-edge" />
    </div>
  );
}

function HangupHandsetIcon() {
  return (
    <svg className="cadux-call-hangup-svg" viewBox="0 0 36 36" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M5.4 20.6c-.8-.9-.7-2.2.2-3 3.4-2.9 7.8-4.5 12.4-4.5s9 1.6 12.4 4.5c.9.8 1 2.1.2 3l-2.3 2.5c-.7.8-1.9.9-2.8.3l-2.5-1.7a2 2 0 0 1-.9-1.7v-1.9a13.2 13.2 0 0 0-8.2 0V20c0 .7-.3 1.3-.9 1.7l-2.5 1.7c-.9.6-2.1.5-2.8-.3l-2.3-2.5Z"
        fill="currentColor"
      />
    </svg>
  );
}

function CallMessageBubbleIcon() {
  return (
    <svg className="cadux-call-msg-svg" viewBox="0 0 24 24" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M12 3.5c-4.97 0-9 3.49-9 7.8 0 2.02.9 3.87 2.38 5.26-.16 1.35-.73 2.59-1.45 3.45-.2.24-.03.61.28.57 1.68-.22 3.31-.82 4.46-1.56 1.03.33 2.15.52 3.33.52 4.97 0 9-3.49 9-7.8 0-4.31-4.03-7.8-9-7.8Z"
        fill="currentColor"
      />
      <circle cx="8.5" cy="11.3" r="1.15" fill="var(--call-dyn-msg-dots, rgba(28, 22, 18, 0.72))" />
      <circle cx="12" cy="11.3" r="1.15" fill="var(--call-dyn-msg-dots, rgba(28, 22, 18, 0.72))" />
      <circle cx="15.5" cy="11.3" r="1.15" fill="var(--call-dyn-msg-dots, rgba(28, 22, 18, 0.72))" />
    </svg>
  );
}

export function CallOverlay({ publicRoute = false }: CallOverlayProps) {
  const {
    incomingCall,
    incomingCaller,
    incomingError,
    acceptingCallId,
    activeCall,
    localStream,
    remoteStream,
    inAndroidPip,
    androidPipSupported,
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
  } = useCall();

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const localPipRef = useRef<HTMLDivElement | null>(null);

  const [activeMenu, setActiveMenu] = useState<"audio" | "more" | null>(null);
  const [videoFitMode, setVideoFitMode] = useState<"cover" | "contain">("cover");
  const [hudVisible, setHudVisible] = useState(true);
  const [inWebPip, setInWebPip] = useState(false);
  const [pipNotice, setPipNotice] = useState("");
  const [pipGeometry, setPipGeometry] = useState<PipGeometry | null>(null);
  const [pipInteracting, setPipInteracting] = useState(false);
  const dragMovedRef = useRef(false);

  const dragSessionRef = useRef<{
    mode: "drag" | "resize";
    pointerId: number;
    startX: number;
    startY: number;
    origin: PipGeometry;
    stageWidth: number;
    stageHeight: number;
  } | null>(null);
  const hudTimerRef = useRef<number | null>(null);

  const isTerminal = Boolean(activeCall && (activeCall.uiState === "failed" || activeCall.uiState === "ended"));
  const isVideo = activeCall?.callType === "video";
  const isConnected = activeCall?.uiState === "connected";
  const isMinimized = Boolean(activeCall && !isTerminal && !inAndroidPip && (activeCall.minimized || publicRoute));
  const native = isAndroidNative();
  const webPipSupported = Boolean(
    !native
    && typeof document !== "undefined"
    && document.pictureInPictureEnabled
    && typeof HTMLVideoElement !== "undefined"
    && typeof HTMLVideoElement.prototype.requestPictureInPicture === "function",
  );

  const setRemoteAudioNode = useCallback((node: HTMLAudioElement | null) => {
    if (!node && remoteAudioRef.current) {
      remoteAudioRef.current.srcObject = null;
    }
    remoteAudioRef.current = node;
    bindRemoteAudioElement(node);
  }, [bindRemoteAudioElement]);

  useEffect(() => {
    setActiveMenu(null);
    setHudVisible(true);
  }, [activeCall?.callId, isMinimized, isTerminal]);

  useEffect(() => {
    if (!activeCall || activeCall.callType !== "video") {
      setPipGeometry(null);
      setVideoFitMode("cover");
    }
    setPipNotice("");
  }, [activeCall?.callId, activeCall?.callType]);

  // Keep browser Picture-in-Picture state synchronized and exit cleanly when calls end.
  useEffect(() => {
    const videoEl = remoteVideoRef.current;
    if (!videoEl || native) {
      setInWebPip(false);
      return undefined;
    }
    const onEnterPip = () => setInWebPip(true);
    const onLeavePip = () => setInWebPip(false);
    videoEl.addEventListener("enterpictureinpicture", onEnterPip);
    videoEl.addEventListener("leavepictureinpicture", onLeavePip);
    if (isTerminal && typeof document !== "undefined" && document.pictureInPictureElement === videoEl) {
      void document.exitPictureInPicture().catch(() => undefined);
    }
    return () => {
      videoEl.removeEventListener("enterpictureinpicture", onEnterPip);
      videoEl.removeEventListener("leavepictureinpicture", onLeavePip);
    };
  }, [activeCall?.callId, isTerminal, isVideo, native, isMinimized]);

  // Clamp dragged PiP position on viewport resize or HUD state changes so it stays safely on screen.
  useEffect(() => {
    if (!pipGeometry || !stageRef.current) return;
    const rect = stageRef.current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const clamped = clampPipGeometry(pipGeometry, rect.width, rect.height, hudVisible);
    if (clamped.left !== pipGeometry.left || clamped.top !== pipGeometry.top || clamped.width !== pipGeometry.width) {
      setPipGeometry(clamped);
    }
  }, [hudVisible, pipGeometry]);

  useEffect(() => {
    if (typeof window === "undefined" || !isVideo || isMinimized) return undefined;
    const onResize = () => {
      const stageRect = stageRef.current?.getBoundingClientRect();
      if (!stageRect || stageRect.width <= 0 || stageRect.height <= 0) return;
      setPipGeometry((current) => (current ? clampPipGeometry(current, stageRect.width, stageRect.height, hudVisible) : current));
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [isVideo, isMinimized, hudVisible]);

  // Auto-hide video HUD after inactivity while keeping it locked visible during menus, PiP drag,
  // connection transitions, error states, and reduced-motion accessibility mode.
  const bumpHudActivity = useCallback(() => {
    setHudVisible(true);
    if (hudTimerRef.current !== null && typeof window !== "undefined") {
      window.clearTimeout(hudTimerRef.current);
      hudTimerRef.current = null;
    }
    if (
      typeof window === "undefined"
      || !isVideo
      || !isConnected
      || isTerminal
      || isMinimized
      || inAndroidPip
      || Boolean(activeMenu)
      || pipInteracting
      || Boolean(activeCall?.errorMessage)
    ) {
      return;
    }
    const reducedMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      return;
    }
    hudTimerRef.current = window.setTimeout(() => {
      hudTimerRef.current = null;
      setHudVisible(false);
    }, HUD_AUTO_HIDE_MS);
  }, [activeCall?.errorMessage, activeMenu, inAndroidPip, isConnected, isMinimized, isTerminal, isVideo, pipInteracting]);

  useEffect(() => {
    bumpHudActivity();
    return () => {
      if (hudTimerRef.current !== null && typeof window !== "undefined") {
        window.clearTimeout(hudTimerRef.current);
        hudTimerRef.current = null;
      }
    };
  }, [bumpHudActivity]);

  useEffect(() => {
    if (!activeMenu || typeof window === "undefined") return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setActiveMenu(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeMenu]);

  // Keep one dedicated remote <audio> sink active and ensure remote <video> stays strictly muted
  // so video calls never produce duplicated audio playback.
  useEffect(() => {
    const activeLocalStream = isTerminal ? null : localStream;
    const activeRemoteStream = isTerminal ? null : remoteStream;

    attachStream(localVideoRef.current, activeLocalStream);

    if (remoteVideoRef.current) {
      remoteVideoRef.current.defaultMuted = true;
      remoteVideoRef.current.muted = true;
      attachStream(remoteVideoRef.current, activeRemoteStream);
    }

    if (remoteAudioRef.current) {
      remoteAudioRef.current.muted = false;
      attachStream(remoteAudioRef.current, activeRemoteStream);
    }
  }, [
    localStream,
    remoteStream,
    isTerminal,
    activeCall?.callId,
    activeCall?.callType,
    isMinimized,
    inAndroidPip,
    activeCall?.cameraEnabled,
    activeCall?.remoteCameraEnabled,
  ]);

  useEffect(() => () => {
    if (typeof document !== "undefined" && document.pictureInPictureElement && document.pictureInPictureElement === remoteVideoRef.current) {
      void document.exitPictureInPicture().catch(() => undefined);
    }
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
    if (remoteAudioRef.current) remoteAudioRef.current.srcObject = null;
  }, []);

  // Pointer drag and corner resize listeners for floating local video preview.
  useEffect(() => {
    if (!pipInteracting || typeof window === "undefined") return undefined;

    const onPointerMove = (event: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      const dx = event.clientX - session.startX;
      const dy = event.clientY - session.startY;
      if (Math.abs(dx) + Math.abs(dy) >= 4) {
        dragMovedRef.current = true;
      }

      if (session.mode === "drag") {
        setPipGeometry(clampPipGeometry(
          {
            left: session.origin.left + dx,
            top: session.origin.top + dy,
            width: session.origin.width,
          },
          session.stageWidth,
          session.stageHeight,
          hudVisible,
        ));
      } else {
        setPipGeometry(clampPipGeometry(
          {
            left: session.origin.left,
            top: session.origin.top,
            width: session.origin.width + dx,
          },
          session.stageWidth,
          session.stageHeight,
          hudVisible,
        ));
      }
    };

    const stopInteraction = (event: PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session || event.pointerId !== session.pointerId) return;
      dragSessionRef.current = null;
      setPipInteracting(false);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", stopInteraction);
    window.addEventListener("pointercancel", stopInteraction);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", stopInteraction);
      window.removeEventListener("pointercancel", stopInteraction);
    };
  }, [pipInteracting, hudVisible]);

  const incomingPalette = useCallThemePalette(incomingCaller?.profile, incomingCaller?.uid || incomingCall?.callerId || "incoming");
  const activePalette = useCallThemePalette(activeCall?.peer.profile, activeCall?.peer.uid || activeCall?.callId || "active");
  const incomingPaletteStyle = toCallPaletteCssVars(incomingPalette);
  const activePaletteStyle = toCallPaletteCssVars(activePalette);

  if (typeof document === "undefined") return null;

  const incomingDisplayName = incomingCaller
    ? (incomingCaller.customNickname?.trim() || incomingCaller.profile?.displayName?.trim() || incomingCaller.name)
    : "";
  const incomingHandle = incomingCaller?.profile?.username
    && `@${incomingCaller.profile.username}` !== incomingDisplayName
    ? `@${incomingCaller.profile.username}`
    : (incomingCaller && incomingCaller.name.startsWith("@") && incomingCaller.name !== incomingDisplayName
        ? incomingCaller.name
        : "");

  const incomingBanner = !publicRoute && !activeCall && incomingCall && incomingCaller ? (
    <div
      className={`call-incoming-banner is-immersive${incomingPalette.isLight ? " is-light-palette" : ""}`}
      role="alertdialog"
      aria-label="Incoming call"
      aria-live="assertive"
      style={incomingPaletteStyle}
      data-palette-light={incomingPalette.isLight ? "true" : "false"}
    >
      <CaduxCallBackdrop />
      <div className="cadux-incoming-shell">
        <div className="cadux-incoming-top">
          <CaduxArchMark />
          {incomingCall.callType === "video" && (
            <span className="cadux-incoming-type-chip">
              <Icon name="video" />
              <span>Video call</span>
            </span>
          )}
          <span className="sr-only">
            {incomingCall.callType === "video" ? "Incoming video call" : "Incoming voice call"}
          </span>
        </div>

        <div className="cadux-call-hero">
          <div className="cadux-call-avatar-stage">
            <span className="cadux-call-avatar-halo" aria-hidden="true" />
            <AvatarBadge className="cadux-call-avatar" profile={incomingCaller.profile} />
          </div>
          <div className="cadux-call-identity">
            <h2 className="cadux-call-name">{incomingDisplayName}</h2>
            {incomingHandle && !incomingCaller.customNickname && (
              <span className="cadux-call-handle-sr sr-only">{incomingHandle}</span>
            )}
            {incomingError && <p className="call-inline-error cadux-call-error" role="alert">{incomingError}</p>}
          </div>
        </div>

        <div className="cadux-incoming-controls">
          <div className="cadux-incoming-sliders">
            <CallSlideControl
              key={`${incomingCall.id}-answer`}
              variant="answer"
              label="Slide to answer"
              ariaLabel="Accept call"
              disabled={acceptingCallId === incomingCall.id}
              onTrigger={() => void acceptIncomingCall(incomingCall)}
            />
            <CallSlideControl
              key={`${incomingCall.id}-reject`}
              variant="reject"
              label="Slide to reject"
              ariaLabel="Decline call"
              disabled={acceptingCallId === incomingCall.id}
              onTrigger={() => void rejectIncomingCall(incomingCall.id)}
            />
          </div>
          <button
            type="button"
            className="cadux-call-msg-circle is-incoming"
            onClick={() => void messageIncomingCall(incomingCall.id, incomingCall.conversationId)}
            aria-label="Message caller"
            disabled={acceptingCallId === incomingCall.id}
          >
            <CallMessageBubbleIcon />
          </button>
        </div>
      </div>
    </div>
  ) : null;

  if (!activeCall && !incomingBanner) return null;
  if (!activeCall) {
    return createPortal(incomingBanner, document.body);
  }

  const isPulsing = (
    activeCall.uiState === "calling"
    || activeCall.uiState === "ringing"
    || activeCall.uiState === "connecting"
    || activeCall.uiState === "reconnecting"
  );
  const isOutgoingVoicePreConnect = !isVideo
    && activeCall.role === "caller"
    && (activeCall.uiState === "calling" || activeCall.uiState === "ringing");

  const statusText = activeCall.uiState === "calling"
    ? "Calling…"
    : activeCall.uiState === "ringing"
      ? "Ringing…"
      : activeCall.uiState === "connecting"
        ? "Connecting…"
        : activeCall.uiState === "reconnecting"
          ? "Reconnecting…"
          : isConnected
            ? formatCallDuration(activeCall.durationSec)
            : activeCall.errorMessage || (activeCall.uiState === "ended" ? "Ended" : "Call failed");

  const displayName = activeCall.peer.customNickname?.trim()
    || activeCall.peer.profile?.displayName?.trim()
    || activeCall.peer.name;
  const secondaryHandle = activeCall.peer.profile?.username
    && `@${activeCall.peer.profile.username}` !== displayName
    && !activeCall.peer.customNickname
    ? `@${activeCall.peer.profile.username}`
    : "";

  const outputs = activeCall.audioOutputs;
  const hasWebSelectableOutputs = !native && activeCall.audioOutputSupported && outputs.length > 0;
  const hasMultipleAndroidRoutes = native && (outputs.length > 2 || activeCall.bluetoothPermissionNeeded);
  const canOpenOutputMenu = native ? hasMultipleAndroidRoutes : hasWebSelectableOutputs;
  const routeIconName = getRouteIconName(activeCall.audioRoute);
  const routeButtonLabel = getShortRouteLabel(activeCall.audioRoute, native, hasWebSelectableOutputs);
  const routeSummaryText = getDetailedRouteSummary(activeCall.audioRoute, outputs, activeCall.selectedAudioSinkId, native);

  const openPeerConversation = () => {
    if (activeCall.conversationId && typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("cadux:open-chat", {
        detail: { conversationId: activeCall.conversationId, focusComposer: false },
      }));
    }
    setCallMinimized(true);
    setActiveMenu(null);
  };

  const startPipInteraction = (mode: "drag" | "resize", event: ReactPointerEvent<HTMLElement>) => {
    if (!stageRef.current || !localPipRef.current) return;
    event.stopPropagation();
    const stageRect = stageRef.current.getBoundingClientRect();
    const pipRect = localPipRef.current.getBoundingClientRect();
    const fallbackWidth = Math.max(stageRect.width, typeof window !== "undefined" ? window.innerWidth : 360);
    const fallbackHeight = Math.max(stageRect.height, typeof window !== "undefined" ? window.innerHeight : 640);
    const origin: PipGeometry = pipGeometry ?? {
      left: pipRect.left - stageRect.left,
      top: pipRect.top - stageRect.top,
      width: pipRect.width > 0 ? pipRect.width : 132,
    };
    dragMovedRef.current = false;
    dragSessionRef.current = {
      mode,
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin,
      stageWidth: fallbackWidth,
      stageHeight: fallbackHeight,
    };
    setPipGeometry(origin);
    setPipInteracting(true);
    bumpHudActivity();
  };

  const stepResizeLocalPip = () => {
    const stageRect = stageRef.current?.getBoundingClientRect();
    const stageW = stageRect && stageRect.width > 0 ? stageRect.width : (typeof window !== "undefined" ? window.innerWidth : 360);
    const stageH = stageRect && stageRect.height > 0 ? stageRect.height : (typeof window !== "undefined" ? window.innerHeight : 640);
    const currentWidth = pipGeometry?.width ?? (localPipRef.current?.getBoundingClientRect().width || 132);
    const nextWidth = currentWidth < 135 ? 160 : currentWidth < 190 ? 204 : 112;
    const pipRect = localPipRef.current?.getBoundingClientRect();
    const currentLeft = pipGeometry?.left ?? (pipRect && stageRect ? pipRect.left - stageRect.left : Math.max(12, stageW - nextWidth - 16));
    const currentTop = pipGeometry?.top ?? (pipRect && stageRect ? pipRect.top - stageRect.top : 74);
    setPipGeometry(clampPipGeometry({ left: currentLeft, top: currentTop, width: nextWidth }, stageW, stageH, hudVisible));
    bumpHudActivity();
  };

  const renderAudioOutputControl = () => {
    if (!native && !hasWebSelectableOutputs) {
      return (
        <button
          type="button"
          className="call-ctrl-btn is-muted-control"
          disabled
          aria-label="Audio output: System default"
          title="Audio output selection is unavailable in this browser; using system default."
        >
          <Icon name="speaker" />
          <span>Default</span>
        </button>
      );
    }

    if (canOpenOutputMenu) {
      const isHighlighted = activeMenu === "audio" || (native && activeCall.audioRoute !== "earpiece");
      return (
        <button
          type="button"
          className={`call-ctrl-btn${isHighlighted ? " is-active-positive" : ""}`}
          onClick={() => {
            bumpHudActivity();
            setActiveMenu((prev) => (prev === "audio" ? null : "audio"));
          }}
          aria-label="Choose audio output"
          aria-haspopup="menu"
          aria-expanded={activeMenu === "audio"}
        >
          <Icon name={routeIconName} />
          <span>{routeButtonLabel}</span>
        </button>
      );
    }

    return (
      <button
        type="button"
        className={`call-ctrl-btn${activeCall.speakerEnabled ? " is-active-positive" : ""}`}
        onClick={() => {
          bumpHudActivity();
          setActiveMenu(null);
          void toggleSpeaker();
        }}
        aria-label={activeCall.speakerEnabled ? "Turn speaker off" : "Turn speaker on"}
        aria-pressed={activeCall.speakerEnabled}
      >
        <Icon name={activeCall.speakerEnabled ? "speaker" : "phone"} />
        <span>{activeCall.speakerEnabled ? "Speaker" : "Earpiece"}</span>
      </button>
    );
  };

  const renderPopoverMenu = () => {
    if (activeMenu === "audio" && canOpenOutputMenu) {
      return (
        <div className="call-dock-popover" role="menu" aria-label="Audio output options">
          <div className="call-dock-popover-head">Audio output</div>
          {outputs.map((option) => {
            const isSelected = native
              ? activeCall.audioRoute === option.kind
              : activeCall.selectedAudioSinkId === option.id;
            const optionTarget = native ? option.kind : option.id;
            return (
              <button
                key={`${option.kind}-${option.id}`}
                type="button"
                role="menuitemradio"
                aria-checked={isSelected}
                className={`call-dock-menu-item${isSelected ? " is-selected" : ""}`}
                onClick={() => {
                  bumpHudActivity();
                  setActiveMenu(null);
                  void selectAudioOutput(optionTarget);
                }}
              >
                <Icon name={getRouteIconName(option.kind)} />
                <span>{option.label}</span>
                {isSelected && <Icon name="check" className="call-dock-check" />}
              </button>
            );
          })}
          {native && activeCall.bluetoothPermissionNeeded && (
            <button
              type="button"
              role="menuitem"
              className="call-dock-menu-item is-action"
              onClick={() => {
                bumpHudActivity();
                setActiveMenu(null);
                void requestBluetoothPermission();
              }}
            >
              <Icon name="wifi" />
              <span>Allow Bluetooth audio</span>
            </button>
          )}
        </div>
      );
    }

    if (activeMenu === "more") {
      return (
        <div className="call-dock-popover" role="menu" aria-label="More call actions">
          <button
            type="button"
            role="menuitem"
            className="call-dock-menu-item"
            onClick={() => {
              setCallMinimized(true);
              setActiveMenu(null);
            }}
          >
            <Icon name="minus" />
            <span>Minimize call</span>
          </button>
          {isVideo && ((native && androidPipSupported) || (!native && webPipSupported && hasRemoteVideoTrack && remoteVideoVisible)) && (
            <button
              type="button"
              role="menuitem"
              className="call-dock-menu-item"
              onClick={() => {
                setActiveMenu(null);
                setPipNotice("");
                if (native) {
                  void enterPictureInPicture();
                  return;
                }
                const videoEl = remoteVideoRef.current;
                if (!videoEl || typeof document === "undefined") return;
                if (document.pictureInPictureElement === videoEl) {
                  void document.exitPictureInPicture().catch(() => {
                    setPipNotice("Could not exit browser Picture in Picture.");
                  });
                } else if (videoEl.readyState >= 1) {
                  void videoEl.requestPictureInPicture().catch(() => {
                    setPipNotice("Browser Picture in Picture could not be opened right now.");
                  });
                } else {
                  setPipNotice("Waiting for remote video before opening Picture in Picture.");
                }
              }}
            >
              <Icon name="pip" />
              <span>{inWebPip ? "Exit Picture in Picture" : "Picture in Picture"}</span>
            </button>
          )}
          {activeCall.conversationId && (
            <button
              type="button"
              role="menuitem"
              className="call-dock-menu-item"
              onClick={openPeerConversation}
            >
              <Icon name="message" />
              <span>Open conversation</span>
            </button>
          )}
          {native && activeCall.bluetoothPermissionNeeded && (
            <button
              type="button"
              role="menuitem"
              className="call-dock-menu-item is-action"
              onClick={() => {
                bumpHudActivity();
                setActiveMenu(null);
                void requestBluetoothPermission();
              }}
            >
              <Icon name="wifi" />
              <span>Allow Bluetooth audio</span>
            </button>
          )}
        </div>
      );
    }

    return null;
  };

  const hasRemoteVideoTrack = Boolean(remoteStream && remoteStream.getVideoTracks().length > 0);
  const remoteVideoVisible = hasRemoteVideoTrack && activeCall.remoteCameraEnabled;
  const showPermissionRetry = activeCall.errorCode === "permission-denied" || activeCall.errorCode === "device-busy";
  const remotePlaceholderText = isConnected && !activeCall.remoteCameraEnabled
    ? `${displayName}'s camera is off`
    : statusText;

  return createPortal(
    <>
      <audio
        key="call-remote-audio-sink"
        ref={setRemoteAudioNode}
        autoPlay
        playsInline
        data-testid="call-remote-audio"
        aria-hidden="true"
      />
      {isMinimized ? (
        <div className={`call-minimized-pill${publicRoute ? " is-public-route" : ""}`} role="region" aria-label="Ongoing call">
          <OptionalRouterBackButton
            className="call-minimized-expand"
            targetPath={publicRoute ? (activeCall.conversationId ? `${ROUTES.chat}/${activeCall.conversationId}` : ROUTES.chat) : ""}
            onBeforeNavigate={() => setCallMinimized(false)}
            ariaLabel="Return to call"
          >
            <AvatarBadge className="call-minimized-avatar" profile={activeCall.peer.profile} />
            <span className="call-minimized-copy">
              <strong>{displayName}</strong>
              <span>{statusText}</span>
            </span>
          </OptionalRouterBackButton>
          <button
            type="button"
            className={`call-ctrl-btn is-compact${activeCall.micMuted ? " is-active" : ""}`}
            onClick={toggleMic}
            aria-label={activeCall.micMuted ? "Unmute microphone" : "Mute microphone"}
            aria-pressed={activeCall.micMuted}
          >
            <Icon name={activeCall.micMuted ? "mic-off" : "mic"} />
          </button>
          <button
            type="button"
            className="call-ctrl-btn is-compact is-danger"
            onClick={() => void endActiveCall()}
            aria-label="End call"
          >
            <Icon name="phone-off" />
          </button>
        </div>
      ) : (
        <div
          className={`call-modal-backdrop${isVideo ? " is-video" : " is-audio"}${inAndroidPip ? " is-android-pip" : ""}${!isVideo && activePalette.isLight ? " is-light-palette" : ""}`}
          role="dialog"
          aria-modal="true"
          aria-label={isVideo ? `Video call with ${displayName}` : `Voice call with ${displayName}`}
          style={!isVideo ? activePaletteStyle : undefined}
          data-palette-light={!isVideo ? (activePalette.isLight ? "true" : "false") : undefined}
          onClick={() => {
            if (activeMenu) setActiveMenu(null);
            bumpHudActivity();
          }}
        >
          <div
            ref={stageRef}
            className={`call-stage${isVideo ? " is-video" : " is-audio"}${isOutgoingVoicePreConnect ? " is-outgoing-immersive" : ""}${!isVideo && !isOutgoingVoicePreConnect ? " is-voice-immersive" : ""}${isVideo && !hudVisible ? " is-hud-hidden" : ""}${inAndroidPip ? " is-android-pip" : ""}`}
            data-testid="call-stage"
            onPointerDown={() => bumpHudActivity()}
            onKeyDown={() => bumpHudActivity()}
            onClick={(event) => {
              event.stopPropagation();
              if (activeMenu && !(event.target as HTMLElement).closest(".call-dock-wrap")) {
                setActiveMenu(null);
              }
              bumpHudActivity();
            }}
          >
            {!isVideo && <CaduxCallBackdrop />}
            {isVideo ? (
              <>
                {!inAndroidPip && (
                  <header className="call-stage-head">
                    <div className="call-stage-peer">
                      <AvatarBadge className="call-stage-avatar-sm" profile={activeCall.peer.profile} />
                      <div className="call-stage-peer-copy">
                        <div className="call-voice-name-row">
                          <h2>{displayName}</h2>
                          {activeCall.remoteMicMuted && !isTerminal && (
                            <span className="call-peer-state-pill" data-testid="call-peer-mic-muted">
                              <Icon name="mic-off" />
                              <span>Peer muted</span>
                            </span>
                          )}
                        </div>
                        <p className="call-stage-status" data-testid="call-status-text">{statusText}</p>
                      </div>
                    </div>
                    {!isTerminal && (
                      <div className="call-stage-head-actions">
                        <button
                          type="button"
                          className="call-minimize-btn"
                          onClick={(event) => {
                            event.stopPropagation();
                            setVideoFitMode((prev) => (prev === "cover" ? "contain" : "cover"));
                            bumpHudActivity();
                          }}
                          aria-label={videoFitMode === "cover" ? "Fit full video in frame" : "Fill screen with video"}
                          title={videoFitMode === "cover" ? "Fit video in frame" : "Fill frame"}
                        >
                          <Icon name={videoFitMode === "cover" ? "minimize" : "maximize"} />
                        </button>
                        <button
                          type="button"
                          className="call-minimize-btn"
                          onClick={() => setCallMinimized(true)}
                          aria-label="Minimize call"
                          title="Minimize"
                        >
                          <Icon name="minus" />
                        </button>
                      </div>
                    )}
                  </header>
                )}

                <div className="call-video-grid">
                  <div className="call-remote-surface">
                    <video
                      ref={remoteVideoRef}
                      className={`call-remote-video${remoteVideoVisible ? " is-ready" : ""} ${videoFitMode === "contain" ? "is-contain" : "is-cover"}`}
                      autoPlay
                      playsInline
                      muted
                      data-testid="call-remote-video"
                    />
                    {!remoteVideoVisible && (
                      <div className="call-remote-placeholder" data-testid="call-remote-placeholder">
                        <AvatarBadge className="call-hero-avatar is-voice" profile={activeCall.peer.profile} />
                        <strong>{displayName}</strong>
                        <span>{remotePlaceholderText}</span>
                      </div>
                    )}
                  </div>
                  {!isTerminal && (
                    <div
                      ref={localPipRef}
                      className={`call-local-pip${pipInteracting ? " is-dragging" : ""}${inAndroidPip ? " is-in-android-pip" : ""}`}
                      data-testid="call-local-pip"
                      style={!inAndroidPip && pipGeometry
                        ? {
                            left: `${pipGeometry.left}px`,
                            top: `${pipGeometry.top}px`,
                            width: `${pipGeometry.width}px`,
                            right: "auto",
                          }
                        : undefined}
                      onPointerDown={!inAndroidPip ? (event) => startPipInteraction("drag", event) : undefined}
                      role="region"
                      aria-label="Your video preview (drag to move)"
                    >
                      <video
                        ref={localVideoRef}
                        className={`call-local-video${activeCall.facingMode === "user" ? " is-mirrored" : ""}${activeCall.cameraEnabled ? "" : " is-hidden"}`}
                        autoPlay
                        playsInline
                        muted
                        data-testid="call-local-video"
                      />
                      {!activeCall.cameraEnabled && (
                        <div className="call-local-off" data-testid="call-local-off-placeholder">
                          <Icon name="video-off" />
                          <span>Camera off</span>
                        </div>
                      )}
                      {!inAndroidPip && (
                        <button
                          type="button"
                          className="call-local-pip-resize"
                          data-testid="call-pip-resize-handle"
                          aria-label="Resize video preview"
                          title="Drag or tap to resize preview"
                          onPointerDown={(event) => startPipInteraction("resize", event)}
                          onClick={(event) => {
                            event.stopPropagation();
                            if (dragMovedRef.current) {
                              dragMovedRef.current = false;
                              return;
                            }
                            stepResizeLocalPip();
                          }}
                        />
                      )}
                    </div>
                  )}
                </div>
              </>
            ) : isOutgoingVoicePreConnect ? (
              <div className="cadux-outgoing-shell">
                <div className="cadux-incoming-top">
                  <CaduxArchMark />
                </div>

                <div className="cadux-call-hero is-outgoing">
                  <div className={`cadux-call-avatar-stage${isPulsing ? " is-pulsing" : ""}`}>
                    <span className="cadux-call-avatar-halo" aria-hidden="true" />
                    <AvatarBadge className="cadux-call-avatar" profile={activeCall.peer.profile} />
                  </div>
                  <div className="cadux-call-identity">
                    <h2 className="cadux-call-name">{displayName}</h2>
                    {secondaryHandle && <span className="sr-only">{secondaryHandle}</span>}
                    <p className="cadux-call-status" data-testid="call-status-text">{statusText}</p>
                  </div>
                </div>

                {(activeCall.errorMessage || pipNotice) && (
                  <div className="call-feedback-banner cadux-call-error-banner" role="alert">
                    <p>{activeCall.errorMessage || pipNotice}</p>
                    {showPermissionRetry && (
                      <button type="button" className="btn btn--ghost btn--sm" onClick={() => void retryCallPermissions()}>
                        Try again
                      </button>
                    )}
                  </div>
                )}

                <div className="cadux-outgoing-actions">
                  <div className="cadux-outgoing-action-unit">
                    <button
                      type="button"
                      className="cadux-call-end-circle is-end-persistent"
                      onClick={() => {
                        setActiveMenu(null);
                        void endActiveCall();
                      }}
                      aria-label="End call"
                    >
                      <HangupHandsetIcon />
                    </button>
                    <span className="cadux-outgoing-action-label is-end">End call</span>
                  </div>

                  {activeCall.conversationId && (
                    <div className="cadux-outgoing-action-unit">
                      <button
                        type="button"
                        className="cadux-call-msg-circle is-outgoing"
                        onClick={openPeerConversation}
                        aria-label="Message caller"
                      >
                        <CallMessageBubbleIcon />
                      </button>
                      <span className="cadux-outgoing-action-label">Message</span>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <>
                <header className="call-voice-top cadux-voice-active-top">
                  <div className="call-stage-peer">
                    <AvatarBadge className="call-stage-avatar-sm" profile={activeCall.peer.profile} />
                    <div className="call-stage-peer-copy">
                      <div className="call-voice-name-row">
                        <h2>{displayName}</h2>
                        {secondaryHandle && <span className="call-voice-handle">{secondaryHandle}</span>}
                        {activeCall.remoteMicMuted && !isTerminal && (
                          <span className="call-peer-state-pill" data-testid="call-peer-mic-muted">
                            <Icon name="mic-off" />
                            <span>Peer muted</span>
                          </span>
                        )}
                      </div>
                      <div className="call-voice-status-row">
                        {isConnected && (
                          <span className="call-voice-state-chip is-connected">Connected</span>
                        )}
                        <span
                          className={`call-stage-status${isConnected ? " is-timer" : ""}`}
                          data-testid="call-status-text"
                        >
                          {statusText}
                        </span>
                      </div>
                    </div>
                  </div>
                  {!isTerminal && (
                    <button
                      type="button"
                      className="call-minimize-btn"
                      onClick={() => setCallMinimized(true)}
                      aria-label="Minimize call"
                      title="Minimize"
                    >
                      <Icon name="minus" />
                    </button>
                  )}
                </header>

                <main className="call-voice-center">
                  <div className={`cadux-call-avatar-stage is-active-voice${isPulsing ? " is-pulsing" : ""}`}>
                    <span className="cadux-call-avatar-halo" aria-hidden="true" />
                    <AvatarBadge className="cadux-call-avatar" profile={activeCall.peer.profile} />
                  </div>
                  <div className="call-voice-route-pill cadux-voice-route-glass" data-testid="call-audio-route-badge">
                    <Icon name={routeIconName} />
                    <span>Audio: {routeSummaryText}</span>
                  </div>
                  {activeCall.micMuted && !isTerminal && (
                    <p className="call-voice-mute-hint">Microphone muted</p>
                  )}
                </main>
              </>
            )}

            {!inAndroidPip && !isOutgoingVoicePreConnect && (activeCall.errorMessage || pipNotice) && (
              <div className="call-feedback-banner" role="alert">
                <p>{activeCall.errorMessage || pipNotice}</p>
                {showPermissionRetry && (
                  <button type="button" className="btn btn--ghost btn--sm" onClick={() => void retryCallPermissions()}>
                    Try again
                  </button>
                )}
              </div>
            )}

            {!inAndroidPip && !isOutgoingVoicePreConnect && (isTerminal ? (
              <div className={`call-controls-dock is-terminal${isVideo ? " is-video-terminal" : " is-voice"}`}>
                {activeCall.uiState === "failed" && !showPermissionRetry && activeCall.conversationId && (
                  <button type="button" className="btn btn--primary" onClick={() => void retryCallPermissions()}>
                    Call again
                  </button>
                )}
                <button type="button" className="btn btn--ghost" onClick={dismissEndedCall}>
                  Close
                </button>
              </div>
            ) : (
              <div className={`call-dock-wrap${isVideo ? " is-video" : " is-voice"}`}>
                {renderPopoverMenu()}
                <div className={`call-controls-dock${isVideo ? " is-video-dock" : " is-voice"}`} role="toolbar" aria-label="Call controls">
                  <button
                    type="button"
                    className={`call-ctrl-btn call-secondary-ctrl${activeCall.micMuted ? " is-active" : ""}`}
                    onClick={() => {
                      bumpHudActivity();
                      toggleMic();
                    }}
                    aria-label={activeCall.micMuted ? "Unmute microphone" : "Mute microphone"}
                    aria-pressed={activeCall.micMuted}
                  >
                    <Icon name={activeCall.micMuted ? "mic-off" : "mic"} />
                    <span>{activeCall.micMuted ? "Unmute" : "Mute"}</span>
                  </button>

                  {isVideo && (
                    <button
                      type="button"
                      className={`call-ctrl-btn call-secondary-ctrl${!activeCall.cameraEnabled ? " is-active" : ""}`}
                      onClick={() => {
                        bumpHudActivity();
                        void toggleCamera();
                      }}
                      aria-label={activeCall.cameraEnabled ? "Turn camera off" : "Turn camera on"}
                      aria-pressed={!activeCall.cameraEnabled}
                      disabled={!localStream}
                    >
                      <Icon name={activeCall.cameraEnabled ? "video" : "video-off"} />
                      <span>{activeCall.cameraEnabled ? "Camera" : "Cam off"}</span>
                    </button>
                  )}

                  {isVideo && (activeCall.canFlipCamera || native) && (
                    <button
                      type="button"
                      className="call-ctrl-btn call-secondary-ctrl"
                      onClick={() => {
                        bumpHudActivity();
                        void switchCamera();
                      }}
                      aria-label="Switch camera"
                      disabled={!activeCall.cameraEnabled}
                    >
                      <Icon name="camera-switch" />
                      <span>Flip</span>
                    </button>
                  )}

                  <span className="call-secondary-ctrl call-ctrl-slot">
                    {renderAudioOutputControl()}
                  </span>

                  <button
                    type="button"
                    className={`call-ctrl-btn call-secondary-ctrl${activeMenu === "more" ? " is-active-positive" : ""}`}
                    onClick={() => {
                      bumpHudActivity();
                      setActiveMenu((prev) => (prev === "more" ? null : "more"));
                    }}
                    aria-label="More call actions"
                    aria-haspopup="menu"
                    aria-expanded={activeMenu === "more"}
                  >
                    <Icon name="more" />
                    <span>More</span>
                  </button>

                  <button
                    type="button"
                    className="call-ctrl-btn is-danger is-end-persistent"
                    onClick={() => {
                      setActiveMenu(null);
                      void endActiveCall();
                    }}
                    aria-label="End call"
                  >
                    <Icon name="phone-off" />
                    <span>End</span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </>,
    document.body,
  );
}
