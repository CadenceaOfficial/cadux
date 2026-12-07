export type PolicySlug =
  | "terms"
  | "privacy-policy"
  | "security"
  | "age-restriction"
  | "acceptable-use"
  | "community-guidelines"
  | "grievance-redressal"
  | "account-deletion"
  | "data-retention"
  | "legal-requests"
  | "cookie-policy";

export interface LegalDocument {
  slug: PolicySlug;
  title: string;
  version: string;
  content: string;
  status: "placeholder";
}

export const TERMS_POLICY_VERSION = "terms-draft-1";
export const TERMS_POLICY_CONTENT = "[Terms and Conditions content to be provided by the Cadux owner.]\n";
// Updated alongside TERMS_POLICY_CONTENT and enforced by firestore.rules.
export const TERMS_POLICY_HASH = "7be090b99578b97bcbe2acecea7d318be81def50677e111eaedb47bdd88d9aaa";

export const LEGAL_DOCUMENTS: Record<PolicySlug, LegalDocument> = {
  terms: {
    slug: "terms",
    title: "Terms and Conditions",
    version: TERMS_POLICY_VERSION,
    content: TERMS_POLICY_CONTENT,
    status: "placeholder",
  },
  "privacy-policy": { slug: "privacy-policy", title: "Privacy Policy", version: "draft-1", content: "[Privacy Policy content to be provided by the Cadux owner.]", status: "placeholder" },
  security: { slug: "security", title: "Security", version: "draft-1", content: "[Security document content to be provided by the Cadux owner.]", status: "placeholder" },
  "age-restriction": { slug: "age-restriction", title: "Age Restriction", version: "draft-1", content: "[Age Restriction content to be provided by the Cadux owner.]", status: "placeholder" },
  "acceptable-use": { slug: "acceptable-use", title: "Acceptable Use", version: "draft-1", content: "[Acceptable Use content to be provided by the Cadux owner.]", status: "placeholder" },
  "community-guidelines": { slug: "community-guidelines", title: "Community Guidelines", version: "draft-1", content: "[Community Guidelines content to be provided by the Cadux owner.]", status: "placeholder" },
  "grievance-redressal": { slug: "grievance-redressal", title: "Grievance Redressal", version: "draft-1", content: "[Grievance Redressal content to be provided by the Cadux owner.]", status: "placeholder" },
  "account-deletion": { slug: "account-deletion", title: "Account Deletion", version: "draft-1", content: "[Account Deletion content to be provided by the Cadux owner.]", status: "placeholder" },
  "data-retention": { slug: "data-retention", title: "Data Retention", version: "draft-1", content: "[Data Retention content to be provided by the Cadux owner.]", status: "placeholder" },
  "legal-requests": { slug: "legal-requests", title: "Legal Requests", version: "draft-1", content: "[Legal Requests content to be provided by the Cadux owner.]", status: "placeholder" },
  "cookie-policy": { slug: "cookie-policy", title: "Cookie Policy", version: "draft-1", content: "[Cookie Policy content to be provided by the Cadux owner.]", status: "placeholder" },
};

export const SUPPORT_PAGES = {
  "/support": { title: "Support", content: "[Support information to be provided by the Cadux owner.]" },
  "/support/help": { title: "Help", content: "[Help content to be provided by the Cadux owner.]" },
  "/support/report-a-problem": { title: "Report a problem", content: "[Problem reporting destination and instructions to be provided by the Cadux owner.]" },
  "/support/safety": { title: "Safety", content: "[Safety information to be provided by the Cadux owner.]" },
} as const;

export async function sha256Text(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
