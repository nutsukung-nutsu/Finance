const CACHE_NAME = 'finance-shell-v106';
// โหลดค่า Web Push (Worker สร้างไฟล์นี้ให้ ตั้งค่าผ่าน globalThis จึงอ่านได้ใน Service Worker)
try { importScripts('https://finance.soatsanitkub.workers.dev/push-config.js'); } catch (error) { /* ออฟไลน์ตอนติดตั้ง: ใช้ค่าจาก subscription เดิมแทน */ }

// ไฟล์ภายนอกและไฟล์ตั้งค่าที่หน้าเว็บต้องใช้: โหลดจากเน็ตก่อน ถ้าออฟไลน์ใช้สำเนาล่าสุด
const CDN_HOSTS = ['cdn.tailwindcss.com', 'cdn.jsdelivr.net', 'cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];
const CONFIG_FILES = ['/supabase-config.js'];
const APP_SHELL = [
  '/',
  '/manifest.webmanifest?v=6',
  '/icons/icon-192-v5.png',
  '/finance-background.svg',
  '/icons/icon-512-v5.png',
  '/icons/login-bg.webp',
  '/icons/login-logo.png',
  '/icons/icon-512-maskable-v5.png',
  '/icons/badge-96.png',
  '/icons/stat-income-art.png',
  '/icons/stat-expense-art.png',
  '/icons/stat-balance-art.png',
  '/icons/stat-girl-income.png?v=2',
  '/icons/stat-girl-expense.png?v=2',
  '/icons/stat-girl-balance.png?v=2'
];
const DEFAULT_TITLE = 'การแจ้งเตือนระบบรายรับ-รายจ่าย';

self.addEventListener('install', function (event) {
  // เก็บไฟล์ทีละไฟล์: ถ้าไฟล์ไหนหาย (เช่น ไอคอนไม่ได้อัปโหลด) ก็ข้ามไป ไม่ให้การติดตั้งทั้งหมดล้ม
  // และไม่เก็บหน้า HTML ที่เซิร์ฟเวอร์ส่งกลับแทนไฟล์ที่ไม่มี (Pages ตอบ index.html แทน 404)
  event.waitUntil(caches.open(CACHE_NAME).then(function (cache) {
    return Promise.all(APP_SHELL.map(function (url) {
      return fetch(url, { cache: 'reload' }).then(function (response) {
        const type = response.headers.get('content-type') || '';
        if (!response.ok || (url !== '/' && type.indexOf('text/html') !== -1)) return;
        return cache.put(url, response);
      }).catch(function () { /* ข้ามไฟล์ที่โหลดไม่ได้ */ });
    }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (event) {
  event.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (key) { return key !== CACHE_NAME; }).map(function (key) {
      return caches.delete(key);
    }));
  }).then(function () { return self.clients.claim(); }));
});

// ---------- รับ Push (ทำงานแม้ปิดหน้าเว็บ เพราะเบราว์เซอร์ปลุก Service Worker ขึ้นมาเอง) ----------
self.addEventListener('push', function (event) {
  let payload = {};
  try { payload = event.data ? event.data.json() : {}; } catch (error) {
    payload = { title: DEFAULT_TITLE, body: event.data ? event.data.text() : '' };
  }
  const tag = payload.tag || ('finance-web-push-' + Date.now());
  // ต้องเรียก showNotification ทุกครั้ง (userVisibleOnly) ไม่งั้น Chrome จะลดสิทธิ์/ยกเลิก subscription
  event.waitUntil(self.registration.showNotification(payload.title || DEFAULT_TITLE, {
    body: payload.body || '',
    icon: '/icons/icon-192-v5.png',
    // Android แถบสถานะใช้เฉพาะความโปร่งใสของภาพ: ต้องเป็นภาพขาวพื้นโปร่ง ไม่งั้นจะเห็นเป็นสี่เหลี่ยมขาว
    badge: '/icons/badge-96.png',
    tag: tag,
    renotify: true,                 // แท็กซ้ำก็ยังสั่น/มีเสียงเตือน
    requireInteraction: !!payload.requireInteraction,
    vibrate: [200, 100, 200],
    timestamp: payload.timestamp || Date.now(),
    data: { url: payload.url || '/' }
  }));
});

// ---------- แตะการแจ้งเตือน: เปิดหรือโฟกัสหน้าแอปตาม url ใน payload ----------
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  const target = new URL((event.notification.data && event.notification.data.url) || '/', self.location.origin).href;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (windows) {
    for (let i = 0; i < windows.length; i++) {
      const client = windows[i];
      if (client.url.indexOf(self.location.origin) === 0 && 'focus' in client) {
        if ('navigate' in client && client.url !== target) return client.navigate(target).then(function (c) { return c && c.focus(); });
        return client.focus();
      }
    }
    if (self.clients.openWindow) return self.clients.openWindow(target);
  }));
});

