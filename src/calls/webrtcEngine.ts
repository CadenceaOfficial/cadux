import type { CallSdpPayload, CallType } from "../domain/models";
import { mapMediaPermissionError } from "../domain/calls";

export type CameraFacingMode = "user" | "environment";
export type WebRtcConnectionPhase = "new" | "connecting" | "connected" | "reconnecting" | "failed" | "closed";

export interface SerializedIceCandidate {
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
}

export interface RemoteParticipantState {
  micMuted: boolean | null;
  cameraEnabled: boolean | null;
  phase?: WebRtcConnectionPhase;
  stateSynced: boolean;
}

export interface WebRtcSessionCallbacks {
  onLocalStream?: (stream: MediaStream) => void;
  onRemoteStream?: (stream: MediaStream) => void;
  onIceCandidate: (candidate: SerializedIceCandidate) => void;
  onConnectionPhase: (phase: WebRtcConnectionPhase) => void;
  onRemoteParticipantState?: (state: RemoteParticipantState) => void;
}

export interface WebRtcCallSession {
  peerConnection: RTCPeerConnection;
  getLocalStream: () => MediaStream;
  getRemoteStream: () => MediaStream;
  attachLocalStream: (stream: MediaStream) => Promise<void>;
  createInitialOffer: () => Promise<CallSdpPayload>;
  acceptOfferAndCreateAnswer: (offer: CallSdpPayload) => Promise<CallSdpPayload>;
  applyRemoteAnswer: (answer: CallSdpPayload) => Promise<void>;
  applyRestartOfferAndCreateAnswer: (offer: CallSdpPayload) => Promise<CallSdpPayload>;
  triggerIceRestart: () => Promise<CallSdpPayload | null>;
  addRemoteIceCandidate: (candidate: SerializedIceCandidate) => Promise<void>;
  syncLocalState: () => void;
  setMicMuted: (muted: boolean) => void;
  setCameraEnabled: (enabled: boolean, facingMode?: CameraFacingMode) => Promise<boolean>;
  switchCamera: (nextFacing: CameraFacingMode) => Promise<CameraFacingMode>;
  canSwitchCamera: () => Promise<boolean>;
  close: () => void;
}

const PARTICIPANT_STATE_CHANNEL = "cadux-call-state";

function isValidConnectionPhase(raw: unknown): raw is WebRtcConnectionPhase {
  return raw === "new"
    || raw === "connecting"
    || raw === "connected"
    || raw === "reconnecting"
    || raw === "failed"
    || raw === "closed";
}

