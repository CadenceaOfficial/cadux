/* Background push notification worker for closed/background Cadux tabs. */
self.addEventListener("push", (event) => {
  if (!event.data) return;
  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = { notification: { title: "Cadux", body: event.data.text() } };
  }
  const data = payload.data || {};
  const notification = payload.notification || {};
  const title = notification.title || data.senderName || "Cadux";
  const body = notification.body || data.previewText || "New message";
  const conversationId = data.conversationId || "";
  const basePath = self.location.pathname.replace(/\/firebase-messaging-sw\.js$/, "");
  const targetUrl = conversationId ? `${basePath}/app/chat/${encodeURIComponent(conversationId)}` : `${basePath}/app/chat`;

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag: conversationId ? `cadux-${conversationId}` : "cadux-message",
      renotify: true,
      icon: `${basePath}/assets/cadux-logo.png`,
      data: { url: targetUrl, conversationId },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || "/app/chat";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ("focus" in client) {
          client.focus();
          if ("navigate" in client && client.url !== targetUrl) {
            return client.navigate(targetUrl);
          }
          return client;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
