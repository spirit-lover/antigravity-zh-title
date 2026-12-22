# antigravity-zh-title（中文会话标题助手）

为 **Antigravity App** 与 **Antigravity IDE** 自动生成并随对话进展动态更新中文会话标题的全局插件。

## 核心能力

- **首轮自动中文化**：新会话第 1 轮自动生成 8~18 字精炼中文标题，替换系统默认生成的英文标题，并具备首轮异步英文回写竞态防护。
- **动态演进更新**：采用“周期兜底（默认每 4 轮）+ 主题切换提前触发”双机制，会话变长或任务转向时标题自动跟进。
- **手动改名保护**：自动识别你在侧边栏手工修改的中文标题并锁定该会话，绝不误覆盖；对历史英文标题会话在继续对话时自动中文化。
- **双端通用 & 零外部费用**：无需额外 LLM API Key，复用当前会话完整上下文，一套全局插件同时对 Antigravity App 与 Antigravity IDE 生效。
- **附带手动管理 Skill（`zh-title`）**：随时通过自然语言手动刷新标题、锁定/解锁会话或调整更新阈值。

## 目录结构

```text
antigravity-zh-title/
├── package.json
├── README.md
├── scripts/
│   ├── install.mjs                 # 跨平台同步部署 / 卸载脚本
│   └── install.ps1                 # Windows PowerShell 便捷入口
├── plugin/                         # 同步到 ~/.gemini/config/plugins/zh-conversation-title/
│   ├── plugin.json
│   ├── hooks.json
│   ├── rules/AGENTS.md
│   ├── skills/zh-title/SKILL.md
│   ├── lib/
│   │   ├── config.js
│   │   ├── state-store.js
│   │   └── conversation-api.js
│   └── scripts/
│       ├── hook-pre-invocation.js
│       └── update-title.js
└── test/
    ├── state-store.test.js
    ├── hook-pre-invocation.test.js
    └── update-title.test.js
```

## 安装与更新

### 1. 运行自动化测试

```powershell
npm test
```

### 2. 预演与同步安装到全局插件目录

```powershell
# 预演检查（不修改磁盘）
npm run install:dry-run

# 同步安装到 ~/.gemini/config/plugins/zh-conversation-title/
npm run install:plugin
# 或在 Windows 下执行：
.\scripts\install.ps1
```

> 重复部署更新插件源码时，位于独立插件数据目录（`~/.gemini/antigravity/plugin_data/zh-conversation-title/`）中的 `config.json` 与 `state.json` 会被完整保留。

### 3. 卸载插件

```powershell
npm run uninstall:plugin
```

## 推荐配置：终端命令免审批白名单

如果你的 Antigravity / Antigravity IDE 开启了终端命令审批（`request-review`），建议在 **Settings > Command Allowlist** 中放行本插件更新脚本，以获得全程无感体验：

```text
node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js"
```

## 常用配置项

持久化配置文件位于 `~/.gemini/antigravity/plugin_data/zh-conversation-title/config.json`，也可以在对话中直接让助手帮你修改，或手动执行：

```powershell
# 查看配置
node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --config-get

# 修改周期更新轮次为 3 轮
node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --config-set updateIntervalTurns=3

# 临时关闭或开启自动改名
node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --config-set enabled=false
```

| 配置项 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `enabled` | `true` | 是否启用自动中文标题更新 |
| `updateIntervalTurns` | `4` | 周期重总结轮次间隔（`1..50`） |
| `topicShiftDetection` | `true` | 是否启用主题切换提前触发 |
| `respectManualRename` | `true` | 是否自动识别并锁定手动修改的中文标题 |
| `minChars` | `4` | 最小标题字符数（`2..12`） |
| `maxChars` | `20` | 最大标题字符数（`8..40`） |
