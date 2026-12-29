// Worker หลักของระบบรายรับ-รายจ่าย
// - เสิร์ฟไฟล์เว็บ (static assets) ตามเดิม
// - /push-config.js  : สร้างค่าตั้ง Web Push ให้หน้าเว็บและ Service Worker แบบ dynamic
// - /api/push/*      : สมัคร/ยกเลิก/ทดสอบ Web Push, ตรวจรายจ่ายประจำ, ประวัติเหตุขัดข้อง
// - Cron ทุก 15 นาที : เฝ้าสถานะ Cloudflare / Supabase / GitHub และเตือนรายจ่ายประจำ (08:00–20:59 น.)
//
// ค่าที่ต้องตั้ง (wrangler secret put ...): SUPABASE_SERVICE_ROLE_KEY, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY
// ค่าใน wrangler.jsonc (vars): SUPABASE_URL, VAPID_SUBJECT, ALLOWED_ORIGINS
//
// 15 ธ.ค. 2569: เพิ่ม CORS ให้เว็บบน Cloudflare Pages (ALLOWED_ORIGINS) เรียก /api/push/* ข้ามโดเมนได้
// และให้ Worker ทำงานได้แม้ไม่มี static assets (ใช้เป็น Push API อย่างเดียว)

import { sendWebPush, b64urlToBytes } from './webpush.js';
import { isBackupConfigured, runBackup, backupStatus } from './backup.js';

const ONE_TIME_PREFIX = 'รายจ่ายไม่ประจำ: ';
const RECURRING_PREFIX = 'รายจ่ายประจำ: ';
const PAID_MARKER = ' [ชำระแล้ว]';
const BANGKOK_OFFSET_MS = 7 * 60 * 60 * 1000;
const REMIND_DAYS_AHEAD = 3;
const ALLOWED_PUSH_HOSTS = ['fcm.googleapis.com', 'push.services.mozilla.com', 'notify.windows.com', 'push.apple.com'];
const SERVICES = [
  { key: 'cloudflare', name: 'Cloudflare', kind: 'statuspage', url: 'https://www.cloudflarestatus.com/api/v2/status.json' },
  { key: 'github', name: 'GitHub', kind: 'statuspage', url: 'https://www.githubstatus.com/api/v2/status.json' },
  { key: 'supabase', name: 'Supabase', kind: 'supabase' }
];
const FAILS_BEFORE_ALERT = 2; // ต้องล้มเหลวติดกัน 2 รอบ (≈30 นาที) จึงแจ้ง เพื่อกันแจ้งเตือนหลอก

// ======================================================================
// Entry points
// ======================================================================
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/push-config.js') return pushConfigScript(url, env);
    if (url.pathname.startsWith('/api/push/')) {
      let response;
      try {
        response = await handlePushApi(request, url, env, ctx);
      } catch (error) {
        const status = error && error.status ? error.status : 500;
        if (status >= 500) console.error('push api error', error && error.stack || error);
        response = json({ error: (error && error.message) || 'เกิดข้อผิดพลาดภายในเซิร์ฟเวอร์' }, status);
      }
      return withCors(request, env, response);
    }
    if (env.ASSETS) return env.ASSETS.fetch(request);
    return new Response('NatsuKung Finance Push Worker', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  },

  async scheduled(controller, env, ctx) {
    // สำรองข้อมูลไป Google Drive วันละครั้ง รอบ 23:00 น. เวลาไทย
    const at = new Date(((controller && controller.scheduledTime) || Date.now()) + BANGKOK_OFFSET_MS);
    if (at.getUTCHours() === 23 && at.getUTCMinutes() < 15 && isBackupConfigured(env)) {
      ctx.waitUntil(runBackup(env).catch((error) => console.error('daily backup failed', error)));
    }
    if (!isConfigured(env)) { console.warn('Web Push ยังตั้งค่าไม่ครบ ข้ามงานตามเวลา'); return; }
    await monitorServices(env).catch((error) => console.error('monitorServices failed', error));
    const hour = new Date(Date.now() + BANGKOK_OFFSET_MS).getUTCHours();
    if (hour >= 8 && hour <= 20) {
      await remindAllUsers(env).catch((error) => console.error('remindAllUsers failed', error));
    }
  }
};

