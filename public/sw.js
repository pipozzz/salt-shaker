// Shows Salt Shaker's Web Push notifications and opens the page they're about when clicked.
// It does nothing else: no caching, no offline mode.

self.addEventListener('push', (event) => {
  let msg = { title: 'Salt Shaker', body: '', url: '/' }
  try {
    msg = { ...msg, ...event.data.json() }
  } catch {
    // not ours, or empty: show the default
  }
  event.waitUntil(self.registration.showNotification(msg.title, { body: msg.body, data: { url: msg.url }, requireInteraction: msg.severity === 'error' }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const url = new URL(event.notification.data?.url || '/', self.location.origin)
  // only pages of this Salt Shaker; a message can't send the click elsewhere
  const target = url.origin === self.location.origin ? url.href : self.location.origin + '/'
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((tabs) => {
      const tab = tabs.find((t) => new URL(t.url).origin === self.location.origin)
      if (tab) return tab.focus().then((t) => (t || tab).navigate(target))
      return self.clients.openWindow(target)
    }),
  )
})
