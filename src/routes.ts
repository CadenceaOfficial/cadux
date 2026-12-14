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

export function routerBasename(): string {
  return import.meta.env.BASE_URL === "/" ? "/" : import.meta.env.BASE_URL.replace(/\/$/, "");
}
