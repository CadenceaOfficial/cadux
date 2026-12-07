import { httpsCallable } from "firebase/functions";
import { requireFunctions } from "./client";

interface DeleteAccountResponse {
  deleted: boolean;
  processedConversationCount: number;
}

interface AccountDeletionStatusResponse {
  pending: boolean;
  status: string | null;
}

export async function deleteCaduxAccount(): Promise<DeleteAccountResponse> {
  const callable = httpsCallable<{ confirm: boolean }, DeleteAccountResponse>(requireFunctions(), "deleteCaduxAccount", { timeout: 540_000 });
  const result = await callable({ confirm: true });
  if (!result.data.deleted) throw new Error("The trusted backend did not confirm account deletion.");
  return result.data;
}

export async function getCaduxAccountDeletionStatus(): Promise<AccountDeletionStatusResponse> {
  const callable = httpsCallable<undefined, AccountDeletionStatusResponse>(requireFunctions(), "getCaduxAccountDeletionStatus");
  const result = await callable();
  return result.data;
}
