# Cadux repository notes

- Keep the public marketing site and messaging app in this repository. Preserve the current brand, homepage structure, assets, and animations.
- Public routes must remain usable without sign-in. Keep app access checks in Firestore Rules as well as in the UI.
- Use the central policy registry at `src/domain/policies.ts`. Keep its Terms version and exact-content hash synchronized with `firestore.rules`.
- Never add Firebase service-account credentials, private keys, or real user data to source control. `.env.local` is ignored; use `.env.example` as a template.
- Treat Firebase Hosting and Firestore deployment as production changes. Do not deploy, push, merge, or change GitHub Pages settings without explicit authorization.
- Do not claim uploads, KMS encryption, independent age verification, automatic deletion, or other unavailable services as operational.
- Run the relevant commands in `TESTING.md` after implementation changes. Report failures and untested integrations accurately.
