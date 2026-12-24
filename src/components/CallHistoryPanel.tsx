import { useState } from "react";
import { AvatarBadge } from "./AvatarBadge";
import { Icon } from "./Icon";
import { CaduxLoader } from "./CaduxLoader";
import { useOptionalCall } from "../context/CallContext";
import { classifyCallHistoryStatus, formatCallDuration } from "../domain/calls";
import type { CallType, UserProfile } from "../domain/models";

interface CallHistoryPanelProps {
  currentUserId: string;
  profiles: Record<string, UserProfile>;
  profileNames: Record<string, string>;
  onOpenConversation: (conversationId: string) => void;
  onBackToMessages: () => void;
}

function formatCallTime(millis: number | undefined): string {
  if (!millis) return "Just now";
  const date = new Date(millis);
  const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const clock = date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  if (sameDay) return clock;
  return `${date.toLocaleDateString([], { month: "short", day: "numeric" })} · ${clock}`;
}

export function CallHistoryPanel({
  currentUserId,
  profiles,
  profileNames,
  onOpenConversation,
  onBackToMessages,
}: CallHistoryPanelProps) {
  const callContext = useOptionalCall();
  const visibleCallHistory = callContext?.visibleCallHistory ?? [];
  const callHistoryVisibilityLoaded = callContext?.callHistoryVisibilityLoaded ?? true;
  const callHistoryError = callContext?.callHistoryError ?? "";
  const peerProfiles = callContext?.peerProfiles ?? {};
  const startCall = callContext?.startCall ?? (async () => undefined);
  const deleteCallHistoryEntry = callContext?.deleteCallHistoryEntry ?? (async () => undefined);
  const clearCallHistory = callContext?.clearCallHistory ?? (async () => undefined);
  const [historyActionError, setHistoryActionError] = useState("");

  async function runHistoryAction(action: () => Promise<void>) {
    setHistoryActionError("");
    try {
      await action();
    } catch (caught) {
      setHistoryActionError(caught instanceof Error ? caught.message : "Call history could not be updated.");
    }
  }

  if (callHistoryError) {
    return (
      <div className="rail-section-panel">
        <span className="rail-section-icon"><Icon name="phone" /></span>
        <h2>Call history</h2>
        <p className="inline-error" role="alert">{callHistoryError}</p>
        <button className="btn btn--primary btn--sm" type="button" onClick={onBackToMessages}>Back to Messages</button>
      </div>
    );
  }

  if (visibleCallHistory.length === 0) {
    if (!callHistoryVisibilityLoaded) {
      return <div className="rail-section-panel"><CaduxLoader label="Loading call history" /></div>;
    }
    return (
      <div className="rail-section-panel">
        <span className="rail-section-icon"><Icon name="phone" /></span>
        <h2>Call history</h2>
        <p>Your one-to-one voice and video calls will appear here with status, start time, and duration.</p>
        <button className="btn btn--primary btn--sm" type="button" onClick={onBackToMessages}>Open Messages</button>
      </div>
    );
  }

  const statusLabels: Record<ReturnType<typeof classifyCallHistoryStatus>, string> = {
    incoming: "Incoming",
    outgoing: "Outgoing",
    missed: "Missed",
    rejected: "Rejected",
  };

  function startRedial(conversationId: string, peerId: string, peerName: string, peerProfile: UserProfile | null, callType: CallType) {
    void startCall({ conversationId, peerId, peerName, peerProfile, callType });
  }

  return (
    <div className="rail-section-panel rail-section-panel--list">
      <div className="call-history-actions">
        <button
          className="btn btn--danger btn--sm"
          type="button"
          onClick={() => {
            if (window.confirm("Clear your call history from this account? Other participants' call histories and active calls will not be affected.")) {
              void runHistoryAction(clearCallHistory);
            }
          }}
        >
          Clear history
        </button>
      </div>
      {historyActionError && <p className="inline-error" role="alert">{historyActionError}</p>}
      <div className="call-history-list" role="list" aria-label="Call history">
        {visibleCallHistory.map((call) => {
          const peerId = call.callerId === currentUserId ? call.calleeId : call.callerId;
          const profile = profiles[peerId] ?? peerProfiles[peerId] ?? null;
          const peerName = profileNames[peerId]
            || (profile?.username ? `@${profile.username}` : profile?.displayName ?? "Cadux member");
          const status = classifyCallHistoryStatus(call, currentUserId);
          const timeText = formatCallTime(call.createdAt?.toMillis?.());
          const durationLabel = call.durationSec > 0 ? formatCallDuration(call.durationSec) : "";
          const directionSymbol = status === "outgoing" ? "↗" : "↙";

          return (
            <div key={call.id} className={`call-history-item is-${status}`} role="listitem">
              <button
                type="button"
                className="call-history-main"
                onClick={() => onOpenConversation(call.conversationId)}
              >
                <AvatarBadge className="conversation-avatar" profile={profile} />
                <span className="call-history-copy">
                  <span className="call-history-row">
                    <strong>{peerName}</strong>
                  </span>
                  <span className="call-history-meta">
                    <span className={`call-status-badge is-${status}`}>{directionSymbol} {statusLabels[status]}</span>
                    <span>· {call.callType === "video" ? "Video" : "Voice"}</span>
                    {durationLabel && <span>· {durationLabel}</span>}
                    {timeText && <span className="conversation-item-time">{timeText}</span>}
                  </span>
                </span>
              </button>
              <div className="call-history-redial">
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => void runHistoryAction(() => deleteCallHistoryEntry(call.id))}
                  aria-label={`Delete ${peerName} call from your history`}
                  title="Delete from your history"
                >
                  <Icon name="close" />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => startRedial(call.conversationId, peerId, peerName, profile, "audio")}
                  aria-label={`Voice call ${peerName}`}
                  title="Voice call"
                >
                  <Icon name="phone" />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => startRedial(call.conversationId, peerId, peerName, profile, "video")}
                  aria-label={`Video call ${peerName}`}
                  title="Video call"
                >
                  <Icon name="video" />
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
