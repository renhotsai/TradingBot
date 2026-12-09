# CLAUDE.md

## Code review（PR 前審查）

開 PR 或 merge 前，依照 `pr-review-gate` skill：用乾淨 context（subagent 或另一個 session，不是寫 code 的同一段對話）跑 `/code-review`，只處理正確性 bug 與安全性問題，不管風格；有發現就修完再審，直到沒有剩下問題。

- 審查通過後**不要 merge**：在 PR 留 review 摘要（發現什麼、怎麼修、剩下的風險），由 Jeremy 看過後自己 merge。
- 改到核心邏輯（下單、平倉、部位、計價、估值、排程與鎖）時，提醒 Jeremy 自己跑 `/code-review ultra <PR號碼>`；只用免費次數，用完就不再提。
