import type { Timestamp } from "firebase/firestore";
import type { NoteColorId } from "./notes";

export type ThemeName = "light" | "dark";
export type ConversationKind = "direct" | "group";

export interface UserProfile {
  displayName: string;
  username?: string;
  profileAvatar?: string;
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
}

export interface ConversationMemberState {
  userId: string;
  conversationId: string;
  lastReadMessageId: string | null;
  lastReadAt: Timestamp | null;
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

export interface ChatMessage {
  id: string;
  senderId: string;
  text: string;
  kind?: "user" | "system";
  createdAt: Timestamp;
  neverExpires: boolean;
  expiresAt: Timestamp | null;
}

export interface UserNote {
  id: string;
  userId: string;
  text: string;
  color: NoteColorId;
  createdAt: Timestamp;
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
