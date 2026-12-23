import { initializeApp, type FirebaseApp } from "firebase/app";
import { ReCaptchaEnterpriseProvider, initializeAppCheck } from "firebase/app-check";
import { connectAuthEmulator, getAuth, type Auth } from "firebase/auth";
import {
  connectFirestoreEmulator,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  persistentLocalCache,
  persistentMultipleTabManager,
  type Firestore,
} from "firebase/firestore";
import { connectFunctionsEmulator, getFunctions, type Functions } from "firebase/functions";
import { recordConnectionDiagnostic } from "./connection";

const rawEmulatorFlag = import.meta.env.VITE_USE_FIREBASE_EMULATORS === "true";
const configuredProjectId = import.meta.env.VITE_FIREBASE_PROJECT_ID?.trim() ?? "";
const isProductionReleaseTarget = import.meta.env.VITE_BUILD_TARGET === "production-release";
const isHostedProductionHostname = typeof window !== "undefined"
  && /(?:^|\.)(?:web\.app|firebaseapp\.com|github\.io)$/i.test(window.location.hostname);

const emulatorConflictError = rawEmulatorFlag && isProductionReleaseTarget
  ? "Firebase initialization refused: emulator mode cannot be enabled in a production-release build."
  : rawEmulatorFlag && configuredProjectId === "cadux-22a5d"
    ? "Firebase initialization refused: emulator mode cannot be combined with production project cadux-22a5d."
    : rawEmulatorFlag && isHostedProductionHostname
      ? "Firebase initialization refused: emulator mode is disabled on hosted production web origins."
      : null;

const emulatorRequested = import.meta.env.VITE_USE_FIREBASE_EMULATORS === "true" && !emulatorConflictError;
const rawEmulatorHost = import.meta.env.VITE_FIREBASE_EMULATOR_HOST?.trim() ?? "";
const emulatorHost = rawEmulatorHost && !/[\s/?#@]/.test(rawEmulatorHost) ? rawEmulatorHost : "127.0.0.1";
const emulatorProjectId = import.meta.env.VITE_USE_FIREBASE_EMULATORS === "true"
  ? (configuredProjectId.startsWith("demo-") ? configuredProjectId : "demo-cadux-22a5d")
  : "";

const productionConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY?.trim() ?? "",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() ?? "",
  projectId: configuredProjectId,
  appId: import.meta.env.VITE_FIREBASE_APP_ID?.trim() ?? "",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim() ?? "",
};

const productionConfigFields = [
  ["VITE_FIREBASE_API_KEY", productionConfig.apiKey],
  ["VITE_FIREBASE_AUTH_DOMAIN", productionConfig.authDomain],
  ["VITE_FIREBASE_APP_ID", productionConfig.appId],
  ["VITE_FIREBASE_MESSAGING_SENDER_ID", productionConfig.messagingSenderId],
  ["VITE_FIREBASE_PROJECT_ID", productionConfig.projectId],
] as const;

export const firebaseConfigMissing = emulatorRequested || emulatorConflictError
  ? []
  : productionConfigFields.filter(([, value]) => !value).map(([name]) => name);

const isAllowedFirebaseProjectId = (projectId: string): boolean => {
  if (projectId === "cadux-22a5d") return true;
  if (projectId === "cadux-staging" && !isProductionReleaseTarget && !isHostedProductionHostname) {
    return true;
  }
  return false;
};

export const firebaseConfigError = emulatorConflictError
  ? emulatorConflictError
  : emulatorRequested
    ? null
    : firebaseConfigMissing.length > 0
      ? `Missing Firebase web configuration: ${firebaseConfigMissing.join(", ")}`
      : !isAllowedFirebaseProjectId(productionConfig.projectId)
        ? "Firebase initialization refused: this app is configured only for the supplied cadux-22a5d project."
        : null;

export const activeFirebaseProjectId = emulatorRequested
  ? emulatorProjectId
  : configuredProjectId || "cadux-22a5d";

const appConfig = emulatorRequested
  ? {
      apiKey: "demo-api-key",
      authDomain: "localhost",
      projectId: emulatorProjectId,
      appId: "1:000000000000:web:cadux-emulator",
      messagingSenderId: "000000000000",
    }
  : firebaseConfigError
    ? null
    : productionConfig;

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;
let functions: Functions | null = null;
let appCheckStatus: "not-configured" | "initialized" | "emulator" = emulatorRequested ? "emulator" : "not-configured";

if (appConfig) {
  const initStart = typeof performance !== "undefined" ? performance.now() : 0;
  app = initializeApp(appConfig);

  const siteKey = import.meta.env.VITE_FIREBASE_APPCHECK_SITE_KEY?.trim();
  if (!emulatorRequested && siteKey) {
    try {
      initializeAppCheck(app, {
        provider: new ReCaptchaEnterpriseProvider(siteKey),
        isTokenAutoRefreshEnabled: true,
      });
      appCheckStatus = "initialized";
    } catch (error) {
      recordConnectionDiagnostic({
        stage: "firebase-init",
        status: "error",
        attempt: 1,
        durationMs: Math.round((typeof performance !== "undefined" ? performance.now() : 0) - initStart),
        code: "app-check-init",
        message: error instanceof Error ? error.message : "App Check initialization skipped.",
      });
    }
  }

  auth = getAuth(app);
  try {
    db = initializeFirestore(app, {
      experimentalAutoDetectLongPolling: true,
      localCache: emulatorRequested
        ? memoryLocalCache()
        : persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
    });
  } catch {
    try {
      db = initializeFirestore(app, {
        experimentalAutoDetectLongPolling: true,
        localCache: memoryLocalCache(),
      });
    } catch {
      db = getFirestore(app);
    }
  }
  functions = getFunctions(app, "us-central1");

  if (import.meta.env.VITE_USE_FIREBASE_EMULATORS === "true" && emulatorRequested) {
    connectAuthEmulator(auth, `http://${emulatorHost}:9099`, { disableWarnings: true });
    connectFirestoreEmulator(db, emulatorHost, 8080);
    connectFunctionsEmulator(functions, emulatorHost, 5001);
  }
  recordConnectionDiagnostic({
    stage: "firebase-init",
    status: "ok",
    attempt: 1,
    durationMs: Math.round((typeof performance !== "undefined" ? performance.now() : 0) - initStart),
  });
}

export { app, auth, db, functions, appCheckStatus, emulatorHost, emulatorRequested };
export const firebaseWebConfig = emulatorRequested || firebaseConfigError ? null : productionConfig;
export const firebaseReady = Boolean(app && auth && db);
export const accountDeletionEnabled = emulatorRequested || import.meta.env.VITE_ACCOUNT_DELETION_ENABLED === "true";

export function requireAuth(): Auth {
  if (!auth) throw new Error(firebaseConfigError ?? "Firebase Authentication is not configured.");
  return auth;
}

export function requireFirestore(): Firestore {
  if (!db) throw new Error(firebaseConfigError ?? "Cloud Firestore is not configured.");
  return db;
}

export function requireFunctions(): Functions {
  if (!functions) throw new Error(firebaseConfigError ?? "Firebase Cloud Functions is not configured.");
  return functions;
}
