/**
 * ============================================================================
 * SHREE JI MOBILE — GOOGLE SHEETS CLOUD BACKEND (Google Apps Script)
 * ============================================================================
 * How to deploy:
 * 1. Open Google Sheets (sheets.google.com) -> Create a new blank spreadsheet.
 * 2. Name it: "Shree Ji Mobile - Cloud Database"
 * 3. Go to Extensions -> Apps Script.
 * 4. Delete existing code in Code.gs and paste this ENTIRE file.
 * 5. Click Save (Ctrl+S), then click Deploy -> New deployment.
 * 6. Select type: "Web app"
 *    - Description: Shree Ji Mobile API
 *    - Execute as: Me (your Google account)
 *    - Who has access: Anyone (required so your browser app can reach it without OAuth popups; keep your URL private!)
 * 7. Click Deploy -> Authorize access -> Advanced -> Go to project (unsafe) -> Allow.
 * 8. Project Settings (gear icon) -> Script properties -> add SHOP_TOKEN = a long password of your choice.
 * 9. Copy the "Web App URL" (ends with /exec) and paste it inside the POS App -> Cloud Sync Settings!
 * ============================================================================
 */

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
    "amount", "payMode", "paidNow", "partyName", "notes"
  ],
  Repairs: [
    "id", "date", "customer", "phone", "deviceModel",
    "fault", "partsCost", "serviceCharge", "status", "payMode"
  ],
  Parties: [
    "id", "name", "type", "phone", "openingBal", "notes"
  ],
  Settings: [
    "key", "value"
  ]
};

function setupSheetsIfNeeded() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  Object.keys(SHEETS_CONFIG).forEach(sheetName => {
    let sheet = ss.getSheetByName(sheetName);
    if (!sheet) {
      sheet = ss.insertSheet(sheetName);
    }
    const headers = SHEETS_CONFIG[sheetName];
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
      sheet.getRange(1, 1, 1, headers.length)
        .setFontWeight("bold")
        .setBackground("#1E3A5F")
        .setFontColor("#FFFFFF");
      sheet.setFrozenRows(1);
    }
  });
  // Remove default "Sheet1" if empty and other sheets exist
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
  return data
    .filter(row => row.some(cell => cell !== "" && cell !== null))
    .map(row => {
      const obj = {};
      headers.forEach((h, idx) => {
        let val = row[idx];
        if (val instanceof Date) {
          val = Utilities.formatDate(val, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone(), "yyyy-MM-dd");
        }
        obj[h] = val;
      });
      return obj;
    });
}

const NUMBER_HEADERS = ["cost", "targetPrice", "soldPrice", "price", "openingQty", "minAlert", "qty", "amount", "paidNow", "partsCost", "serviceCharge", "openingBal"];

// Text is stored as text (keeps +91, leading zeros, IMEI and dates; blocks formulas)
function toCell(header, value) {
  if (value === undefined || value === null || value === "") return "";
  if (NUMBER_HEADERS.indexOf(header) !== -1) return Number(value) || 0;
  return "'" + value;
}

// Write the new rows first, then clear only the leftover rows, so a failure never leaves the sheet empty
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
  return ContentService
    .createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

const COLLECTION_SHEETS = ["Mobiles", "Accessories", "Ledger", "Repairs", "Parties"];

function readDatabase(ss) {
  const db = {};
  COLLECTION_SHEETS.forEach(name => {
    db[name.toLowerCase()] = readSheetObjects(ss.getSheetByName(name), SHEETS_CONFIG[name]);
  });
  const settings = {};
  readSheetObjects(ss.getSheetByName("Settings"), SHEETS_CONFIG.Settings)
    .forEach(r => { if (r.key) settings[r.key] = r.value; });
  db.openingCash = Number(settings.openingCash || 0);
  db.shopName = String(settings.shopName || "Shree Ji Mobile");
  db.shopPhone = String(settings.shopPhone || "");
  db.shopAddress = String(settings.shopAddress === undefined ? "Haryana, India" : settings.shopAddress);
  return db;
}

// No data is served over GET
function doGet() {
  return jsonResponse({ ok: true, message: "Shree Ji Mobile API is running." });
}

// All reading and writing: POST with the shop password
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

    // Another device saved after this one pulled: make it pull and merge again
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