/**
 * Telegram Bot + Telegram Mini App + Google Sheets
 * Quản lý chi hộ / công nợ cá nhân & Xuất phiếu thanh toán VietQR
 *
 * Cấu hình trong Project Settings -> Script Properties:
 * - TELEGRAM_BOT_TOKEN: Token bot từ @BotFather
 * - ALLOWED_TELEGRAM_USER_ID: (Tuỳ chọn) Telegram User ID của bạn (gửi /myid cho bot để lấy)
 * - AI_PROVIDER: "gemini" hoặc "openrouter"
 * - AI_API_KEY: API Key từ Google AI Studio (aistudio.google.com) hoặc OpenRouter
 * - AI_MODEL: VD "gemini-2.5-flash-lite" (nếu dùng gemini) hoặc "google/gemini-2.5-flash-lite" (nếu dùng openrouter)
 * - BANK_ID: Mã ngân hàng VietQR (VD: VCB, TCB, MB, ACB, TPB, BIDV, ICB, VPB...)
 * - BANK_ACCOUNT_NO: Số tài khoản nhận tiền
 * - BANK_ACCOUNT_NAME: Tên chủ tài khoản (không dấu, viết hoa)
 * - WEB_APP_URL: URL Web App sau khi Deploy (bắt đầu bằng https://script.google.com/macros/s/...)
 */

const SHEET_TRANSACTIONS = 'GiaoDich';
const SHEET_SUMMARY = 'TongHop';
const TIMEZONE = 'Asia/Ho_Chi_Minh';

// ======================== SETUP & HELPERS ========================

/**
 * Chạy hàm này 1 lần đầu tiên trong Apps Script Editor để tạo sẵn cấu trúc Google Sheets.
 */
function setupSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  // 1. Sheet GiaoDich
  let txSheet = ss.getSheetByName(SHEET_TRANSACTIONS);
  if (!txSheet) {
    txSheet = ss.insertSheet(SHEET_TRANSACTIONS);
  }
  const headers = [
    'ID', 'Ngay', 'Thang', 'Nguoi', 'Loai',
    'SoTien', 'NoiDung', 'AnhBill', 'TrangThai', 'Nguon', 'TaoLuc'
  ];
  txSheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  txSheet.getRange(1, 1, 1, headers.length)
    .setFontWeight('bold')
    .setBackground('#1e293b')
    .setFontColor('#ffffff');
  txSheet.setFrozenRows(1);
  txSheet.getRange('B:C').setNumberFormat('@'); // Giữ định dạng text cho Ngay, Thang
  txSheet.getRange('F:F').setNumberFormat('#,##0');

  // 2. Sheet TongHop
  let sumSheet = ss.getSheetByName(SHEET_SUMMARY);
  if (!sumSheet) {
    sumSheet = ss.insertSheet(SHEET_SUMMARY);
  }
  const sumHeaders = ['Nguoi', 'TongChiHo', 'TongNo', 'CanTruRong', 'KetLuan'];
  sumSheet.getRange(1, 1, 1, sumHeaders.length).setValues([sumHeaders]);
  sumSheet.getRange(1, 1, 1, sumHeaders.length)
    .setFontWeight('bold')
    .setBackground('#0f766e')
    .setFontColor('#ffffff');
  sumSheet.setFrozenRows(1);

  sumSheet.getRange('A2').setFormula(
    '=IFERROR(SORT(UNIQUE(FILTER(GiaoDich!D2:D, GiaoDich!D2:D<>"", GiaoDich!I2:I="chua_chot"))), "")'
  );

  const rowFormulas = [];
  for (let r = 2; r <= 200; r++) {
    rowFormulas.push([
      `=IF(A${r}="","",SUMIFS(GiaoDich!$F$2:$F,GiaoDich!$D$2:$D,A${r},GiaoDich!$E$2:$E,"chi_ho",GiaoDich!$I$2:$I,"chua_chot"))`,
      `=IF(A${r}="","",SUMIFS(GiaoDich!$F$2:$F,GiaoDich!$D$2:$D,A${r},GiaoDich!$E$2:$E,"no",GiaoDich!$I$2:$I,"chua_chot"))`,
      `=IF(A${r}="","",B${r}-C${r})`,
      `=IF(A${r}="","",IF(D${r}>0,"Họ trả bạn "&TEXT(D${r},"#,##0")&" đ",IF(D${r}<0,"Bạn trả họ "&TEXT(-D${r},"#,##0")&" đ","Đã cân bằng")))`
    ]);
  }
  sumSheet.getRange(2, 2, rowFormulas.length, 4).setFormulas(rowFormulas);
  sumSheet.getRange('B2:D200').setNumberFormat('#,##0');

  return 'Đã khởi tạo xong sheet GiaoDich và TongHop!';
}

/**
 * Chạy hàm này 1 lần sau khi đã điền TELEGRAM_BOT_TOKEN và WEB_APP_URL trong Script Properties
 * để gắn Webhook cho Telegram Bot.
 */
function registerTelegramWebhook() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('TELEGRAM_BOT_TOKEN');
  const webAppUrl = props.getProperty('WEB_APP_URL');
  if (!token || !webAppUrl) {
    throw new Error('Thiếu TELEGRAM_BOT_TOKEN hoặc WEB_APP_URL trong Script Properties.');
  }
  const url = `https://api.telegram.org/bot${token}/setWebhook?url=${encodeURIComponent(webAppUrl)}`;
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  Logger.log(res.getContentText());
  return res.getContentText();
}

/**
 * Xoá các tin nhắn đang bị kẹt/gửi lại trong hàng đợi Telegram (dùng khi vừa sửa code chống trùng).
 */
