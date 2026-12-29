// สำรองข้อมูลไป Google Drive: อ่านจาก Supabase แล้วส่งให้ Google Apps Script (src/apps-script/Code.gs)
// ความลับที่ต้องตั้ง (npx wrangler secret put <ชื่อ>): BACKUP_SCRIPT_URL, BACKUP_SECRET, BACKUP_USER_ID

const BUCKET = 'finance-payment-slips';
const PAID_MARKER = ' [ชำระแล้ว]';
const ONE_TIME_PREFIX = 'รายจ่ายไม่ประจำ: ';
const PAGE = 1000;

export function isBackupConfigured(env) {
  return !!(env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY && env.BACKUP_SCRIPT_URL && env.BACKUP_SECRET && env.BACKUP_USER_ID);
}

async function api(env, path, init = {}) {
  const response = await fetch(env.SUPABASE_URL.replace(/\/$/, '') + path, {
    ...init,
    headers: {
      apikey: env.SUPABASE_SERVICE_ROLE_KEY,
      Authorization: 'Bearer ' + env.SUPABASE_SERVICE_ROLE_KEY,
      'Content-Type': 'application/json'
    }
  });
  if (!response.ok) throw new Error('Supabase ' + response.status + ': ' + (await response.text()).slice(0, 200));
  return response.json();
}

// Supabase ส่งได้ครั้งละไม่เกิน 1000 แถว จึงต้องอ่านเป็นหน้า ๆ จนหมด
async function allRows(env, table, order) {
  const rows = [];
  for (;;) {
    const page = await api(env, '/rest/v1/' + table + '?select=*&user_id=eq.' + encodeURIComponent(env.BACKUP_USER_ID) +
      '&order=' + order + '&limit=' + PAGE + '&offset=' + rows.length);
    rows.push(...page);
    if (page.length < PAGE) return rows;
  }
}

async function listSlips(env) {
  const names = [];
  for (let offset = 0; ; offset += PAGE) {
    const page = await api(env, '/storage/v1/object/list/' + BUCKET, {
      method: 'POST',
      body: JSON.stringify({ prefix: env.BACKUP_USER_ID, limit: PAGE, offset, sortBy: { column: 'name', order: 'asc' } })
    });
    names.push(...page.map((file) => file.name));
    if (page.length < PAGE) break;
  }
  // ไม่เอาไฟล์ประวัติการชำระ (PDF ที่ระบบสร้างเอง) เอาเฉพาะหลักฐานที่แนบ
  return names.filter((name) => !name.includes('_payment_history_') && /\.(jpe?g|png|webp|pdf|gif|heic|heif|avif)$/i.test(name));
}

async function signedSlips(env, transactions) {
  const names = await listSlips(env);
  if (!names.length) return [];
  const signed = await api(env, '/storage/v1/object/sign/' + BUCKET, {
    method: 'POST',
    body: JSON.stringify({ expiresIn: 3600, paths: names.map((name) => env.BACKUP_USER_ID + '/' + name) })
  });
  const base = env.SUPABASE_URL.replace(/\/$/, '') + '/storage/v1';
  const byId = new Map(transactions.map((t) => [String(t.id), t]));
  return signed.map((item, i) => {
    const name = names[i];
    const txId = name.split('_')[0];
    const tx = byId.get(txId);
    return item.signedURL ? { name, txId, label: tx ? tx.transaction_date + ' ' + tx.category : 'ไม่พบรายการ', url: base + item.signedURL } : null;
  }).filter(Boolean);
}

function typeLabel(t) {
  if (t.type === 'expense' && t.category === 'ฝากเงิน') return 'ฝากเงิน';
  if (t.type === 'income' && t.category === 'ถอนเงินฝาก') return 'ถอนเงินฝาก';
  return t.type === 'income' ? 'รายรับ' : 'รายจ่าย';
}

export async function collectBackup(env) {
  const [transactions, categories, recurring] = await Promise.all([
    allRows(env, 'finance_transactions', 'transaction_date.desc,created_at.desc,id.asc'),
    allRows(env, 'finance_categories', 'type.asc,sort_order.asc,name.asc,id.asc'),
    allRows(env, 'finance_recurring_expenses', 'created_at.desc,id.asc')
  ]);
  return {
    transactions: transactions.map((t) => {
      const note = String(t.note || '');
      const paid = note.endsWith(PAID_MARKER);
      const bill = !!t.recurring_expense_id || note.startsWith(ONE_TIME_PREFIX);
      return {
        id: t.id, date: t.transaction_date, type: typeLabel(t), category: t.category, detail: t.detail || '',
        amount: Number(t.amount), status: bill ? (paid ? 'ชำระแล้ว' : 'รอชำระ') : '-',
        note: paid ? note.slice(0, -PAID_MARKER.length) : note, createdAt: t.created_at,
        recurringId: t.recurring_expense_id || '', period: t.recurring_period || ''
      };
    }),
    categories: categories.map((c) => ({
      id: c.id, type: c.type === 'income' ? 'รายรับ' : 'รายจ่าย', order: c.sort_order, name: c.name,
      memos: (Array.isArray(c.memos) ? c.memos : []).map((m) => (typeof m === 'string' ? m : JSON.stringify(m))).join(', '),
      icon: c.icon, color: c.color
    })),
    recurring: recurring.map((r) => ({
      id: r.id, name: r.name, category: r.category, amount: Number(r.amount), detail: r.detail || '',
      dueDay: r.due_day, dueMonth: r.due_next_month ? 'เดือนถัดไป' : 'เดือนนี้', createdAt: r.created_at
    })),
    slips: await signedSlips(env, transactions)
  };
}

async function callScript(env, body) {
  const response = await fetch(env.BACKUP_SCRIPT_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'follow',
    body: JSON.stringify({ ...body, secret: String(env.BACKUP_SECRET) })
  });
  const text = await response.text();
  let result;
  try { result = JSON.parse(text); } catch (error) { throw new Error('Apps Script ตอบกลับไม่ถูกต้อง (ตรวจ URL และสิทธิ์การ Deploy)'); }
  if (!response.ok || !result.ok) throw new Error(result.error || 'สำรองข้อมูลไม่สำเร็จ');
  return result;
}

export async function runBackup(env) {
  return callScript(env, { action: 'backup', data: await collectBackup(env) });
}

export function backupStatus(env) {
  return callScript(env, { action: 'status' });
}
