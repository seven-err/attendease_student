/* Loaded by the generated Workbox service worker, including when the site is closed. */
self.addEventListener('push', (event) => {
  let payload = {};
  try { payload = event.data?.json() || {}; } catch { /* Show a safe generic notification. */ }
  const recorded = payload.kind === 'time_in' || payload.kind === 'time_out';
  const action = payload.kind === 'time_out' ? 'Time out' : 'Time in';
  const title = recorded ? `${action} recorded successfully` : 'Attendance updated';
  const body = typeof payload.event_title === 'string' ? payload.event_title.slice(0, 200) : 'Open AttendEase to view your attendance.';
  event.waitUntil(Promise.all([
    self.registration.showNotification(title, {
      body, icon: '/icon-192.png', badge: '/icon-192.png',
      tag: typeof payload.tag === 'string' ? payload.tag.slice(0, 200) : 'attendease-attendance',
      data: { url: '/' },
    }),
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) client.postMessage({ type: 'ATTENDANCE_RECORDED' });
    }),
  ]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
    const existing = clients.find((client) => new URL(client.url).origin === self.location.origin);
    if (existing) {
      existing.postMessage({ type: 'ATTENDANCE_RECORDED', openAttendance: true });
      await existing.focus();
    } else {
      await self.clients.openWindow('/');
    }
  }));
});
