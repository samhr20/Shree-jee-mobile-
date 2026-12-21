/**
 * ============================================================================
 * SHREE JI MOBILE — CLOUD POS & INVENTORY ENGINE (CLEAN PRODUCTION EDITION)
 * Zero Dummy Data | Automatic Real-Time Google Sheets Sync + Offline Queue
 * ============================================================================
 */

const STORAGE_KEY = "shree_ji_mobile_pos_clean_v1";
const CLOUD_URL_KEY = "shree_ji_mobile_gsheet_url";
const PENDING_SYNC_KEY = "shree_ji_mobile_pending_sync";
const TOKEN_KEY = "shree_ji_mobile_shop_token";
const BASE_KEY = "shree_ji_mobile_sync_base";
const DEVICE_KEY = "shree_ji_mobile_device_tag";
const SAFETY_KEY = "shree_ji_mobile_before_last_sync";
const COLLECTIONS = ["mobiles", "accessories", "ledger", "repairs", "parties", "emis"];
const SETTING_KEYS = ["shopName", "shopPhone", "shopAddress", "openingCash"];

const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const monthStartStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
};
const fmtINR = (n) => "₹" + Number(n || 0).toLocaleString("en-IN");

// Clean Initial State — Zero Dummy Data
function getEmptyData() {
  return {
    shopName: "Shree Ji Mobile",
    shopPhone: "",
    shopAddress: "Haryana, India",
    openingCash: 0,
    mobiles: [],
    accessories: [],
    ledger: [],
    repairs: [],
    parties: [],
    emis: []
  };
}

const NUMBER_FIELDS = ["cost", "targetPrice", "soldPrice", "price", "openingQty", "minAlert", "qty", "amount", "paidNow", "cashPaid", "upiPaid", "partsCost", "serviceCharge", "openingBal", "emiPaid", "extraIncome", "charge", "principal", "interest", "months"];
let localReadFailed = false;
let db = loadLocalCache();
let activeFromDate = todayStr();
let activeToDate = todayStr();
let isSyncingNow = false;
let syncQueued = false;

function loadLocalCache() {
  const raw = localStorage.getItem(STORAGE_KEY);
  try {
    if (raw) return normalizeData(JSON.parse(raw));
    // Storage has no data: forget the sync history so nothing gets "deleted" in the Sheet
    localStorage.removeItem(BASE_KEY);
  } catch (e) {
    console.error("Could not read saved data", e);
    localReadFailed = true;
    localStorage.setItem(STORAGE_KEY + "_unreadable", raw);
    localStorage.removeItem(BASE_KEY);
  }
  return getEmptyData();
}

// ============================================================================
// HELPERS
// ============================================================================

// Same shape and types for local, Sheet and backup data
function normalizeData(d) {
  const out = Object.assign(getEmptyData(), d || {});
  COLLECTIONS.forEach(name => {
    out[name] = (Array.isArray(out[name]) ? out[name] : []).map(rec => {
      const clean = {};
      Object.keys(rec).sort().forEach(k => {
        const v = rec[k];
        clean[k] = NUMBER_FIELDS.includes(k) ? Number(v || 0) : String(v === null || v === undefined ? "" : v);
      });
      return clean;
    });
  });
  out.ledger.forEach((t, i) => {
    let cash = t.cashPaid || 0, upi = t.upiPaid || 0;
    if (cash + upi !== (t.paidNow || 0)) {
      upi = t.payMode === "UPI / Bank" ? (t.paidNow || 0) : 0;
      cash = (t.paidNow || 0) - upi;
    }
    const full = Object.assign({ emiId: "", emiPaid: 0, extraIncome: 0, charge: 0 }, t, { cashPaid: cash, upiPaid: upi });
    out.ledger[i] = Object.keys(full).sort().reduce((o, k) => { o[k] = full[k]; return o; }, {});
  });
  SETTING_KEYS.forEach(k => { out[k] = k === "openingCash" ? Number(out[k] || 0) : String(out[k] === null || out[k] === undefined ? "" : out[k]); });
  return out;
}

// Makes user text safe inside HTML
function esc(v) {
  return String(v === null || v === undefined ? "" : v)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

const nameKey = (n) => String(n || "").trim().replace(/\s+/g, " ").toLowerCase();
const randomTag = (len) => Math.random().toString(36).slice(2, 2 + len).padEnd(len, "0").toUpperCase();

function newId(prefix) {
  return prefix + Date.now().toString(36).toUpperCase() + randomTag(3);
}

// Short readable IDs; the device tag stops two devices creating the same ID
function nextItemId(prefix, list, pad) {
  let tag = localStorage.getItem(DEVICE_KEY);
  if (!tag) { tag = randomTag(2); localStorage.setItem(DEVICE_KEY, tag); }
  const max = list.reduce((m, x) => {
    const hit = String(x.id).match(new RegExp("^" + prefix + "(\\d+)"));
    return hit ? Math.max(m, Number(hit[1])) : m;
  }, 0);
  return `${prefix}${String(max + 1).padStart(pad, "0")}-${tag}`;
}

// ============================================================================
// GOOGLE SHEETS SYNC: always PULL -> MERGE -> PUSH (never blind overwrite)
// ============================================================================
function getCloudUrl() {
  return (localStorage.getItem(CLOUD_URL_KEY) || "").trim();
}
function getToken() {
  return (localStorage.getItem(TOKEN_KEY) || "").trim();
}
function hasPendingSync() {
  return localStorage.getItem(PENDING_SYNC_KEY) === "1";
}
function setPendingSync(flag) {
  if (flag) localStorage.setItem(PENDING_SYNC_KEY, "1");
  else localStorage.removeItem(PENDING_SYNC_KEY);
}

function updateSyncBadge(state, text, subtext) {
  const dot = document.getElementById("syncDot");
  const st = document.getElementById("syncStatusText");
  const sub = document.getElementById("lastSyncTime");
  if (!dot) return;
  dot.className = "dot " + state;
  document.getElementById("mobileDot").className = "dot " + state;
  st.textContent = text;
  if (subtext) sub.textContent = subtext;
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// Three-way merge. base = what this device and the Sheet agreed on last time.
// A record changed or deleted here wins; otherwise the Sheet's version is used.
function mergeData(base, local, remote) {
  const out = {};
  SETTING_KEYS.forEach(k => {
    const changedHere = base ? !same(local[k], base[k]) : !same(local[k], getEmptyData()[k]);
    out[k] = changedHere ? local[k] : remote[k];
  });
  COLLECTIONS.forEach(name => {
    const toMap = list => new Map((list || []).map(x => [x.id, x]));
    const b = toMap(base && base[name]), l = toMap(local[name]), r = toMap(remote[name]);
    const ids = new Set([...r.keys(), ...l.keys()]);
    out[name] = [];
    ids.forEach(id => {
      const bv = b.get(id), lv = l.get(id), rv = r.get(id);
      let pick;
      if (!bv) pick = lv || rv;                       // new record
      else if (!lv) pick = undefined;                 // deleted here
      else if (!same(lv, bv)) pick = lv;              // edited here
      else pick = rv;                                 // unchanged here: Sheet decides (incl. deletion)
      if (pick) out[name].push(pick);
    });
  });
  return out;
}

function loadBase() {
  try {
    const saved = JSON.parse(localStorage.getItem(BASE_KEY));
    // A base belongs to one Sheet only
    if (!saved || saved.url !== getCloudUrl()) return null;
    saved.data = normalizeData(saved.data);
    return saved;
  } catch (e) {
    return null;
  }
}

async function callCloud(payload) {
  const res = await fetch(getCloudUrl(), {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify(Object.assign({ token: getToken() }, payload))
  });
  const json = await res.json();
  if (!json.ok && !json.conflict) throw new Error(json.error || "Unknown error");
  if (typeof json.rev !== "number" || json.version !== 3) throw new Error("Apps Script is old. Paste the new GoogleAppsScript.gs and deploy a new version.");
  return json;
}

async function runSync() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const pulled = await callCloud({ action: "pull" });
    const remote = normalizeData(pulled.data);
    const snapshot = normalizeData(db);
    let saved = loadBase();
    const remoteEmpty = COLLECTIONS.every(n => remote[n].length === 0);
    // An empty Sheet nobody synced to since (new or hand-cleared) must not delete local records
    if (saved && remoteEmpty && (pulled.rev === 0 || pulled.rev <= saved.rev)) saved = null;

    const merged = mergeData(saved && saved.data, snapshot, remote);
    let rev = pulled.rev;
    if (!same(merged, remote)) {
      const pushed = await callCloud({ action: "push", baseRev: pulled.rev, data: merged });
      if (pushed.conflict) continue;                 // another device saved in between
      rev = pushed.rev;
    }

    // Anything typed while we were talking to the server is kept
    const current = normalizeData(db);
    const next = mergeData(snapshot, current, merged);
    if (!same(next, current)) {
      localStorage.setItem(SAFETY_KEY, JSON.stringify(current));
      db = next;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
      renderAll();
    }
    localStorage.setItem(BASE_KEY, JSON.stringify({ url: getCloudUrl(), rev, data: merged }));
    if (same(next, merged)) return true;
  }
  return false;
}

async function triggerAutoPush(silent = true) {
  if (localReadFailed) {
    updateSyncBadge("offline", "Sync stopped", "Saved data on this device could not be read");
    return false;
  }
  if (!getCloudUrl() || !getToken()) {
    updateSyncBadge("offline", "Not Connected", "Add URL & password in Google Sheet tab");
    if (!silent) showCloudMsg("Please enter the Web App URL and the shop password first.", true);
    return false;
  }
  if (isSyncingNow) {
    syncQueued = true;
    return false;
  }

  isSyncingNow = true;
  updateSyncBadge("syncing", "Syncing with Google Sheet...", "Please wait...");
  let ok = false;
  try {
    ok = await runSync();
    setPendingSync(!ok);
    const timeLabel = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    if (ok) updateSyncBadge("online", "Synced with Google Sheet", "Saved at " + timeLabel);
    else updateSyncBadge("offline", "Waiting to Sync (Saved Locally)", "Will retry shortly");
    if (ok && !silent) showCloudMsg("Synced. This device and the Google Sheet match.", false);
  } catch (err) {
    updateSyncBadge("offline", "Waiting to Sync (Saved Locally)", err.message);
    if (!silent) showCloudMsg("Sync failed (will auto-retry): " + err.message, true);
  } finally {
    isSyncingNow = false;
    if (syncQueued) {
      syncQueued = false;
      triggerAutoPush(true);
    }
  }
  return ok;
}

// Every add/edit/delete saves locally first, then syncs
async function saveState() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(db));
  setPendingSync(true);
  renderAll();
  if (getCloudUrl()) await triggerAutoPush(true);
}

async function manualSyncNow() {
  if (!getCloudUrl() || !getToken()) {
    switchTab("cloud");
    return;
  }
  await triggerAutoPush(false);
}

async function saveAndTestCloudUrl() {
  const url = document.getElementById("googleScriptUrlInput").value.trim();
  const token = document.getElementById("shopTokenInput").value.trim();
  if (!url.startsWith("https://script.google.com/")) {
    showCloudMsg("Please enter a valid Google Apps Script URL starting with https://script.google.com/", true);
    return;
  }
  if (!token) {
    showCloudMsg("Please enter the shop password (same as SHOP_TOKEN in Apps Script).", true);
    return;
  }
  localStorage.setItem(CLOUD_URL_KEY, url);
  localStorage.setItem(TOKEN_KEY, token);
  await triggerAutoPush(false);
}

function showCloudMsg(msg, isError) {
  const box = document.getElementById("cloudTestMessage");
  box.textContent = msg;
  box.className = "alert-box" + (isError ? " error" : "");
}

