/**
 * ============================================================================
 * SHREE JI MOBILE — GOOGLE SHEETS CLOUD BACKEND (Google Apps Script) — v3
 * ============================================================================
 */

const API_VERSION = 3;

const SHEETS_CONFIG = {
  Mobiles: [
    "id", "model", "imei", "purchaseDate", "supplier",
    "cost", "targetPrice", "status", "soldPrice", "soldDate", "customer"
  ],
  Accessories: [
    "id", "name", "cost", "price", "openingQty", "minAlert"
  ],
  Ledger: [
    "id", "date", "category", "itemId", "qty",
    "amount", "payMode", "paidNow", "partyName", "notes",
    "cashPaid", "upiPaid", "emiId", "emiPaid", "extraIncome", "charge"
  ],
  Repairs: [
    "id", "date", "customer", "phone", "deviceModel",
    "fault", "partsCost", "serviceCharge", "status", "payMode"
  ],
  Parties: [
    "id", "name", "type", "phone", "openingBal", "notes"
  ],
  Emis: [
    "id", "type", "saleTxnId", "date", "customer", "phone", "itemName",
    "company", "loanNo", "principal", "interest", "months", "firstDue"
  ],
  Settings: [
    "key", "value"
  ]
};

const COLLECTION_SHEETS = ["Mobiles", "Accessories", "Ledger", "Repairs", "Parties", "Emis"];

const NUMBER_HEADERS = [
  "cost", "targetPrice", "soldPrice", "price", "openingQty", "minAlert", "qty",
  "amount", "paidNow", "partsCost", "serviceCharge", "openingBal",
  "cashPaid", "upiPaid", "emiPaid", "extraIncome", "charge",
  "principal", "interest", "months"
];

function setupSheetsIfNeeded() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SHEETS_CONFIG).forEach(sheetName => {
    let sheet = ss.getSheetByName(sheetName);
    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
    }
    const headers = SHEETS_CONFIG[sheetName];
    let current = [];
    if (sheet.getLastRow() > 0) {
      current = sheet.getRange(1, 1, 1, headers.length).getValues()[0];
    }
    const same = current.length === headers.length && headers.every((h, i) => current[i] === h);
    if (!same) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.getRange(1, 1, 1, headers.length)
        .setFontWeight("bold")
        .setBackground("#1E3A5F")
        .setFontColor("#FFFFFF");
      sheet.setFrozenRows(1);
    }
  });
  const defaultSheet = ss.getSheetByName("Sheet1");
  if (defaultSheet && ss.getSheets().length > 1 && defaultSheet.getLastRow() === 0) {
    ss.deleteSheet(defaultSheet);
  }
  return ss;
}

function readSheetObjects(sheet, headers) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const data = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  const tz = SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone();
  return data
    .filter(row => row.some(cell => cell !== "" && cell !== null))
    .map(row => {
      const obj = {};
      headers.forEach((h, idx) => {
        let val = row[idx];
        if (val instanceof Date) {
          val = Utilities.formatDate(val, tz, "yyyy-MM-dd");
        }
        obj[h] = val;
      });
      return obj;
    });
}

function toCell(header, value) {
  if (value === undefined || value === null || value === "") return "";
  if (NUMBER_HEADERS.indexOf(header) !== -1) return Number(value) || 0;
  return "'" + value;
}

function writeRows(sheet, width, rows) {
  const oldLast = sheet.getLastRow();
  if (rows.length) sheet.getRange(2, 1, rows.length, width).setValues(rows);
  const extra = oldLast - 1 - rows.length;
  if (extra > 0) sheet.getRange(rows.length + 2, 1, extra, width).clearContent();
}

function writeSheetObjects(sheet, headers, records) {
  writeRows(sheet, headers.length, records.map(rec => headers.map(h => toCell(h, rec[h]))));
}

function jsonResponse(payload) {
  payload.version = API_VERSION;
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

function readDatabase(ss) {
  const db = {};
  COLLECTION_SHEETS.forEach(name => {
    db[name.toLowerCase()] = readSheetObjects(ss.getSheetByName(name), SHEETS_CONFIG[name]);
  });
  const settings = {};
  readSheetObjects(ss.getSheetByName("Settings"), SHEETS_CONFIG.Settings)
    .forEach(r => { if (r.key) settings[r.key] = r.value; });
  db.openingCash = Number(settings.openingCash || 0);
  db.openingUpi = Number(settings.openingUpi || 0);
  db.shopName = String(settings.shopName || "Shree Ji Mobile");
  db.shopPhone = String(settings.shopPhone || "");
  db.shopAddress = String(settings.shopAddress === undefined ? "Haryana, India" : settings.shopAddress);
  return db;
}

function doGet() {
  return jsonResponse({ ok: true, message: "Shree Ji Mobile API is running." });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(20000)) return jsonResponse({ ok: false, error: "Server busy, will retry." });
  try {
    const props = PropertiesService.getScriptProperties();
    const token = props.getProperty("SHOP_TOKEN");
    if (!token) return jsonResponse({ ok: false, error: "Set SHOP_TOKEN in Apps Script -> Project Settings -> Script properties." });
    const body = JSON.parse(e.postData.contents);
    if (body.token !== token) return jsonResponse({ ok: false, error: "Wrong shop password." });

    const ss = setupSheetsIfNeeded();
    const rev = Number(props.getProperty("REV") || 0);

    if (body.action === "pull") return jsonResponse({ ok: true, rev: rev, data: readDatabase(ss) });
    if (body.action !== "push") return jsonResponse({ ok: false, error: "Unknown action." });

    if (body.baseRev !== rev) return jsonResponse({ ok: false, conflict: true, rev: rev });

    const db = body.data;
    if (!db || !COLLECTION_SHEETS.every(n => Array.isArray(db[n.toLowerCase()]))) {
      return jsonResponse({ ok: false, error: "Incomplete data, nothing was changed." });
    }
    COLLECTION_SHEETS.forEach(name => {
      writeSheetObjects(ss.getSheetByName(name), SHEETS_CONFIG[name], db[name.toLowerCase()]);
    });
    const settings = [
      ["openingCash", Number(db.openingCash) || 0],
      ["openingUpi", Number(db.openingUpi) || 0],
      ["shopName", "'" + (db.shopName || "Shree Ji Mobile")],
      ["shopPhone", "'" + (db.shopPhone || "")],
      ["shopAddress", "'" + (db.shopAddress || "")],
      ["lastUpdated", "'" + new Date().toISOString()]
    ];
    writeRows(ss.getSheetByName("Settings"), 2, settings);
    SpreadsheetApp.flush();

    props.setProperty("REV", String(rev + 1));
    return jsonResponse({ ok: true, rev: rev + 1 });
  } catch (err) {
    return jsonResponse({ ok: false, error: err.toString() });
  } finally {
    lock.releaseLock();
  }
}