function clearPendingTelegramUpdates() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('TELEGRAM_BOT_TOKEN');
  const webAppUrl = props.getProperty('WEB_APP_URL');
  if (!token || !webAppUrl) {
    throw new Error('Thiếu TELEGRAM_BOT_TOKEN hoặc WEB_APP_URL trong Script Properties.');
  }
  const url = `https://api.telegram.org/bot${token}/setWebhook?url=${encodeURIComponent(webAppUrl)}&drop_pending_updates=true`;
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  Logger.log(res.getContentText());
  return res.getContentText();
}

/**
 * Kiểm tra trạng thái Webhook Telegram (xem có bị nghẽn do 302 hay pending_update_count không).
 */
function checkTelegramWebhookStatus() {
  const token = PropertiesService.getScriptProperties().getProperty('TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('Thiếu TELEGRAM_BOT_TOKEN');
  const res = UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/getWebhookInfo`, { muteHttpExceptions: true });
  Logger.log(res.getContentText());
  return res.getContentText();
}

/**
 * Chuyển sang chế độ Polling (1 phút/lần) để tránh hoàn toàn lỗi 302 của Google Apps Script.
 */
function switchToPollingMode() {
  const props = PropertiesService.getScriptProperties();
  const token = props.getProperty('TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('Thiếu TELEGRAM_BOT_TOKEN');

  UrlFetchApp.fetch(`https://api.telegram.org/bot${token}/deleteWebhook?drop_pending_updates=false`, { muteHttpExceptions: true });

  ScriptApp.getProjectTriggers().forEach(tr => {
    if (tr.getHandlerFunction() === 'pollTelegramUpdates') {
      ScriptApp.deleteTrigger(tr);
    }
  });
  ScriptApp.newTrigger('pollTelegramUpdates').timeBased().everyMinutes(1).create();
  pollTelegramUpdates();
  return 'Đã bật chế độ Polling mỗi 1 phút và xử lý tin nhắn đang chờ!';
}

function pollTelegramUpdates() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const token = (props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim();
    if (!token) return;
    const offset = Number(props.getProperty('LAST_POLL_OFFSET') || '0');
    const url = `https://api.telegram.org/bot${token}/getUpdates?timeout=0${offset > 0 ? '&offset=' + offset : ''}`;
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    const data = JSON.parse(res.getContentText() || '{}');
    if (!data.ok || !Array.isArray(data.result) || data.result.length === 0) return;

    let maxId = offset - 1;
    data.result.forEach(upd => {
      if (upd.update_id > maxId) maxId = upd.update_id;
      if (!isDuplicateUpdate_(upd.update_id)) {
        try {
          handleTelegramUpdate_(upd);
        } catch (err) {
          Logger.log('poll handle error: ' + err);
        }
      }
    });
    if (maxId >= offset) {
      props.setProperty('LAST_POLL_OFFSET', String(maxId + 1));
    }
  } finally {
    lock.releaseLock();
  }
}

function getConfig_() {
  const props = PropertiesService.getScriptProperties();
  return {
    telegramToken: (props.getProperty('TELEGRAM_BOT_TOKEN') || '').trim(),
    allowedUserId: (props.getProperty('ALLOWED_TELEGRAM_USER_ID') || '').trim(),
    aiProvider: (props.getProperty('AI_PROVIDER') || 'gemini').trim().toLowerCase(),
    aiApiKey: (props.getProperty('AI_API_KEY') || '').trim(),
    aiModel: (props.getProperty('AI_MODEL') || '').trim(),
    bankId: (props.getProperty('BANK_ID') || '').trim(),
    bankAccountNo: (props.getProperty('BANK_ACCOUNT_NO') || '').trim(),
    bankAccountName: (props.getProperty('BANK_ACCOUNT_NAME') || '').trim(),
    webAppUrl: (props.getProperty('WEB_APP_URL') || '').trim(),
  };
}

function getTxSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_TRANSACTIONS);
  if (!sheet) {
    setupSheets();
    sheet = ss.getSheetByName(SHEET_TRANSACTIONS);
  }
  return sheet;
}

function todayStr_() {
  return Utilities.formatDate(new Date(), TIMEZONE, 'yyyy-MM-dd');
}