// Retry unsent changes every 15s; fetch other devices' entries every 60s
setInterval(() => {
  if (hasPendingSync() && getCloudUrl() && getToken() && !isSyncingNow) triggerAutoPush(true);
}, 15000);
setInterval(() => {
  if (getCloudUrl() && getToken() && !isSyncingNow) triggerAutoPush(true);
}, 60000);

window.addEventListener("online", () => {
  if (getCloudUrl()) triggerAutoPush(true);
});

window.addEventListener("beforeunload", (e) => {
  if (isSyncingNow || (hasPendingSync() && getCloudUrl())) {
    e.preventDefault();
    e.returnValue = "Data is still syncing to Google Sheets.";
  }
});

// ============================================================================
// ACCOUNTING CALCULATIONS
// ============================================================================
const INCOME_CATS = ["Mobile Sale", "Accessory Sale", "Repair / Service", "Other Income"];
const EMI_CATS = ["EMI Received", "Finance Received"];
const SETTLEMENT_CATS = ["Credit Received (Customer)", "Credit Paid (Supplier)", ...EMI_CATS];

function getTxnType(cat) {
  if (INCOME_CATS.includes(cat)) return "Income";
  if (SETTLEMENT_CATS.includes(cat)) return "Settlement";
  return "Expense";
}

function getTxnCost(txn) {
  if (getTxnType(txn.category) !== "Income") return 0;
  if (txn.category === "Mobile Sale") {
    const m = db.mobiles.find(x => x.id === txn.itemId);
    return m ? Number(m.cost || 0) : 0;
  }
  if (txn.category === "Accessory Sale") {
    const a = db.accessories.find(x => x.id === txn.itemId);
    return a ? Number(a.cost || 0) * Number(txn.qty || 1) : 0;
  }
  if (txn.category === "Repair / Service" && txn.itemId) {
    const r = db.repairs.find(x => x.id === txn.itemId);
    return r ? Number(r.partsCost || 0) : 0;
  }
  return 0;
}

function getAccessoryStats(acc) {
  const restocked = db.ledger
    .filter(t => t.category === "Stock Purchase (Accessories)" && t.itemId === acc.id)
    .reduce((s, t) => s + Number(t.qty || 0), 0);
  const sold = db.ledger
    .filter(t => getTxnType(t.category) === "Income" && t.itemId === acc.id)
    .reduce((s, t) => s + Number(t.qty || 0), 0);
  const current = Number(acc.openingQty || 0) + restocked - sold;
  return { restocked, sold, current, value: Math.max(0, current) * Number(acc.cost || 0) };
}

// ============================================================================
// NAVIGATION & DATE FILTERS
// ============================================================================
function toggleMenu(open) {
  const isOpen = document.body.classList.toggle("menu-open", open);
  document.getElementById("menuBtn").setAttribute("aria-expanded", isOpen);
}
document.addEventListener("keydown", (e) => { if (e.key !== "Escape") return;
  toggleMenu(false);
  toggleActions(false); });

function toggleActions(open) {
  const isOpen = document.body.classList.toggle("fab-open", open);
  document.getElementById("fab").setAttribute("aria-expanded", isOpen);
}

function switchTab(tabId) {
  toggleMenu(false);
  toggleActions(false);
  document.querySelectorAll(".nav-btn").forEach(b => b.classList.toggle("active", b.dataset.tab === tabId));
  document.querySelectorAll(".tab-panel").forEach(p => p.classList.toggle("active", p.id === "tab-" + tabId));
  const titles = {
    dashboard: ["Dashboard & P&L", "Filter by single date or any custom date range"],
    ledger: ["Daily Ledger", "All sales, expenses, stock purchases, and credit settlements"],
    mobiles: ["Mobile Inventory", "Switch status to Sold anytime — Sold Date fills automatically"],
    accessories: ["Accessories Stock", "Live stock auto-updates on every purchase and sale"],
    repairs: ["Repair Job Cards", "Track customer devices, parts cost, and repair profit"],
    khata: ["Credit Ledger", "Customer receivables and supplier payables"],
    emi: ["EMI & Finance", "Monthly instalments and finance company payments"],
    cloud: ["Google Sheet & Backup", "Auto-sync status, shop settings, and backup"]
  };
  document.getElementById("pageTitle").textContent = titles[tabId][0];
  document.getElementById("pageSubtitle").textContent = titles[tabId][1];
}

document.getElementById("navMenu").addEventListener("click", (e) => {
  if (e.target.dataset.tab) switchTab(e.target.dataset.tab);
});

function setDatePreset(preset, btnEl) {
  document.querySelectorAll(".chip").forEach(c => c.classList.remove("active"));
  document.querySelector(".filter-bar").classList.remove("custom-open");
  if (btnEl) btnEl.classList.add("active");
  const today = todayStr();
  if (preset === "today") {
    activeFromDate = today;
    activeToDate = today;
    document.getElementById("filterSingleDate").value = today;
  } else if (preset === "7days") {
    const d = new Date(); d.setDate(d.getDate() - 6);
    activeFromDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    activeToDate = today;
    document.getElementById("filterSingleDate").value = "";
  } else if (preset === "month") {
    activeFromDate = monthStartStr();
    activeToDate = today;
    document.getElementById("filterSingleDate").value = "";
  } else {
    activeFromDate = "2000-01-01";
    activeToDate = "2099-12-31";
    document.getElementById("filterSingleDate").value = "";
  }
  document.getElementById("filterFromDate").value = activeFromDate === "2000-01-01" ? "" : activeFromDate;
  document.getElementById("filterToDate").value = activeToDate === "2099-12-31" ? "" : activeToDate;
  renderDashboard();
}

function onSingleDateChange() {
  const d = document.getElementById("filterSingleDate").value;
  if (!d) return;
  document.querySelectorAll(".chip").forEach(c => c.classList.remove("active"));
  activeFromDate = d;
  activeToDate = d;
  document.getElementById("filterFromDate").value = d;
  document.getElementById("filterToDate").value = d;
  renderDashboard();
}

function onRangeDateChange() {
  const f = document.getElementById("filterFromDate").value;
  const t = document.getElementById("filterToDate").value;
  document.querySelectorAll(".chip").forEach(c => c.classList.remove("active"));
  document.getElementById("filterSingleDate").value = "";
  activeFromDate = f || "2000-01-01";
  activeToDate = t || "2099-12-31";
  renderDashboard();
}

// ============================================================================
// RENDER FUNCTIONS
// ============================================================================
function renderAll() {
  document.getElementById("sidebarShopName").textContent = db.shopName || "Shree Ji Mobile";
  document.getElementById("mobileShopName").textContent = db.shopName || "Shree Ji Mobile";
  const fill = (id, value) => {
    const el = document.getElementById(id);
    if (el !== document.activeElement) el.value = value;
  };
  fill("googleScriptUrlInput", getCloudUrl());
  fill("shopTokenInput", getToken());
  fill("settingShopName", db.shopName || "");
  fill("settingShopPhone", db.shopPhone || "");
  fill("settingShopAddress", db.shopAddress || "");
  fill("settingOpeningCash", db.openingCash || 0);

  renderDashboard();
  renderLedger();
  renderMobiles();
  renderAccessories();
  renderRepairs();
  renderKhata();
  renderEmis();
}

function renderDashboard() {
  const txns = db.ledger.filter(t => t.date >= activeFromDate && t.date <= activeToDate);
  const emiExtra = txns.reduce((s, t) => s + Number(t.extraIncome || 0), 0);
  const charges = txns.reduce((s, t) => s + Number(t.charge || 0), 0);
  const revenue = txns.filter(t => getTxnType(t.category) === "Income").reduce((s, t) => s + Number(t.amount || 0), 0) + emiExtra;
  const cogs = txns.filter(t => getTxnType(t.category) === "Income").reduce((s, t) => s + getTxnCost(t), 0);
  const grossProfit = revenue - cogs;
  const opEx = txns.filter(t => getTxnType(t.category) === "Expense" && !t.category.startsWith("Stock Purchase") && t.category !== "Owner Withdrawal")
                   .reduce((s, t) => s + Number(t.amount || 0), 0) + charges;
  const netProfit = grossProfit - opEx;

  document.getElementById("dashboardKpis").innerHTML = `
    <div class="kpi-card"><div class="label">Period Revenue</div><div class="value">${fmtINR(revenue)}</div></div>
    <div class="kpi-card"><div class="label">Cost of Goods (COGS)</div><div class="value">${fmtINR(cogs)}</div></div>
    <div class="kpi-card green"><div class="label">Gross Profit</div><div class="value">${fmtINR(grossProfit)}</div></div>
    <div class="kpi-card"><div class="label">Operating Expenses</div><div class="value">${fmtINR(opEx)}</div></div>
    <div class="kpi-card ${netProfit >= 0 ? "green" : "red"}"><div class="label">Net Profit</div><div class="value">${fmtINR(netProfit)}</div></div>
  `;

  // Category Breakdown
  const cats = ["Mobile Sale", "Accessory Sale", "Repair / Service", "Other Income", "Stock Purchase (Accessories)", "Stock Purchase (Mobile)", "Shop Rent", "Electricity Bill", "Staff Salary", "Refreshments & Tea", "Transport & Courier", "Other Expense", "Owner Withdrawal"];
  let bHtml = `<thead><tr><th>Category</th><th style="text-align:right">Total (₹)</th></tr></thead><tbody>`;
  let hasAnyRow = false;
  cats.forEach(c => {
    const sum = txns.filter(t => t.category === c).reduce((s, t) => s + Number(t.amount || 0), 0);
    if (sum > 0) {
      hasAnyRow = true;
      bHtml += `<tr><td>${c}</td><td style="text-align:right;font-weight:600">${fmtINR(sum)}</td></tr>`;
    }
  });
  [["EMI Interest / Late Fee", emiExtra], ["Finance / Card Charges", charges]].forEach(([label, sum]) => {
    if (sum > 0) {
      hasAnyRow = true;
      bHtml += `<tr><td>${label}</td><td style="text-align:right;font-weight:600">${fmtINR(sum)}</td></tr>`;
    }
  });
  if (!hasAnyRow) {
    bHtml += `<tr><td colspan="2" style="text-align:center;color:#64748b;padding:18px;">No transactions recorded in selected date range yet.</td></tr>`;
  }
  bHtml += `</tbody>`;
  document.getElementById("periodBreakdownTable").innerHTML = bHtml;

  // Live Overall Cash, UPI, Stock & Khata
  let cashDrawer = Number(db.openingCash || 0);
  let upiBank = 0;
  db.ledger.forEach(t => {
    const type = getTxnType(t.category);
    const hasSplit = t.cashPaid !== undefined;
    const upi = hasSplit ? Number(t.upiPaid || 0) : (t.payMode === "UPI / Bank" ? Number(t.paidNow || 0) : 0);
    const cash = Number(t.paidNow || 0) - upi;
    if (type === "Income" || t.category === "Credit Received (Customer)" || EMI_CATS.includes(t.category)) {
      cashDrawer += cash;
      upiBank += upi - Number(t.charge || 0);
    } else if (type === "Expense" || t.category === "Credit Paid (Supplier)") {
      cashDrawer -= cash;
      upiBank -= upi;
    }
  });

  const inStockMobiles = db.mobiles.filter(m => m.status === "In Stock");
  const mobStockVal = inStockMobiles.reduce((s, m) => s + Number(m.cost || 0), 0);
  const accStockVal = db.accessories.reduce((s, a) => s + getAccessoryStats(a).value, 0);

  let custDue = 0, suppDue = 0;
  uniqueParties().forEach(p => {
    const net = getPartyBalance(p);
    if (p.type === "Customer") custDue += Math.max(0, net);
    else suppDue += Math.max(0, net);
  });

  let financeDue = 0, shopEmiDue = 0, dueCount = 0, dueAmount = 0;
  db.emis.forEach(e => {
    const st = getEmiStatus(e);
    if (e.type === "Finance") financeDue += st.pending;
    else shopEmiDue += st.pending;
    if (st.dueNow > 0) { dueCount++; dueAmount += st.dueNow; }
  });

  // Today's position, shown first (not affected by the date filter)
  document.getElementById("heroKpis").innerHTML = [
    ["Cash in Drawer", fmtINR(cashDrawer), ""],
    ["UPI / Bank Balance", fmtINR(upiBank), ""],
    ["To Collect (Credit)", fmtINR(custDue), ""],
    [`Instalments Due (${dueCount})`, fmtINR(dueAmount), dueCount ? "alert" : ""]
  ].map(([label, value, cls]) => `<div class="hero-card ${cls}"><div class="label">${label}</div><div class="value">${value}</div></div>`).join("");

  document.getElementById("livePositionTable").innerHTML = `
    <tbody>
      <tr><td>Mobiles in Stock (${inStockMobiles.length} pcs)</td><td style="text-align:right;font-weight:600">${fmtINR(mobStockVal)}</td></tr>
      <tr><td>Accessories Stock Value</td><td style="text-align:right;font-weight:600">${fmtINR(accStockVal)}</td></tr>
      <tr><td>Supplier Payables</td><td style="text-align:right;color:#dc2626;font-weight:700">${fmtINR(suppDue)}</td></tr>
      <tr><td>Due from Finance Companies</td><td style="text-align:right;font-weight:700">${fmtINR(financeDue)}</td></tr>
      <tr><td>Due from Shop EMI</td><td style="text-align:right;font-weight:700">${fmtINR(shopEmiDue)}</td></tr>
    </tbody>
  `;
}

