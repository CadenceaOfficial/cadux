import type { CallSdpPayload, CallType } from "../domain/models";
import { mapMediaPermissionError } from "../domain/calls";

export type CameraFacingMode = "user" | "environment";
export type WebRtcConnectionPhase = "new" | "connecting" | "connected" | "reconnecting" | "failed" | "closed";

export interface SerializedIceCandidate {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export interface WebRtcSessionCallbacks {
  onLocalStream?: (stream: MediaStream) => void;
  onRemoteStream?: (stream: MediaStream) => void;
  onIceCandidate: (candidate: SerializedIceCandidate) => void;
  onConnectionPhase: (phase: WebRtcConnectionPhase) => void;
}

export interface WebRtcCallSession {
  peerConnection: RTCPeerConnection;
  getLocalStream: () => MediaStream;
  getRemoteStream: () => MediaStream;
  createInitialOffer: () => Promise<CallSdpPayload>;
  acceptOfferAndCreateAnswer: (offer: CallSdpPayload) => Promise<CallSdpPayload>;
  applyRemoteAnswer: (answer: CallSdpPayload) => Promise<void>;
  applyRestartOfferAndCreateAnswer: (offer: CallSdpPayload) => Promise<CallSdpPayload>;
  triggerIceRestart: () => Promise<CallSdpPayload | null>;
  addRemoteIceCandidate: (candidate: SerializedIceCandidate) => Promise<void>;
  setMicMuted: (muted: boolean) => void;
  setCameraEnabled: (enabled: boolean, facingMode?: CameraFacingMode) => Promise<boolean>;
  switchCamera: (nextFacing: CameraFacingMode) => Promise<CameraFacingMode>;
  canSwitchCamera: () => Promise<boolean>;
  close: () => void;
}

function stopMediaStream(stream: MediaStream | null | undefined) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // Stopping tracks during cleanup must never fail teardown.
    }
  }
}

export function isWebRtcSupported(): boolean {
  return typeof window !== "undefined"
    && typeof RTCPeerConnection !== "undefined"
    && typeof navigator !== "undefined"
    && Boolean(navigator.mediaDevices?.getUserMedia);
}

export async function requestCallMedia(
  callType: CallType,
  facingMode: CameraFacingMode = "user",
): Promise<MediaStream> {
  if (!isWebRtcSupported()) {
    throw new Error("Voice and video calling requires WebRTC support in this browser or app.");
  }
  const constraints: MediaStreamConstraints = {
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
    video: callType === "video"
      ? {
          facingMode: { ideal: facingMode },
          width: { ideal: 1280 },
          height: { ideal: 720 },
        }
      : false,
  };
  try {
    return await navigator.mediaDevices.getUserMedia(constraints);
  } catch (error) {
    if (callType === "video") {
      // Retry with minimal video constraint in case ideal facing/resolution failed.
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: true, video: true });
      } catch (retryError) {
        const mapped = mapMediaPermissionError(retryError, callType);
        const wrapped = new Error(mapped.message);
        wrapped.name = mapped.code;
        throw wrapped;
      }
    }
    const mapped = mapMediaPermissionError(error, callType);
    const wrapped = new Error(mapped.message);
    wrapped.name = mapped.code;
    throw wrapped;
  }
}

