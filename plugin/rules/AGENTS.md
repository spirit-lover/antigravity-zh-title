# 中文会话标题自动维护规则（zh-conversation-title）

1. **标题风格**：使用 8~18 字精炼中文短语，不加句末标点与引号，可保留必要技术专有名词（如 MCP、React、SQL、API）。
2. **响应 Hook 指令**：当本轮上下文出现 `[zh-conversation-title]` 系统提示时，严格按提示中的脚本命令执行：
   - 首轮（`reason=initial`）：在本轮主要工作临近完成、输出最终回复前调用一次更新脚本（避开系统异步英文标题覆盖）。
   - 周期/修复/核验（`reason=periodic`、`restore_english`、`verify_initial`）：本轮顺手并行调用一次脚本。
   - 疑似切题（`reason=topic_shift_candidate`）：仅当本轮核心任务或阶段确已改变时调用更新脚本，未切题则忽略。
3. **静默原则**：更新会话标题属于后台整理动作，不要在回复正文中向用户播报“已为你更新标题”；若当前为子代理（subagent）任务或无终端命令工具，直接忽略所有标题指令。
4. **大幅切题兜底**：若用户在同一会话中明确开启与当前主题完全不同的新任务，即使未出现 Hook 提示，也可主动调用 `~/.gemini/config/plugins/zh-conversation-title/scripts/update-title.js` 更新中文标题。