function renderLedger() {
  const q = document.getElementById("ledgerSearch").value.toLowerCase();
  const tf = document.getElementById("ledgerTypeFilter").value;
  const rows = [...db.ledger].reverse().filter(t => {
    const type = getTxnType(t.category);
    if (tf !== "ALL" && type !== tf) return false;
    return [t.date, t.category, t.itemId, t.partyName, t.notes].join(" ").toLowerCase().includes(q);
  });

  if (rows.length === 0) {
    document.getElementById("ledgerBody").innerHTML = `<tr><td colspan="11" style="text-align:center;color:#64748b;padding:24px;">No entries yet. Click <strong>+ New Sale / Entry</strong> above to add your first entry.</td></tr>`;
    return;
  }

  document.getElementById("ledgerBody").innerHTML = rows.map(t => {
    const type = getTxnType(t.category);
    const cost = getTxnCost(t);
    const profit = type === "Income" ? Number(t.amount) - cost - Number(t.charge || 0)
      : EMI_CATS.includes(t.category) ? Number(t.extraIncome || 0) - Number(t.charge || 0) : null;
    const due = Math.max(0, Number(t.amount || 0) - Number(t.paidNow || 0));
    return `
      <tr>
        <td>${esc(t.date)}</td>
        <td><strong>${esc(t.category)}</strong><br><small style="color:#64748b">${esc(t.notes || "")}</small></td>
        <td>${esc(t.itemId || "-")}</td>
        <td>${t.qty || "-"}</td>
        <td><strong>${fmtINR(t.amount)}</strong></td>
        <td>${esc(paidText(t))}</td>
        <td>${fmtINR(t.paidNow)}</td>
        <td>${t.emiId && type === "Income" ? `<span class="badge badge-amber">EMI</span>` : due > 0 ? `<span class="badge badge-red">${fmtINR(due)}</span>` : "₹0"}</td>
        <td>${esc(t.partyName || "-")}</td>
        <td>${profit !== null ? `<span class="badge ${profit >= 0 ? "badge-green" : "badge-red"}">${fmtINR(profit)}</span>` : "-"}</td>
        <td>
          ${type === "Income" || t.category === "EMI Received" ? `<button class="btn btn-sm btn-outline" onclick="showReceipt('${esc(t.id)}')">🧾 Bill</button>` : ""}
          <button class="btn btn-sm btn-danger" onclick="deleteLedger('${esc(t.id)}')">🗑️</button>
        </td>
      </tr>
    `;
  }).join("");
}

function renderMobiles() {
  const q = document.getElementById("mobileSearch").value.toLowerCase();
  const sf = document.getElementById("mobileStatusFilter").value;
  const rows = db.mobiles.filter(m => {
    if (sf !== "ALL" && m.status !== sf) return false;
    return [m.id, m.model, m.imei, m.supplier, m.customer].join(" ").toLowerCase().includes(q);
  });

  if (rows.length === 0) {
    document.getElementById("mobilesBody").innerHTML = `<tr><td colspan="11" style="text-align:center;color:#64748b;padding:24px;">No mobiles in inventory yet. Click <strong>+ Add New Mobile</strong> to start adding stock.</td></tr>`;
    return;
  }

  document.getElementById("mobilesBody").innerHTML = rows.map(m => {
    const profit = m.status === "Sold" ? Number(m.soldPrice || 0) - Number(m.cost || 0) : null;
    return `
      <tr>
        <td><strong>${esc(m.id)}</strong></td>
        <td><strong>${esc(m.model)}</strong><br><small style="color:#64748b">From: ${esc(m.supplier || "-")}</small></td>
        <td>${esc(m.imei || "-")}</td>
        <td>${m.purchaseDate || "-"}</td>
        <td>${fmtINR(m.cost)}</td>
        <td>${fmtINR(m.targetPrice)}</td>
        <td>
          <select class="status-select ${m.status === "Sold" ? "sold" : "in-stock"}" onchange="quickToggleMobileStatus('${esc(m.id)}', this.value)">
            <option value="In Stock" ${m.status === "In Stock" ? "selected" : ""}>In Stock</option>
            <option value="Sold" ${m.status === "Sold" ? "selected" : ""}>Sold</option>
          </select>
        </td>
        <td>${m.status === "Sold" ? fmtINR(m.soldPrice) : "-"}</td>
        <td>${profit !== null ? `<span class="badge ${profit >= 0 ? "badge-green" : "badge-red"}">${fmtINR(profit)}</span>` : "-"}</td>
        <td>${m.soldDate || "-"}</td>
        <td>
          ${m.status === "In Stock" ? `<button class="btn btn-sm btn-primary" onclick="openSellMobileModal('${esc(m.id)}')">Sell Now</button>` : ""}
          <button class="btn btn-sm btn-outline" onclick="openMobileModal('${esc(m.id)}')">Edit</button>
        </td>
      </tr>
    `;
  }).join("");
}

function renderAccessories() {
  const q = document.getElementById("accSearch").value.toLowerCase();
  const rows = db.accessories.filter(a => [a.id, a.name].join(" ").toLowerCase().includes(q));

  if (rows.length === 0) {
    document.getElementById("accessoriesBody").innerHTML = `<tr><td colspan="11" style="text-align:center;color:#64748b;padding:24px;">No accessories added yet. Click <strong>+ Add Accessory Item</strong> to add cables, covers, chargers, etc.</td></tr>`;
    return;
  }

  document.getElementById("accessoriesBody").innerHTML = rows.map(a => {
    const st = getAccessoryStats(a);
    const isLow = st.current <= Number(a.minAlert || 0);
    return `
      <tr>
        <td><strong>${esc(a.id)}</strong></td>
        <td><strong>${esc(a.name)}</strong></td>
        <td>${fmtINR(a.cost)}</td>
        <td>${fmtINR(a.price)}</td>
        <td>${Number(a.openingQty || 0)}</td>
        <td>+${st.restocked}</td>
        <td>-${st.sold}</td>
        <td><strong>${st.current}</strong></td>
        <td>${fmtINR(st.value)}</td>
        <td><span class="badge ${isLow ? "badge-red" : "badge-green"}">${isLow ? "Low Stock" : "In Stock"}</span></td>
        <td><button class="btn btn-sm btn-outline" onclick="openRestockModal('${esc(a.id)}')">+ Re-stock</button></td>
      </tr>
    `;
  }).join("");
}

function renderRepairs() {
  const q = document.getElementById("repairSearch").value.toLowerCase();
  const sf = document.getElementById("repairStatusFilter").value;
  const rows = [...db.repairs].reverse().filter(r => {
    if (sf !== "ALL" && r.status !== sf) return false;
    return [r.id, r.customer, r.phone, r.deviceModel, r.fault].join(" ").toLowerCase().includes(q);
  });

  if (rows.length === 0) {
    document.getElementById("repairsBody").innerHTML = `<tr><td colspan="9" style="text-align:center;color:#64748b;padding:24px;">No repair jobs yet. Click <strong>+ New Repair Job</strong> to create one.</td></tr>`;
    return;
  }

  document.getElementById("repairsBody").innerHTML = rows.map(r => {
    const profit = Number(r.serviceCharge || 0) - Number(r.partsCost || 0);
    return `
      <tr>
        <td><strong>${esc(r.id)}</strong></td>
        <td>${esc(r.date)}</td>
        <td><strong>${esc(r.customer)}</strong><br><small>${esc(r.phone || "")}</small></td>
        <td><strong>${esc(r.deviceModel)}</strong> ${r.fault ? "— " + esc(r.fault) : ""}</td>
        <td>${fmtINR(r.partsCost)}</td>
        <td><strong>${fmtINR(r.serviceCharge)}</strong></td>
        <td><span class="badge badge-green">${fmtINR(profit)}</span></td>
        <td><span class="badge ${r.status === "Delivered" ? "badge-green" : "badge-amber"}">${esc(r.status)}</span></td>
        <td>
          ${r.status === "Pending" ? `<button class="btn btn-sm btn-outline" onclick="markRepairReady('${esc(r.id)}')">Ready</button>` : ""}
          ${r.status !== "Delivered" ? `<button class="btn btn-sm btn-outline" onclick="openRepairModal('${esc(r.id)}')">Edit</button>
          <button class="btn btn-sm btn-primary" onclick="openDeliverModal('${esc(r.id)}')">Deliver &amp; Bill</button>` : "✅ Done"}
        </td>
      </tr>
    `;
  }).join("");
}

function uniqueParties() {
  const seen = new Map();
  db.parties.forEach(p => {
    const k = p.type + "|" + nameKey(p.name);
    if (!seen.has(k)) seen.set(k, Object.assign({}, p));
    else seen.get(k).openingBal = Number(seen.get(k).openingBal || 0) + Number(p.openingBal || 0);
  });
  return [...seen.values()];
}

// Customer account = sales side; Supplier account = purchase/expense side
function getPartyTotals(party) {
  const isSupplier = party.type === "Supplier";
  const mine = db.ledger.filter(t => nameKey(t.partyName) === nameKey(party.name));
  const newCredit = mine
    .filter(t => getTxnType(t.category) === (isSupplier ? "Expense" : "Income") && !t.emiId)
    .reduce((s, t) => s + Math.max(0, Number(t.amount || 0) - Number(t.paidNow || 0)), 0);
  const settled = mine
    .filter(t => t.category === (isSupplier ? "Credit Paid (Supplier)" : "Credit Received (Customer)"))
    .reduce((s, t) => s + Number(t.paidNow || 0), 0);
  return { newCredit, settled, due: Number(party.openingBal || 0) + newCredit - settled };
}

function getPartyBalance(party) {
  return getPartyTotals(party).due;
}

