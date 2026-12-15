import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const sdkMocks = vi.hoisted(() => ({
  initializeApp: vi.fn((config: Record<string, string>) => ({ options: config })),
  getAuth: vi.fn(() => ({ name: "mock-auth" })),
  initializeFirestore: vi.fn(() => ({ name: "mock-db" })),
  getFirestore: vi.fn(() => ({ name: "mock-db" })),
  getFunctions: vi.fn(() => ({ name: "mock-functions" })),
  connectAuthEmulator: vi.fn(),
  connectFirestoreEmulator: vi.fn(),
  connectFunctionsEmulator: vi.fn(),
  persistentLocalCache: vi.fn(() => ({ kind: "persistent" })),
  persistentMultipleTabManager: vi.fn(() => ({ kind: "multi" })),
  memoryLocalCache: vi.fn(() => ({ kind: "memory" })),
}));

vi.mock("firebase/app", () => ({
  initializeApp: sdkMocks.initializeApp,
}));

vi.mock("firebase/app-check", () => ({
  ReCaptchaEnterpriseProvider: vi.fn(),
  initializeAppCheck: vi.fn(),
}));

vi.mock("firebase/auth", () => ({
  connectAuthEmulator: sdkMocks.connectAuthEmulator,
  getAuth: sdkMocks.getAuth,
}));

vi.mock("firebase/firestore", () => ({
  connectFirestoreEmulator: sdkMocks.connectFirestoreEmulator,
  getFirestore: sdkMocks.getFirestore,
  initializeFirestore: sdkMocks.initializeFirestore,
  memoryLocalCache: sdkMocks.memoryLocalCache,
  persistentLocalCache: sdkMocks.persistentLocalCache,
  persistentMultipleTabManager: sdkMocks.persistentMultipleTabManager,
}));

vi.mock("firebase/functions", () => ({
  connectFunctionsEmulator: sdkMocks.connectFunctionsEmulator,
  getFunctions: sdkMocks.getFunctions,
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  Object.values(sdkMocks).forEach((fn) => fn.mockClear());
});

describe("Firebase client mode isolation and TEST MODE visibility", () => {
  it("never connects to emulators when configured for production cadux-22a5d", async () => {
    vi.stubEnv("VITE_USE_FIREBASE_EMULATORS", "false");
    vi.stubEnv("VITE_BUILD_TARGET", "production-release");
    vi.stubEnv("VITE_FIREBASE_API_KEY", "AIzaSyPublicExampleKey");
    vi.stubEnv("VITE_FIREBASE_AUTH_DOMAIN", "cadux-22a5d.firebaseapp.com");
    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "cadux-22a5d");
    vi.stubEnv("VITE_FIREBASE_APP_ID", "1:545375535136:web:example");
    vi.stubEnv("VITE_FIREBASE_MESSAGING_SENDER_ID", "545375535136");
    vi.resetModules();

    const client = await import("../../src/firebase/client");
    const { CaduxTestModeBanner } = await import("../../src/components/CaduxTestModeBanner");

    expect(client.emulatorRequested).toBe(false);
    expect(client.firebaseReady).toBe(true);
    expect(client.firebaseConfigError).toBeNull();
    expect(client.activeFirebaseProjectId).toBe("cadux-22a5d");
    expect(sdkMocks.connectAuthEmulator).not.toHaveBeenCalled();
    expect(sdkMocks.connectFirestoreEmulator).not.toHaveBeenCalled();
    expect(sdkMocks.connectFunctionsEmulator).not.toHaveBeenCalled();

    render(<CaduxTestModeBanner />);
    expect(screen.queryByTestId("test-mode-banner")).not.toBeInTheDocument();
  });

  it("refuses initialization if emulator mode is combined with production cadux-22a5d or production-release target", async () => {
    vi.stubEnv("VITE_USE_FIREBASE_EMULATORS", "true");
    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "cadux-22a5d");
    vi.resetModules();

    const client = await import("../../src/firebase/client");
    expect(client.emulatorRequested).toBe(false);
    expect(client.firebaseReady).toBe(false);
    expect(client.firebaseConfigError).toContain("emulator mode cannot be combined with production project");
    expect(sdkMocks.connectAuthEmulator).not.toHaveBeenCalled();
    expect(sdkMocks.connectFirestoreEmulator).not.toHaveBeenCalled();
    expect(sdkMocks.connectFunctionsEmulator).not.toHaveBeenCalled();
  });

  it("identifies emulator builds visibly as TEST MODE with demo-cadux-22a5d isolation", async () => {
    vi.stubEnv("VITE_USE_FIREBASE_EMULATORS", "true");
    vi.stubEnv("VITE_FIREBASE_PROJECT_ID", "demo-cadux-22a5d");
    vi.stubEnv("VITE_BUILD_TARGET", "");
    vi.resetModules();

    const client = await import("../../src/firebase/client");
    const { CaduxTestModeBanner } = await import("../../src/components/CaduxTestModeBanner");

    expect(client.emulatorRequested).toBe(true);
    expect(client.firebaseReady).toBe(true);
    expect(client.activeFirebaseProjectId).toBe("demo-cadux-22a5d");
    expect(sdkMocks.connectAuthEmulator).toHaveBeenCalledWith(expect.anything(), "http://127.0.0.1:9099", { disableWarnings: true });
    expect(sdkMocks.connectFirestoreEmulator).toHaveBeenCalledWith(expect.anything(), "127.0.0.1", 8080);
    expect(sdkMocks.connectFunctionsEmulator).toHaveBeenCalledWith(expect.anything(), "127.0.0.1", 5001);

    render(<CaduxTestModeBanner />);
    expect(screen.getByTestId("test-mode-banner")).toHaveTextContent("TEST MODE");
    expect(screen.getByTestId("test-mode-banner")).toHaveTextContent("demo-cadux-22a5d");
  });
});
