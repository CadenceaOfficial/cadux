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
  const isIncomingCall = data.type === "incoming_call";
  const callId = data.callId || "";
  const conversationId = data.conversationId || "";
  const basePath = self.location.pathname.replace(/\/firebase-messaging-sw\.js$/, "");

  if (isIncomingCall) {
    const callerName = data.callerName || "Cadux";
    const callLabel = data.callType === "video" ? "Incoming video call" : "Incoming voice call";
    const title = notification.title || callerName;
    const body = notification.body || callLabel;
    const targetUrl = conversationId
      ? `${basePath}/app/chat/${encodeURIComponent(conversationId)}?callId=${encodeURIComponent(callId)}`
      : `${basePath}/app/chat?callId=${encodeURIComponent(callId)}`;

    event.waitUntil(
      self.registration.showNotification(title, {
        body,
        tag: callId ? `cadux-call-${callId}` : "cadux-call",
        renotify: true,
        requireInteraction: true,
        icon: `${basePath}/assets/cadux-logo.png`,
        data: { url: targetUrl, conversationId, callId, type: "incoming_call" },
      }),
    );
    return;
  }

  const title = notification.title || data.senderName || "Cadux";
  const body = notification.body || data.previewText || "New message";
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
