import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { AvatarBadge } from "./AvatarBadge";
import { Icon } from "./Icon";
import { useCall } from "../context/CallContext";
import { formatCallDuration } from "../domain/calls";
import { isAndroidNative } from "../native/android";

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

export function CallOverlay() {
  const {
    incomingCall,
    incomingCaller,
    incomingError,
    activeCall,
    localStream,
    remoteStream,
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
  } = useCall();

  const localVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteVideoRef = useRef<HTMLVideoElement | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    attachStream(localVideoRef.current, localStream);
  }, [localStream, activeCall?.callType, activeCall?.minimized, activeCall?.cameraEnabled]);

  useEffect(() => {
    attachStream(remoteVideoRef.current, remoteStream);
    attachStream(remoteAudioRef.current, remoteStream);
  }, [remoteStream, activeCall?.callType, activeCall?.minimized]);

  // On Android native, audio routes cleanly between earpiece and speakerphone via AudioManager.
  // On desktop/web without separate earpiece routing, toggling speaker mutes remote output element.
  const webMuteRemoteOutput = !isAndroidNative() && Boolean(activeCall && !activeCall.speakerEnabled);

  useEffect(() => {
    if (remoteAudioRef.current) remoteAudioRef.current.muted = webMuteRemoteOutput;
    if (remoteVideoRef.current) remoteVideoRef.current.muted = webMuteRemoteOutput;
  }, [webMuteRemoteOutput]);

  if (typeof document === "undefined") return null;

  const incomingBanner = !activeCall && incomingCall && incomingCaller ? (
    <div className="call-incoming-banner" role="alertdialog" aria-label="Incoming call" aria-live="assertive">
      <div className="call-incoming-peer">
        <AvatarBadge className="call-incoming-avatar" profile={incomingCaller.profile} />
        <div className="call-incoming-copy">
          <strong>{incomingCaller.name}</strong>
          <span>{incomingCall.callType === "video" ? "Incoming video call" : "Incoming voice call"}</span>
          {incomingError && <p className="call-inline-error" role="alert">{incomingError}</p>}
        </div>
      </div>
      <div className="call-incoming-actions">
        <button
          type="button"
          className="call-action-btn is-reject"
          onClick={() => void rejectIncomingCall(incomingCall.id)}
          aria-label="Reject call"
        >
          <Icon name="phone-off" />
          <span>Reject</span>
        </button>
        <button
          type="button"
          className="call-action-btn is-accept"
          onClick={() => void acceptIncomingCall(incomingCall)}
          aria-label="Accept call"
        >
          <Icon name={incomingCall.callType === "video" ? "video" : "phone"} />
          <span>Accept</span>
        </button>
      </div>
    </div>
  ) : null;

  if (!activeCall) {
    return incomingBanner ? createPortal(incomingBanner, document.body) : null;
  }

  const isVideo = activeCall.callType === "video";
  const isTerminal = activeCall.uiState === "failed" || activeCall.uiState === "ended";
  const statusText = activeCall.uiState === "calling"
    ? "Requesting permissions…"
    : activeCall.uiState === "ringing"
      ? "Ringing…"
      : activeCall.uiState === "connecting"
        ? "Connecting…"
        : activeCall.uiState === "reconnecting"
          ? "Reconnecting…"
          : activeCall.uiState === "connected"
            ? formatCallDuration(activeCall.durationSec)
            : activeCall.errorMessage || "Call ended";

  const audioSink = (
    <audio
      ref={remoteAudioRef}
      autoPlay
      playsInline
      data-testid="call-remote-audio"
      aria-hidden="true"
    />
  );

  if (activeCall.minimized && !isTerminal) {
    return createPortal(
      <>
        {audioSink}
        <div className="call-minimized-pill" role="region" aria-label="Ongoing call">
          <button
            type="button"
            className="call-minimized-expand"
            onClick={() => setCallMinimized(false)}
            aria-label="Return to call"
          >
            <AvatarBadge className="call-minimized-avatar" profile={activeCall.peer.profile} />
            <span className="call-minimized-copy">
              <strong>{activeCall.peer.name}</strong>
              <span>{statusText}</span>
            </span>
          </button>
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
      </>,
      document.body,
    );
  }

  const hasRemoteVideoTrack = Boolean(remoteStream && remoteStream.getVideoTracks().length > 0);
  const showPermissionRetry = activeCall.errorCode === "permission-denied" || activeCall.errorCode === "device-busy";

  return createPortal(
    <>
      {audioSink}
      <div
        className={`call-modal-backdrop${isVideo ? " is-video" : " is-audio"}`}
        role="dialog"
        aria-modal="true"
        aria-label={isVideo ? `Video call with ${activeCall.peer.name}` : `Voice call with ${activeCall.peer.name}`}
      >
        <div className={`call-stage${isVideo ? " is-video" : " is-audio"}`}>
          <header className="call-stage-head">
            <div className="call-stage-peer">
              <AvatarBadge className="call-stage-avatar-sm" profile={activeCall.peer.profile} />
              <div className="call-stage-peer-copy">
                <h2>{activeCall.peer.name}</h2>
                <p className="call-stage-status" data-testid="call-status-text">{statusText}</p>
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

          {isVideo ? (
            <div className="call-video-grid">
              <div className="call-remote-surface">
                <video
                  ref={remoteVideoRef}
                  className={`call-remote-video${hasRemoteVideoTrack ? " is-ready" : ""}`}
                  autoPlay
                  playsInline
                  data-testid="call-remote-video"
                />
                {!hasRemoteVideoTrack && (
                  <div className="call-remote-placeholder">
                    <AvatarBadge className="call-hero-avatar" profile={activeCall.peer.profile} />
                    <span>{statusText}</span>
                  </div>
                )}
              </div>
              <div className="call-local-pip">
                <video
                  ref={localVideoRef}
                  className={`call-local-video${activeCall.facingMode === "user" ? " is-mirrored" : ""}${activeCall.cameraEnabled ? "" : " is-hidden"}`}
                  autoPlay
                  playsInline
                  muted
                  data-testid="call-local-video"
                />
                {!activeCall.cameraEnabled && (
                  <div className="call-local-off">
                    <Icon name="video-off" />
                    <span>Camera off</span>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div className="call-audio-hero">
              <AvatarBadge className="call-hero-avatar" profile={activeCall.peer.profile} />
              <h3>{activeCall.peer.name}</h3>
              <p className="call-hero-timer">{statusText}</p>
            </div>
          )}

          {activeCall.errorMessage && (
            <div className="call-feedback-banner" role="alert">
              <p>{activeCall.errorMessage}</p>
              {showPermissionRetry && (
                <button type="button" className="btn btn--ghost btn--sm" onClick={() => void retryCallPermissions()}>
                  Try again
                </button>
              )}
            </div>
          )}

          {isTerminal ? (
            <div className="call-controls-dock is-terminal">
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
            <div className="call-controls-dock" role="toolbar" aria-label="Call controls">
              <button
                type="button"
                className={`call-ctrl-btn${activeCall.micMuted ? " is-active" : ""}`}
                onClick={toggleMic}
                aria-label={activeCall.micMuted ? "Unmute microphone" : "Mute microphone"}
                aria-pressed={activeCall.micMuted}
              >
                <Icon name={activeCall.micMuted ? "mic-off" : "mic"} />
                <span>{activeCall.micMuted ? "Unmute" : "Mute"}</span>
              </button>

              {isVideo && (
                <button
                  type="button"
                  className={`call-ctrl-btn${!activeCall.cameraEnabled ? " is-active" : ""}`}
                  onClick={() => void toggleCamera()}
                  aria-label={activeCall.cameraEnabled ? "Turn camera off" : "Turn camera on"}
                  aria-pressed={!activeCall.cameraEnabled}
                >
                  <Icon name={activeCall.cameraEnabled ? "video" : "video-off"} />
                  <span>{activeCall.cameraEnabled ? "Camera" : "Cam off"}</span>
                </button>
              )}

              {isVideo && (activeCall.canFlipCamera || isAndroidNative()) && (
                <button
                  type="button"
                  className="call-ctrl-btn"
                  onClick={() => void switchCamera()}
                  aria-label="Switch camera"
                  disabled={!activeCall.cameraEnabled}
                >
                  <Icon name="camera-switch" />
                  <span>Flip</span>
                </button>
              )}

              <button
                type="button"
                className={`call-ctrl-btn${activeCall.speakerEnabled ? " is-active-positive" : ""}`}
                onClick={() => void toggleSpeaker()}
                aria-label={activeCall.speakerEnabled ? "Turn speaker off" : "Turn speaker on"}
                aria-pressed={activeCall.speakerEnabled}
              >
                <Icon name={activeCall.speakerEnabled ? "speaker" : "speaker-off"} />
                <span>{activeCall.speakerEnabled ? "Speaker" : isAndroidNative() ? "Earpiece" : "Muted"}</span>
              </button>

              <button
                type="button"
                className="call-ctrl-btn is-danger"
                onClick={() => void endActiveCall()}
                aria-label="End call"
              >
                <Icon name="phone-off" />
                <span>End</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </>,
    document.body,
  );
}