// ======================================================================
// Helpers
// ======================================================================
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
  });
}

// อนุญาตเฉพาะเว็บของระบบเรียกข้ามโดเมน (ตั้งใน vars: ALLOWED_ORIGINS คั่นด้วยจุลภาค)
function allowedOrigins(env) {
  return String(env.ALLOWED_ORIGINS || 'https://nutsukung.pages.dev').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
}

function withCors(request, env, response) {
  const origin = request.headers.get('Origin');
  if (!origin || !allowedOrigins(env).includes(origin)) return response;
  const headers = new Headers(response.headers);
  headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  headers.set('Access-Control-Max-Age', '86400');
  headers.append('Vary', 'Origin');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function isConfigured(env) {
  return !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY);
}

function vapidOf(env) {
  return { publicKey: String(env.VAPID_PUBLIC_KEY).trim(), privateKey: String(env.VAPID_PRIVATE_KEY).trim(), subject: env.VAPID_SUBJECT || 'mailto:admin@example.com' };
}

function pushConfigScript(url, env) {
  // ใช้ globalThis เพื่อให้อ่านได้ทั้งในหน้าเว็บ (window) และใน Service Worker (self)
  const ready = isConfigured(env);
  const body =
    '// สร้างโดย Worker อัตโนมัติ: ค่าสาธารณะสำหรับ Web Push (ไม่มีความลับ)\n' +
    'globalThis.FINANCE_PUSH_API_URL = ' + JSON.stringify(ready ? url.origin : '') + ';\n' +
    'globalThis.FINANCE_PUSH_VAPID_PUBLIC_KEY = ' + JSON.stringify(ready ? String(env.VAPID_PUBLIC_KEY).trim() : '') + ';\n';
  return new Response(body, {
    headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }
  });
}

async function supabase(env, path, init = {}) {
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/rest/v1/' + path, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json',
      ...(init.headers || {})
    }
  });
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error('Supabase ' + response.status + ': ' + text.slice(0, 300));
  }
  if (response.status === 204) return null;
  const text = await response.text();
  return text ? JSON.parse(text) : null;
}

async function requireUser(request, env) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) throw httpError(401, 'กรุณาเข้าสู่ระบบ');
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/user', {
    headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, Authorization: 'Bearer ' + token }
  });
  if (!response.ok) throw httpError(401, 'เซสชันหมดอายุ กรุณาเข้าสู่ระบบใหม่');
  const user = await response.json();
  if (!user || !user.id) throw httpError(401, 'ไม่พบผู้ใช้');
  return user;
}

async function readJson(request) {
  try { return await request.json(); } catch (error) { throw httpError(400, 'รูปแบบข้อมูลไม่ถูกต้อง'); }
}

function validateSubscription(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || !sub.keys || !sub.keys.p256dh || !sub.keys.auth) {
    throw httpError(400, 'ข้อมูล subscription ไม่ครบ');
  }
  let endpoint;
  try { endpoint = new URL(sub.endpoint); } catch (error) { throw httpError(400, 'endpoint ไม่ถูกต้อง'); }
  const host = endpoint.hostname;
  // รับเฉพาะ push service ของเบราว์เซอร์จริง กันการใช้ Worker ยิง request ไปที่อื่น
  if (endpoint.protocol !== 'https:' || !ALLOWED_PUSH_HOSTS.some((h) => host === h || host.endsWith('.' + h))) {
    throw httpError(400, 'push service นี้ไม่รองรับ');
  }
  try {
    if (b64urlToBytes(sub.keys.p256dh).length !== 65 || b64urlToBytes(sub.keys.auth).length < 16) throw new Error();
  } catch (error) { throw httpError(400, 'คีย์ของ subscription ไม่ถูกต้อง'); }
  return { endpoint: sub.endpoint, p256dh: sub.keys.p256dh, auth: sub.keys.auth };
}

