# 傾斜量測（網頁版）

用 Web Bluetooth 直接連線 USR 傾斜儀，功能與 iOS 原生版相同：連線、量測（Raw / Deg 即時比對初值與上次）、測點與初值管理、歷次紀錄、依日期輸出 Excel（單日明細、總表）、從 Excel 匯入、設定與校正係數讀寫、JSON 備份與還原。

## 使用的瀏覽器

| 裝置 | 瀏覽器 |
|---|---|
| iPhone | Bluefy（iOS 上支援 Web Bluetooth 的瀏覽器 App） |
| Windows / Mac / Android | Chrome 或 Edge |

Safari 不支援 Web Bluetooth，請勿使用。網址必須是 HTTPS（GitHub Pages 即符合）或 localhost。

## 使用前須知

- 每次開啟網頁都要按「連線儀器」，再從系統選單選擇儀器。
- 量測時請讓螢幕保持亮著，並停在這個頁面。
- 儀器同一時間只能連一台裝置，連線前請先關掉其他手機的原版 App。
- 資料只存在這台裝置的瀏覽器裡。請定期「匯出備份」；清除網站資料或換裝置前務必先備份。
- 連線密碼預設 123456（與原版相同），可在設定頁修改。

## 本機測試

```powershell
cd TiltWeb
node --test tests/tests.test.js
python -m http.server 8080 --bind 127.0.0.1
```

然後用 Chrome 開啟 http://localhost:8080 。

## 結構

| 檔案 | 內容 |
|---|---|
| `src/protocol.js` | Modbus 指令、CRC、封包組合與解碼（對應原版 Modbus.swift） |
| `src/codec.js` | 校正係數的 7 位元組編解碼（對應 cmdAnalyze） |
| `src/formula.js` | Deg / Raw 換算、傾斜量、穩定判斷 |
| `src/dates.js` | 民國日期 |
| `src/model.js` | 資料模型、比對、本機儲存 |
| `src/reports.js` | 單日明細、總表、Excel 匯入（總表與「彙整」兩種格式） |
| `src/xlsx.js` | 不依賴函式庫的 .xlsx 讀寫 |
| `src/ble.js` | Web Bluetooth 連線與連線順序（與原版相同） |
| `src/app.js` | 畫面與操作 |
| `tests/tests.test.js` | 協定、換算、日期、Excel 與報表測試 |
