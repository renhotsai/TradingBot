# CLAUDE.md

## Code review（PR 前審查）

開 PR 或 merge 前，依照 `pr-review-gate` skill：用乾淨 context（subagent 或另一個 session，不是寫 code 的同一段對話）跑 `/code-review`，只處理正確性 bug 與安全性問題，不管風格；有發現就修完再審，直到沒有剩下問題。

- **有動到錢的 PR**（下單、平倉、部位、資金或餘額、損益計算、計價與估值、價格提醒的觸發條件、交易排程與鎖）：審查通過後**不要 merge**，在 PR 留 review 摘要（發現什麼、怎麼修、剩下的風險），由 Jeremy 看過後自己 merge；並提醒 Jeremy 自己跑 `/code-review ultra <PR號碼>`，只用免費次數，用完就不再提。
- **其他 PR**（UI、文件、README、CI、與錢無關的設定）：審查通過後由 Claude 自己 merge，並回報 Jeremy：PR 連結、抓到並修掉了什麼。

## Issue worker（自動清 issue）

排程跑 issue 時，完整照 `docs/ISSUE_WORKER.md`（時段、每輪上限、測試、衍生 issue、needs-grill、proposal 規則都在裡面）。
