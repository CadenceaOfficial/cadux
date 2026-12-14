import {
  GoogleAuthProvider,
  onAuthStateChanged,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  signInWithCredential,
  signInWithPopup,
  signOut,
  type Unsubscribe,
  type User,
} from "firebase/auth";
import { auth, firebaseWebConfig, requireAuth } from "./client";
import { isAndroidNative, signInWithAndroidBridge } from "../native/android";

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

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
  if (isAndroidNative()) {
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
  if (isAndroidNative()) {
    const credential = await nativeGoogleCredential();
    const result = await reauthenticateWithCredential(user, credential);
    if (result.user.uid !== user.uid) throw new Error("Reauthentication must use the Google account currently signed in to Cadux.");
    return;
  }
  const result = await reauthenticateWithPopup(user, googleProvider);
  if (result.user.uid !== user.uid) throw new Error("Reauthentication must use the Google account currently signed in to Cadux.");
}

export function observeAuth(
  callback: (user: User | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  if (!auth) return () => undefined;
  return onAuthStateChanged(auth, callback, onError);
}
