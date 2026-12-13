/* global self, URL */
// 13 7절: 웹 푸시 표시와 알림 클릭 이동. workbox가 만든 서비스 워커가 importScripts로 불러온다.
// 알림에는 프로젝트명·티켓키·제목·사건 종류만 담기며 답변·승인 버튼은 없다.
// API 응답·첨부·로그는 저장하지 않는다(SEC-14).

/** 같은 출처의 앱 경로만 허용한다(`//host`·`https://…`는 `/`로 바꾼다). */
function safeLink(link) {
  if (typeof link !== 'string' || link.length > 2048) return '/';
  if (!link.startsWith('/') || link.startsWith('//') || link.startsWith('/\\')) return '/';
  return link;
}

self.addEventListener('push', (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = {};
  }
  const title = typeof d.title === 'string' && d.title ? d.title : 'devserver';
  const options = {
    body: typeof d.body === 'string' ? d.body : '',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    data: { link: safeLink(d.link) },
  };
  if (typeof d.tag === 'string' && d.tag) options.tag = d.tag;
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const link = safeLink(event.notification.data && event.notification.data.link);
  const url = new URL(link, self.location.origin).href;
  event.waitUntil(
    (async () => {
      const list = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      const open = list.find((c) => new URL(c.url).origin === self.location.origin);
      if (open) {
        await open.focus();
        try {
          await open.navigate(url);
        } catch {
          open.postMessage({ type: 'navigate', link });
        }
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