function renderKhata() {
  const q = document.getElementById("khataSearch").value.toLowerCase();
  const tf = document.getElementById("khataTypeFilter").value;
  const rows = uniqueParties().filter(p => {
    if (tf !== "ALL" && p.type !== tf) return false;
    return [p.name, p.phone, p.notes].join(" ").toLowerCase().includes(q);
  });

  if (rows.length === 0) {
    document.getElementById("khataBody").innerHTML = `<tr><td colspan="9" style="text-align:center;color:#64748b;padding:24px;">No credit accounts yet. Add a party or record a credit sale/purchase.</td></tr>`;
    return;
  }

  document.getElementById("khataBody").innerHTML = rows.map(p => {
    const { newCredit, settled, due } = getPartyTotals(p);

    return `
      <tr>
        <td><strong>${esc(p.name)}</strong></td>
        <td>${esc(p.type)}</td>
        <td>${esc(p.phone || "-")}</td>
        <td>${fmtINR(p.openingBal)}</td>
        <td>${fmtINR(newCredit)}</td>
        <td>${fmtINR(settled)}</td>
        <td><strong>${fmtINR(due)}</strong></td>
        <td><span class="badge ${due > 0 ? "badge-red" : "badge-green"}">${due > 0 ? (p.type === "Supplier" ? "To Pay" : "To Collect") : due < 0 ? "Advance" : "Settled"}</span></td>
        <td><button class="btn btn-sm btn-primary" onclick="openSettleModal('${esc(p.id)}')">Settle Payment</button></td>
      </tr>
    `;
  }).join("");
}

// ============================================================================
// ACTIONS & MODALS
// ============================================================================
function openModal(title, bodyHtml) {
  document.getElementById("modalTitle").textContent = title;
  document.getElementById("modalBody").innerHTML = bodyHtml;
  document.getElementById("modalBackdrop").classList.remove("hidden");
}
function closeModal() {
  document.getElementById("modalBackdrop").classList.add("hidden");
}

// Status changes always go through the ledger so cash and revenue stay correct
function quickToggleMobileStatus(id, newStatus) {
  const m = db.mobiles.find(x => x.id === id);
  if (!m || m.status === newStatus) return;
  if (newStatus === "Sold") {
    renderMobiles();
    openSellMobileModal(id);
    return;
  }
  const sale = db.ledger.find(t => t.category === "Mobile Sale" && t.itemId === id);
  if (sale && hasEmiReceipts(sale.emiId)) {
    alert("EMI payments are recorded for this sale. Delete those ledger entries first.");
    return renderMobiles();
  }
  if (!confirm("Sale return? The sale entry for this mobile will be deleted.")) return renderMobiles();
  if (sale && sale.emiId) db.emis = db.emis.filter(e => e.id !== sale.emiId);
  db.ledger = db.ledger.filter(t => !(t.category === "Mobile Sale" && t.itemId === id));
  markMobileInStock(m);
  saveState();
}

function markMobileInStock(m) {
  m.status = "In Stock";
  m.soldDate = "";
  m.soldPrice = 0;
  m.customer = "";
}

// Cash and UPI boxes used on every payment screen. Whatever is left unpaid is udhaar.
function payFields(p, amountId, total) {
  return `
    <div class="form-row-2">
      <div class="form-group"><label>Cash (₹)</label><input type="number" id="${p}Cash" value="${esc(total)}" oninput="showDue('${p}','${amountId}')" /></div>
      <div class="form-group"><label>UPI / Bank (₹)</label><input type="number" id="${p}Upi" value="0" oninput="onUpiInput('${p}','${amountId}')" /></div>
    </div>
    <p class="muted-text" id="${p}Due"></p>`;
}

function showDue(p, amountId) {
  const num = id => Number(document.getElementById(id).value || 0);
  const due = num(amountId) - num(p + "Cash") - num(p + "Upi");
  document.getElementById(p + "Due").textContent =
    due > 0 ? `${["Finance", "Shop"].includes(payType(p)) ? "EMI amount" : "Due"}: ${fmtINR(due)}` : due < 0 ? `${fmtINR(-due)} extra entered` : "";
}

// Typing the UPI part fills the rest as cash
function onUpiInput(p, amountId) {
  const num = id => Number(document.getElementById(id).value || 0);
  document.getElementById(p + "Cash").value = Math.max(0, num(amountId) - num(p + "Upi"));
  showDue(p, amountId);
}

// New total: start as fully cash
function fillPay(p, amountId) {
  const total = document.getElementById(amountId).value;
  const type = payType(p);
  // EMI: user types the down payment. Card: the bank pays everything.
  document.getElementById(p + "Cash").value = type === "Normal" ? total : 0;
  document.getElementById(p + "Upi").value = type === "Card" ? total : 0;
  showDue(p, amountId);
}

function readPay(p) {
  return {
    cash: Number(document.getElementById(p + "Cash").value || 0),
    upi: Number(document.getElementById(p + "Upi").value || 0)
  };
}

function paymentFields(cash, upi) {
  const payMode = cash && upi ? "Cash + UPI" : upi ? "UPI / Bank" : cash ? "Cash" : "Credit";
  return { payMode, paidNow: cash + upi, cashPaid: cash, upiPaid: upi };
}

// Used when a cost or sale price is edited later
function changeAmount(txn, amount) {
  let cash = Number(txn.cashPaid || 0), upi = Number(txn.upiPaid || 0);
  if (cash + upi === Number(txn.amount)) cash += amount - Number(txn.amount);   // was fully paid
  else cash = Math.min(cash, amount);
  if (cash < 0 || cash + upi > amount) { upi = Math.min(upi, amount); cash = Math.max(0, Math.min(cash, amount - upi)); }
  Object.assign(txn, { amount }, paymentFields(cash, upi));
}

const paidText = t => t.cashPaid && t.upiPaid ? `Cash ${fmtINR(t.cashPaid)} + UPI ${fmtINR(t.upiPaid)}` : t.payMode;

// Checks a payment; returns clean values or null after telling the user what is wrong
function checkPayment(amount, { cash, upi }, party, type) {
  if (!(amount > 0)) { alert("Amount must be more than 0."); return null; }
  const paid = cash + upi;
  if (cash < 0 || upi < 0 || paid > amount) { alert("Cash + UPI cannot be more than the total (or below 0)."); return null; }
  let name = String(party || "").trim().replace(/\s+/g, " ");
  if (paid < amount && (!name || nameKey(name) === "walk-in customer")) {
    alert("Credit sale: enter the " + type.toLowerCase() + "'s name.");
    return null;
  }
  if (!name) name = type === "Customer" ? "Walk-in Customer" : "";
  const known = db.parties.find(p => p.type === type && nameKey(p.name) === nameKey(name));
  return { party: known ? known.name : name, hasDue: paid < amount, fields: paymentFields(cash, upi) };
}

function addTxn(fields) {
  const txn = Object.assign({ id: newId("TXN-"), date: todayStr(), itemId: "", qty: 1, amount: 0, payMode: "Cash", paidNow: 0, partyName: "", notes: "" }, fields);
  db.ledger.push(txn);
  return txn;
}

function openMobileModal(editId = null) {
  const m = editId ? db.mobiles.find(x => x.id === editId) : null;
  const defaultId = m ? m.id : nextItemId("M", db.mobiles, 3);
  openModal(m ? "Edit Mobile" : "Add New Mobile to Stock", `
    <div class="form-row-2">
      <div class="form-group"><label>Item ID</label><input id="mId" value="${esc(defaultId)}" ${m ? "readonly" : ""} /></div>
      <div class="form-group"><label>Purchase Date</label><input type="date" id="mPDate" value="${esc(m ? m.purchaseDate : todayStr())}" /></div>
    </div>
    <div class="form-group"><label>Mobile Model</label><input id="mModel" value="${esc(m ? m.model : "")}" placeholder="e.g., iPhone 13 128GB" /></div>
    <div class="form-group"><label>IMEI / Condition Details</label><input id="mImei" value="${esc(m ? m.imei : "")}" placeholder="IMEI, color, box, battery health..." /></div>
    <div class="form-row-2">
      <div class="form-group"><label>Purchase Cost (₹)</label><input type="number" id="mCost" value="${esc(m ? m.cost : "")}" ${m ? "" : `oninput="fillPay('m','mCost')"`} /></div>
      <div class="form-group"><label>Target Selling Price (₹)</label><input type="number" id="mTarget" value="${esc(m ? m.targetPrice : "")}" /></div>
    </div>
    <div class="form-group"><label>Purchased From (Seller/Dealer)</label><input id="mSupp" value="${esc(m ? m.supplier : "")}" /></div>
    ${m && m.status === "Sold" ? `<div class="form-group"><label>Sold Price (₹)</label><input type="number" id="mSold" value="${esc(m.soldPrice)}" /></div>` : ""}
    ${m ? "" : `${payFields("m", "mCost", "")}
    <div class="form-group"><label><input type="checkbox" id="mOld" style="width:auto" /> Old stock (no payment entry)</label></div>`}
    <button class="btn btn-primary full-width" onclick="saveMobileForm(${Boolean(m)})">Save Mobile</button>
  `);
}

function saveMobileForm(isEdit) {
  const val = id => document.getElementById(id).value.trim();
  const id = val("mId");
  const cost = Number(val("mCost") || 0);
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return alert("Item ID: only letters, numbers, - and _");
  if (!val("mModel")) return alert("Mobile model is required.");
  if (cost <= 0) return alert("Purchase cost is required (for correct profit).");
  const details = {
    model: val("mModel"), imei: val("mImei"), purchaseDate: val("mPDate") || todayStr(),
    supplier: val("mSupp"), cost, targetPrice: Number(val("mTarget") || 0)
  };

  if (isEdit) {
    const m = db.mobiles.find(x => x.id === id);
    if (!m) return;
    const buy = db.ledger.find(t => t.category === "Stock Purchase (Mobile)" && t.itemId === id);
    if (buy && Number(buy.amount) !== cost) {
      changeAmount(buy, cost);
    }
    if (m.status === "Sold") {
      const price = Number(val("mSold") || 0);
      if (price <= 0) return alert("Sold price must be more than 0.");
      const sale = db.ledger.find(t => t.category === "Mobile Sale" && t.itemId === id);
      if (sale && Number(sale.amount) !== price) {
        if (sale.emiId) return alert("EMI sale: to change the price, delete the sale entry and enter it again.");
        changeAmount(sale, price);
      }
      m.soldPrice = price;
    }
    Object.assign(m, details);
  } else {
    if (db.mobiles.some(x => x.id === id)) return alert("This Item ID already exists.");
    if (!document.getElementById("mOld").checked) {
      const pay = checkPayment(cost, readPay("m"), details.supplier, "Supplier");
      if (!pay) return;
      if (pay.hasDue) ensurePartyExists(pay.party, "Supplier");
      addTxn(Object.assign({ date: details.purchaseDate, category: "Stock Purchase (Mobile)", itemId: id, amount: cost, partyName: pay.party, notes: details.model }, pay.fields));
    }
    db.mobiles.push(Object.assign({ id, status: "In Stock", soldPrice: 0, soldDate: "", customer: "" }, details));
  }
  closeModal();
  saveState();
}

