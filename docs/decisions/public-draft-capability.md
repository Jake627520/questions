# 公開草稿續答授權

狀態：待審查。本文件描述目前程式的行為與這次修補的契約，不是上線許可。

倉庫沒有 OpenSpec。以下是對 `main` `09dd670376d46daac80893c38f46f0aa76c7f144` 的重新閱讀，不是對任何已遺失提交的復原。

## 根因

公開草稿的三個入口把「公開問卷 token + `responses.id`」當成填答者本人：

- `GET /api/public/surveys/[publicToken]/draft/[responseId]`
- `POST /api/public/surveys/[publicToken]/draft`
- `POST /api/public/surveys/[publicToken]/submit`（帶 `responseId` 時）

同時成立即可讀取、覆寫、認領或提交該筆 `IN_PROGRESS` 草稿：

1. 問卷是 `PUBLISHED`，呼叫端知道分享連結上的 `publicToken`。
2. 呼叫端知道 `responses.id`。它不是密鑰。會員填答頁會把它放進 URL，公開頁也會依 query 載入草稿，組織成員還能從管理端看到 id。
3. 該列屬於這份問卷且狀態是 `IN_PROGRESS`。

這三個入口都不看 `createdById`。會員草稿因此也能被公開入口讀寫與提交。會員入口的「本人或 EDITOR 以上」可以被公開入口繞過。

已有、且這次保留的邊界：問卷不是 `PUBLISHED` 時公開入口 404；跨問卷 id 不得改到那一列；省略 `responseId` 的全新提交不讀取既有列。

## 契約

`publicToken` 只證明問卷範圍，`responseId` 只是列位址。

匿名續答：

- 建立草稿時由伺服器產生 256-bit CSPRNG token（base64url）。
- 資料庫只存 SHA-256 hex。不接受客戶端提供的 token 或雜湊。
- 明文只放在 HttpOnly、`SameSite=Lax`、路徑限定在該公開 API 的 cookie。正式環境加 `Secure`。不放進 URL、JSON、query、自訂 header，也不寫進應用程式日誌。
- 頁面只把 `responseId` 放在 `sessionStorage`。URL 上的 id 不授權。
- 讀取、覆寫、提交與交易內的 claim 使用同一判斷。缺少、錯誤、跨問卷、會員擁有或雜湊為空，都回同一種 404，且不寫入、不鑄造新鑰匙。
- 鑰匙正確但已不是 `IN_PROGRESS`：讀取 400，暫存或提交 409。
- 知道舊 `responseId` 不得核發新能力。帶了 `responseId` 卻無法授權時，不得改開新列。

會員草稿：

- 公開入口一律拒絕，即使呼叫端已登入。
- 會員入口維持既有規則：建立者本人，或同一組織 EDITOR 以上，且只能動 `IN_PROGRESS`。
- 管理端讀取既有作答仍是已登入的組織成員。這次不改 VIEWER 的管理端讀取。

沒有 `createdById`、也沒有能力雜湊的舊匿名列：公開入口拒絕。會員入口仍只允許 EDITOR 以上。這不是公開繞過。

未授權的 `responseId` 不得從提交配額計數中被排除。冪等金鑰只代表同一份已提交內容的重放，不能認領任意草稿。

## 資料

只新增可為 NULL 的 `responses.draft_capability_hash`。migration 不回填、不產生 token、不改答案、不刪列。

上線前沒有這個雜湊的公開草稿不能再從公開連結續答，必須重新填寫。會員草稿仍走會員 API。之後若要恢復舊草稿，不得退回「只靠 responseId」。

這段 SQL 只對隔離的測試庫執行。正式 migration 仍只發生在擁有者日後合併、且 `VERCEL_ENV` 剛好是 `production` 的建置。