// ======================================================================
// API
// ======================================================================
async function handlePushApi(request, url, env, ctx) {
  const route = url.pathname.replace(/^\/api\/push\//, '').replace(/\/$/, '');
  const method = request.method;

  if (method === 'OPTIONS') return new Response(null, { status: 204 });
  if (route === 'status' && method === 'GET') {
    return json({ configured: isConfigured(env), vapidPublicKey: isConfigured(env) ? env.VAPID_PUBLIC_KEY : null });
  }
  if (!isConfigured(env)) throw httpError(503, 'Web Push Server ยังตั้งค่าไม่ครบ (SUPABASE_SERVICE_ROLE_KEY / VAPID keys)');

  // สมัครใหม่จาก Service Worker (ไม่มี token): อนุญาตเฉพาะเมื่อ endpoint เดิมมีอยู่ในระบบแล้ว
  if (route === 'resubscribe' && method === 'POST') {
    const body = await readJson(request);
    const next = validateSubscription(body.subscription);
    if (!body.oldEndpoint || typeof body.oldEndpoint !== 'string') throw httpError(400, 'ต้องระบุ endpoint เดิม');
    const rows = await supabase(env, 'finance_push_subscriptions?select=id,user_id&endpoint=eq.' + encodeURIComponent(body.oldEndpoint));
    if (!rows || !rows.length) throw httpError(404, 'ไม่พบ subscription เดิม');
    await supabase(env, 'finance_push_subscriptions?endpoint=eq.' + encodeURIComponent(next.endpoint) + '&id=neq.' + rows[0].id, { method: 'DELETE' });
    await supabase(env, 'finance_push_subscriptions?id=eq.' + rows[0].id, {
      method: 'PATCH', headers: { Prefer: 'return=minimal' },
      body: JSON.stringify({ ...next, updated_at: new Date().toISOString() })
    });
    return json({ ok: true });
  }

  const user = await requireUser(request, env);

  if (route === 'subscribe' && method === 'POST') {
    const sub = validateSubscription(await readJson(request));
    await supabase(env, 'finance_push_subscriptions?on_conflict=endpoint', {
      method: 'POST',
      headers: { Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ ...sub, user_id: user.id, user_agent: (request.headers.get('User-Agent') || '').slice(0, 300), updated_at: new Date().toISOString() })
    });
    return json({ ok: true });
  }

  if (route === 'unsubscribe' && method === 'POST') {
    const body = await readJson(request);
    if (body && body.endpoint) {
      await supabase(env, 'finance_push_subscriptions?user_id=eq.' + user.id + '&endpoint=eq.' + encodeURIComponent(body.endpoint), { method: 'DELETE' });
    }
    return json({ ok: true });
  }

  if (route === 'test' && method === 'POST') {
    const result = await pushToUser(env, user.id, {
      title: 'ทดสอบการแจ้งเตือน',
      body: 'Web Push ทำงานปกติ อุปกรณ์นี้จะได้รับแจ้งเตือนแม้ปิดหน้าเว็บ',
      tag: 'finance-test-' + Date.now(),
      url: '/'
    }, { urgency: 'high', ttl: 300 });
    return json(result, result.devices ? 200 : 404);
  }

  if (route === 'check-now' && method === 'POST') {
    const result = await remindUser(env, user.id);
    return json({ ok: true, ...result });
  }

  if (route === 'backup' && (method === 'GET' || method === 'POST')) {
    if (!isBackupConfigured(env)) throw httpError(503, 'ยังไม่ได้ตั้งค่าการสำรองข้อมูลบนเซิร์ฟเวอร์');
    if (user.id !== env.BACKUP_USER_ID) throw httpError(403, 'บัญชีนี้ไม่มีสิทธิ์สำรองข้อมูล');
    try {
      return json(method === 'POST' ? await runBackup(env) : await backupStatus(env));
    } catch (error) {
      console.error('backup failed', error);
      return json({ error: error.message }, 502);
    }
  }

  if (route === 'history' && method === 'GET') {
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    const rows = await supabase(env, 'finance_service_events?select=id,service,status,message,occurred_at,recovered_at&occurred_at=gte.' + encodeURIComponent(since) + '&order=occurred_at.desc&limit=40');
    return json({
      events: (rows || []).map((row) => ({
        id: row.id, service: row.service, status: row.status, message: row.message,
        occurredAt: row.occurred_at, recoveredAt: row.recovered_at
      }))
    });
  }

  throw httpError(404, 'ไม่พบ API นี้');
}

