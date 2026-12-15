# Deploy Web Push Worker ("finance")

Worker ตัวนี้รับการสมัครแจ้งเตือน ส่งทดสอบ และเตือนรายจ่ายประจำทุก 15 นาที (08:00–20:59 น.)
เว็บอยู่ที่ Cloudflare Pages (https://nutsukung.pages.dev) และโหลดค่า Web Push จาก
https://finance.soatsanitkub.workers.dev/push-config.js

> ย้ายโฟลเดอร์นี้ออกจากโฟลเดอร์ที่อัปโหลดขึ้น Pages ก่อน (เช่นไปไว้ที่ Desktop) จะได้ไม่ถูกอัปโหลดเป็นไฟล์เว็บ

## 1) เปิด Terminal ในโฟลเดอร์นี้

```
npx wrangler login
```

## 2) สร้างคีย์ VAPID ใหม่ (ถ้าไม่มีคีย์ private เดิม)

```
npx web-push generate-vapid-keys
```

จดค่า Public Key และ Private Key ไว้ (Private Key เป็นความลับ ห้ามใส่ในไฟล์เว็บ)

## 3) ตั้งความลับ 3 ตัว (ระบบจะให้วางค่าทีละตัว)

```
npx wrangler secret put VAPID_PUBLIC_KEY
npx wrangler secret put VAPID_PRIVATE_KEY
npx wrangler secret put SUPABASE_SERVICE_ROLE_KEY
```

SUPABASE_SERVICE_ROLE_KEY = Supabase → Project Settings → API Keys → Secret key (คีย์ชื่อ nutsu)

## 4) Deploy

```
npx wrangler deploy
```

## 5) ตรวจ

เปิด https://finance.soatsanitkub.workers.dev/api/push/status ต้องได้ `"configured":true`

จากนั้นอัปโหลดเว็บขึ้น Pages เปิดเว็บ รีเฟรช 1–2 ครั้ง แล้วกด "ส่งทดสอบ" ในหน้าการแจ้งเตือน
