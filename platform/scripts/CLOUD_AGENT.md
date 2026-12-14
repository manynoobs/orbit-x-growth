# 私人 Cloud runner

`cloud_agent.py` 是自行託管的 Linux service。它會匯入公開原帖與既有留言資料，並將擬稿工作交給 Codex 或已設定的 DeepSeek。產出的稿件會進入自動佇列，由平台依照已啟用的發帖流程排程。

## 安裝與登入

安裝 official `@openai/codex` CLI。CLI 必須支援本程式所用的隔離 flags。建立專用 service user 與私有 CODEX_HOME，在雲端使用 device login：

```sh
CODEX_HOME=/var/lib/codex-draft/codex codex login --device-auth
CODEX_HOME=/var/lib/codex-draft/codex codex login status
```

由帳號持有人在瀏覽器完成 device confirmation。不要複製 Mac authentication files。服務啟動前設定 `PLATFORM_URL`、專用 `RUNNER_TOKEN`、`CODEX_HOME`、可選的 `CODEX_BIN`。雲端 runner 的 token 可用 SHA-256 雜湊登記在 Worker；雲端金鑰檔的權限為 0600。

```sh
python3 platform/scripts/cloud_agent.py --once
python3 platform/scripts/cloud_agent.py --review-dir /workspaces/x-social-buffer-hourly/待審留言
python3 platform/scripts/cloud_agent.py --sync-dir /workspaces/x-social-buffer-hourly/待審留言 --collect
```

`--review-dir` 只做一次同步，不要求 Codex 登入。`--sync-dir` 持續同步。加上 `--collect` 後，服務會讀取已啟用的雲端工作流、依時段收集並將新來源排入擬稿佇列；每個循環先同步，再檢查 Codex login status，只有登入檢查成功才上報 heartbeat 和 claim AI job。服務故障不會假裝 Codex online。登入成功仍可能遇到額度錯誤，這會回報擬稿失敗。

每次模型呼叫使用空白暫存 cwd、read-only sandbox、隔離 user config/rules/plugins/tools，並移除 runner、X、GitHub、API secrets，限時 240 秒。任務 lease 五分鐘。HTTP 禁止 redirect，除了 localhost 必須使用 HTTPS。

## 唯讀收集接管

本專案的 Codespace 在啟動時執行 `platform/scripts/start-cloud.sh`。已有 `~/.config/orbit/platform-collect` 標記時，服務使用營運台中已啟用的工作流。舊的 review_service 和新服務共用同一把鎖。新服務用獨立的 Linux 帳號啟動 `collect_sources.py`，讀取身分與營運台登記的 @帳號一致才執行。

已儲存的搜尋句、來源帳號、流量門檻、讀取數量、時區與收集時段，都由工作流提供。同一讀取帳號共用至少 40 秒的間隔。每筆原帖取得後就寫入待審目錄。遇到 X 限流、要求登入或其他錯誤，該輪停止並回報已收集及匯入的數量。重送執行結果沿用本機記錄。

在網站的「工作流程」連接 Codex。持有人批准裝置登入後，`device_login.py` 核對訂閱登入狀態，擬稿服務透過同一個雲端 CODEX_HOME 執行。GitHub 定時檢查營運台的工作流時段；需要抓帖或有新任務時，才喚醒 Codespace。

## API contract

所有 runner routes 僅接受帶專用 Bearer token 的 POST，由 Worker 驗證。

- `/api/runner/reviews`: `{records:[{root_id,root_url,root:{body},replies:[{id,parent,handle,body,url}],draft:{text,source_body,source_url},batch}],workflowId?,accountId?}`。server 強制 review；僅保留直接留言，重複匯入不覆蓋人工處理。
- `/api/runner/workflows`: `{}` 回傳 merged workflows，包含平台 overlays。
- `/api/runner/claim-control`: `{}` 取得 `{job:null}` 或 collect run。僅領取 enabled 且未 paused workflow。run 包含 `{id,workflowId,accountId,type:'collect',status,lease,config,configVersion}`。
- `/api/runner/finish-control`: `{id,lease,error?}`。回報執行結果，可附實際 counts 及固定原因代碼。
- `/api/runner/collector-result` 依工作流和時段記錄定時收集結果；相同時段可重送記錄。
- `/api/runner/enqueue-reviews`: `{}`，每次最多排入十個有原文及直接留言的 review source；已有任何 AI job 的原帖不重複自動排入。
- `/api/runner/heartbeat`: `{healthy:true}`；agent 必須先成功檢查登入。
- `/api/runner/claim`: `{}`，需有效 heartbeat，回傳 `{job:{id,lease,instructions,input}}` 或 `{job:null}`。
- `/api/runner/finish`: `{id,lease,text}` 或 `{id,lease,error}`。

## DeepSeek 備援

必須同時具備儲存的 API key、啟用 fallback，以及介面設定的每月 USD 預算。POST `/api/ai/settings` 接受 `monthlyBudgetUsd`（0–1000），預設 0 禁止呼叫。GET `/api/ai/status` 回傳 `monthlyBudgetUsd` 與 `monthlyReservedUsd`，月份採 UTC。

每個請求先以每百萬 input/output tokens 各 USD 10 及 UTF-8 input bytes 上界保守保留額度，資料庫 atomic reservation 限制併發。輸出上限 1024 tokens，thinking disabled。成功取得 usage 後，以官方 Flash peak cache-miss input USD 0.3/M、output USD 1.2/M 和實際 token 數降低保留額；cache hits／off-peak 因此仍保守高估。失敗、缺 usage 或自訂 model 保留全額。這是本平台的保守費用上界，不包含帳號透過其他服務發出的請求。官方 pricing 參考：https://api-docs.deepseek.com/quick_start/pricing 。

`DEEPSEEK_MODEL` 可設定模型，預設 `deepseek-flash`。有效 Codex heartbeat 時優先 Codex。Codex 明確失敗後，該 job 可用設定好的備援；備援失敗成為 failed，必須人工 retry。未登入時備援仍可處理待辦。account text replacement rules 在 enqueue 時 snapshot，僅套用該次生成產物。
