---
name: zh-title
description: >-
  手动管理 Antigravity / Antigravity IDE 的中文会话标题插件：支持立即根据当前对话内容强制重新总结并更新中文标题、锁定或解锁当前会话自动改名、查看当前会话标题与插件状态、以及查看或修改自动更新轮次阈值与开关配置。当用户说“更新/刷新/重命名当前会话标题”、“锁定/解锁标题”、“调整中文标题更新频率/配置”时使用。
---

# 中文会话标题管理（zh-title）

本 Skill 用于手动控制 `zh-conversation-title` 插件的标题更新与配置。

## 脚本定位

全局插件更新脚本默认位于：
- Windows / 跨平台通用路径：`node "%USERPROFILE%/.gemini/config/plugins/zh-conversation-title/scripts/update-title.js"`（在 PowerShell 中使用 `node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js"`；在 Unix 中使用 `node "$HOME/.gemini/config/plugins/zh-conversation-title/scripts/update-title.js"`）。

## 常用操作

### 1. 立即根据当前对话重新总结并强制更新中文标题
根据当前会话最新核心主题，提炼一条 **8~18 字精炼中文短语**（无句末标点与引号，保留必要技术词），执行：

```powershell
node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --title "<中文标题>" --force
```

若标题包含特殊引号或 shell 元字符，可先将 UTF-8 字符串做 Base64 编码后通过 `--title-b64 "<base64>" --force` 传入。

### 2. 锁定或解锁当前会话的自动标题更新
- 锁定（之后不再自动覆盖当前会话标题）：
  ```powershell
  node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --lock
  ```
- 解锁（恢复按周期与主题切换自动更新）：
  ```powershell
  node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --unlock
  ```

### 3. 查看当前会话标题与状态
```powershell
node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --status
```

### 4. 查看或修改全局配置
- 查看当前配置：
  ```powershell
  node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --config-get
  ```
- 修改配置（可一次传多个 `--config-set key=value`）：
  ```powershell
  node "$env:USERPROFILE\.gemini\config\plugins\zh-conversation-title\scripts\update-title.js" --config-set updateIntervalTurns=3
  ```

支持的配置项：
- `enabled`（`true` / `false`）：全局自动标题开关
- `updateIntervalTurns`（整数 `1..50`，默认 `4`）：每隔多少轮用户输入自动重新总结一次
- `topicShiftDetection`（`true` / `false`，默认 `true`）：是否启用主题切换提前触发
- `respectManualRename`（`true` / `false`，默认 `true`）：检测到用户手动修改中文标题时是否自动锁定保护
- `minChars`（整数 `2..12`，默认 `4`）：允许的最小标题字符数
- `maxChars`（整数 `8..40`，默认 `20`）：允许的最大标题字符数（超长自动截断）

## 返回处理

脚本均输出单行 JSON。若用户显式发起手动操作（如刷新标题、锁定/解锁、修改配置），向用户简明反馈执行结果与最新标题/配置值即可。
