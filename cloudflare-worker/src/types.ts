export interface WorkerRuntimeEnv {
  FIREBASE_PROJECT_ID: string;
  ALLOWED_ORIGINS?: string;
  FIREBASE_SERVICE_ACCOUNT_JSON?: string;
}

export interface ServiceAccountCredentials {
  projectId: string;
  clientEmail: string;
  privateKeyPem: string;
  privateKeyId?: string;
}

export interface VerifiedFirebaseUser {
  uid: string;
  authTimeSec: number;
  issuedAtSec: number;
  expiresAtSec: number;
}

export interface FirestoreCallDocument {
  callId: string;
  conversationId: string;
  callerId: string;
  calleeId: string;
  participantIds: string[];
  callType: "audio" | "video";
  status: string;
  createdAtMs: number;
}

export interface FirestoreNotificationTokenRecord {
  docName: string;
  docId: string;
  token: string;
  platform: "android" | "web";
}

export interface FirestoreCallerProfile {
  callerName: string;
  callerAvatarEmoji: string;
  callerAvatarUrl: string;
}

export interface OutboundFcmV1Message {
  tokenDocName: string;
  tokenDocId: string;
  payload: {
    message: {
      token: string;
      data: Record<string, string>;
      notification?: {
        title: string;
        body: string;
      };
      android?: {
        priority: "HIGH";
        ttl: string;
        collapse_key?: string;
      };
      webpush?: {
        headers?: Record<string, string>;
        fcm_options?: {
          link: string;
        };
      };
    };
  };
}

export interface WorkerDependencies {
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  jwksOverride?: JsonWebKey[];
}