function openSellMobileModal(preselectId = null) {
  const inStock = db.mobiles.filter(x => x.status === "In Stock");
  const selected = preselectId ? db.mobiles.find(x => x.id === preselectId) : (inStock[0] || null);
  const defaultPrice = selected ? Number(selected.targetPrice || selected.cost || 0) : "";

  const mobOptions = inStock.map(x =>
    `<option value="${esc(x.id)}" ${selected && selected.id === x.id ? "selected" : ""}>${esc(x.id)} — ${esc(x.model)} (Cost: ₹${x.cost} | Target: ₹${x.targetPrice})</option>`
  ).join("") + `<option value="__DIRECT__" ${!selected ? "selected" : ""}>+ Direct / Unlisted Mobile Sale</option>`;

  openModal(selected ? `Sell Mobile — ${selected.id} (${selected.model})` : "Sell Mobile", `
    <div class="form-group">
      <label>Select Mobile from Stock</label>
      <select id="smMobId" onchange="onSellMobileSelectChange()">${mobOptions}</select>
    </div>
    <div id="smDirectFields" class="${selected ? "hidden" : ""}">
      <div class="form-row-2">
        <div class="form-group"><label>Mobile Model Name</label><input id="smDirectModel" placeholder="e.g., Redmi Note 12 5G" /></div>
        <div class="form-group"><label>Purchase Cost (₹) (for Profit calc)</label><input type="number" id="smDirectCost" /></div>
      </div>
      <div class="form-group"><label>Purchase payment (for this unlisted mobile)</label>
        <select id="smDirectMode"><option value="NONE">Already recorded / old stock</option><option value="Cash">Paid by Cash</option><option value="UPI / Bank">Paid by UPI / Bank</option></select>
      </div>
    </div>
    <div class="form-row-2">
      <div class="form-group"><label>Sale Date (Today)</label><input type="date" id="smDate" value="${todayStr()}" /></div>
      <div class="form-group"><label>Final Selling Price (₹)</label><input type="number" id="smPrice" value="${defaultPrice}" oninput="fillPay('sm','smPrice')" /></div>
    </div>
    ${emiFields("sm", "smPrice")}
    ${payFields("sm", "smPrice", defaultPrice)}
    <div class="form-group"><label>Customer Name &amp; Phone</label><input id="smCust" placeholder="e.g., Rahul Sharma - 9876543210" /></div>
    <button class="btn btn-primary full-width" onclick="confirmMobileSale()">✅ Confirm Mobile Sale &amp; Generate Bill</button>
  `);
}

function onSellMobileSelectChange() {
  const sel = document.getElementById("smMobId").value;
  const isDirect = sel === "__DIRECT__";
  document.getElementById("smDirectFields").classList.toggle("hidden", !isDirect);
  if (!isDirect) {
    const m = db.mobiles.find(x => x.id === sel);
    if (m) {
      document.getElementById("smPrice").value = m.targetPrice || m.cost || 0;
      fillPay("sm", "smPrice");
    }
  } else {
    document.getElementById("smPrice").value = "";
    fillPay("sm", "smPrice");
  }
}

// Used by both sale screens. Returns the ledger entry, or null if something is wrong.
function recordMobileSale({ mobId, model, cost, buyMode, date, price, payment, customer, notes, emi }) {
  let m = null;
  if (mobId && mobId !== "__DIRECT__") {
    m = db.mobiles.find(x => x.id === mobId);
    if (!m || m.status !== "In Stock") { alert("This mobile is not in stock."); return null; }
  } else if (!(cost > 0)) {
    alert("Enter the purchase cost, otherwise profit will be wrong.");
    return null;
  }
  const pay = checkPayment(price, payment, customer, "Customer");
  if (!pay || !checkEmi(emi, price, payment, date)) return null;
  const financed = price - payment.cash - payment.upi;

  if (!m) {
    m = { id: nextItemId("M", db.mobiles, 3), model: model || "Mobile Handset", imei: "Direct Sale", purchaseDate: date, supplier: "-", cost, targetPrice: price };
    db.mobiles.push(m);
    if (buyMode && buyMode !== "NONE") {
      addTxn(Object.assign({ date, category: "Stock Purchase (Mobile)", itemId: m.id, amount: cost, notes: m.model }, paymentFields(buyMode === "Cash" ? cost : 0, buyMode === "Cash" ? 0 : cost)));
    }
  }
  Object.assign(m, { status: "Sold", soldPrice: price, soldDate: date, customer: pay.party });
  const onEmi = emi.type === "Finance" || emi.type === "Shop";
  if (pay.hasDue && !onEmi) ensurePartyExists(pay.party, "Customer");
  const txn = addTxn(Object.assign({
    date, category: "Mobile Sale", itemId: m.id, amount: price,
    partyName: pay.party, notes: notes || `${m.model}${m.imei ? " (" + m.imei + ")" : ""}`
  }, pay.fields));
  if (emi.type === "Card") {
    txn.charge = emi.charge;
    txn.notes += " | Credit card EMI";
  }
  if (onEmi) {
    const rec = newEmi(emi, { saleTxnId: txn.id, date, customer: pay.party, itemName: `${m.model}${m.imei ? " (" + m.imei + ")" : ""}`, principal: financed });
    txn.emiId = rec.id;
  }
  return txn;
}

function confirmMobileSale() {
  const val = id => document.getElementById(id).value.trim();
  const txn = recordMobileSale({
    mobId: val("smMobId"),
    model: val("smDirectModel"),
    cost: Number(val("smDirectCost") || 0),
    buyMode: val("smDirectMode"),
    date: val("smDate") || todayStr(),
    price: Number(val("smPrice") || 0),
    payment: readPay("sm"),
    emi: readEmi("sm"),
    customer: val("smCust")
  });
  if (!txn) return;
  closeModal();
  saveState();
  showReceipt(txn.id);
}

function openSaleModal() {
  const hasAcc = db.accessories.length > 0;
  const accOptions = hasAcc
    ? db.accessories.map(a => `<option value="${esc(a.id)}">${esc(a.id)} — ${esc(a.name)} (₹${a.price}, stock ${getAccessoryStats(a).current})</option>`).join("")
    : `<option value="">-- No accessories added yet --</option>`;

  const inStockMobs = db.mobiles.filter(m => m.status === "In Stock");
  const mobOptions = inStockMobs.map(m => `<option value="${esc(m.id)}">${esc(m.id)} — ${esc(m.model)} (₹${m.targetPrice})</option>`).join("")
    + `<option value="__DIRECT__">+ Direct / Unlisted Mobile Sale</option>`;

  openModal("New Sale / Ledger Entry", `
    <div class="form-row-2">
      <div class="form-group"><label>Date (Today)</label><input type="date" id="txDate" value="${todayStr()}" /></div>
      <div class="form-group"><label>Category</label>
        <select id="txCat" onchange="onTxCatChange()">
          <option value="Mobile Sale">Mobile Sale</option>
          <option value="Accessory Sale">Accessory Sale</option>
          <option value="Repair / Service">Repair / Service</option>
          <option value="Other Income">Other Income</option>
          <option value="Stock Purchase (Accessories)">Stock Purchase (Accessories)</option>
          <option value="Stock Purchase (Mobile)">Stock Purchase (Mobile)</option>
          <option value="Shop Rent">Shop Rent</option>
          <option value="Electricity Bill">Electricity Bill</option>
          <option value="Staff Salary">Staff Salary</option>
          <option value="Refreshments & Tea">Refreshments &amp; Tea</option>
          <option value="Transport & Courier">Transport &amp; Courier</option>
          <option value="Other Expense">Other Expense</option>
          <option value="Owner Withdrawal">Owner Withdrawal</option>
        </select>
      </div>
    </div>
    <div id="txMobRow">
      <div class="form-group">
        <label>Select Mobile (In Stock)</label>
        <select id="txMobId" onchange="autoCalcMobAmount()">${mobOptions}</select>
      </div>
      <div class="form-row-2 ${inStockMobs.length > 0 ? "hidden" : ""}" id="txMobDirectRow">
        <div class="form-group"><label>Mobile Model Name</label><input id="txDirectMobModel" placeholder="e.g., Vivo Y200 5G" /></div>
        <div class="form-group"><label>Purchase Cost (₹)</label><input type="number" id="txDirectMobCost" /></div>
        <div class="form-group"><label>Purchase payment</label>
          <select id="txDirectMode"><option value="NONE">Already recorded / old stock</option><option value="Cash">Paid by Cash</option><option value="UPI / Bank">Paid by UPI / Bank</option></select>
        </div>
      </div>
    </div>
    <div class="form-row-2 hidden" id="txAccRow">
      <div class="form-group"><label>Select Accessory</label><select id="txAccId" onchange="autoCalcAccAmount()">${accOptions}</select></div>
      <div class="form-group"><label>Quantity</label><input type="number" id="txQty" value="1" min="1" oninput="autoCalcAccAmount()" /></div>
    </div>
    <div class="form-row-2">
      <div class="form-group"><label>Total Amount (₹)</label><input type="number" id="txAmt" oninput="fillPay('tx','txAmt')" /></div>
      <div class="form-group"><label>Customer / Party Name</label><input id="txParty" value="Walk-in Customer" /></div>
    </div>
    <div id="txEmiRow">${emiFields("tx", "txAmt")}</div>
    ${payFields("tx", "txAmt", "")}
    <div class="form-group"><label>Notes</label><input id="txNotes" placeholder="Optional details..." /></div>
    <button class="btn btn-primary full-width" onclick="saveLedgerEntry()">Save Entry</button>
  `);
  onTxCatChange();
}

function onTxCatChange() {
  const cat = document.getElementById("txCat").value;
  if (cat === "Stock Purchase (Mobile)") {       // needs IMEI etc., so use the stock form
    openMobileModal();
    return;
  }
  const isMobSale = (cat === "Mobile Sale");
  const showAcc = (cat === "Accessory Sale" || cat === "Stock Purchase (Accessories)");
  document.getElementById("txMobRow").classList.toggle("hidden", !isMobSale);
  document.getElementById("txAccRow").classList.toggle("hidden", !showAcc);
  document.getElementById("txEmiRow").classList.toggle("hidden", !isMobSale);
  document.getElementById("txType").value = "Normal";
  onPayTypeChange("tx", "txAmt");
  // Never carry an old amount over to a new category
  document.getElementById("txAmt").value = "";
  fillPay("tx", "txAmt");
  document.getElementById("txParty").value = getTxnType(cat) === "Income" ? "Walk-in Customer" : "";
  if (isMobSale) autoCalcMobAmount();
  else if (showAcc) autoCalcAccAmount();
}

function autoCalcMobAmount() {
  const mobId = document.getElementById("txMobId").value;
  const isDirect = mobId === "__DIRECT__";
  document.getElementById("txMobDirectRow").classList.toggle("hidden", !isDirect);
  if (isDirect) {
    document.getElementById("txAmt").value = "";
    fillPay("tx", "txAmt");
    return;
  }
  const m = db.mobiles.find(x => x.id === mobId);
  if (!m) return;
  const price = Number(m.targetPrice || m.cost || 0);
  document.getElementById("txAmt").value = price;
  fillPay("tx", "txAmt");
}

function autoCalcAccAmount() {
  const cat = document.getElementById("txCat").value;
  const accId = document.getElementById("txAccId").value;
  const qty = Number(document.getElementById("txQty").value || 1);
  const acc = db.accessories.find(a => a.id === accId);
  if (!acc) return;
  const rate = cat === "Stock Purchase (Accessories)" ? acc.cost : acc.price;
  const total = Number(rate) * qty;
  document.getElementById("txAmt").value = total;
  fillPay("tx", "txAmt");
}

