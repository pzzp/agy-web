---
name: quick-chat-history
description: 按时间倒序快速定位并查阅 AGY Web 临时会话（Quick Chat）各历史分段记录。当用户提到“临时会话之前的记录 / 刚清掉上下文之前聊过的内容 / 翻一下临时会话历史”时使用，避免全量扫描所有 Antigravity 会话。
---

# Quick Chat History Lookup

AGY Web 的「临时会话（Quick Chat）」将每次手动「清除上下文」前后的对话分段归档，只记录在独立索引文件中。查阅历史时**严禁全盘扫描 `<appDataDir>/brain/`**。

## 查找步骤（严格按时间倒序）

1. 读取临时会话索引文件：
   - 默认路径：`~/.config/agy-web/quick-chat.json`（若设置了环境变量 `AGY_WEB_QUICK_CHAT_FILE`，以该路径为准；Windows 下为 `%APPDATA%\agy-web\quick-chat.json` 或 `%USERPROFILE%\.config\agy-web\quick-chat.json`）。
   - JSON 结构中的 `segments` 数组按时间**正序**存放所有临时会话段，每项含 `sessionId`、`createdAt`，已封存段还包含 `clearedAt`、首条提问摘要 `summary` 与轮数 `turnCount`。
2. **从 `segments` 数组末尾向前（时间倒序，最新优先）**遍历：
   - 若当前就处于某个临时会话段内，跳过当前会话自身的 `sessionId`。
   - 优先通过 `createdAt` / `clearedAt` 与 `summary` 直接锁定目标段；若无法仅凭摘要判定，再按倒序依次检索这些 `sessionId` 对应的记录。
3. 读取目标段的对话记录：
   - 路径：`<appDataDir>/brain/<sessionId>/.system_generated/logs/transcript.jsonl`（compact 版，优先读取或用 `rg` 只在这些指定路径中检索）。
   - 仅当某行存在 `truncated_fields` 需要完整正文时，按行号读取同目录下的 `transcript_full.jsonl`。