// ======================================================================
// การส่ง push
// ======================================================================
async function pushToSubscriptions(env, subscriptions, payload, options) {
  const vapid = vapidOf(env);
  let delivered = 0;
  const failures = [];
  await Promise.all(subscriptions.map(async (row) => {
    try {
      const result = await sendWebPush({ endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } }, payload, vapid, options);
      if (result.ok) { delivered++; return; }
      failures.push({ status: result.status, detail: result.detail });
      if (result.gone) await supabase(env, 'finance_push_subscriptions?id=eq.' + row.id, { method: 'DELETE' });
      else console.warn('push failed', result.status, result.detail);
    } catch (error) {
      failures.push({ status: 0, detail: String(error && error.message || error) });
      console.warn('push error', error);
    }
  }));
  return { devices: subscriptions.length, delivered, failures };
}

async function pushToUser(env, userId, payload, options) {
  const subs = await supabase(env, 'finance_push_subscriptions?select=id,endpoint,p256dh,auth&user_id=eq.' + userId);
  return pushToSubscriptions(env, subs || [], payload, options);
}

async function pushToEveryone(env, payload, options) {
  const subs = await supabase(env, 'finance_push_subscriptions?select=id,endpoint,p256dh,auth');
  return pushToSubscriptions(env, subs || [], payload, options);
}

// ======================================================================
// รายจ่ายประจำ (ตรรกะเดียวกับ getUpcomingRecurringNotifications ในหน้าเว็บ แต่ใช้เวลาไทย)
// ======================================================================
function bangkokToday() {
  const d = new Date(Date.now() + BANGKOK_OFFSET_MS);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}
function ymd(d) {
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}
function parseYmd(value) {
  const m = String(value || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
}
function addDays(d, days) { return new Date(d.getTime() + days * 86400000); }
function dueDateFor(dueDay, year, month) {
  const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return new Date(Date.UTC(year, month - 1, Math.min(Number(dueDay) || 1, last)));
}
function isPaid(tx) { return !!(tx && String(tx.note || '').endsWith(PAID_MARKER)); }
function txName(tx) {
  return String(tx && tx.note || '').replace(PAID_MARKER, '').replace(/^รายจ่ายไม่ประจำ:\s*/, '').replace(/^รายจ่ายประจำ:\s*/, '').trim();
}
function fmtBaht(n) { return Number(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 0, maximumFractionDigits: 2 }); }

export function computeDueItems(templates, transactions, today) {
  const items = [];
  const seen = new Set();
  const periods = [
    new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)),
    new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1))
  ];
  const add = (template, tx, due) => {
    if (!due || isPaid(tx)) return;
    const days = Math.round((due.getTime() - today.getTime()) / 86400000);
    if (days < 0 || days > REMIND_DAYS_AHEAD) return;
    const id = 'recurring:' + String(template.id || (tx && tx.recurring_expense_id) || template.name) + ':' + ymd(due);
    if (seen.has(id)) return;
    seen.add(id);
    items.push({ id, name: String(template.name || 'รายจ่ายประจำ'), amount: Number(tx ? tx.amount : template.amount) || 0, dueDate: ymd(due), days });
  };
  const represented = new Set();
  for (const template of templates) {
    const templatePeriods = template.due_next_month ? [new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)), ...periods] : periods;
    for (const p of templatePeriods) {
      const period = ymd(p);
      const tx = transactions.find((t) => t.recurring_expense_id === template.id && t.recurring_period === period);
      if (tx) represented.add(tx.id);
      const due = tx && tx.transaction_date ? parseYmd(tx.transaction_date) : dueDateFor(template.due_day, p.getUTCFullYear(), p.getUTCMonth() + 1 + (template.due_next_month ? 1 : 0));
      add(template, tx, due);
    }
  }
  for (const tx of transactions) {
    if (!tx.recurring_expense_id || represented.has(tx.id)) continue;
    const template = templates.find((t) => t.id === tx.recurring_expense_id);
    add(template || { id: tx.recurring_expense_id, name: txName(tx) || tx.category || 'รายจ่ายประจำ', amount: tx.amount }, tx, parseYmd(tx.transaction_date));
  }
  for (const tx of transactions) {
    if (tx.recurring_expense_id || String(tx.note || '').indexOf(ONE_TIME_PREFIX) !== 0) continue;
    add({ id: 'onetime-' + tx.id, name: txName(tx) || tx.category || 'รายจ่ายไม่ประจำ', amount: tx.amount }, tx, parseYmd(tx.transaction_date));
  }
  return items.sort((a, b) => a.days - b.days || a.dueDate.localeCompare(b.dueDate));
}