function saveLedgerEntry() {
  const val = id => document.getElementById(id).value.trim();
  const cat = val("txCat");
  const date = val("txDate") || todayStr();
  const amt = Number(val("txAmt") || 0);
  const payment = readPay("tx");
  let txn;

  if (cat === "Mobile Sale") {
    txn = recordMobileSale({
      mobId: val("txMobId"), model: val("txDirectMobModel"), cost: Number(val("txDirectMobCost") || 0),
      buyMode: val("txDirectMode"), date, price: amt, payment, emi: readEmi("tx"), customer: val("txParty"), notes: val("txNotes")
    });
    if (!txn) return;
  } else {
    let itemId = "", qty = 1;
    if (cat === "Accessory Sale" || cat === "Stock Purchase (Accessories)") {
      const acc = db.accessories.find(a => a.id === val("txAccId"));
      if (!acc) return alert("Add the accessory item first.");
      qty = Number(val("txQty"));
      if (!Number.isInteger(qty) || qty < 1) return alert("Quantity must be 1 or more.");
      const stock = getAccessoryStats(acc).current;
      if (cat === "Accessory Sale" && qty > stock) return alert(`Only ${stock} in stock.`);
      itemId = acc.id;
    }
    const type = getTxnType(cat) === "Income" ? "Customer" : "Supplier";
    const pay = checkPayment(amt, payment, val("txParty"), type);
    if (!pay) return;
    if (pay.hasDue) ensurePartyExists(pay.party, type);
    txn = addTxn(Object.assign({ date, category: cat, itemId, qty, amount: amt, partyName: pay.party, notes: val("txNotes") }, pay.fields));
  }

  closeModal();
  saveState();
  if (getTxnType(cat) === "Income") showReceipt(txn.id);
}

function deleteLedger(id) {
  const t = db.ledger.find(x => x.id === id);
  if (!t) return;
  if (t.category === "Mobile Sale" && hasEmiReceipts(t.emiId)) return alert("EMI payments are recorded for this sale. Delete those entries first.");
  let msg = "Delete this entry?";
  if (t.category === "Mobile Sale") msg += " The mobile will go back to In Stock.";
  if (t.category === "Repair / Service" && t.itemId) msg += " The repair job will go back to Ready.";
  if (t.category === "Stock Purchase (Mobile)") msg += " The mobile stays in stock; only the payment record is removed.";
  if (!confirm(msg)) return;
  db.ledger = db.ledger.filter(x => x !== t);
  if (t.category === "Mobile Sale" && t.emiId) db.emis = db.emis.filter(e => e.id !== t.emiId);
  if (t.category === "Mobile Sale") {
    const m = db.mobiles.find(x => x.id === t.itemId);
    if (m) markMobileInStock(m);
  }
  if (t.category === "Repair / Service") {
    const r = db.repairs.find(x => x.id === t.itemId);
    if (r) r.status = "Ready";
  }
  saveState();
}

function openAccessoryModal() {
  const nextId = nextItemId("A", db.accessories, 3);
  openModal("Add New Accessory Item", `
    <div class="form-row-2">
      <div class="form-group"><label>Item ID</label><input id="aId" value="${nextId}" /></div>
      <div class="form-group"><label>Opening Stock Qty</label><input type="number" id="aOpen" value="10" /></div>
    </div>
    <div class="form-group"><label>Accessory Name</label><input id="aName" placeholder="e.g., Boat Neckband / 20W PD Adapter" /></div>
    <div class="form-row-2">
      <div class="form-group"><label>Unit Cost (₹)</label><input type="number" id="aCost" /></div>
      <div class="form-group"><label>Selling Price (₹)</label><input type="number" id="aPrice" /></div>
    </div>
    <div class="form-group"><label>Low Stock Alert Level</label><input type="number" id="aAlert" value="5" /></div>
    <button class="btn btn-primary full-width" onclick="saveAccessory()">Save Accessory</button>
  `);
}

function saveAccessory() {
  const val = id => document.getElementById(id).value.trim();
  const id = val("aId"), name = val("aName");
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return alert("Item ID: only letters, numbers, - and _");
  if (db.accessories.some(a => a.id === id)) return alert("This Item ID already exists.");
  if (!name) return alert("Accessory name is required.");
  const nums = { cost: Number(val("aCost") || 0), price: Number(val("aPrice") || 0), openingQty: Number(val("aOpen") || 0), minAlert: Number(val("aAlert") || 0) };
  if (Object.values(nums).some(n => n < 0)) return alert("Values cannot be negative.");
  db.accessories.push(Object.assign({ id, name }, nums));
  closeModal();
  saveState();
}

function openRestockModal(accId) {
  const acc = db.accessories.find(a => a.id === accId);
  openModal(`Re-stock — ${acc.name}`, `
    <div class="form-row-2">
      <div class="form-group"><label>Date</label><input type="date" id="rsDate" value="${todayStr()}" /></div>
      <div class="form-group"><label>Quantity Added</label><input type="number" id="rsQty" value="10" oninput="document.getElementById('rsCost').value = this.value * ${Number(acc.cost)}; fillPay('rs','rsCost')" /></div>
    </div>
    <div class="form-row-2">
      <div class="form-group"><label>Total Purchase Cost (₹)</label><input type="number" id="rsCost" value="${10 * acc.cost}" oninput="fillPay('rs','rsCost')" /></div>
      <div class="form-group"><label>Dealer Name (needed for credit)</label><input id="rsParty" /></div>
    </div>
    ${payFields("rs", "rsCost", 10 * acc.cost)}
    <button class="btn btn-primary full-width" onclick="confirmRestock('${esc(acc.id)}')">+ Add Stock &amp; Record Purchase</button>
  `);
}

function confirmRestock(accId) {
  const val = id => document.getElementById(id).value.trim();
  const qty = Number(val("rsQty"));
  const cost = Number(val("rsCost") || 0);
  if (!Number.isInteger(qty) || qty < 1) return alert("Quantity must be 1 or more.");
  const pay = checkPayment(cost, readPay("rs"), val("rsParty"), "Supplier");
  if (!pay) return;
  if (pay.hasDue) ensurePartyExists(pay.party, "Supplier");
  addTxn(Object.assign({ date: val("rsDate") || todayStr(), category: "Stock Purchase (Accessories)", itemId: accId, qty, amount: cost, partyName: pay.party, notes: `Restocked ${qty} pcs of ${accId}` }, pay.fields));
  closeModal();
  saveState();
}

function openRepairModal(editId = null) {
  const r = editId ? db.repairs.find(x => x.id === editId) : null;
  const id = r ? r.id : nextItemId("JOB-", db.repairs, 2);
  openModal(r ? "Edit Repair Job" : "New Repair Job Card", `
    <div class="form-row-2">
      <div class="form-group"><label>Job ID</label><input id="rId" value="${esc(id)}" readonly /></div>
      <div class="form-group"><label>Date</label><input type="date" id="rDate" value="${esc(r ? r.date : todayStr())}" /></div>
    </div>
    <div class="form-row-2">
      <div class="form-group"><label>Customer Name</label><input id="rCust" value="${esc(r ? r.customer : "")}" /></div>
      <div class="form-group"><label>Phone Number</label><input id="rPhone" value="${esc(r ? r.phone : "")}" /></div>
    </div>
    <div class="form-group"><label>Device Model &amp; Fault</label><input id="rDev" value="${esc(r ? r.deviceModel : "")}" placeholder="e.g., Redmi Note 11 - Folder / Display Change" /></div>
    <div class="form-row-2">
      <div class="form-group"><label>Parts Cost (₹)</label><input type="number" id="rParts" value="${esc(r ? r.partsCost : 0)}" /></div>
      <div class="form-group"><label>Customer Bill (₹)</label><input type="number" id="rCharge" value="${esc(r ? r.serviceCharge : 500)}" /></div>
    </div>
    <button class="btn btn-primary full-width" onclick="saveRepairJob(${Boolean(r)})">${r ? "Save Changes" : "Create Job Card"}</button>
  `);
}

function saveRepairJob(isEdit) {
  const val = id => document.getElementById(id).value.trim();
  const details = {
    date: val("rDate") || todayStr(),
    customer: val("rCust") || "Customer",
    phone: val("rPhone"),
    deviceModel: val("rDev"),
    partsCost: Number(val("rParts") || 0),
    serviceCharge: Number(val("rCharge") || 0)
  };
  if (details.partsCost < 0 || details.serviceCharge < 0) return alert("Values cannot be negative.");
  if (isEdit) {
    const r = db.repairs.find(x => x.id === val("rId"));
    if (!r) return;
    Object.assign(r, details);
  } else {
    db.repairs.push(Object.assign({ id: val("rId"), fault: "", status: "Pending", payMode: "Cash" }, details));
  }
  closeModal();
  saveState();
}

function markRepairReady(jobId) {
  const r = db.repairs.find(x => x.id === jobId);
  if (!r) return;
  r.status = "Ready";
  saveState();
}

function openDeliverModal(jobId) {
  const r = db.repairs.find(x => x.id === jobId);
  if (!r) return;
  openModal(`Deliver — ${r.id}`, `
    <div class="form-row-2">
      <div class="form-group"><label>Bill Amount (₹)</label><input type="number" id="dvAmt" value="${esc(r.serviceCharge)}" oninput="fillPay('dv','dvAmt')" /></div>
      <div class="form-group"><label>Customer Name</label><input id="dvParty" value="${esc(r.customer === "Customer" ? "" : r.customer)}" /></div>
    </div>
    ${payFields("dv", "dvAmt", r.serviceCharge)}
    <button class="btn btn-primary full-width" onclick="confirmDelivery('${esc(r.id)}')">Deliver &amp; Bill</button>
  `);
}

function confirmDelivery(jobId) {
  const r = db.repairs.find(x => x.id === jobId);
  if (!r || r.status === "Delivered") return;
  const val = id => document.getElementById(id).value.trim();
  const amt = Number(val("dvAmt") || 0);
  const pay = checkPayment(amt, readPay("dv"), val("dvParty"), "Customer");
  if (!pay) return;
  if (pay.hasDue) ensurePartyExists(pay.party, "Customer");
  Object.assign(r, { status: "Delivered", serviceCharge: amt, payMode: pay.fields.payMode });
  const txn = addTxn(Object.assign({ category: "Repair / Service", itemId: r.id, amount: amt, partyName: pay.party, notes: `Repair ${r.id}: ${r.deviceModel}` }, pay.fields));
  closeModal();
  saveState();
  showReceipt(txn.id);
}

function ensurePartyExists(name, type) {
  if (!name || nameKey(name) === "walk-in customer") return;
  if (!db.parties.some(p => p.type === type && nameKey(p.name) === nameKey(name))) {
    db.parties.push({ id: newId("P"), name, type, phone: "", openingBal: 0, notes: "" });
  }
}

function openPartyModal() {
  openModal("Add Customer / Supplier", `
    <div class="form-group"><label>Party Name</label><input id="pName" /></div>
    <div class="form-row-2">
      <div class="form-group"><label>Party Type</label><select id="pType"><option value="Customer">Customer</option><option value="Supplier">Supplier</option></select></div>
      <div class="form-group"><label>Phone</label><input id="pPhone" /></div>
    </div>
    <div class="form-group"><label>Opening Previous Balance (₹)</label><input type="number" id="pOpen" value="0" /></div>
    <button class="btn btn-primary full-width" onclick="saveParty()">Save Party</button>
  `);
}

function saveParty() {
  const name = document.getElementById("pName").value.trim().replace(/\s+/g, " ");
  if (!name) return alert("Party name is required.");
  const type = document.getElementById("pType").value;
  if (db.parties.some(p => p.type === type && nameKey(p.name) === nameKey(name))) return alert("This party already exists.");
  db.parties.push({
    id: newId("P"), name, type,
    phone: document.getElementById("pPhone").value.trim(),
    openingBal: Number(document.getElementById("pOpen").value || 0),
    notes: ""
  });
  closeModal();
  saveState();
}

