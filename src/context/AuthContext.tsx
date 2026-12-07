import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { User } from "firebase/auth";
import { acceptanceDocumentId } from "../firebase/firestore";
import { observeAuth, signInWithGoogle, signOutCadux } from "../firebase/auth";
import { firebaseConfigError, firebaseReady, requireFirestore } from "../firebase/client";
import { doc, getDoc } from "firebase/firestore";
import { TERMS_POLICY_HASH, TERMS_POLICY_VERSION } from "../domain/policies";

export type AccountStatus = "loading" | "signed-out" | "needs-onboarding" | "active" | "error";

interface AuthContextValue {
  user: User | null;
  accountStatus: AccountStatus;
  accountError: string;
  firebaseAvailable: boolean;
  configurationError: string | null;
  signIn: () => Promise<void>;
  signOut: () => Promise<void>;
  refreshAccount: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [accountStatus, setAccountStatus] = useState<AccountStatus>(firebaseReady ? "loading" : "signed-out");
  const [accountError, setAccountError] = useState("");

  const loadAccount = useCallback(async (current: User): Promise<void> => {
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
      setAccountStatus(accepted && eligible ? "active" : "needs-onboarding");
    } catch {
      setAccountStatus("error");
      setAccountError("Cadux could not verify your onboarding with Firestore. Please retry before continuing.");
    }
  }, []);

  useEffect(() => {
    if (!firebaseReady) return;
    return observeAuth((nextUser) => {
      setUser(nextUser);
      if (nextUser) void loadAccount(nextUser);
      else {
        setAccountStatus("signed-out");
        setAccountError("");
      }
    });
  }, [loadAccount]);

  const signIn = useCallback(async () => {
    await signInWithGoogle();
  }, []);

  const signOut = useCallback(async () => {
    await signOutCadux();
  }, []);

  const refreshAccount = useCallback(async () => {
    if (user) await loadAccount(user);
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