function formatMoney_(num) {
  return Math.round(Number(num) || 0).toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

function generateId_() {
  const stamp = Utilities.formatDate(new Date(), TIMEZONE, 'yyMMddHHmmss');
  const rand = Math.floor(100 + Math.random() * 900);
  return `GD-${stamp}-${rand}`;
}

function stripAccents_(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^a-zA-Z0-9\s\-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const BANK_BINS_ = {
  VCB: '970436', VIETCOMBANK: '970436',
  MB: '970422', MBBANK: '970422',
  TCB: '970407', TECHCOMBANK: '970407',
  ACB: '970416',
  BIDV: '970418',
  ICB: '970415', CTG: '970415', VIETINBANK: '970415',
  VPB: '970432', VPBANK: '970432',
  TPB: '970423', TPBANK: '970423',
  STB: '970403', SACOMBANK: '970403',
  VIB: '970441',
  SHB: '970443',
  MSB: '970426',
  HDB: '970437', HDBANK: '970437',
  OCB: '970448',
  SEAB: '970440',
  VBA: '970405', AGR: '970405', AGRIBANK: '970405',
  EIB: '970431', EXIMBANK: '970431',
  LPB: '970449', LPBANK: '970449',
  SCB: '970429',
  TIMO: '963388',
  CAKE: '546034',
  UBANK: '546035',
};

function tlv_(tag, value) {
  const s = String(value);
  return `${tag}${String(s.length).padStart(2, '0')}${s}`;
}

function calculateCRC16_(str) {
  let crc = 0xFFFF;
  for (let i = 0; i < str.length; i++) {
    crc ^= (str.charCodeAt(i) << 8);
    for (let j = 0; j < 8; j++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) : (crc << 1);
      crc &= 0xFFFF;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

function generateVietQRPayload_(bankId, accountNo, amount, message) {
  const key = String(bankId || '').trim().toUpperCase();
  const bin = /^\d{6}$/.test(key) ? key : (BANK_BINS_[key] || '');
  if (!bin || !accountNo) return '';
  const beneficiary = tlv_('00', bin) + tlv_('01', String(accountNo).trim());
  const merchantInfo = tlv_('00', 'A000000727') + tlv_('01', beneficiary) + tlv_('02', 'QRIBFTTA');
  const amt = Math.round(Number(amount) || 0);
  let payload =
    tlv_('00', '01') +
    tlv_('01', amt > 0 ? '12' : '11') +
    tlv_('38', merchantInfo) +
    tlv_('53', '704') +
    (amt > 0 ? tlv_('54', String(amt)) : '') +
    tlv_('58', 'VN');
  const cleanMsg = stripAccents_(message).slice(0, 25);
  if (cleanMsg) {
    payload += tlv_('62', tlv_('08', cleanMsg));
  }
  payload += '6304';
  return payload + calculateCRC16_(payload);
}

function buildVietQrUrl_(amount, personName, monthLabel) {
  const cfg = getConfig_();
  if (!cfg.bankId || !cfg.bankAccountNo || amount <= 0) return '';
  const info = stripAccents_(`Thanh toan ${monthLabel || ''} ${personName || ''}`).slice(0, 50);
  let url = `https://img.vietqr.io/image/${encodeURIComponent(cfg.bankId)}-${encodeURIComponent(cfg.bankAccountNo)}-compact2.png?amount=${Math.round(amount)}&addInfo=${encodeURIComponent(info)}`;
  if (cfg.bankAccountName) {
    url += `&accountName=${encodeURIComponent(stripAccents_(cfg.bankAccountName))}`;
  }
  return url;
}

function fetchVietQrPngBlob_(amount, personName, monthLabel) {
  const cfg = getConfig_();
  if (!cfg.bankId || !cfg.bankAccountNo || amount <= 0) return null;

  const quickUrl = buildVietQrUrl_(amount, personName, monthLabel);
  if (quickUrl) {
    try {
      const r1 = UrlFetchApp.fetch(quickUrl, { muteHttpExceptions: true });
      if (r1.getResponseCode() === 200) {
        const b1 = r1.getBlob();
        const ct = (b1.getContentType() || '').toLowerCase();
        if ((ct.indexOf('image/png') === 0 || ct.indexOf('image/jpeg') === 0) && ct.indexOf('svg') === -1) {
          b1.setName(ct.indexOf('jpeg') === 0 ? 'vietqr.jpg' : 'vietqr.png');
          return b1;
        }
      }
    } catch (e) {
      Logger.log('img.vietqr.io err: ' + e);
    }
  }

  const info = stripAccents_(`TT ${monthLabel || ''} ${personName || ''}`).slice(0, 25);
  const emv = generateVietQRPayload_(cfg.bankId, cfg.bankAccountNo, amount, info);
  if (!emv) return null;

  const providers = [
    `https://quickchart.io/qr?size=420&margin=2&text=${encodeURIComponent(emv)}`,
    `https://api.qrserver.com/v1/create-qr-code/?size=420x420&format=png&data=${encodeURIComponent(emv)}`,
  ];
  for (let i = 0; i < providers.length; i++) {
    try {
      const r = UrlFetchApp.fetch(providers[i], { muteHttpExceptions: true });
      if (r.getResponseCode() === 200) {
        const blob = r.getBlob();
        if ((blob.getContentType() || '').toLowerCase().indexOf('image/') === 0) {
          blob.setName('vietqr.png');
          return blob;
        }
      }
    } catch (e) {
      Logger.log('QR fallback provider err: ' + e);
    }
  }
  return null;
}

// ======================== WEB APP ENTRYPOINTS ========================

function doGet(e) {
  const template = HtmlService.createTemplateFromFile('Index');
  return template.evaluate()
    .setTitle('Sổ Chi Hộ & Công Nợ')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no');
}

function isDuplicateUpdate_(updateId) {
  if (!updateId) return false;
  const key = String(updateId);
  const cache = CacheService.getScriptCache();
  if (cache.get('tg_upd_' + key)) return true;

  const lock = LockService.getScriptLock();
  lock.waitLock(5000);
  try {
    if (cache.get('tg_upd_' + key)) return true;
    const props = PropertiesService.getScriptProperties();
    const raw = props.getProperty('PROCESSED_UPDATE_IDS') || '';
    const list = raw ? raw.split(',') : [];
    if (list.indexOf(key) !== -1) {
      cache.put('tg_upd_' + key, '1', 21600);
      return true;
    }
    list.push(key);
    const trimmed = list.slice(-100);
    props.setProperty('PROCESSED_UPDATE_IDS', trimmed.join(','));
    cache.put('tg_upd_' + key, '1', 21600);
    return false;
  } finally {
    lock.releaseLock();
  }
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput('ok');
    }
    const update = JSON.parse(e.postData.contents);
    if (isDuplicateUpdate_(update.update_id)) {
      return ContentService.createTextOutput('ok');
    }
    handleTelegramUpdate_(update);
  } catch (err) {
    Logger.log('doPost error: ' + err.stack);
  }
  return ContentService.createTextOutput('ok');
}

// ======================== DATA LAYER ========================

function listTransactions_() {
  const sheet = getTxSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, 11).getDisplayValues();
  const list = [];
  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    if (!r[0]) continue;
    list.push({
      rowNumber: i + 2,
      id: r[0],
      ngay: r[1],
      thang: r[2],
      nguoi: r[3],
      loai: r[4],
      soTien: Number(String(r[5]).replace(/[.,\s]/g, '')) || 0,
      noiDung: r[6],
      anhBill: r[7],
      trangThai: r[8] || 'chua_chot',
      nguon: r[9],
      taoLuc: r[10],
    });
  }
  return list;
}

