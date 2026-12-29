/**
 * รับข้อมูลสำรองจาก Worker "finance" แล้วเขียนลง Google Drive
 * ตั้งค่า: Project Settings > Script Properties เพิ่มค่าต่อไปนี้
 *   SECRET    = ค่าเดียวกับ BACKUP_SECRET บน Cloudflare
 *   FOLDER_ID = รหัสโฟลเดอร์ Drive (ข้อความหลัง /folders/ ในลิงก์)
 *   SLIP_FOLDER_ID = (ไม่บังคับ) โฟลเดอร์เก็บภาพหลักฐาน ถ้าไม่ใส่จะสร้าง "ภาพหลักฐาน" ใน FOLDER_ID
 * Deploy: Deploy > New deployment > Web app > Execute as: Me, Who has access: Anyone
 */
var TZ = 'Asia/Bangkok';
var TIME_BUDGET_MS = 4.5 * 60 * 1000; // Apps Script รันได้ครั้งละ 6 นาที

function doPost(e) {
  var lock = null;
  try {
    var body = JSON.parse(e.postData.contents);
    var props = PropertiesService.getScriptProperties();
    var secret = props.getProperty('SECRET');
    if (!secret || body.secret !== secret) return reply({ ok: false, error: 'รหัสลับไม่ถูกต้อง' });
    if (body.action === 'status') return reply({ ok: true, last: props.getProperty('LAST_BACKUP') || '' });
    if (body.action !== 'backup') return reply({ ok: false, error: 'ไม่รู้จักคำสั่ง' });

    lock = LockService.getScriptLock();
    if (!lock.tryLock(10000)) { lock = null; return reply({ ok: false, error: 'กำลังสำรองข้อมูลอยู่ กรุณารอสักครู่' }); }

    var started = Date.now();
    var data = body.data;
    var folder = DriveApp.getFolderById(props.getProperty('FOLDER_ID'));
    var latest = openSpreadsheet(folder, 'Backup-ล่าสุด');

    // กันข้อมูลว่างเขียนทับไฟล์สำรองที่มีข้อมูลอยู่
    var old = latest.getSheetByName('ประวัติรายการ');
    if (!data.transactions.length && old && old.getLastRow() > 1) {
      return reply({ ok: false, error: 'ไม่พบรายการในระบบ จึงไม่เขียนทับไฟล์สำรองเดิม' });
    }

    var slipFolderId = props.getProperty('SLIP_FOLDER_ID');
    var slipFolder = slipFolderId ? DriveApp.getFolderById(slipFolderId.trim()) : childFolder(folder, 'ภาพหลักฐาน');
    var slips = saveSlips(slipFolder, data.slips, started);
    writeAll(latest, data, slips.links);
    var month = Utilities.formatDate(new Date(), TZ, 'yyyy-MM');
    writeAll(openSpreadsheet(childFolder(folder, 'รายเดือน'), 'Backup-' + month), data, slips.links);

    var now = new Date().toISOString();
    props.setProperty('LAST_BACKUP', now);
    return reply({
      ok: true, last: now,
      counts: { transactions: data.transactions.length, categories: data.categories.length, recurring: data.recurring.length },
      slips: { saved: slips.saved, remaining: slips.remaining, failed: slips.failed }
    });
  } catch (error) {
    return reply({ ok: false, error: String((error && error.message) || error) });
  } finally {
    if (lock) lock.releaseLock();
  }
}

