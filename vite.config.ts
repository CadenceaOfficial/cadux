import { cp, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

const routedPaths = [
  /^\/(?:about|features|security|faq|contact|download)\/?$/,
  /^\/(?:terms|privacy-policy|age-restriction|acceptable-use|community-guidelines|grievance-redressal|account-deletion|data-retention|legal-requests|cookie-policy)\/?$/,
  /^\/support(?:\/help|\/report-a-problem|\/safety)?\/?$/,
  /^\/app(?:\/.*)?$/,
];

const staticRoutePaths = [
  "/about", "/features", "/security", "/faq", "/contact", "/download",
  "/terms", "/privacy-policy", "/age-restriction", "/acceptable-use",
  "/community-guidelines", "/grievance-redressal", "/account-deletion",
  "/data-retention", "/legal-requests", "/cookie-policy",
  "/support", "/support/help", "/support/report-a-problem", "/support/safety",
  "/app", "/app/login", "/app/onboarding", "/app/chat", "/app/settings", "/app/profile",
];

function routeFallback() {
  const rewrite = (req: { url?: string }, _res: unknown, next: () => void) => {
    if (!req.url) return next();
    const url = new URL(req.url, "http://localhost");
    if (routedPaths.some((pattern) => pattern.test(url.pathname))) {
      req.url = `/site-router.html${url.search}`;
    }
    next();
  };

  return {
    name: "cadux-route-fallback",
    configureServer(server: { middlewares: { use: (middleware: typeof rewrite) => void } }) {
      server.middlewares.use(rewrite);
    },
    configurePreviewServer(server: { middlewares: { use: (middleware: typeof rewrite) => void } }) {
      server.middlewares.use(rewrite);
    },
  };
}

function copyMarketingAssets(base: string) {
  return {
    name: "cadux-copy-existing-marketing-assets",
    async closeBundle() {
      const root = process.cwd();
      const output = path.join(root, "dist");
      await mkdir(output, { recursive: true });
      for (const directory of ["assets", "css", "js"]) {
        await cp(path.join(root, directory), path.join(output, directory), { recursive: true });
      }
      for (const file of ["404.html", "call-recovery.html", "site.webmanifest", "robots.txt", "sitemap.xml", ".nojekyll", "firebase-messaging-sw.js"]) {
        await cp(path.join(root, file), path.join(output, file));
      }

      const routerHtml = await readFile(path.join(output, "site-router.html"), "utf8");
      for (const route of staticRoutePaths) {
        const routeDirectory = path.join(output, route.slice(1));
        await mkdir(routeDirectory, { recursive: true });
        await writeFile(path.join(routeDirectory, "index.html"), routerHtml);
      }

      const errorPagePath = path.join(output, "404.html");
      const errorPage = (await readFile(errorPagePath, "utf8"))
        .replaceAll("%BASE_URL%", base)
        .replace("</body>", `<script src="${base}js/pages-route-fallback.js" defer></script>\n</body>`);
      await writeFile(errorPagePath, errorPage);
    },
  };
}

function copyAndroidAssets() {
  return {
    name: "cadux-copy-android-runtime-assets",
    async closeBundle() {
      const root = process.cwd();
      const output = path.join(root, "dist");
      const appShell = path.join(output, "site-router.html");
      await cp(appShell, path.join(output, "index.html"));
      await unlink(appShell);
      await cp(path.join(root, "assets"), path.join(output, "assets"), { recursive: true });
      await cp(path.join(root, "css"), path.join(output, "css"), { recursive: true });
      await mkdir(path.join(output, "js"), { recursive: true });
      await cp(path.join(root, "js", "head.js"), path.join(output, "js", "head.js"));
    },
  };
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  const isAndroidBuild = env.VITE_CAPACITOR_PLATFORM === "android" || env.VITE_BUILD_TARGET === "android";
  const base = isAndroidBuild ? "/" : env.VITE_BASE_PATH?.trim() || "/";
  const buildInput: Record<string, string> = isAndroidBuild
    ? {
        index: path.resolve(process.cwd(), "site-router.html"),
        authBridge: path.resolve(process.cwd(), "auth-bridge.html"),
        driveAuthCallback: path.resolve(process.cwd(), "drive-auth-callback.html"),
      }
    : {
        marketing: path.resolve(process.cwd(), "index.html"),
        router: path.resolve(process.cwd(), "site-router.html"),
        authBridge: path.resolve(process.cwd(), "auth-bridge.html"),
        driveAuthCallback: path.resolve(process.cwd(), "drive-auth-callback.html"),
      };
  return {
    base: base.endsWith("/") ? base : `${base}/`,
    publicDir: false,
    plugins: [
      routeFallback(),
      isAndroidBuild ? copyAndroidAssets() : copyMarketingAssets(base.endsWith("/") ? base : `${base}/`),
    ],
    build: {
      rollupOptions: {
        input: buildInput,
      },
    },
    test: {
      environment: "jsdom",
      testTimeout: 15_000,
      setupFiles: ["./tests/setup.ts"],
      restoreMocks: true,
      clearMocks: true,
      include: ["tests/unit/**/*.test.{ts,tsx}"],
    },
  };
});
