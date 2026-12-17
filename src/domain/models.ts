import type { Timestamp } from "firebase/firestore";
import type { NoteColorId } from "./notes";

export type ThemeName = "light" | "dark";
export type ConversationKind = "direct" | "group";
export type AvatarSource = "emoji" | "google";
export type CallType = "audio" | "video";
export type CallStatus = "ringing" | "accepted" | "rejected" | "cancelled" | "missed" | "ended" | "failed";
export type CallHistoryStatus = "incoming" | "outgoing" | "missed" | "rejected";

export interface CallSdpPayload {
  type: "offer" | "answer";
  sdp: string;
}

export interface CallRecord {
  id: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  participantIds: string[];
  callType: CallType;
  status: CallStatus;
  offer: CallSdpPayload;
  answer: CallSdpPayload | null;
  createdAt: Timestamp;
  answeredAt: Timestamp | null;
  endedAt: Timestamp | null;
  durationSec: number;
  endReason?: string | null;
  updatedAt: Timestamp;
}

export interface CallIceCandidateRecord {
  id: string;
  senderId: string;
  candidate: string;
  sdpMid: string | null;
  sdpMLineIndex: number | null;
  createdAt: Timestamp;
}

export interface UserProfile {
  displayName: string;
  username?: string;
  profileAvatar?: string;
  avatarSource?: AvatarSource;
  googlePhotoUrl?: string;
  accountStatus?: "active" | "pendingDeletion" | "deleted";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface PrivateUserRecord {
  userId: string;
  dateOfBirth: Timestamp;
  adultSelfDeclaration: true;
  createdAt: Timestamp;
}

export interface UserSettings {
  theme: ThemeName;
  notificationsEnabled?: boolean;
  inAppNotifications?: boolean;
  showMessagePreview?: boolean;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export interface Conversation {
  kind: ConversationKind;
  title: string;
  memberIds: string[];
  deletedParticipantCount?: number;
  createdBy: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  lastMessageText: string;
  lastMessageId: string | null;
  lastMessageSenderId: string;
  lastMessageAt: Timestamp | null;
  disappearingAfterSeconds: number;
  pendingSync?: boolean;
}

export interface ConversationMemberState {
  userId: string;
  conversationId: string;
  lastReadMessageId: string | null;
  lastReadAt: Timestamp | null;
  muted?: boolean;
  locked?: boolean;
  deletedAt?: Timestamp | null;
  lockSalt?: string;
  lockVerifier?: string;
  updatedAt: Timestamp;
}

export interface ConversationReadReceipt {
  userId: string;
  conversationId: string;
  lastReadMessageId: string;
  lastReadAt: Timestamp | null;
  updatedAt: Timestamp | null;
}

export interface ConversationNickname {
  userId: string;
  conversationId: string;
  otherUserId: string;
  nickname: string;
  updatedAt: Timestamp;
}

export interface MessageReplyMetadata {
  messageId: string;
  senderId: string;
  senderName?: string;
  textPreview?: string;
}

export interface ChatMessage {
  id: string;
  senderId: string;
  text: string;
  kind?: "user" | "system";
  parentMessageId?: string;
  replyTo?: MessageReplyMetadata;
  createdAt: Timestamp;
  neverExpires: boolean;
  expiresAt: Timestamp | null;
  pendingSync?: boolean;
}

export function createClientMessageId(): string {
  const timePart = Date.now().toString(36).padStart(9, "0");
  let randomPart = "";
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(8);
    crypto.getRandomValues(bytes);
    randomPart = Array.from(bytes, (value) => value.toString(36).padStart(2, "0")).join("").slice(0, 12);
  } else {
    randomPart = Math.random().toString(36).slice(2, 14).padEnd(12, "0");
  }
  return `m_${timePart}_${randomPart}`;
}

export interface UserNote {
  id: string;
  userId: string;
  text: string;
  color: NoteColorId;
  createdAt: Timestamp;
  expiresAt: Timestamp | null;
  updatedAt: Timestamp;
}

export interface PolicyAcceptance {
  userId: string;
  policyType: "terms";
  policyVersion: string;
  policyHash: string;
  accepted: true;
  acceptedAt: Timestamp;
  consentMethod: "explicit_checkbox";
  source: "web_onboarding";
  sessionReference: number;
  acceptanceId: string;
}