export function createWebRtcCallSession(
  callType: CallType,
  iceServers: RTCIceServer[],
  initialStream: MediaStream,
  callbacks: WebRtcSessionCallbacks,
): WebRtcCallSession {
  const peerConnection = new RTCPeerConnection({
    iceServers,
    iceCandidatePoolSize: 4,
  });

  const localStream = initialStream;
  const remoteStream = new MediaStream();
  const pendingCandidates: SerializedIceCandidate[] = [];
  const seenCandidateKeys = new Set<string>();
  let closed = false;
  let currentFacing: CameraFacingMode = "user";

  for (const track of localStream.getTracks()) {
    peerConnection.addTrack(track, localStream);
  }
  callbacks.onLocalStream?.(localStream);

  peerConnection.onicecandidate = (event) => {
    if (closed || !event.candidate || !event.candidate.candidate) return;
    callbacks.onIceCandidate({
      candidate: event.candidate.candidate,
      sdpMid: event.candidate.sdpMid || null,
      sdpMLineIndex: typeof event.candidate.sdpMLineIndex === "number" ? event.candidate.sdpMLineIndex : null,
    });
  };

  peerConnection.ontrack = (event) => {
    if (closed) return;
    const incomingTrack = event.track;
    if (incomingTrack && !remoteStream.getTracks().some((item) => item.id === incomingTrack.id)) {
      remoteStream.addTrack(incomingTrack);
    }
    for (const stream of event.streams ?? []) {
      for (const track of stream.getTracks()) {
        if (!remoteStream.getTracks().some((item) => item.id === track.id)) {
          remoteStream.addTrack(track);
        }
      }
    }
    callbacks.onRemoteStream?.(remoteStream);
  };

  function emitPhaseFromStates() {
    if (closed) {
      callbacks.onConnectionPhase("closed");
      return;
    }
    const conn = peerConnection.connectionState;
    const ice = peerConnection.iceConnectionState;
    if (conn === "failed" || ice === "failed") {
      callbacks.onConnectionPhase("failed");
      return;
    }
    if (conn === "connected" || ice === "connected" || ice === "completed") {
      callbacks.onConnectionPhase("connected");
      return;
    }
    if (conn === "disconnected" || ice === "disconnected") {
      callbacks.onConnectionPhase("reconnecting");
      return;
    }
    if (conn === "connecting" || ice === "checking") {
      callbacks.onConnectionPhase("connecting");
      return;
    }
    callbacks.onConnectionPhase("new");
  }

  peerConnection.onconnectionstatechange = emitPhaseFromStates;
  peerConnection.oniceconnectionstatechange = emitPhaseFromStates;

  async function flushPendingCandidates() {
    if (closed || !peerConnection.remoteDescription) return;
    while (pendingCandidates.length > 0) {
      const next = pendingCandidates.shift();
      if (!next) continue;
      try {
        await peerConnection.addIceCandidate(new RTCIceCandidate({
          candidate: next.candidate,
          sdpMid: next.sdpMid ?? undefined,
          sdpMLineIndex: next.sdpMLineIndex ?? undefined,
        }));
      } catch {
        // Ignore stale candidates after renegotiation/teardown.
      }
    }
  }

  function findSender(kind: "audio" | "video"): RTCRtpSender | undefined {
    return peerConnection.getSenders().find((sender) => sender.track?.kind === kind)
      ?? peerConnection.getTransceivers().find((transceiver) => transceiver.sender.track?.kind === kind)?.sender;
  }

  return {
    peerConnection,
    getLocalStream: () => localStream,
    getRemoteStream: () => remoteStream,

    async createInitialOffer(): Promise<CallSdpPayload> {
      const offer = await peerConnection.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: callType === "video",
      });
      await peerConnection.setLocalDescription(offer);
      if (!offer.sdp) throw new Error("Could not generate a WebRTC session offer.");
      return { type: "offer", sdp: offer.sdp };
    },

    async acceptOfferAndCreateAnswer(offer: CallSdpPayload): Promise<CallSdpPayload> {
      await peerConnection.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp: offer.sdp }));
      await flushPendingCandidates();
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      if (!answer.sdp) throw new Error("Could not generate a WebRTC session answer.");
      return { type: "answer", sdp: answer.sdp };
    },

    async applyRemoteAnswer(answer: CallSdpPayload): Promise<void> {
      if (closed) return;
      if (peerConnection.signalingState === "have-local-offer") {
        await peerConnection.setRemoteDescription(new RTCSessionDescription({ type: "answer", sdp: answer.sdp }));
        await flushPendingCandidates();
      }
    },

    async applyRestartOfferAndCreateAnswer(offer: CallSdpPayload): Promise<CallSdpPayload> {
      await peerConnection.setRemoteDescription(new RTCSessionDescription({ type: "offer", sdp: offer.sdp }));
      await flushPendingCandidates();
      const answer = await peerConnection.createAnswer();
      await peerConnection.setLocalDescription(answer);
      if (!answer.sdp) throw new Error("Could not regenerate a WebRTC answer during reconnection.");
      return { type: "answer", sdp: answer.sdp };
    },

    async triggerIceRestart(): Promise<CallSdpPayload | null> {
      if (closed || peerConnection.signalingState !== "stable") return null;
      if (typeof peerConnection.restartIce === "function") {
        peerConnection.restartIce();
      }
      const offer = await peerConnection.createOffer({ iceRestart: true });
      await peerConnection.setLocalDescription(offer);
      return offer.sdp ? { type: "offer", sdp: offer.sdp } : null;
    },

    async addRemoteIceCandidate(candidate: SerializedIceCandidate): Promise<void> {
      if (closed || !candidate.candidate) return;
      const key = `${candidate.candidate}|${candidate.sdpMid ?? ""}|${candidate.sdpMLineIndex ?? ""}`;
      if (seenCandidateKeys.has(key)) return;
      seenCandidateKeys.add(key);

      if (!peerConnection.remoteDescription) {
        pendingCandidates.push(candidate);
        return;
      }
      try {
        await peerConnection.addIceCandidate(new RTCIceCandidate({
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? undefined,
          sdpMLineIndex: candidate.sdpMLineIndex ?? undefined,
        }));
      } catch {
        // Ignore outdated candidate if connection state moved on.
      }
    },

    setMicMuted(muted: boolean) {
      for (const track of localStream.getAudioTracks()) {
        track.enabled = !muted;
      }
    },

    async setCameraEnabled(enabled: boolean, facingMode = currentFacing): Promise<boolean> {
      if (callType !== "video") return false;
      const videoTracks = localStream.getVideoTracks();
      if (!enabled) {
        for (const track of videoTracks) {
          track.enabled = false;
        }
        return false;
      }
      if (videoTracks.some((track) => track.readyState === "live")) {
        for (const track of videoTracks) {
          track.enabled = true;
        }
        return true;
      }
      const replacement = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      const newTrack = replacement.getVideoTracks()[0];
      if (!newTrack) {
        stopMediaStream(replacement);
        return false;
      }
      const sender = findSender("video");
      if (sender) await sender.replaceTrack(newTrack);
      for (const oldTrack of videoTracks) {
        localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      localStream.addTrack(newTrack);
      callbacks.onLocalStream?.(localStream);
      return true;
    },

    async switchCamera(nextFacing: CameraFacingMode): Promise<CameraFacingMode> {
      if (callType !== "video") return currentFacing;
      const previousTracks = [...localStream.getVideoTracks()];
      const currentDeviceId = previousTracks[0]?.getSettings?.().deviceId;
      let replacementStream: MediaStream | null = null;
      try {
        replacementStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { exact: nextFacing }, width: { ideal: 1280 }, height: { ideal: 720 } },
        });
      } catch {
        const devices = (await navigator.mediaDevices.enumerateDevices()).filter((device) => device.kind === "videoinput");
        const alternate = devices.find((device) => device.deviceId && device.deviceId !== currentDeviceId);
        if (alternate) {
          replacementStream = await navigator.mediaDevices.getUserMedia({
            video: { deviceId: { exact: alternate.deviceId } },
          });
        } else {
          replacementStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: nextFacing } },
          });
        }
      }
      const newTrack = replacementStream.getVideoTracks()[0];
      if (!newTrack) {
        stopMediaStream(replacementStream);
        throw new Error("Could not switch to another camera on this device.");
      }
      const sender = findSender("video");
      if (sender) {
        await sender.replaceTrack(newTrack);
      }
      for (const oldTrack of previousTracks) {
        localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      localStream.addTrack(newTrack);
      currentFacing = nextFacing;
      callbacks.onLocalStream?.(localStream);
      return currentFacing;
    },

    async canSwitchCamera(): Promise<boolean> {
      if (callType !== "video" || !navigator.mediaDevices?.enumerateDevices) return false;
      try {
        const devices = await navigator.mediaDevices.enumerateDevices();
        return devices.filter((device) => device.kind === "videoinput").length > 1;
      } catch {
        return false;
      }
    },

    close() {
      if (closed) return;
      closed = true;
      stopMediaStream(localStream);
      stopMediaStream(remoteStream);
      try {
        peerConnection.onicecandidate = null;
        peerConnection.ontrack = null;
        peerConnection.onconnectionstatechange = null;
        peerConnection.oniceconnectionstatechange = null;
        peerConnection.close();
      } catch {
        // Closing an already closed peer connection is safe to ignore.
      }
      callbacks.onConnectionPhase("closed");
    },
  };
}