// ---------- Subscription หมดอายุ/ถูกเปลี่ยนโดยเบราว์เซอร์: สมัครใหม่และแจ้ง Worker ทันที ----------
function base64UrlToBytes(value) {
  const text = String(value || '');
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - text.length % 4) % 4);
  const raw = atob(padded), bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

self.addEventListener('pushsubscriptionchange', function (event) {
  event.waitUntil((async function () {
    const oldSub = event.oldSubscription;
    let newSub = event.newSubscription;
    if (!newSub) {
      const key = (oldSub && oldSub.options && oldSub.options.applicationServerKey) ||
        (self.FINANCE_PUSH_VAPID_PUBLIC_KEY ? base64UrlToBytes(self.FINANCE_PUSH_VAPID_PUBLIC_KEY) : null);
      if (!key) return;
      newSub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    }
    const apiUrl = String(self.FINANCE_PUSH_API_URL || '').replace(/\/$/, '');
    if (!apiUrl) return;
    // SW ไม่มี token ของ Supabase จึงใช้ endpoint เดิมเป็นตัวอ้างอิงแถวที่จะอัปเดตใน Worker
    await fetch(apiUrl + '/api/push/resubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ oldEndpoint: oldSub ? oldSub.endpoint : null, subscription: newSub.toJSON() })
    }).catch(function () { /* หน้าเว็บจะซิงค์ให้อีกครั้งตอนเปิดครั้งถัดไป */ });
  })());
});

// ---------- แคชไฟล์ ----------
self.addEventListener('fetch', function (event) {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET') return;
  const isCdn = CDN_HOSTS.indexOf(url.hostname) !== -1;
  if (!isCdn && url.origin !== self.location.origin) return;
  if (isCdn || CONFIG_FILES.indexOf(url.pathname) !== -1) {
    event.respondWith(fetch(request).then(function (response) {
      if (response.ok || response.type === 'opaque') {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(function (cache) { cache.put(request, copy); });
      }
      return response;
    }).catch(function () { return caches.match(request); }));
    return;
  }
  // ไฟล์ติดตั้ง APK: ให้เบราว์เซอร์ดาวน์โหลดตรงจากเซิร์ฟเวอร์ ไม่ผ่านแคช/หน้าออฟไลน์ของ Service Worker
  if (url.pathname.startsWith('/downloads/')) return;
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) return;

  if (request.mode === 'navigate') {
    event.respondWith(fetch(request).then(function (response) {
      // เก็บเฉพาะหน้าแอป ไม่ให้ไฟล์อื่นที่เปิดตรง ๆ (เช่น APK) มาทับหน้าออฟไลน์
      if (response.ok && (url.pathname === '/' || url.pathname === '/index.html')) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then(function (cache) { cache.put('/index.html', copy); });
      }
      return response;
    }).catch(function () {
      return caches.match('/index.html').then(function (cached) { return cached || caches.match('/'); });
    }));
    return;
  }

  event.respondWith(caches.match(request).then(function (cached) {
    if (cached) return cached;
    return fetch(request);
  }));
});
