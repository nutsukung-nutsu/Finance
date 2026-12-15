// Web Push แบบไม่ใช้ไลบรารีภายนอก: เข้ารหัส payload ตาม RFC 8291 (aes128gcm) และเซ็น VAPID ตาม RFC 8292
// ใช้ได้ทั้งใน Cloudflare Workers และ Node 18+ (WebCrypto)

const enc = new TextEncoder();

export function b64urlToBytes(value) {
  const text = String(value || '').trim();
  const padded = text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4);
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

export function bytesToB64url(bytes) {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let raw = '';
  for (let i = 0; i < view.length; i++) raw += String.fromCharCode(view[i]);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function concat(...parts) {
  const total = parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) { out.set(p, offset); offset += p.length; }
  return out;
}

async function hmac(keyBytes, data) {
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, data));
}

// HKDF แบบยาวไม่เกิน 32 ไบต์ (หนึ่งบล็อก) ซึ่งพอสำหรับ Web Push
async function hkdf(salt, ikm, info, length) {
  const prk = await hmac(salt, ikm);
  const okm = await hmac(prk, concat(info, new Uint8Array([1])));
  return okm.slice(0, length);
}

// ---------- VAPID ----------
const vapidKeyCache = new Map();
async function importVapidPrivateKey(publicKeyB64, privateKeyB64) {
  const cacheKey = publicKeyB64 + '|' + privateKeyB64;
  if (vapidKeyCache.has(cacheKey)) return vapidKeyCache.get(cacheKey);
  const pub = b64urlToBytes(publicKeyB64);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID_PUBLIC_KEY ต้องเป็นคีย์ P-256 แบบ uncompressed 65 ไบต์ (base64url)');
  const jwk = {
    kty: 'EC', crv: 'P-256', ext: true,
    x: bytesToB64url(pub.slice(1, 33)),
    y: bytesToB64url(pub.slice(33, 65)),
    d: String(privateKeyB64).trim()
  };
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  vapidKeyCache.set(cacheKey, key);
  return key;
}

export async function createVapidAuthorization(endpoint, vapid) {
  const audience = new URL(endpoint).origin;
  const header = bytesToB64url(enc.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = bytesToB64url(enc.encode(JSON.stringify({
    aud: audience,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: vapid.subject
  })));
  const unsigned = header + '.' + claims;
  const key = await importVapidPrivateKey(vapid.publicKey, vapid.privateKey);
  // WebCrypto คืนลายเซ็นแบบ r||s (64 ไบต์) ซึ่งเป็นรูปแบบที่ JWS ES256 ต้องการพอดี
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned)));
  return 'vapid t=' + unsigned + '.' + bytesToB64url(signature) + ', k=' + vapid.publicKey;
}

// ---------- เข้ารหัส payload (RFC 8291 / RFC 8188 aes128gcm, record เดียว) ----------
export async function encryptPayload(subscriptionKeys, plaintext) {
  const uaPublic = b64urlToBytes(subscriptionKeys.p256dh);
  const authSecret = b64urlToBytes(subscriptionKeys.auth);
  if (uaPublic.length !== 65) throw new Error('p256dh ไม่ถูกต้อง');
  if (authSecret.length < 16) throw new Error('auth secret ไม่ถูกต้อง');

  const asKeys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', asKeys.publicKey));
  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, asKeys.privateKey, 256));

  const keyInfo = concat(enc.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, ecdhSecret, keyInfo, 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);

  const body = typeof plaintext === 'string' ? enc.encode(plaintext) : plaintext;
  if (body.length > 3800) throw new Error('payload ยาวเกินไปสำหรับ Web Push');
  const padded = concat(body, new Uint8Array([2])); // 0x02 = record สุดท้าย
  const aesKey = await crypto.subtle.importKey('raw', cek, { name: 'AES-GCM' }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aesKey, padded));

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, ciphertext);
}

// ส่ง push หนึ่งครั้ง คืน { ok, status, gone } — gone=true แปลว่า subscription หมดอายุ ควรลบทิ้ง
export async function sendWebPush(subscription, payload, vapid, options = {}) {
  const body = await encryptPayload(subscription.keys, JSON.stringify(payload));
  const response = await fetch(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: await createVapidAuthorization(subscription.endpoint, vapid),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(options.ttl ?? 24 * 60 * 60),
      Urgency: options.urgency || 'normal',
      ...(options.topic ? { Topic: options.topic } : {})
    },
    body
  });
  const gone = response.status === 404 || response.status === 410;
  let detail = '';
  if (!response.ok) { try { detail = (await response.text()).slice(0, 300); } catch (e) { /* ignore */ } }
  return { ok: response.ok, status: response.status, gone, detail };
}
