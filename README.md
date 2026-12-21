# Shree Ji Mobile — Cloud POS & Inventory System (VS Code Edition)

## Project Structure (Clean & Easy to Edit in VS Code)
- `index.html` — All screens, tables, filters, and modals
- `styles.css` — Clean modern UI styling & print receipt layout
- `app.js` — All business logic, calculations, date range filters, and Google Sheets Cloud Sync
- `GoogleAppsScript.gs` — Paste this code into your Google Sheet's Apps Script to create your free cloud backend

## How to Open & Edit in VS Code
1. Extract this ZIP folder and open the folder in **VS Code** (`File -> Open Folder`).
2. Install the **Live Server** extension in VS Code (by Ritwick Dey), right-click `index.html`, and click **Open with Live Server** (or simply double-click `index.html` in any browser).

## How to Connect Google Sheets (5-Minute Setup)
1. Go to **https://sheets.google.com** and create a new blank spreadsheet (e.g., `Shree Ji Mobile Cloud DB`).
2. In the top menu, click **Extensions -> Apps Script**.
3. Delete any default code inside `Code.gs`, copy the entire content of `GoogleAppsScript.gs` from this folder, and paste it there.
4. Click **Save** (`Ctrl + S`), then click **Deploy -> New deployment**.
5. Click the gear icon next to *Select type* and choose **Web app**:
   - **Execute as:** `Me`
   - **Who has access:** `Anyone`
6. Click **Deploy -> Authorize access -> Advanced -> Go to project -> Allow**.
7. **Project Settings (gear icon) -> Script properties** -> add `SHOP_TOKEN` with a long password.
8. Copy the **Web App URL** (ends with `/exec`).
9. In the app open **Google Sheet & Backup**, enter the URL and the same password, click **Save & Test Connection**. Do this on every device.

## Upgrading from the old version
1. Download a JSON backup on every device, and make a copy of the Google Sheet.
2. Replace the Apps Script code, add `SHOP_TOKEN`, then **Deploy -> New deployment** and use the new URL. Archive the old deployment (the old URL was in the code, without a password).
3. Replace `index.html`, `app.js`, `styles.css` in the same folder / web address as before (local data stays with that address).
4. Connect the device with the most correct data first, then the others one by one.