function insertTransaction_(item) {
  const sheet = getTxSheet_();
  const id = item.id || generateId_();
  const ngay = (item.ngay || todayStr_()).slice(0, 10);
  const thang = ngay.slice(0, 7);
  const nguoi = String(item.nguoi || 'Chưa rõ').trim();
  const loai = item.loai === 'no' ? 'no' : 'chi_ho';
  const soTien = Math.round(Number(item.soTien) || 0);
  const noiDung = String(item.noiDung || '').trim();
  const anhBill = String(item.anhBill || '').trim();
  const trangThai = item.trangThai === 'da_chot' ? 'da_chot' : 'chua_chot';
  const nguon = String(item.nguon || 'miniapp_form');
  const taoLuc = new Date().toISOString();

  const rowIdx = sheet.getLastRow() + 1;
  sheet.getRange(rowIdx, 1, 1, 11).setValues([[
    id, ngay, thang, nguoi, loai, soTien, noiDung, anhBill, trangThai, nguon, taoLuc
  ]]);
  sheet.getRange(rowIdx, 2, 1, 2).setNumberFormat('@');
  sheet.getRange(rowIdx, 6).setNumberFormat('#,##0');

  return {
    id, ngay, thang, nguoi, loai, soTien, noiDung, anhBill, trangThai, nguon, taoLuc
  };
}

function findRowById_(id) {
  const sheet = getTxSheet_();
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;
  const ids = sheet.getRange(2, 1, lastRow - 1, 1).getDisplayValues();
  for (let i = 0; i < ids.length; i++) {
    if (ids[i][0] === id) return i + 2;
  }
  return -1;
}

function updateTransactionById_(id, patch) {
  const row = findRowById_(id);
  if (row < 0) throw new Error('Không tìm thấy giao dịch: ' + id);
  const sheet = getTxSheet_();
  const cur = sheet.getRange(row, 1, 1, 11).getValues()[0];
  const ngay = patch.ngay ? String(patch.ngay).slice(0, 10) : String(cur[1]);
  const thang = ngay.slice(0, 7);
  const nguoi = patch.nguoi !== undefined ? String(patch.nguoi).trim() : cur[3];
  const loai = patch.loai !== undefined ? (patch.loai === 'no' ? 'no' : 'chi_ho') : cur[4];
  const soTien = patch.soTien !== undefined ? Math.round(Number(patch.soTien) || 0) : Number(cur[5]);
  const noiDung = patch.noiDung !== undefined ? String(patch.noiDung).trim() : cur[6];
  const trangThai = patch.trangThai !== undefined ? (patch.trangThai === 'da_chot' ? 'da_chot' : 'chua_chot') : cur[8];

  sheet.getRange(row, 2, 1, 8).setValues([[
    ngay, thang, nguoi, loai, soTien, noiDung, cur[7], trangThai
  ]]);
  sheet.getRange(row, 2, 1, 2).setNumberFormat('@');
  sheet.getRange(row, 6).setNumberFormat('#,##0');
  return { id, ngay, thang, nguoi, loai, soTien, noiDung, trangThai };
}

function deleteTransactionById_(id) {
  const row = findRowById_(id);
  if (row < 0) return false;
  getTxSheet_().deleteRow(row);
  return true;
}

function buildSummaries_(transactions, monthFilter, statusFilter) {
  const map = {};
  const peopleSet = {};
  const monthsSet = {};

  transactions.forEach(t => {
    if (t.nguoi) peopleSet[t.nguoi] = true;
    if (t.thang) monthsSet[t.thang] = true;

    if (monthFilter && monthFilter !== 'ALL' && t.thang !== monthFilter) return;
    if (statusFilter && statusFilter !== 'ALL' && t.trangThai !== statusFilter) return;

    const key = t.nguoi || 'Chưa rõ';
    if (!map[key]) {
      map[key] = { nguoi: key, chiHo: 0, no: 0, net: 0, count: 0, unsettledCount: 0 };
    }
    if (t.loai === 'no') {
      map[key].no += t.soTien;
    } else {
      map[key].chiHo += t.soTien;
    }
    map[key].net = map[key].chiHo - map[key].no;
    map[key].count += 1;
    if (t.trangThai !== 'da_chot') map[key].unsettledCount += 1;
  });

  const summaries = Object.values(map).sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
  return {
    summaries,
    people: Object.keys(peopleSet).sort(),
    months: Object.keys(monthsSet).sort().reverse(),
  };
}

// ======================== MINI APP RPC API ========================

function getDashboardData(monthFilter, statusFilter) {
  const cfg = getConfig_();
  const all = listTransactions_();
  const { summaries, people, months } = buildSummaries_(all, monthFilter, statusFilter);

  const filteredTx = all.filter(t => {
    if (monthFilter && monthFilter !== 'ALL' && t.thang !== monthFilter) return false;
    if (statusFilter && statusFilter !== 'ALL' && t.trangThai !== statusFilter) return false;
    return true;
  }).reverse();

  return {
    transactions: filteredTx,
    summaries,
    people,
    months,
    bank: {
      bankId: cfg.bankId,
      accountNo: cfg.bankAccountNo,
      accountName: cfg.bankAccountName,
    },
    today: todayStr_(),
  };
}

function addTransactionFromUI(payload) {
  return insertTransaction_({
    ngay: payload.ngay || todayStr_(),
    nguoi: payload.nguoi,
    loai: payload.loai,
    soTien: payload.soTien,
    noiDung: payload.noiDung,
    nguon: 'miniapp_form',
  });
}

function updateTransactionFromUI(id, patch) {
  return updateTransactionById_(id, patch);
}

