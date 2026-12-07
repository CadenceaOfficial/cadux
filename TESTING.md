# Testing and verification

## Commands

```sh
npm run typecheck
npm test
npm run test:rules
npm run test:e2e:auth
npm run test:e2e
npm run build
npm run test:e2e:hosting
npm run test:e2e:pages
npm audit --audit-level=moderate
```

`npm run test:all` runs type checking, unit tests, Firestore Rules emulator tests, Auth Emulator sign-in/onboarding checks, Firebase Hosting route/header browser checks, and GitHub Pages `/cadux/` artifact checks.

## Coverage

- Unit: UTC date parsing/adult threshold, exact Terms SHA-256, system theme selection, saved theme restoration.
- Firestore Rules emulator: atomic onboarding, under-18 rejection, immutable consent, conversation and message access, message update/delete boundaries, preview spoofing, disappearing-message preview redaction, group member profiles.
- Auth Emulator Playwright: new Google-provider account, DOB and separate age/Terms consent requirements, onboarding write/read-back, protected chat access, reload persistence, logout, returning account sign-in, and no horizontal overflow at 320×568, 375×812, 430×932, 768×1024, 1024×1366, 1366×768, 1440×900, and 1920×1080.
- Firebase Hosting Playwright (5 tests): public/legal/support route rendering, `/app` auth guard when config is absent, reachable mobile public navigation with both app entry links, theme persistence, configured headers, and marketing/public/login fit at 320×568, 375×812, 430×932, 768×1024, 1024×1366, 1366×768, 1440×900, and 1920×1080.
- Hosting emulator: route rewrites and configured CSP, HSTS, frame, content-type, and referrer headers are exercised against the built artifact; it does not contact production Firebase.
- GitHub Pages Playwright (2 tests): builds at `/cadux/` and checks the homepage CTA into sign-in plus dynamic app route fallback through `404.html`. Production-origin OAuth remains untested; emulator Google OAuth is covered by the Auth Emulator browser test.

## Latest verified run (2026-12-07)

- `npm run test:all`: passed (typecheck; 4 unit test files / 10 tests; Firestore Rules emulator / 8 tests; Auth Emulator / 1 browser test; Hosting emulator / 5 browser tests; Pages path / 2 browser tests).
- Production build: passed. Rolldown reports the lazily loaded messaging bundle at about 603 kB minified, and reports module-directive warnings in React Router. Static marketing scripts are intentionally retained as non-module files.
- `npm audit --audit-level=moderate`: 0 vulnerabilities.
- `git diff --check`: passed.
- Live GitHub Pages Chrome check: homepage CTA navigated to `/cadux/app/login`, Google button was enabled, 375px page had no horizontal overflow, and direct dynamic chat route returned to login with no runtime errors. OAuth was not clicked.
- GitHub Actions Pages workflow completed successfully after `e4de94f` was pushed to `main`.

## Not covered by local tests

- Production Google OAuth, Firebase project settings, production Firestore Rules, App Check enforcement, Cloud Storage, Cloud Functions, KMS, backup/restore, and production domain behavior require owner-provided configuration or explicit service setup.
- No destructive, load, or production testing was performed.
- Emulator test data is synthetic and uses `demo-cadux-22a5d`.