function openSettleModal(partyId) {
  const p = uniqueParties().find(x => x.id === partyId);
  if (!p) return;
  const due = getPartyBalance(p);
  openModal(`Settle Account — ${p.name}`, `
    <p class="muted-text">Current Due Balance: <strong>${fmtINR(due)}</strong></p>
    <div class="form-group"><label>Date</label><input type="date" id="stDate" value="${todayStr()}" /></div>
    <div class="form-row-2">
      <div class="form-group"><label>Cash (₹)</label><input type="number" id="stCash" value="${Math.max(0, due)}" /></div>
      <div class="form-group"><label>UPI / Bank (₹)</label><input type="number" id="stUpi" value="0" oninput="document.getElementById('stCash').value=Math.max(0, ${Number(due)} - this.value)" /></div>
    </div>
    <button class="btn btn-primary full-width" onclick="confirmSettle('${esc(p.id)}')">Record Payment</button>
  `);
}

function confirmSettle(partyId) {
  const p = uniqueParties().find(x => x.id === partyId);
  if (!p) return;
  const { cash, upi } = readPay("st");
  const amt = cash + upi;
  if (cash < 0 || upi < 0 || !(amt > 0)) return alert("Enter the cash and/or UPI amount.");
  addTxn(Object.assign({
    date: document.getElementById("stDate").value || todayStr(),
    category: p.type === "Supplier" ? "Credit Paid (Supplier)" : "Credit Received (Customer)",
    qty: 0, amount: amt, partyName: p.name, notes: "Account settlement"
  }, paymentFields(cash, upi)));
  closeModal();
  saveState();
}

// ============================================================================
// EMI & FINANCE
// ============================================================================
const payType = (p) => {
  const el = document.getElementById(p + "Type");
  return el ? el.value : "Normal";
};

function emiFields(p, amountId) {
  return `
    <div class="form-group"><label>Payment Type</label>
      <select id="${p}Type" onchange="onPayTypeChange('${p}','${amountId}')">
        <option value="Normal">Normal (Cash / UPI / Credit)</option>
        <option value="Finance">Finance company EMI</option>
        <option value="Shop">Shop EMI (monthly)</option>
        <option value="Card">Credit card EMI</option>
      </select>
    </div>
    <div id="${p}Finance" class="form-row-2 hidden">
      <div class="form-group"><label>Finance Company</label><input id="${p}Company" placeholder="Bajaj, TVS Credit..." /></div>
      <div class="form-group"><label>Loan / File Number</label><input id="${p}Loan" /></div>
    </div>
    <div id="${p}Shop" class="hidden">
      <div class="form-row-2">
        <div class="form-group"><label>Customer Phone</label><input id="${p}Phone" /></div>
        <div class="form-group"><label>Number of Months</label><input type="number" id="${p}Months" value="6" /></div>
      </div>
      <div class="form-row-2">
        <div class="form-group"><label>First Instalment Date</label><input type="date" id="${p}FirstDue" value="${addMonths(todayStr(), 1)}" /></div>
        <div class="form-group"><label>Interest / File Charge (₹, optional)</label><input type="number" id="${p}Interest" value="0" /></div>
      </div>
    </div>
    <div id="${p}Card" class="hidden">
      <div class="form-group"><label>Bank Charge (₹, optional)</label><input type="number" id="${p}Charge" value="0" /></div>
    </div>`;
}

function onPayTypeChange(p, amountId) {
  ["Finance", "Shop", "Card"].forEach(t => document.getElementById(p + t).classList.toggle("hidden", payType(p) !== t));
  fillPay(p, amountId);
}

function readEmi(p) {
  const val = id => document.getElementById(p + id).value.trim();
  return {
    type: payType(p), company: val("Company"), loanNo: val("Loan"), phone: val("Phone"),
    months: Number(val("Months") || 0), firstDue: val("FirstDue"),
    interest: Number(val("Interest") || 0), charge: Number(val("Charge") || 0)
  };
}

function checkEmi(emi, price, payment, date) {
  const financed = price - payment.cash - payment.upi;
  const fail = msg => { alert(msg); return false; };
  if (emi.type === "Card") {
    if (financed !== 0) return fail("Card EMI: the full amount comes from the bank.");
    if (emi.charge < 0 || emi.charge > payment.upi) return fail("Bank charge cannot be more than the UPI / Bank amount.");
  }
  if (emi.type === "Finance" || emi.type === "Shop") {
    if (!(financed > 0)) return fail("Down payment must be less than the price.");
  }
  if (emi.type === "Finance" && !emi.company) return fail("Enter the finance company name.");
  if (emi.type === "Shop") {
    if (emi.phone.replace(/\D/g, "").length < 10) return fail("Customer phone number (10 digits) is required.");
    if (!Number.isInteger(emi.months) || emi.months < 1 || emi.months > 60) return fail("Months must be between 1 and 60.");
    if (!emi.firstDue || emi.firstDue < date) return fail("First instalment date cannot be before the sale date.");
    if (emi.interest < 0) return fail("Interest cannot be negative.");
  }
  return true;
}

function newEmi(input, base) {
  const shop = input.type === "Shop";
  const rec = Object.assign({
    id: newId("EMI-"), type: input.type, phone: input.phone || "",
    company: shop ? "" : input.company, loanNo: shop ? "" : input.loanNo,
    months: shop ? input.months : 0, firstDue: shop ? input.firstDue : "",
    interest: shop ? input.interest : 0
  }, base);
  db.emis.push(rec);
  return rec;
}

// Same day every month; 31 Jan becomes 28/29 Feb
function addMonths(dateStr, n) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const last = new Date(y, m - 1 + n + 1, 0);
  return `${last.getFullYear()}-${String(last.getMonth() + 1).padStart(2, "0")}-${String(Math.min(d, last.getDate())).padStart(2, "0")}`;
}

const emiReceipts = (id) => db.ledger.filter(t => t.emiId === id && EMI_CATS.includes(t.category));
const hasEmiReceipts = (id) => Boolean(id) && emiReceipts(id).length > 0;

// Payments fill the oldest instalment first, so part payments work automatically
function getEmiStatus(e) {
  const total = Number(e.principal || 0) + Number(e.interest || 0);
  const received = emiReceipts(e.id).reduce((s, t) => s + Number(t.emiPaid || 0), 0);
  const rows = [];
  if (e.type === "Shop") {
    const each = Math.floor(total / e.months);
    let left = received;
    for (let i = 0; i < e.months; i++) {
      const amount = i === e.months - 1 ? total - each * (e.months - 1) : each;
      const paid = Math.min(amount, left);
      left -= paid;
      rows.push({ no: i + 1, date: addMonths(e.firstDue, i), amount, paid });
    }
  }
  const open = rows.filter(r => r.paid < r.amount);
  const today = todayStr();
  return {
    total, received, rows, pending: Math.max(0, total - received),
    next: open[0] || null,
    dueNow: open.filter(r => r.date <= today).reduce((s, r) => s + r.amount - r.paid, 0),
    late: open.some(r => r.date < today)
  };
}

function emiLabel(t) {
  const e = t.emiId && db.emis.find(x => x.id === t.emiId);
  if (!e || t.category !== "Mobile Sale") return "Balance Due";
  return e.type === "Finance" ? `Finance (${esc(e.company)})` : `EMI (${e.months} months)`;
}

function renderEmis() {
  const q = document.getElementById("emiSearch").value.toLowerCase();
  const f = document.getElementById("emiFilter").value;
  const month = todayStr().slice(0, 7);
  const rows = db.emis.map(e => ({ e, st: getEmiStatus(e) })).filter(({ e, st }) => {
    if (f === "OPEN" && !st.pending) return false;
    if (f === "LATE" && !st.late) return false;
    if (f === "MONTH" && !st.rows.some(r => r.paid < r.amount && r.date.slice(0, 7) <= month)) return false;
    if (f === "FINANCE" && !(e.type === "Finance" && st.pending)) return false;
    if (f === "CLOSED" && st.pending) return false;
    return [e.customer, e.phone, e.itemName, e.company, e.loanNo].join(" ").toLowerCase().includes(q);
  }).sort((a, b) => (a.st.next ? a.st.next.date : "9999").localeCompare(b.st.next ? b.st.next.date : "9999"));

  if (!rows.length) {
    document.getElementById("emiBody").innerHTML = `<tr><td colspan="9" style="text-align:center;color:#64748b;padding:24px;">No EMI records here.</td></tr>`;
    return;
  }
  document.getElementById("emiBody").innerHTML = rows.map(({ e, st }) => `
    <tr>
      <td><strong>${esc(e.customer)}</strong><br><small>${esc(e.phone)}</small></td>
      <td>${esc(e.itemName)}</td>
      <td>${e.type === "Finance" ? esc(e.company) + (e.loanNo ? "<br><small>" + esc(e.loanNo) + "</small>" : "") : "Shop EMI"}</td>
      <td>${fmtINR(st.total)}</td>
      <td>${fmtINR(st.received)}</td>
      <td><strong>${fmtINR(st.pending)}</strong></td>
      <td>${st.next ? `${st.next.date}<br><small>${fmtINR(st.next.amount - st.next.paid)}</small>` : "-"}</td>
      <td><span class="badge ${!st.pending ? "badge-green" : st.late ? "badge-red" : "badge-amber"}">${!st.pending ? "Closed" : st.late ? "Late" : e.type === "Finance" ? "Due from company" : "Open"}</span></td>
      <td>
        ${st.pending ? `<button class="btn btn-sm btn-primary" onclick="openEmiReceive('${esc(e.id)}')">Receive</button>` : ""}
        ${e.type === "Shop" ? `<button class="btn btn-sm btn-outline" onclick="showEmiSchedule('${esc(e.id)}')">Schedule</button>` : ""}
        ${e.type === "Shop" && st.pending ? `<button class="btn btn-sm btn-outline" onclick="sendEmiReminder('${esc(e.id)}')">WhatsApp</button>` : ""}
        ${!e.saleTxnId && !hasEmiReceipts(e.id) ? `<button class="btn btn-sm btn-danger" onclick="deleteOldEmi('${esc(e.id)}')">🗑️</button>` : ""}
      </td>
    </tr>`).join("");
}

function showEmiSchedule(id) {
  const e = db.emis.find(x => x.id === id);
  if (!e) return;
  const today = todayStr();
  openModal(`Instalments — ${e.customer}`, `<table class="data-table"><thead><tr><th>#</th><th>Date</th><th>Amount</th><th>Received</th><th>Status</th></tr></thead><tbody>${
    getEmiStatus(e).rows.map(r => `<tr><td>${r.no}</td><td>${r.date}</td><td>${fmtINR(r.amount)}</td><td>${fmtINR(r.paid)}</td>
      <td>${r.paid >= r.amount ? "Paid" : r.date < today ? "Late" : "Due"}</td></tr>`).join("")
  }</tbody></table>`);
}

function sendEmiReminder(id) {
  const e = db.emis.find(x => x.id === id);
  const st = e && getEmiStatus(e);
  if (!st || !st.next) return;
  const amount = st.dueNow || st.next.amount - st.next.paid;
  const text = `Hello ${e.customer}, a reminder from ${db.shopName}: your instalment of ${fmtINR(amount)} for ${e.itemName} is due on ${st.next.date}. Thank you!`;
  window.open(`https://wa.me/91${e.phone.replace(/\D/g, "").slice(-10)}?text=${encodeURIComponent(text)}`, "_blank");
}