function deleteTransactionFromUI(id) {
  return deleteTransactionById_(id);
}

function settlePersonFromUI(personName, monthFilter) {
  const all = listTransactions_();
  let updated = 0;
  all.forEach(t => {
    if (t.nguoi === personName && t.trangThai !== 'da_chot') {
      if (!monthFilter || monthFilter === 'ALL' || t.thang === monthFilter) {
        updateTransactionById_(t.id, { trangThai: 'da_chot' });
        updated++;
      }
    }
  });
  return updated;
}

function getInvoiceBundle(personName, monthFilter) {
  const cfg = getConfig_();
  const all = listTransactions_().filter(t => {
    if (t.nguoi !== personName) return false;
    if (t.trangThai === 'da_chot') return false;
    if (monthFilter && monthFilter !== 'ALL' && t.thang !== monthFilter) return false;
    return true;
  });

  let chiHo = 0;
  let no = 0;
  all.forEach(t => {
    if (t.loai === 'no') no += t.soTien;
    else chiHo += t.soTien;
  });
  const net = chiHo - no;
  const monthLabel = (!monthFilter || monthFilter === 'ALL') ? todayStr_().slice(0, 7) : monthFilter;
  const qrUrl = net > 0 ? buildVietQrUrl_(net, personName, monthLabel) : '';

  let qrBase64 = '';
  if (net > 0) {
    const qrBlob = fetchVietQrPngBlob_(net, personName, monthLabel);
    if (qrBlob) {
      const mime = qrBlob.getContentType() || 'image/png';
      qrBase64 = `data:${mime};base64,` + Utilities.base64Encode(qrBlob.getBytes());
    }
  }

  return {
    personName,
    monthLabel,
    items: all,
    chiHo,
    no,
    net,
    bank: {
      bankId: cfg.bankId,
      accountNo: cfg.bankAccountNo,
      accountName: cfg.bankAccountName,
    },
    qrUrl,
    qrBase64,
  };
}

function sendInvoiceToTelegramFromUI(personName, monthFilter, fallbackChatId) {
  const cfg = getConfig_();
  const targetChatId = cfg.allowedUserId || String(fallbackChatId || '').trim();
  if (!cfg.telegramToken || !targetChatId) {
    throw new Error('Cần thiết lập TELEGRAM_BOT_TOKEN và ALLOWED_TELEGRAM_USER_ID (hoặc mở từ Telegram) trong Script Properties.');
  }
  sendPersonSettlementToChat_(targetChatId, personName, monthFilter);
  return true;
}

function sendReceiptPngToTelegramFromUI(personName, monthLabel, pngDataUrl, fallbackChatId) {
  const cfg = getConfig_();
  const targetChatId = cfg.allowedUserId || String(fallbackChatId || '').trim();
  if (!cfg.telegramToken || !targetChatId) {
    throw new Error('Cần thiết lập TELEGRAM_BOT_TOKEN và ALLOWED_TELEGRAM_USER_ID (hoặc mở từ Telegram) trong Script Properties.');
  }
  const raw = String(pngDataUrl || '');
  const base64 = raw.indexOf('base64,') !== -1 ? raw.split('base64,')[1] : raw;
  if (!base64) {
    sendPersonSettlementToChat_(targetChatId, personName, 'ALL');
    return true;
  }
  const bytes = Utilities.base64Decode(base64);
  const fileName = `phieu-${stripAccents_(personName)}-${monthLabel || 'all'}.png`;
  const blob = Utilities.newBlob(bytes, 'image/png', fileName);
  const kb = [[{ text: '✅ Đánh dấu đã thanh toán', callback_data: `markpaid:${personName}` }]];
  const resp = UrlFetchApp.fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendPhoto`, {
    method: 'post',
    payload: {
      chat_id: String(targetChatId),
      photo: blob,
      caption: `🧾 Phiếu đối soát ${personName} (${monthLabel || ''}) — bạn có thể lưu ảnh hoặc chuyển tiếp trực tiếp.`,
      reply_markup: JSON.stringify({ inline_keyboard: kb }),
    },
    muteHttpExceptions: true,
  });
  const json = JSON.parse(resp.getContentText() || '{}');
  if (!json.ok) {
    throw new Error(json.description || 'Không gửi được ảnh qua Telegram');
  }
  return true;
}

// ======================== AI PARSER ========================

function parseMessageWithAI_(text) {
  const cfg = getConfig_();
  if (!cfg.aiApiKey) {
    return parseMessageFallback_(text);
  }

  const today = todayStr_();
  const prompt = [
    `Hôm nay là ${today}. Hãy trích xuất các khoản chi hộ hoặc nợ tiền từ tin nhắn tiếng Việt sau thành JSON.`,
    `Quy tắc:`,
    `- "chi_ho": mình trả hộ, mua hộ, ứng tiền, cho vay ai đó; HOẶC "[Tên] nợ ..." (họ nợ mình).`,
    `- "no": "mình nợ [Tên]", "tôi nợ [Tên]", mượn [Tên], [Tên] trả hộ mình, hoặc [Tên] vừa trả bớt tiền cho mình.`,
    `- Quy đổi số tiền sang VND (VD: 150k -> 150000, 1tr2 / 1.2tr -> 1200000).`,
    `- Chỉ trả về JSON đúng schema: {"items":[{"nguoi":"Tên","loai":"chi_ho hoặc no","so_tien":150000,"noi_dung":"...","ngay":"YYYY-MM-DD"}]}`,
    `Tin nhắn: "${text}"`
  ].join('\n');

  try {
    let rawJson = '';
    if (cfg.aiProvider === 'openrouter') {
      const model = cfg.aiModel || 'google/gemini-2.5-flash-lite';
      const resp = UrlFetchApp.fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'post',
        contentType: 'application/json',
        headers: {
          Authorization: 'Bearer ' + cfg.aiApiKey,
          'HTTP-Referer': 'https://script.google.com',
          'X-Title': 'Telegram Chi Ho Bot',
        },
        payload: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [{ role: 'user', content: prompt }],
        }),
        muteHttpExceptions: true,
      });
      const data = JSON.parse(resp.getContentText());
      rawJson = data.choices[0].message.content;
    } else {
      const model = cfg.aiModel || 'gemini-2.5-flash-lite';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.aiApiKey)}`;
      const resp = UrlFetchApp.fetch(url, {
        method: 'post',
        contentType: 'application/json',
        payload: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.1,
            responseMimeType: 'application/json',
          },
        }),
        muteHttpExceptions: true,
      });
      const data = JSON.parse(resp.getContentText());
      rawJson = data.candidates[0].content.parts[0].text;
    }

    const cleaned = String(rawJson).replace(/```json|```/gi, '').trim();
    const parsed = JSON.parse(cleaned);
    if (parsed && Array.isArray(parsed.items) && parsed.items.length > 0) {
      return parsed.items.filter(it => Number(it.so_tien) > 0);
    }
  } catch (err) {
    Logger.log('AI parse fallback due to: ' + err);
  }
  return parseMessageFallback_(text);
}

