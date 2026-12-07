export const ROUTES = {
  home: "/",
  about: "/about",
  features: "/features",
  security: "/security",
  faq: "/faq",
  contact: "/contact",
  download: "/download",
  app: "/app",
  login: "/app/login",
  onboarding: "/app/onboarding",
  chat: "/app/chat",
  settings: "/app/settings",
  profile: "/app/profile",
} as const;

export function routeHref(path: string): string {
  const base = import.meta.env.BASE_URL.endsWith("/") ? import.meta.env.BASE_URL : `${import.meta.env.BASE_URL}/`;
  return path === "/" ? base : `${base}${path.replace(/^\/+/, "")}`;
}

export function routerBasename(): string {
  return import.meta.env.BASE_URL === "/" ? "/" : import.meta.env.BASE_URL.replace(/\/$/, "");
}
