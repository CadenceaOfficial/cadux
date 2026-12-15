import {
  GoogleAuthProvider,
  linkWithCredential,
  linkWithPopup,
  onAuthStateChanged,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  signInWithCredential,
  signInWithPopup,
  signOut,
  type Unsubscribe,
  type User,
} from "firebase/auth";
import { isValidGooglePhotoUrl } from "../domain/avatars";
import { auth, emulatorRequested, firebaseWebConfig, requireAuth } from "./client";
import { isAndroidNative, signInWithAndroidBridge } from "../native/android";

function createGoogleProvider(): GoogleAuthProvider {
  const provider = new GoogleAuthProvider();
  if (typeof provider.addScope === "function") {
    provider.addScope("openid");
    provider.addScope("profile");
    provider.addScope("email");
  }
  provider.setCustomParameters({ prompt: "select_account" });
  return provider;
}

const googleProvider = createGoogleProvider();

function currentTheme(): "dark" | "light" {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

async function nativeGoogleCredential() {
  if (!firebaseWebConfig) {
    throw new Error("Firebase configuration is unavailable for Android Google sign-in.");
  }
  const { idToken, accessToken } = await signInWithAndroidBridge(firebaseWebConfig, currentTheme());
  if (!idToken && !accessToken) {
    throw new Error("Google sign-in did not return an OAuth credential.");
  }
  return GoogleAuthProvider.credential(idToken ?? null, accessToken ?? null);
}

export async function signInWithGoogle(): Promise<User> {
  if (isAndroidNative() && !emulatorRequested) {
    const credential = await nativeGoogleCredential();
    const result = await signInWithCredential(requireAuth(), credential);
    return result.user;
  }
  const result = await signInWithPopup(requireAuth(), googleProvider);
  return result.user;
}

export async function signOutCadux(): Promise<void> {
  await signOut(requireAuth());
}

export async function reauthenticateWithGoogle(user: User): Promise<void> {
  if (isAndroidNative() && !emulatorRequested) {
    const credential = await nativeGoogleCredential();
    const result = await reauthenticateWithCredential(user, credential);
    if (result.user.uid !== user.uid) throw new Error("Reauthentication must use the Google account currently signed in to Cadux.");
    return;
  }
  const result = await reauthenticateWithPopup(user, googleProvider);
  if (result.user.uid !== user.uid) throw new Error("Reauthentication must use the Google account currently signed in to Cadux.");
}

export interface ConnectedGoogleInfo {
  connected: boolean;
  email: string | null;
  photoUrl: string | null;
}

export function extractGoogleProfileInfo(user: User | null | undefined): ConnectedGoogleInfo {
  if (!user) return { connected: false, email: null, photoUrl: null };
  const googleEntry = user.providerData?.find((entry) => entry.providerId === "google.com") ?? null;
  const candidatePhoto = googleEntry?.photoURL ?? user.photoURL ?? null;
  return {
    connected: Boolean(googleEntry),
    email: googleEntry?.email ?? user.email ?? null,
    photoUrl: isValidGooglePhotoUrl(candidatePhoto) ? candidatePhoto : null,
  };
}

export async function connectGoogleAccountForPhoto(user: User): Promise<ConnectedGoogleInfo> {
  const alreadyLinked = Boolean(user.providerData?.some((entry) => entry.providerId === "google.com"));
  try {
    if (isAndroidNative() && !emulatorRequested) {
      const credential = await nativeGoogleCredential();
      if (alreadyLinked) {
        await reauthenticateWithCredential(user, credential);
      } else {
        await linkWithCredential(user, credential);
      }
    } else if (alreadyLinked) {
      await reauthenticateWithPopup(user, createGoogleProvider());
    } else {
      await linkWithPopup(user, createGoogleProvider());
    }
    if (typeof user.reload === "function") {
      await user.reload().catch(() => undefined);
    }
    const refreshedUser = auth?.currentUser ?? user;
    return extractGoogleProfileInfo(refreshedUser);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
    if (code.includes("credential-already-in-use")) {
      throw new Error("That Google account is already connected to another Cadux user.");
    }
    if (code.includes("provider-already-linked")) {
      return extractGoogleProfileInfo(user);
    }
    throw error;
  }
}

export function observeAuth(
  callback: (user: User | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  if (!auth) return () => undefined;
  return onAuthStateChanged(auth, callback, onError);
}