function parseAmountVi_(raw) {
  const s = String(raw || '').toLowerCase().replace(/\s+/g, '').replace(/,/g, '.');
  const trMatch = s.match(/^(\d+(?:\.\d+)?)tr(\d+)?$/);
  if (trMatch) {
    const base = parseFloat(trMatch[1]) * 1000000;
    const extra = trMatch[2] ? parseFloat('0.' + trMatch[2]) * 1000000 : 0;
    return Math.round(base + extra);
  }
  if (s.endsWith('k')) {
    return Math.round(parseFloat(s.slice(0, -1)) * 1000);
  }
  if (s.endsWith('m')) {
    return Math.round(parseFloat(s.slice(0, -1)) * 1000000);
  }
  const num = parseFloat(s.replace(/[^\d.]/g, ''));
  return isNaN(num) ? 0 : Math.round(num);
}

function parseMessageFallback_(text) {
  const lines = String(text || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
  const items = [];
  const today = todayStr_();

  lines.forEach(line => {
    const lower = line.toLowerCase();
    const isNo = /^(nợ|mượn|no|muon)\b/.test(lower) || /\b(trả hộ mình|trả trước|ứng cho mình)\b/.test(lower);
    const amountMatch = line.match(/(\d+(?:[.,]\d+)?\s*(?:tr\d*|k|m)\b|\d{4,9})/i);
    if (!amountMatch) return;
    const soTien = parseAmountVi_(amountMatch[1]);
    if (!soTien) return;

    const beforeAmt = line.slice(0, amountMatch.index)
      .replace(/^(chi hộ|trả hộ|ứng cho|cho vay|nợ|mượn|chi ho|tra ho|no)\s+/i, '')
      .trim();
    const afterAmt = line.slice(amountMatch.index + amountMatch[0].length).trim();

    items.push({
      nguoi: beforeAmt || 'Chưa rõ',
      loai: isNo ? 'no' : 'chi_ho',
      so_tien: soTien,
      noi_dung: afterAmt || line,
      ngay: today,
    });
  });

  return items;
}

// ======================== TELEGRAM BOT ========================

function tgCall_(method, payload) {
  const cfg = getConfig_();
  if (!cfg.telegramToken) return null;
  const resp = UrlFetchApp.fetch(`https://api.telegram.org/bot${cfg.telegramToken}/${method}`, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true,
  });
  return JSON.parse(resp.getContentText());
}

function mainMenuKeyboard_() {
  const cfg = getConfig_();
  const rows = [];
  if (cfg.webAppUrl) {
    rows.push([{ text: '📝 Mở Form và Bảng (Mini App)', web_app: { url: cfg.webAppUrl } }]);
  }
  rows.push([
    { text: '📊 Tổng hợp công nợ', callback_data: 'summary' },
    { text: '🧾 Chốt hoá đơn', callback_data: 'settle_list' },
  ]);
  return { inline_keyboard: rows };
}