function parseParticipantStateMessage(raw: unknown): {
  seq: number;
  micMuted: boolean;
  cameraEnabled: boolean;
  phase?: WebRtcConnectionPhase;
} | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 1024) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.type !== "participant-state") return null;
    if (typeof parsed.seq !== "number" || !Number.isFinite(parsed.seq) || parsed.seq < 1) return null;
    if (typeof parsed.micMuted !== "boolean" || typeof parsed.cameraEnabled !== "boolean") return null;
    const phase = isValidConnectionPhase(parsed.phase) ? parsed.phase : undefined;
    return {
      seq: parsed.seq,
      micMuted: parsed.micMuted,
      cameraEnabled: parsed.cameraEnabled,
      phase,
    };
  } catch {
    return null;
  }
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

  let localStream = initialStream;
  const remoteStream = new MediaStream();
  const localSenders = new Map<string, RTCRtpSender>();
  const pendingCandidates: SerializedIceCandidate[] = [];
  const seenCandidateKeys = new Set<string>();
  const attachedRemoteTrackIds = new Set<string>();
  let closed = false;
  let currentFacing: CameraFacingMode = "user";
  let cameraSwitchInFlight = false;
  let localMicMuted = localStream.getAudioTracks().some((track) => track.enabled === false);
  let localCameraEnabled = callType === "video"
    && (localStream.getVideoTracks().length === 0 || localStream.getVideoTracks().some((track) => track.enabled !== false));
  let currentPhase: WebRtcConnectionPhase = "new";
  let stateChannel: RTCDataChannel | null = null;
  let lastOutboundSeq = 0;
  let lastInboundSeq = 0;
  let remoteSynced = false;
  let remoteMicFromChannel: boolean | null = null;
  let remoteCameraFromChannel: boolean | null = null;
  let remotePhaseFromChannel: WebRtcConnectionPhase | undefined;
  let remoteVideoTrackAvailable: boolean | null = null;
  let remoteAudioTrackEnded: boolean | null = null;

  for (const track of localStream.getTracks()) {
    localSenders.set(track.kind, peerConnection.addTrack(track, localStream));
  }
  const expectedMediaKinds = callType === "video" ? ["audio", "video"] : ["audio"];
  for (const kind of expectedMediaKinds) {
    if (!localSenders.has(kind)) {
      localSenders.set(kind, peerConnection.addTransceiver(kind, { direction: "sendrecv" }).sender);
    }
  }
  if (localStream.getTracks().length > 0) {
    callbacks.onLocalStream?.(localStream);
  }

  function emitRemoteParticipantState() {
    if (closed) return;
    const derivedCamera = remoteCameraFromChannel !== null
      ? remoteCameraFromChannel
      : remoteVideoTrackAvailable;
    const derivedMic = remoteMicFromChannel !== null
      ? remoteMicFromChannel
      : (remoteAudioTrackEnded ? true : null);
    callbacks.onRemoteParticipantState?.({
      micMuted: derivedMic,
      cameraEnabled: derivedCamera,
      phase: remotePhaseFromChannel,
      stateSynced: remoteSynced,
    });
  }

  function sendParticipantState() {
    if (closed || !stateChannel || stateChannel.readyState !== "open") return;
    try {
      lastOutboundSeq += 1;
      stateChannel.send(JSON.stringify({
        type: "participant-state",
        seq: lastOutboundSeq,
        micMuted: localMicMuted,
        cameraEnabled: localCameraEnabled,
        phase: currentPhase,
      }));
    } catch {
      // DataChannel transmission failures fall back to track liveness monitoring.
    }
  }

  function attachDataChannel(channel: RTCDataChannel | null | undefined) {
    if (!channel || closed) return;
    if (stateChannel === channel) return;
    if (stateChannel && stateChannel.readyState !== "closed") {
      // Avoid creating or replacing an active channel with a duplicate.
      return;
    }
    stateChannel = channel;
    lastInboundSeq = 0;
    channel.onopen = () => {
      if (closed) return;
      sendParticipantState();
    };
    channel.onmessage = (event) => {
      if (closed) return;
      const parsed = parseParticipantStateMessage(event.data);
      if (!parsed || parsed.seq <= lastInboundSeq) return;
      lastInboundSeq = parsed.seq;
      remoteSynced = true;
      remoteMicFromChannel = parsed.micMuted;
      remoteCameraFromChannel = parsed.cameraEnabled;
      remotePhaseFromChannel = parsed.phase;
      emitRemoteParticipantState();
    };
    channel.onclose = () => {
      if (stateChannel === channel) {
        stateChannel = null;
      }
    };
    channel.onerror = () => {
      // Track mute/unmute/ended events remain active if channel closes/fails.
    };
    if (channel.readyState === "open") {
      sendParticipantState();
    }
  }

  function refreshRemoteVideoAvailabilityFromTracks() {
    const videoTracks = remoteStream.getVideoTracks();
    if (videoTracks.length === 0) {
      remoteVideoTrackAvailable = callType === "video" ? false : null;
      return;
    }
    remoteVideoTrackAvailable = videoTracks.some((track) => track.readyState === "live" && !track.muted);
  }

  function monitorRemoteTrack(track: MediaStreamTrack) {
    if (!track?.id || attachedRemoteTrackIds.has(track.id)) return;
    attachedRemoteTrackIds.add(track.id);
    if (track.kind === "video") {
      refreshRemoteVideoAvailabilityFromTracks();
      track.addEventListener?.("mute", () => {
        if (closed) return;
        if (currentPhase !== "reconnecting") {
          refreshRemoteVideoAvailabilityFromTracks();
          emitRemoteParticipantState();
        }
      });
      track.addEventListener?.("unmute", () => {
        if (closed) return;
        refreshRemoteVideoAvailabilityFromTracks();
        emitRemoteParticipantState();
      });
      track.addEventListener?.("ended", () => {
        if (closed) return;
        refreshRemoteVideoAvailabilityFromTracks();
        emitRemoteParticipantState();
      });
    } else if (track.kind === "audio") {
      remoteAudioTrackEnded = track.readyState === "ended";
      track.addEventListener?.("ended", () => {
        if (closed) return;
        remoteAudioTrackEnded = true;
        emitRemoteParticipantState();
      });
    }
  }

  peerConnection.ondatachannel = (event) => {
    if (closed || !event?.channel) return;
    if (event.channel.label === PARTICIPANT_STATE_CHANNEL) {
      attachDataChannel(event.channel);
    }
  };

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
    if (incomingTrack) {
      if (!remoteStream.getTracks().some((item) => item.id === incomingTrack.id)) {
        remoteStream.addTrack(incomingTrack);
      }
      monitorRemoteTrack(incomingTrack);
    }
    for (const stream of event.streams ?? []) {
      for (const track of stream.getTracks()) {
        if (!remoteStream.getTracks().some((item) => item.id === track.id)) {
          remoteStream.addTrack(track);
        }
        monitorRemoteTrack(track);
      }
    }
    emitRemoteParticipantState();
    callbacks.onRemoteStream?.(remoteStream);
  };

  function emitPhaseFromStates() {
    if (closed) {
      currentPhase = "closed";
      callbacks.onConnectionPhase("closed");
      return;
    }
    const conn = peerConnection.connectionState;
    const ice = peerConnection.iceConnectionState;
    if (conn === "failed" || ice === "failed") {
      currentPhase = "failed";
      callbacks.onConnectionPhase("failed");
      return;
    }
    if (conn === "connected" || ice === "connected" || ice === "completed") {
      currentPhase = "connected";
      callbacks.onConnectionPhase("connected");
      sendParticipantState();
      return;
    }
    if (conn === "disconnected" || ice === "disconnected") {
      currentPhase = "reconnecting";
      callbacks.onConnectionPhase("reconnecting");
      return;
    }
    if (conn === "connecting" || ice === "checking") {
      currentPhase = "connecting";
      callbacks.onConnectionPhase("connecting");
      return;
    }
    currentPhase = "new";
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
      ?? peerConnection.getTransceivers().find((transceiver) => (
        transceiver.sender.track?.kind === kind
        || transceiver.receiver.track?.kind === kind
      ))?.sender;
  }

  async function acquireCameraTrackWithFallback(
    targetFacing: CameraFacingMode,
    excludeDeviceId?: string,
  ): Promise<MediaStream> {
    try {
      return await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { exact: targetFacing }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
    } catch {
      const devices = typeof navigator.mediaDevices?.enumerateDevices === "function"
        ? (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter((d) => d.kind === "videoinput")
        : [];
      const alternate = devices.find((device) => device.deviceId && device.deviceId !== excludeDeviceId);
      if (alternate) {
        return navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: alternate.deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
        });
      }
      return navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: targetFacing } },
      });
    }
  }

  return {
    peerConnection,
    getLocalStream: () => localStream,
    getRemoteStream: () => remoteStream,
    async attachLocalStream(stream: MediaStream): Promise<void> {
      if (closed) throw new Error("Cannot attach media to a closed call.");
      const tracks = stream.getTracks();
      if (!tracks.some((track) => track.kind === "audio")) {
        throw new Error("The call requires an active microphone track.");
      }
      await Promise.all(tracks.map(async (track) => {
        const sender = localSenders.get(track.kind);
        if (!sender) throw new Error(`The call did not negotiate a ${track.kind} track.`);
        if (track.kind === "audio") track.enabled = !localMicMuted;
        if (track.kind === "video") track.enabled = localCameraEnabled;
        await sender.replaceTrack(track);
      }));
      localStream = stream;
      localMicMuted = localStream.getAudioTracks().some((track) => track.enabled === false);
      localCameraEnabled = callType === "video"
        && localStream.getVideoTracks().some((track) => track.enabled !== false);
      callbacks.onLocalStream?.(localStream);
      sendParticipantState();
    },

    async createInitialOffer(): Promise<CallSdpPayload> {
      if (!stateChannel && typeof peerConnection.createDataChannel === "function") {
        attachDataChannel(peerConnection.createDataChannel(PARTICIPANT_STATE_CHANNEL, { ordered: true }));
      }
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

    syncLocalState() {
      sendParticipantState();
    },

    setMicMuted(muted: boolean) {
      localMicMuted = muted;
      for (const track of localStream.getAudioTracks()) {
        track.enabled = !muted;
      }
      sendParticipantState();
    },

    async setCameraEnabled(enabled: boolean, facingMode = currentFacing): Promise<boolean> {
      if (callType !== "video" || closed) return false;
      const videoTracks = localStream.getVideoTracks();
      if (!enabled) {
        for (const track of videoTracks) {
          track.enabled = false;
        }
        localCameraEnabled = false;
        sendParticipantState();
        return false;
      }
      if (videoTracks.some((track) => track.readyState === "live")) {
        for (const track of videoTracks) {
          track.enabled = true;
        }
        localCameraEnabled = true;
        sendParticipantState();
        return true;
      }
      const replacement = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: facingMode }, width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      if (closed) {
        stopMediaStream(replacement);
        return false;
      }
      const newTrack = replacement.getVideoTracks()[0];
      if (!newTrack) {
        stopMediaStream(replacement);
        return false;
      }
      for (const extra of replacement.getTracks()) {
        if (extra !== newTrack) extra.stop();
      }
      const sender = findSender("video");
      if (sender) await sender.replaceTrack(newTrack);
      for (const oldTrack of videoTracks) {
        localStream.removeTrack(oldTrack);
        oldTrack.stop();
      }
      localStream.addTrack(newTrack);
      localCameraEnabled = true;
      callbacks.onLocalStream?.(localStream);
      sendParticipantState();
      return true;
    },

    async switchCamera(nextFacing: CameraFacingMode): Promise<CameraFacingMode> {
      if (callType !== "video" || closed || cameraSwitchInFlight) {
        return currentFacing;
      }
      cameraSwitchInFlight = true;
      const previousTracks = [...localStream.getVideoTracks()];
      const previousDeviceId = previousTracks[0]?.getSettings?.().deviceId;
      const previousFacing = currentFacing;
      const previousWasEnabled = previousTracks.length === 0
        ? localCameraEnabled
        : previousTracks.some((track) => track.enabled);
      const sender = findSender("video");

      let replacementStream: MediaStream | null = null;
      try {
        // Release existing camera hardware BEFORE requesting the alternate lens so
        // single-lock Android / mobile camera sensors never fail with NotReadableError.
        if (sender && typeof sender.replaceTrack === "function") {
          await sender.replaceTrack(null).catch(() => undefined);
        }
        for (const oldTrack of previousTracks) {
          localStream.removeTrack(oldTrack);
          try {
            oldTrack.stop();
          } catch {
            // Obsolete track stop failures must not block camera switch.
          }
        }

        replacementStream = await acquireCameraTrackWithFallback(nextFacing, previousDeviceId);
        if (closed) {
          stopMediaStream(replacementStream);
          return currentFacing;
        }
        const newTrack = replacementStream.getVideoTracks()[0];
        if (!newTrack) {
          stopMediaStream(replacementStream);
          throw new Error("Could not acquire the requested camera.");
        }
        for (const extra of replacementStream.getTracks()) {
          if (extra !== newTrack) extra.stop();
        }

        newTrack.enabled = previousWasEnabled;
        if (sender && typeof sender.replaceTrack === "function") {
          await sender.replaceTrack(newTrack);
        }
        localStream.addTrack(newTrack);
        currentFacing = nextFacing;
        localCameraEnabled = previousWasEnabled;
        callbacks.onLocalStream?.(localStream);
        sendParticipantState();
        return currentFacing;
      } catch (switchError) {
        stopMediaStream(replacementStream);
        // Attempt restoring the previous camera while preserving audio and RTCPeerConnection.
        if (!closed && typeof navigator !== "undefined" && navigator.mediaDevices?.getUserMedia) {
          let recoveredStream: MediaStream | null = null;
          try {
            recoveredStream = await navigator.mediaDevices.getUserMedia(
              previousDeviceId
                ? { video: { deviceId: { exact: previousDeviceId } } }
                : { video: { facingMode: { ideal: previousFacing } } },
            ).catch(() => navigator.mediaDevices.getUserMedia({ video: true }));
            const recoveredTrack = recoveredStream.getVideoTracks()[0];
            if (recoveredTrack && !closed) {
              for (const extra of recoveredStream.getTracks()) {
                if (extra !== recoveredTrack) extra.stop();
              }
              recoveredTrack.enabled = previousWasEnabled;
              if (sender && typeof sender.replaceTrack === "function") {
                await sender.replaceTrack(recoveredTrack).catch(() => undefined);
              }
              localStream.addTrack(recoveredTrack);
              localCameraEnabled = previousWasEnabled;
              callbacks.onLocalStream?.(localStream);
              sendParticipantState();
            } else {
              stopMediaStream(recoveredStream);
            }
          } catch {
            stopMediaStream(recoveredStream);
            localCameraEnabled = false;
            callbacks.onLocalStream?.(localStream);
            sendParticipantState();
          }
        }
        throw switchError instanceof Error
          ? switchError
          : new Error("Could not switch cameras on this device.");
      } finally {
        cameraSwitchInFlight = false;
      }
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
      currentPhase = "closed";
      stopMediaStream(localStream);
      stopMediaStream(remoteStream);
      try {
        if (stateChannel) {
          stateChannel.onopen = null;
          stateChannel.onmessage = null;
          stateChannel.onclose = null;
          stateChannel.onerror = null;
          stateChannel.close();
          stateChannel = null;
        }
      } catch {
        // Ignore DataChannel close errors.
      }
      try {
        peerConnection.ondatachannel = null;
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