async function remindUser(env, userId) {
  const today = bangkokToday();
  const thisPeriod = ymd(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1)));
  const nextPeriod = ymd(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1)));
  const prevPeriod = ymd(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)));
  const cols = 'id,transaction_date,amount,category,note,recurring_expense_id,recurring_period';
  const [templates, byPeriod, byDate] = await Promise.all([
    supabase(env, 'finance_recurring_expenses?select=*&user_id=eq.' + userId),
    supabase(env, 'finance_transactions?select=' + cols + '&user_id=eq.' + userId + '&recurring_expense_id=not.is.null&recurring_period=in.(' + prevPeriod + ',' + thisPeriod + ',' + nextPeriod + ')'),
    supabase(env, 'finance_transactions?select=' + cols + '&user_id=eq.' + userId + '&transaction_date=gte.' + ymd(addDays(today, -1)) + '&transaction_date=lte.' + ymd(addDays(today, REMIND_DAYS_AHEAD + 1)))
  ]);
  const merged = new Map();
  for (const tx of [...(byPeriod || []), ...(byDate || [])]) merged.set(tx.id, tx);
  const items = computeDueItems(templates || [], [...merged.values()], today);
  if (!items.length) return { due: 0, sent: 0 };

  // กันส่งซ้ำ: แต่ละรายการแจ้งได้วันละครั้ง
  const keys = items.map((item) => item.id + ':d' + item.days + ':' + ymd(today));
  const existing = await supabase(env, 'finance_push_deliveries?select=delivery_key&user_id=eq.' + userId + '&delivery_key=in.(' + keys.map((k) => '"' + k.replace(/"/g, '') + '"').join(',') + ')');
  const already = new Set((existing || []).map((row) => row.delivery_key));
  const fresh = items.filter((item, i) => !already.has(keys[i]));
  if (!fresh.length) return { due: items.length, sent: 0 };

  const describe = (item) => item.name + ' ' + fmtBaht(item.amount) + ' บาท (' + (item.days === 0 ? 'วันนี้' : 'อีก ' + item.days + ' วัน') + ')';
  const body = fresh.slice(0, 3).map(describe).join('\n') + (fresh.length > 3 ? '\nและอีก ' + (fresh.length - 3) + ' รายการ' : '');
  const result = await pushToUser(env, userId, {
    title: fresh.some((item) => item.days === 0) ? 'มีรายจ่ายครบกำหนดวันนี้' : 'มีรายจ่ายประจำใกล้ถึงกำหนด',
    body, tag: 'finance-recurring-' + ymd(today), url: '/', requireInteraction: fresh.some((item) => item.days === 0)
  }, { urgency: 'normal', ttl: 12 * 60 * 60 });

  if (result.delivered > 0) {
    await supabase(env, 'finance_push_deliveries?on_conflict=user_id,delivery_key', {
      method: 'POST', headers: { Prefer: 'resolution=ignore-duplicates,return=minimal' },
      body: JSON.stringify(fresh.map((item) => ({ user_id: userId, delivery_key: keys[items.indexOf(item)] })))
    });
  }
  return { due: items.length, sent: result.delivered };
}

async function remindAllUsers(env) {
  const rows = await supabase(env, 'finance_push_subscriptions?select=user_id');
  const users = [...new Set((rows || []).map((row) => row.user_id))];
  for (const userId of users) {
    await remindUser(env, userId).catch((error) => console.error('remindUser failed', userId, error));
  }
  // ล้างประวัติการส่งที่เก่ากว่า 60 วัน
  await supabase(env, 'finance_push_deliveries?sent_at=lt.' + encodeURIComponent(new Date(Date.now() - 60 * 86400000).toISOString()), { method: 'DELETE' }).catch(() => {});
}

// ======================================================================
// เฝ้าสถานะบริการ
// ======================================================================
async function fetchWithTimeout(url, init, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try { return await fetch(url, { ...init, signal: controller.signal }); } finally { clearTimeout(timer); }
}

async function probe(service, env) {
  try {
    if (service.kind === 'supabase') {
      const response = await fetchWithTimeout(env.SUPABASE_URL.replace(/\/$/, '') + '/auth/v1/health', { headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY } }, 8000);
      return response.ok ? { down: false } : { down: true, message: 'Supabase ตอบกลับผิดพลาด (HTTP ' + response.status + ')' };
    }
    const response = await fetchWithTimeout(service.url, { headers: { Accept: 'application/json' } }, 8000);
    if (!response.ok) return { down: false, unknown: true };
    const data = await response.json();
    const indicator = data && data.status && data.status.indicator;
    if (indicator === 'major' || indicator === 'critical') {
      return { down: true, message: (data.status.description || 'เกิดเหตุขัดข้องรุนแรง') + ' — ตามประกาศของ ' + service.name };
    }
    return { down: false };
  } catch (error) {
    // หน้าสถานะเองติดต่อไม่ได้ ถือว่า "ไม่ทราบ" ไม่แจ้งเตือน (ยกเว้น Supabase ที่เราเรียกตรง)
    if (service.kind === 'supabase') return { down: true, message: 'ติดต่อ Supabase ไม่ได้ภายในเวลาที่กำหนด' };
    return { down: false, unknown: true };
  }
}

