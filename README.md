# 小白進廠維修紀錄（My Car Journal · GitHub Pages 版）

一個專為記錄愛車**維修保養**與**汽車美容**花費打造的純靜態網站，無需架設後端伺服器，可直接部署在 **GitHub Pages**，並支援**本機離線儲存**與選配 **GitHub Gist 雙人雲端同步**。

## 主要功能

- **多車管理（我的車庫）**：支援新增與切換多台車輛、上傳車輛照片（自動壓縮）、設定下次保養日期與里程提醒。
- **維修保養與汽車美容雙類別紀錄**：單筆單據可同時複選「維修保養」與「汽車美容」，內建可中英雙語搜尋的完整項目選單（涵蓋馬來西亞常見保養與洗車／打蠟／鍍膜項目）與商家自動補全。
- **篩選與搜尋**：依類別、關鍵字、年份、日期／費用／里程排序快速查找紀錄，點擊檢視明細、編輯或移至「最近刪除」隨時復原。
- **費用分析**：依年份統計期間支出、服務次數、平均每次花費，以及每月支出、各商家支出與服務類別長條圖。
- **完整備份與原站相容**：相容 `car-journal/2` JSON 格式，可直接匯入原 OpenAI 網站下載的備份檔，並支援匯出 Excel 可讀的 UTF-8 CSV。
- **選配 GitHub Gist 雙人同步**：不設定即可在本機離線使用；綁定私密 Gist 後，兩人可在手機與電腦間每 15 秒自動同步並智慧合併紀錄。

---

## 如何部署到 GitHub Pages（3 分鐘完成）

1. 登入 [GitHub](https://github.com/)，點擊右上角 **+** → **New repository**。
2. 輸入專案名稱（例如 `honda-city`），選擇 **Public**（免費帳號使用 GitHub Pages 需設為公開，放心：您的真實車牌與紀錄存在各自瀏覽器或私密 Gist，不會出現在程式碼庫裡）。
3. 在本機專案資料夾執行以下指令推送程式碼：

```bash
git init
git add .
git commit -m "Initial commit: 小白進廠維修紀錄"
git branch -M main
git remote add origin https://github.com/maviscwling/honda-city.git
git push -u origin main
```

4. 回到 GitHub Repo 頁面，進入 **Settings → Pages**：
   - **Source** 選擇 `Deploy from a branch`
   - **Branch** 選擇 `main` / `/ (root)`，按下 **Save**。
5. 等待約 1 分鐘後，網頁就會發布在：
   `https://maviscwling.github.io/honda-city/`

---

## 從原本的 OpenAI 網站搬家資料

1. 在原本的網站點右上角 **「資料管理」→「下載完整備份」**，會得到一個 `.json` 備份檔。
2. 打開您部署好的 GitHub Pages 網站，點 **「匯入原站 JSON 備份」**（或右上角「資料管理 → 匯入 JSON 備份」）。
3. 選擇剛剛下載的 `.json` 檔案，即可完整還原車輛、紀錄、相片與提醒！

---

## 設定雙人雲端同步（選配，完全免費）

1. 在 GitHub 前往 **Settings → Developer settings → Personal access tokens → Tokens (classic)**，建立一組只勾選 **`gist`** 權限的 Token。
2. 在網站右上角點擊 **「本機儲存」**，輸入你的顯示名稱與 Token，按 **「建立新的私密共用帳本」**。
3. 複製產生的 **Gist ID**，在第二台裝置輸入相同的 Token 與 Gist ID，按 **「連線至現有 Gist ID」**，即可實現雙人雲端同步。
