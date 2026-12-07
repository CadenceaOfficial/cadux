(function () {
  "use strict";

  const baseUrl = new URL(document.querySelector("base")?.href || "/", window.location.origin);
  const basePath = baseUrl.pathname.endsWith("/") ? baseUrl.pathname : `${baseUrl.pathname}/`;
  if (!window.location.pathname.startsWith(basePath)) return;

  const route = `/${window.location.pathname.slice(basePath.length)}`.replace(/\/$/, "") || "/";
  const sharedRoutes = new Set([
    "/about", "/features", "/security", "/faq", "/contact", "/download",
    "/terms", "/privacy-policy", "/age-restriction", "/acceptable-use",
    "/community-guidelines", "/grievance-redressal", "/account-deletion",
    "/data-retention", "/legal-requests", "/cookie-policy",
    "/support", "/support/help", "/support/report-a-problem", "/support/safety",
  ]);

  if (!sharedRoutes.has(route) && !/^\/app(?:\/.*)?$/.test(route)) return;

  fetch(new URL("site-router.html", baseUrl), { credentials: "same-origin" })
    .then((response) => {
      if (!response.ok) throw new Error("The application route could not be loaded.");
      return response.text();
    })
    .then((html) => {
      document.open();
      document.write(html);
      document.close();
    })
    .catch(() => {
      // Keep the existing branded 404 page visible if the app shell is unavailable.
    });
})();