function handleTelegramUpdate_(update) {
  const cfg = getConfig_();

  if (update.callback_query) {
    const cq = update.callback_query;
    const fromId = String(cq.from.id);
    if (cfg.allowedUserId && fromId !== cfg.allowedUserId) return;
    handleCallbackQuery_(cq);
    return;
  }

  const msg = update.message;
  if (!msg || !msg.chat) return;
  const chatId = String(msg.chat.id);
  const fromId = msg.from ? String(msg.from.id) : '';
  const text = (msg.text || msg.caption || '').trim();

  if (text === '/myid') {
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: `Telegram User ID của bạn là: <code>${fromId}</code>`,
      parse_mode: 'HTML',
    });
    return;
  }

  if (cfg.allowedUserId && fromId !== cfg.allowedUserId) {
    tgCall_('sendMessage', { chat_id: chatId, text: 'Bot riêng tư — không có quyền truy cập.' });
    return;
  }

  let photoFileId = '';
  if (msg.photo && msg.photo.length > 0) {
    photoFileId = msg.photo[msg.photo.length - 1].file_id;
  }

  // Nếu gửi ảnh bill chưa kèm chú thích -> lưu tạm file_id 10 phút để gắn vào tin nhắn tiếp theo
  const cache = CacheService.getScriptCache();
  if (photoFileId && !text) {
    cache.put('pending_photo_' + fromId, photoFileId, 600);
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: 'Đã nhận ảnh bill. Hãy nhắn tiếp nội dung (VD: "chi hộ Minh 150k tiền ăn") để mình lưu kèm ảnh nhé.',
    });
    return;
  }

  if (!text) return;

  if (text === '/start' || text === '/help') {
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: [
        '<b>Sổ Chi Hộ & Công Nợ</b>',
        '• Nhắn tự nhiên để ghi nhanh: <i>"chi hộ Minh 150k tiền cơm"</i> hoặc <i>"nợ Hùng 200k vé xe"</i>.',
        '• Hoặc gửi ảnh bill kèm chú thích.',
        '• Dùng <code>/bang</code> để xem tổng hợp, <code>/chot Tên</code> để xuất phiếu VietQR.',
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: mainMenuKeyboard_(),
    });
    return;
  }

  if (text === '/bang' || text === '/tonghop') {
    sendSummaryMessage_(chatId);
    return;
  }

  if (text.startsWith('/chot')) {
    const person = text.replace(/^\/chot\s*/i, '').trim();
    if (!person) {
      sendSettleListMessage_(chatId);
    } else {
      sendPersonSettlementToChat_(chatId, person, 'ALL');
    }
    return;
  }

  // Xử lý tin nhắn ghi giao dịch
  if (!photoFileId) {
    photoFileId = cache.get('pending_photo_' + fromId) || '';
    if (photoFileId) cache.remove('pending_photo_' + fromId);
  }

  const parsedItems = parseMessageWithAI_(text);
  if (!parsedItems || parsedItems.length === 0) {
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: 'Mình chưa nhận ra số tiền trong tin nhắn này. Thử nhắn kiểu: "chi hộ Minh 150k tiền ăn" hoặc bấm Mở Form bên dưới nhé.',
      reply_markup: mainMenuKeyboard_(),
    });
    return;
  }

  parsedItems.forEach(item => {
    const saved = insertTransaction_({
      ngay: item.ngay || todayStr_(),
      nguoi: item.nguoi,
      loai: item.loai,
      soTien: item.so_tien,
      noiDung: item.noi_dung,
      anhBill: photoFileId,
      nguon: 'telegram_ai',
    });
    const label = saved.loai === 'no' ? '🔴 Nợ (Mình nợ họ)' : '🟢 Chi hộ (Họ nợ mình)';
    const kb = [
      [
        { text: '🔄 Đổi Chi hộ/Nợ', callback_data: `toggle:${saved.id}` },
        { text: '🗑 Xoá', callback_data: `del:${saved.id}` },
      ],
    ];
    if (cfg.webAppUrl) {
      kb.push([{ text: '📊 Mở Bảng & Sửa chi tiết', web_app: { url: cfg.webAppUrl } }]);
    }
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: [
        `✅ <b>Đã lưu</b> (<code>${saved.id}</code>)`,
        `• Người: <b>${saved.nguoi}</b>`,
        `• Loại: ${label}`,
        `• Số tiền: <b>${formatMoney_(saved.soTien)} đ</b>`,
        `• Nội dung: ${saved.noiDung}`,
        `• Ngày: ${saved.ngay}${saved.anhBill ? ' (có đính kèm ảnh bill)' : ''}`,
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: kb },
    });
  });
}

function handleCallbackQuery_(cq) {
  const chatId = String(cq.message.chat.id);
  const messageId = cq.message.message_id;
  const data = cq.data || '';

  if (data === 'summary') {
    tgCall_('answerCallbackQuery', { callback_query_id: cq.id });
    sendSummaryMessage_(chatId);
    return;
  }

  if (data === 'settle_list') {
    tgCall_('answerCallbackQuery', { callback_query_id: cq.id });
    sendSettleListMessage_(chatId);
    return;
  }

  if (data.startsWith('settle:')) {
    const person = data.slice(7);
    tgCall_('answerCallbackQuery', { callback_query_id: cq.id });
    sendPersonSettlementToChat_(chatId, person, 'ALL');
    return;
  }

  if (data.startsWith('markpaid:')) {
    const person = data.slice(9);
    const count = settlePersonFromUI(person, 'ALL');
    tgCall_('answerCallbackQuery', { callback_query_id: cq.id, text: `Đã chốt ${count} khoản của ${person}` });
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: `✅ Đã đánh dấu <b>đã thanh toán</b> toàn bộ (${count} khoản) của <b>${person}</b>.`,
      parse_mode: 'HTML',
    });
    return;
  }

  if (data.startsWith('del:')) {
    const id = data.slice(4);
    const ok = deleteTransactionById_(id);
    tgCall_('answerCallbackQuery', { callback_query_id: cq.id, text: ok ? 'Đã xoá!' : 'Không tìm thấy' });
    if (ok) {
      tgCall_('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text: `🗑 Đã xoá giao dịch <code>${id}</code>.`,
        parse_mode: 'HTML',
      });
    }
    return;
  }

  if (data.startsWith('toggle:')) {
    const id = data.slice(7);
    const tx = listTransactions_().find(t => t.id === id);
    if (!tx) {
      tgCall_('answerCallbackQuery', { callback_query_id: cq.id, text: 'Không tìm thấy giao dịch' });
      return;
    }
    const nextLoai = tx.loai === 'no' ? 'chi_ho' : 'no';
    const updated = updateTransactionById_(id, { loai: nextLoai });
    const label = updated.loai === 'no' ? '🔴 Nợ (Mình nợ họ)' : '🟢 Chi hộ (Họ nợ mình)';
    tgCall_('answerCallbackQuery', { callback_query_id: cq.id, text: 'Đã đổi loại!' });
    tgCall_('editMessageText', {
      chat_id: chatId,
      message_id: messageId,
      text: [
        `✅ <b>Đã cập nhật</b> (<code>${updated.id}</code>)`,
        `• Người: <b>${updated.nguoi}</b>`,
        `• Loại: ${label}`,
        `• Số tiền: <b>${formatMoney_(updated.soTien)} đ</b>`,
        `• Nội dung: ${updated.noiDung}`,
        `• Ngày: ${updated.ngay}`,
      ].join('\n'),
      parse_mode: 'HTML',
      reply_markup: cq.message.reply_markup,
    });
  }
}

