/* Pool Web Push Service Worker */

function safePath(value) {
  if (typeof value !== "string") return "/app/notifications";
  if (!value.startsWith("/") || value.startsWith("//")) {
    return "/app/notifications";
  }
  return value;
}

self.addEventListener("push", (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = {};
    }
  }
  const title =
    typeof payload.title === "string" && payload.title.trim()
      ? payload.title.trim()
      : "Pool";
  const body =
    typeof payload.body === "string" && payload.body.trim()
      ? payload.body.trim()
      : "You have a new Pool notification.";
  const path = safePath(payload.path);
  const tag =
    typeof payload.tag === "string" && payload.tag.trim()
      ? payload.tag.trim()
      : "pool-notification";

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      data: { path },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const path = safePath(event.notification?.data?.path);
  const targetUrl = new URL(path, self.location.origin).href;

  event.waitUntil(
    self.clients
      .matchAll({ type: "window", includeUncontrolled: true })
      .then(async (windowClients) => {
        for (const client of windowClients) {
          if (client.url.startsWith(self.location.origin)) {
            if ("navigate" in client && typeof client.navigate === "function") {
              try {
                await client.navigate(targetUrl);
              } catch {
                // Focus the existing window even if navigation is blocked.
              }
            }
            if ("focus" in client && typeof client.focus === "function") {
              return client.focus();
            }
          }
        }
        return self.clients.openWindow(targetUrl);
      }),
  );
});