function reply(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

function childFolder(parent, name) {
  var found = parent.getFoldersByName(name);
  return found.hasNext() ? found.next() : parent.createFolder(name);
}

function openSpreadsheet(folder, name) {
  var files = folder.getFilesByName(name);
  if (files.hasNext()) return SpreadsheetApp.openById(files.next().getId());
  var spreadsheet = SpreadsheetApp.create(name);
  DriveApp.getFileById(spreadsheet.getId()).moveTo(folder);
  return spreadsheet;
}

// ดาวน์โหลดเฉพาะรูปที่ยังไม่มีใน Drive รูปที่เหลือจะเก็บต่อในรอบถัดไป
function saveSlips(folder, slips, started) {
  var existing = [];
  var files = folder.getFiles();
  while (files.hasNext()) {
    var file = files.next();
    existing.push({ name: file.getName(), url: file.getUrl() });
  }
  var result = { links: {}, saved: 0, remaining: 0, failed: 0 };
  slips.forEach(function (slip) {
    var match = existing.filter(function (f) { return f.name.slice(-slip.name.length) === slip.name; })[0];
    var url = match ? match.url : '';
    if (!url) {
      if (Date.now() - started > TIME_BUDGET_MS) { result.remaining++; return; }
      try {
        var blob = UrlFetchApp.fetch(slip.url).getBlob();
        url = folder.createFile(blob.setName(slip.label + ' ' + slip.name)).getUrl();
        result.saved++;
      } catch (error) { result.failed++; return; }
    }
    (result.links[slip.txId] = result.links[slip.txId] || []).push(url);
  });
  return result;
}

// กันข้อความที่ขึ้นต้นด้วย = + - @ ถูกตีความเป็นสูตร
function text(value) {
  var s = String(value === null || value === undefined ? '' : value);
  return /^[=+\-@']/.test(s) ? "'" + s : s;
}
function dateOnly(value) { return value ? Utilities.parseDate(value, TZ, 'yyyy-MM-dd') : ''; }
function dateTime(value) { return value ? new Date(value) : ''; }

function writeAll(spreadsheet, data, links) {
  spreadsheet.setSpreadsheetTimeZone(TZ);

  var tx = writeSheet(spreadsheet, 'ประวัติรายการ',
    ['วันที่', 'ประเภท', 'หมวดหมู่', 'รายละเอียด', 'จำนวนเงิน', 'สถานะ', 'หมายเหตุ', 'บันทึกเมื่อ', 'หลักฐาน', 'รหัสรายการ', 'รหัสรายจ่ายประจำ', 'งวด'],
    data.transactions.map(function (t) {
      return [dateOnly(t.date), text(t.type), text(t.category), text(t.detail), t.amount, text(t.status), text(t.note),
        dateTime(t.createdAt), '', text(t.id), text(t.recurringId), text(t.period)];
    }), 3);
  if (data.transactions.length) {
    tx.getRange(2, 1, data.transactions.length, 1).setNumberFormat('dd/mm/yyyy');
    tx.getRange(2, 5, data.transactions.length, 1).setNumberFormat('#,##0.00');
    tx.getRange(2, 8, data.transactions.length, 1).setNumberFormat('dd/mm/yyyy hh:mm');
    tx.getRange(2, 9, data.transactions.length, 1).setRichTextValues(data.transactions.map(function (t) {
      return [linkCell(links[t.id] || [])];
    }));
  }

  var cat = writeSheet(spreadsheet, 'จัดการหมวดหมู่',
    ['ประเภท', 'ลำดับ', 'ชื่อหมวดหมู่', 'บันทึกช่วยจำ', 'ไอคอน', 'สี', 'รหัส'],
    data.categories.map(function (c) {
      return [text(c.type), c.order, text(c.name), text(c.memos), text(c.icon), text(c.color), text(c.id)];
    }), 1);

  var rec = writeSheet(spreadsheet, 'รายจ่ายประจำ',
    ['ชื่อรายการ', 'หมวดหมู่', 'จำนวนเงิน', 'รายละเอียด', 'วันครบกำหนด', 'ครบกำหนดใน', 'สร้างเมื่อ', 'รหัส'],
    data.recurring.map(function (r) {
      return [text(r.name), text(r.category), r.amount, text(r.detail), r.dueDay, text(r.dueMonth), dateTime(r.createdAt), text(r.id)];
    }), 1);
  if (data.recurring.length) {
    rec.getRange(2, 3, data.recurring.length, 1).setNumberFormat('#,##0.00');
    rec.getRange(2, 7, data.recurring.length, 1).setNumberFormat('dd/mm/yyyy hh:mm');
  }

  // ลบชีตเปล่าที่ติดมากับไฟล์ใหม่
  var keep = [tx.getName(), cat.getName(), rec.getName()];
  spreadsheet.getSheets().forEach(function (sheet) {
    if (keep.indexOf(sheet.getName()) < 0 && sheet.getLastRow() === 0) spreadsheet.deleteSheet(sheet);
  });
}

function linkCell(urls) {
  var labels = urls.map(function (url, i) { return 'รูป ' + (i + 1); });
  var builder = SpreadsheetApp.newRichTextValue().setText(labels.join('  '));
  var position = 0;
  urls.forEach(function (url, i) {
    builder.setLinkUrl(position, position + labels[i].length, url);
    position += labels[i].length + 2;
  });
  return builder.build();
}

/** hiddenCount = จำนวนคอลัมน์รหัสท้ายตารางที่ซ่อนไว้ */
function writeSheet(spreadsheet, name, header, rows, hiddenCount) {
  var sheet = spreadsheet.getSheetByName(name) || spreadsheet.insertSheet(name);
  sheet.clear();
  var values = [header].concat(rows);
  if (sheet.getMaxRows() < values.length) sheet.insertRowsAfter(sheet.getMaxRows(), values.length - sheet.getMaxRows());
  sheet.getRange(1, 1, values.length, header.length).setValues(values);
  sheet.getRange(1, 1, 1, header.length).setFontWeight('bold').setBackground('#dbeafe');
  sheet.setFrozenRows(1);
  sheet.autoResizeColumns(1, header.length);
  sheet.hideColumns(header.length - hiddenCount + 1, hiddenCount);
  return sheet;
}