function sendSummaryMessage_(chatId) {
  const { summaries } = buildSummaries_(listTransactions_(), 'ALL', 'chua_chot');
  if (summaries.length === 0) {
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: 'Hiện chưa có khoản nào chưa chốt.',
      reply_markup: mainMenuKeyboard_(),
    });
    return;
  }
  const lines = ['<b>📊 TỔNG HỢP CÔNG NỢ CHƯA CHỐT</b>\n'];
  summaries.forEach(s => {
    const status = s.net > 0
      ? `Họ trả bạn <b>${formatMoney_(s.net)} đ</b>`
      : (s.net < 0 ? `Bạn trả họ <b>${formatMoney_(-s.net)} đ</b>` : 'Đã cân bằng');
    lines.push(`• <b>${s.nguoi}</b>: Chi hộ ${formatMoney_(s.chiHo)} | Nợ ${formatMoney_(s.no)} → ${status}`);
  });
  tgCall_('sendMessage', {
    chat_id: chatId,
    text: lines.join('\n'),
    parse_mode: 'HTML',
    reply_markup: mainMenuKeyboard_(),
  });
}

function sendSettleListMessage_(chatId) {
  const { summaries } = buildSummaries_(listTransactions_(), 'ALL', 'chua_chot');
  const active = summaries.filter(s => s.net !== 0);
  if (active.length === 0) {
    tgCall_('sendMessage', { chat_id: chatId, text: 'Không có ai còn công nợ chưa chốt.' });
    return;
  }
  const kb = active.map(s => ([{
    text: `${s.nguoi} (${s.net > 0 ? '+' : ''}${formatMoney_(s.net)} đ)`,
    callback_data: `settle:${s.nguoi}`,
  }]));
  tgCall_('sendMessage', {
    chat_id: chatId,
    text: 'Chọn người muốn xuất phiếu đối soát & mã VietQR:',
    reply_markup: { inline_keyboard: kb },
  });
}

function sendPersonSettlementToChat_(chatId, personName, monthFilter) {
  const bundle = getInvoiceBundle(personName, monthFilter);
  if (bundle.items.length === 0) {
    tgCall_('sendMessage', { chat_id: chatId, text: `Không có khoản chưa chốt nào của ${personName}.` });
    return;
  }

  const lines = [
    `<b>🧾 PHIẾU ĐỐI SOÁT - ${bundle.personName.toUpperCase()} (${bundle.monthLabel})</b>`,
    '',
  ];
  bundle.items.forEach(it => {
    const sign = it.loai === 'no' ? '-' : '+';
    lines.push(`• ${it.ngay.slice(5)} | ${it.noiDung}: <b>${sign}${formatMoney_(it.soTien)} đ</b>`);
  });
  lines.push('');
  lines.push(`Tổng chi hộ: ${formatMoney_(bundle.chiHo)} đ`);
  lines.push(`Tổng nợ lại: ${formatMoney_(bundle.no)} đ`);

  if (bundle.net > 0) {
    lines.push(`👉 <b>Cần thanh toán cho bạn: ${formatMoney_(bundle.net)} đ</b>`);
    if (bundle.bank.bankId && bundle.bank.accountNo) {
      lines.push(`🏦 ${bundle.bank.bankId} - <code>${bundle.bank.accountNo}</code> (${bundle.bank.accountName})`);
    }
  } else if (bundle.net < 0) {
    lines.push(`👉 <b>Bạn cần trả cho ${bundle.personName}: ${formatMoney_(-bundle.net)} đ</b>`);
  } else {
    lines.push(`✅ Hai bên đã cân bằng (0 đ).`);
  }

  const kb = [[{ text: '✅ Đánh dấu đã thanh toán', callback_data: `markpaid:${bundle.personName}` }]];
  const caption = lines.join('\n');

  if (bundle.net > 0) {
    let sentPhoto = false;
    try {
      const cfg = getConfig_();
      const blob = fetchVietQrPngBlob_(bundle.net, bundle.personName, bundle.monthLabel);
      if (blob) {
        const tgResp = UrlFetchApp.fetch(`https://api.telegram.org/bot${cfg.telegramToken}/sendPhoto`, {
          method: 'post',
          payload: {
            chat_id: String(chatId),
            photo: blob,
            caption: caption.slice(0, 1020),
            parse_mode: 'HTML',
            reply_markup: JSON.stringify({ inline_keyboard: kb }),
          },
          muteHttpExceptions: true,
        });
        const tgJson = JSON.parse(tgResp.getContentText() || '{}');
        if (tgJson.ok) sentPhoto = true;
        else Logger.log('sendPhoto blob failed: ' + tgResp.getContentText());
      }
    } catch (err) {
      Logger.log('sendPhoto blob exception: ' + err);
    }

    if (!sentPhoto && bundle.qrUrl) {
      const urlRes = tgCall_('sendPhoto', {
        chat_id: chatId,
        photo: bundle.qrUrl,
        caption: caption.slice(0, 1020),
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: kb },
      });
      if (urlRes && urlRes.ok) sentPhoto = true;
      else Logger.log('sendPhoto url failed: ' + JSON.stringify(urlRes));
    }

    if (!sentPhoto) {
      tgCall_('sendMessage', {
        chat_id: chatId,
        text: caption + (bundle.qrUrl ? `\n\n🔗 <a href="${bundle.qrUrl}">Bấm vào đây để mở mã VietQR</a>` : ''),
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: kb },
      });
    }
  } else {
    tgCall_('sendMessage', {
      chat_id: chatId,
      text: caption,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: kb },
    });
  }
}