function openEmiReceive(id) {
  const e = db.emis.find(x => x.id === id);
  if (!e) return;
  const st = getEmiStatus(e);
  const dateBox = `<div class="form-group"><label>Date</label><input type="date" id="erDate" value="${todayStr()}" /></div>`;
  const next = st.next ? st.next.amount - st.next.paid : st.pending;
  openModal(`Receive — ${e.customer}`, `
    <p class="muted-text">Pending: <strong>${fmtINR(st.pending)}</strong></p>
    ${dateBox}
    ${e.type === "Finance" ? `
    <div class="form-row-2">
      <div class="form-group"><label>Loan amount settled (₹)</label><input type="number" id="erAmt" value="${st.pending}" /></div>
      <div class="form-group"><label>Charge deducted by company (₹)</label><input type="number" id="erCharge" value="0" /></div>
    </div>
    <p class="muted-text">Bank balance gets amount minus charge.</p>` : `
    <div class="form-row-2">
      <div class="form-group"><label>Cash (₹)</label><input type="number" id="erCash" value="${next}" /></div>
      <div class="form-group"><label>UPI / Bank (₹)</label><input type="number" id="erUpi" value="0" oninput="document.getElementById('erCash').value=Math.max(0, ${next} - this.value)" /></div>
    </div>
    <div class="form-group"><label>Late fee included (₹, optional)</label><input type="number" id="erLate" value="0" /></div>`}
    <button class="btn btn-primary full-width" onclick="confirmEmiReceive('${esc(e.id)}')">Record Payment</button>
  `);
}

function confirmEmiReceive(id) {
  const e = db.emis.find(x => x.id === id);
  if (!e) return;
  const st = getEmiStatus(e);
  const num = field => Number(document.getElementById(field).value || 0);
  const date = document.getElementById("erDate").value || todayStr();
  let cash = 0, upi, applied, extra = 0, charge = 0;

  if (e.type === "Finance") {
    applied = upi = num("erAmt");
    charge = num("erCharge");
    if (!(applied > 0) || applied > st.pending) return alert("Amount must be between 1 and the pending amount.");
    if (charge < 0 || charge > applied) return alert("Charge is not valid.");
  } else {
    cash = num("erCash");
    upi = num("erUpi");
    const late = num("erLate");
    applied = cash + upi - late;
    if (cash < 0 || upi < 0 || late < 0 || applied < 0 || !(cash + upi > 0)) return alert("Enter valid amounts.");
    if (applied > st.pending) return alert(`Only ${fmtINR(st.pending)} is pending.`);
    // Interest share of this payment, counted as income when received
    const share = paid => Math.round(paid * Number(e.interest || 0) / (st.total || 1));
    extra = late + share(st.received + applied) - share(st.received);
  }

  const txn = addTxn(Object.assign({
    date, category: e.type === "Finance" ? "Finance Received" : "EMI Received",
    qty: 0, amount: cash + upi, partyName: e.customer, emiId: e.id, emiPaid: applied, extraIncome: extra, charge,
    notes: `${e.itemName}${e.type === "Finance" ? " | " + e.company : ""}`
  }, paymentFields(cash, upi)));
  closeModal();
  saveState();
  if (e.type === "Shop") showReceipt(txn.id);
}

// EMIs that started before this software
function openOldEmiModal() {
  openModal("Add an existing EMI", `
    <div class="form-group"><label>Type</label><select id="oeType"><option value="Shop">Shop EMI</option><option value="Finance">Finance company</option></select></div>
    <div class="form-row-2">
      <div class="form-group"><label>Customer Name</label><input id="oeCust" /></div>
      <div class="form-group"><label>Phone</label><input id="oePhone" /></div>
    </div>
    <div class="form-group"><label>Mobile / Item</label><input id="oeItem" /></div>
    <div class="form-row-2">
      <div class="form-group"><label>Pending amount (₹)</label><input type="number" id="oeAmt" /></div>
      <div class="form-group"><label>Months left (Shop EMI)</label><input type="number" id="oeMonths" value="3" /></div>
    </div>
    <div class="form-row-2">
      <div class="form-group"><label>Next instalment date (Shop EMI)</label><input type="date" id="oeDue" value="${todayStr()}" /></div>
      <div class="form-group"><label>Company (Finance)</label><input id="oeCompany" /></div>
    </div>
    <button class="btn btn-primary full-width" onclick="saveOldEmi()">Save</button>
  `);
}

function saveOldEmi() {
  const val = id => document.getElementById(id).value.trim();
  const input = { type: val("oeType"), phone: val("oePhone"), company: val("oeCompany"), loanNo: "", months: Number(val("oeMonths")), firstDue: val("oeDue"), interest: 0, charge: 0 };
  const amount = Number(val("oeAmt") || 0);
  if (!val("oeCust") || !val("oeItem") || !(amount > 0)) return alert("Name, item and pending amount are required.");
  if (!checkEmi(input, amount, { cash: 0, upi: 0 }, "")) return;
  newEmi(input, { saleTxnId: "", date: todayStr(), customer: val("oeCust"), itemName: val("oeItem"), principal: amount });
  closeModal();
  saveState();
}

function deleteOldEmi(id) {
  if (!confirm("Delete this EMI record?")) return;
  db.emis = db.emis.filter(e => e.id !== id);
  saveState();
}

// ============================================================================
// RECEIPT, CSV EXPORT & JSON BACKUP
// ============================================================================
function showReceipt(txnId) {
  const t = db.ledger.find(x => x.id === txnId);
  if (!t) return;
  const due = Math.max(0, Number(t.amount) - Number(t.paidNow));
  const waText = encodeURIComponent(
    `*${db.shopName}*\nBill No: ${t.id}\nDate: ${t.date}\nCustomer: ${t.partyName}\nItem: ${t.category} (${t.notes || t.itemId})\nTotal: ${fmtINR(t.amount)}\nPaid: ${fmtINR(t.paidNow)} (${paidText(t)})\n${emiLabel(t)}: ${fmtINR(due)}\nThank you for visiting!`
  );

  openModal("Customer Receipt", `
    <div class="receipt-paper">
      <h4>${esc(db.shopName)}</h4>
      <p class="center">${esc(db.shopAddress || "")} ${db.shopPhone ? "| " + esc(db.shopPhone) : ""}</p>
      <div class="receipt-line"><span>Bill No: <strong>${esc(t.id)}</strong></span><span>Date: ${esc(t.date)}</span></div>
      <div class="receipt-line"><span>Customer:</span><span><strong>${esc(t.partyName)}</strong></span></div>
      <hr style="margin:8px 0;border:none;border-top:1px dashed #cbd5e1;" />
      <div class="receipt-line"><span>${esc(t.category)} ${t.itemId ? "(" + esc(t.itemId) + ")" : ""}</span><span>${fmtINR(t.amount)}</span></div>
      ${t.notes ? `<div style="font-size:12px;color:#64748b">${esc(t.notes)}</div>` : ""}
      <div class="receipt-line receipt-total"><span>Total Amount</span><span>${fmtINR(t.amount)}</span></div>
      <div class="receipt-line"><span>Paid (${esc(paidText(t))})</span><span>${fmtINR(t.paidNow)}</span></div>
      <div class="receipt-line"><span>${emiLabel(t)}</span><span>${fmtINR(due)}</span></div>
    </div>
    <div class="btn-row no-print">
      <button class="btn btn-primary" onclick="window.print()">🖨️ Print Bill</button>
      <a class="btn btn-secondary" style="text-decoration:none" target="_blank" href="https://wa.me/?text=${waText}">📲 Share on WhatsApp</a>
    </div>
  `);
}

function saveShopSettings() {
  db.shopName = document.getElementById("settingShopName").value.trim() || "Shree Ji Mobile";
  db.shopPhone = document.getElementById("settingShopPhone").value.trim();
  db.shopAddress = document.getElementById("settingShopAddress").value.trim();
  db.openingCash = Number(document.getElementById("settingOpeningCash").value || 0);
  saveState();
  alert("Shop settings saved.");
}

function exportLedgerCSV() {
  const headers = ["ID", "Date", "Category", "ItemID", "Qty", "TotalAmount", "PaymentMode", "PaidNow", "PartyName", "Notes", "CashPaid", "UpiPaid", "EmiID", "ExtraIncome", "Charge"];
  const lines = [headers.join(",")];
  // Quote every text cell; a leading = + - @ would run as a formula in Excel
  const cell = v => {
    let text = String(v === null || v === undefined ? "" : v);
    if (typeof v === "string" && /^[=+\-@]/.test(text)) text = "'" + text;
    return `"${text.replace(/"/g, '""')}"`;
  };
  db.ledger.forEach(t => {
    lines.push([t.id, t.date, t.category, t.itemId, t.qty, t.amount, t.payMode, t.paidNow, t.partyName, t.notes, t.cashPaid, t.upiPaid, t.emiId, t.extraIncome, t.charge].map(cell).join(","));
  });

  downloadFile("ShreeJiMobile_Ledger_" + todayStr() + ".csv", lines.join("\n"), "text/csv");
}

function downloadJsonBackup() {
  downloadFile("ShreeJiMobile_Backup_" + todayStr() + ".json", JSON.stringify(db, null, 2), "application/json");
}

function downloadFile(filename, content, mime) {
  const blob = new Blob([content], { type: mime });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
}

function restoreJsonBackup(event) {
  const file = event.target.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (e) => {
    try {
      const parsed = JSON.parse(e.target.result);
      if (!Array.isArray(parsed.mobiles) || !Array.isArray(parsed.ledger)) throw new Error("Invalid backup file");
      if (!confirm("Restore this backup? Current data (also in the Google Sheet) will be replaced.")) return;
      db = normalizeData(parsed);
      saveState();
      alert("Backup restored.");
    } catch (err) {
      alert("Error reading backup file: " + err.message);
    }
  };
  reader.readAsText(file);
}

function loadSampleDemoData() {
  const typed = prompt("This deletes ALL data here AND in the Google Sheet (and on other devices).\nA backup file will download first.\n\nType DELETE to continue:");
  if (typed !== "DELETE") return;
  downloadJsonBackup();
  db = getEmptyData();
  saveState();
}

// Fields visible on a closed card; the rest appear when the card is tapped
const CARD_FIELDS = {
  ledgerBody: ["Date", "Category", "Total (₹)"],
  mobilesBody: ["Mobile Model", "Target (₹)", "Status (Quick Switch)"],
  accessoriesBody: ["Accessory Name", "Current Stock", "Status"],
  repairsBody: ["Customer", "Device & Fault", "Status"],
  khataBody: ["Party Name", "Net Due (₹)", "Status"],
  emiBody: ["Customer", "Pending (₹)", "Next Due", "Status"]
};
document.querySelector(".main-area").addEventListener("click", (e) => {
  const row = e.target.closest(".table-wrap tbody tr");
  if (row && !e.target.closest("button, select, a, input")) row.classList.toggle("open");
});

// On phones each table row is shown as a card, so every cell carries its column name
function labelTables() {
  document.querySelectorAll(".table-wrap table").forEach(table => {
    const heads = [...table.querySelectorAll("thead th")].map(th => th.textContent.trim());
    const shown = CARD_FIELDS[table.querySelector("tbody").id] || heads;
    table.querySelectorAll("tbody tr").forEach(tr => {
      [...tr.children].forEach((td, i) => {
        td.dataset.label = heads[i] || "";
        td.classList.toggle("extra", tr.children.length > 1 && i < tr.children.length - 1 && !shown.includes(heads[i]));
        // Keep a cell's content together as one block beside its label
        if (!td.querySelector(":scope > .cell")) {
          const box = document.createElement("div");
          box.className = "cell";
          box.append(...td.childNodes);
          td.append(box);
        }
      });
    });
  });
}
new MutationObserver(labelTables).observe(document.querySelector(".main-area"), { childList: true, subtree: true });

// ============================================================================
// INIT ON LOAD
// ============================================================================
window.addEventListener("DOMContentLoaded", () => {
  setDatePreset("today", document.querySelectorAll(".chip")[0]);
  renderAll();
  if (getCloudUrl()) {
    triggerAutoPush(true);
  }
});