async function monitorServices(env) {
  const stateRows = await supabase(env, 'finance_service_status?select=service,down,fail_count,event_id');
  const states = new Map((stateRows || []).map((row) => [row.service, row]));
  const now = new Date().toISOString();

  for (const service of SERVICES) {
    const result = await probe(service, env);
    if (result.unknown) continue;
    const prev = states.get(service.key) || { service: service.key, down: false, fail_count: 0, event_id: null };
    const next = { service: service.key, down: prev.down, fail_count: prev.fail_count, event_id: prev.event_id, updated_at: now };

    if (result.down) {
      next.fail_count = (prev.fail_count || 0) + 1;
      if (!prev.down && next.fail_count >= FAILS_BEFORE_ALERT) {
        const eventId = 'connection:' + service.key + ':' + Date.now();
        const message = result.message || 'ระบบติดต่อบริการไม่ได้';
        await supabase(env, 'finance_service_events', {
          method: 'POST', headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ id: eventId, service: service.name, status: 'down', message, occurred_at: now })
        });
        next.down = true; next.event_id = eventId;
        await pushToEveryone(env, { title: service.name + ' เชื่อมต่อขัดข้อง', body: message, tag: 'finance-' + service.key + '-status', url: '/', requireInteraction: true }, { urgency: 'high' });
      }
    } else {
      next.fail_count = 0;
      if (prev.down) {
        next.down = false;
        if (prev.event_id) {
          await supabase(env, 'finance_service_events?id=eq.' + encodeURIComponent(prev.event_id), {
            method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify({ status: 'recovered', recovered_at: now })
          });
        }
        next.event_id = null;
        await pushToEveryone(env, { title: service.name + ' กลับมาเชื่อมต่อได้แล้ว', body: 'บริการกลับมาใช้งานได้ตามปกติ', tag: 'finance-' + service.key + '-status', url: '/' }, { urgency: 'normal' });
      }
    }

    if (next.down !== prev.down || next.fail_count !== prev.fail_count || !states.has(service.key)) {
      await supabase(env, 'finance_service_status?on_conflict=service', {
        method: 'POST', headers: { Prefer: 'resolution=merge-duplicates,return=minimal' }, body: JSON.stringify(next)
      });
    }
  }
}
