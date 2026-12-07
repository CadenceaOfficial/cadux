import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
  type Unsubscribe,
  type User,
} from "firebase/auth";
import { auth, requireAuth } from "./client";

const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export async function signInWithGoogle(): Promise<User> {
  const result = await signInWithPopup(requireAuth(), googleProvider);
  return result.user;
}

export async function signOutCadux(): Promise<void> {
  await signOut(requireAuth());
}

export function observeAuth(
  callback: (user: User | null) => void,
  onError?: (error: Error) => void,
): Unsubscribe {
  if (!auth) return () => undefined;
  return onAuthStateChanged(auth, callback, onError);
}
