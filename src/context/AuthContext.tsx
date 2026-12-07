import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { User } from "firebase/auth";
import { acceptanceDocumentId } from "../firebase/firestore";
import { observeAuth, signInWithGoogle, signOutCadux } from "../firebase/auth";
import { firebaseConfigError, firebaseReady, requireFirestore } from "../firebase/client";
import { doc, getDoc } from "firebase/firestore";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION } from "../domain/policies";
import { getCaduxAccountDeletionStatus } from "../firebase/account-deletion";

export type AccountStatus = "loading" | "signed-out" | "needs-onboarding" | "needs-username" | "active" | "deletion-pending" | "error";

interface AuthContextValue {
  user: User | null;
  accountStatus: AccountStatus;
  accountError: string;
  firebaseAvailable: boolean;
  configurationError: string | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  refreshAccount: () => Promise<AccountStatus>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [accountStatus, setAccountStatus] = useState<AccountStatus>(firebaseReady ? "loading" : "signed-out");
  const [accountError, setAccountError] = useState("");
  const currentUid = useRef<string | null>(null);
  const accountRequest = useRef(0);

  const loadAccount = useCallback(async (current: User): Promise<AccountStatus> => {
    const requestId = ++accountRequest.current;
    setAccountStatus("loading");
    setAccountError("");
    try {
      const db = requireFirestore();
      const [privateUser, acceptance] = await Promise.all([
        getDoc(doc(db, "user_private", current.uid)),
        getDoc(doc(db, "user_policy_acceptances", acceptanceDocumentId(current.uid))),
      ]);
      const accepted = acceptance.exists()
        && acceptance.data().accepted === true
        && acceptance.data().policyVersion === TERMS_POLICY_VERSION
        && acceptance.data().policyHash === TERMS_POLICY_HASH;
      const eligible = privateUser.exists() && privateUser.data().adultSelfDeclaration === true;
      let nextStatus: AccountStatus = "needs-onboarding";
      if (accepted && eligible) {
        const profile = await getDoc(doc(db, "profiles", current.uid));
        nextStatus = !profile.exists() || !profile.data().username ? "needs-username" : "active";
      }
      if (requestId === accountRequest.current && currentUid.current === current.uid) {
        setAccountStatus(nextStatus);
        return nextStatus;
      }
      return currentUid.current ? "loading" : "signed-out";
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
      if (code.includes("permission-denied")) {
        try {
          const deletion = await getCaduxAccountDeletionStatus();
          if (deletion.pending) {
            if (requestId === accountRequest.current && currentUid.current === current.uid) {
              setAccountStatus("deletion-pending");
              setAccountError("This account deletion is incomplete. Resume the confirmed backend workflow to finish removing the account.");
            }
            return "deletion-pending";
          }
        } catch {
          // Keep the normal Firestore diagnostic if the trusted status check is unavailable.
        }
      }
      const message = code.includes("permission-denied")
        ? "Cadux could not verify your account because Firestore denied the onboarding check. The current Firestore rules may need to be reviewed and deployed."
        : "Cadux could not verify your onboarding with Firestore. Check your connection and retry before continuing.";
      if (requestId === accountRequest.current && currentUid.current === current.uid) {
        setAccountStatus("error");
        setAccountError(message);
      }
      return "error";
    }
  }, []);

  useEffect(() => {
    if (!firebaseReady) return;
    return observeAuth((nextUser) => {
      currentUid.current = nextUser?.uid ?? null;
      accountRequest.current += 1;
      setUser(nextUser);
      if (nextUser) void loadAccount(nextUser);
      else {
        setAccountStatus("signed-out");
        setAccountError("");
      }
    }, () => {
      currentUid.current = null;
      accountRequest.current += 1;
      setAccountStatus("error");
      setAccountError("Cadux could not restore your Firebase sign-in session. Reload the page or sign in again.");
    });
  }, [loadAccount]);

  const signIn = useCallback(async () => {
    await signInWithGoogle();
  }, []);

  const signOut = useCallback(async () => {
    await signOutCadux();
  }, []);

  const refreshAccount = useCallback(async (): Promise<AccountStatus> => {
    if (user) return loadAccount(user);
    return "signed-out";
  }, [loadAccount, user]);

  const value = useMemo(() => ({
    user,
    accountStatus,
    accountError,
    firebaseAvailable: firebaseReady,
    configurationError: firebaseConfigError,
    signIn,
    signOut,
    refreshAccount,
  }), [user, accountStatus, accountError, signIn, signOut, refreshAccount]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error("useAuth must be used inside AuthProvider.");
  return value;
}
