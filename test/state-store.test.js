// @ts-check
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { DEFAULT_CONFIG, loadConfig, saveConfig } = require("../plugin/lib/config");
const {
  detectTopicShift,
  evaluatePreInvocation,
  extractTokens,
  hasChinese,
  isShortConfirmation,
  loadState,
  normalizeTitle,
  pruneState,
  saveState,
} = require("../plugin/lib/state-store");

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("normalizeTitle 清洗格式、校验中文并支持超长安全截断", () => {
  assert.equal(hasChinese("Dynamic Title"), false);
  assert.equal(hasChinese("排查 MCP 连接超时"), true);

  const r1 = normalizeTitle("  标题：「“排查 React 登录态刷新死循环。”」\n");
  assert.equal(r1.ok, true);
  assert.equal(r1.title, "排查 React 登录态刷新死循环");

  const r2 = normalizeTitle("  \"设计中文会话标题自动更新插件。\"  ");
  assert.equal(r2.ok, true);
  assert.equal(r2.title, "设计中文会话标题自动更新插件");
  assert.equal(r2.truncated, false);

  const r3 = normalizeTitle("Pure English Title Only");
  assert.equal(r3.ok, false);
  assert.equal(r3.error, "TITLE_MUST_CONTAIN_CHINESE");

  const r4 = normalizeTitle("测试");
  assert.equal(r4.ok, false);
  assert.equal(r4.error, "TITLE_TOO_SHORT");

  const r5 = normalizeTitle("为多端桌面应用与开发工具自动总结并持续同步中文会话标题的长名称", { minChars: 4, maxChars: 18 });
  assert.equal(r5.ok, true);
  assert.equal(r5.truncated, true);
  assert.ok(Array.from(r5.title).length <= 18);
  assert.equal(hasChinese(r5.title), true);
});

test("短确认词过滤与主题切换检测准确避免抖动", () => {
  assert.equal(isShortConfirmation("好的"), true);
  assert.equal(isShortConfirmation("继续"), true);
  assert.equal(isShortConfirmation("A1"), true);
  assert.equal(isShortConfirmation("请帮我排查线上 PostgreSQL 连接池泄漏和死锁问题"), false);

  const record = {
    turnCount: 3,
    lastTitleTurn: 1,
    lastAutoTitle: "设计中文会话标题自动更新插件",
    lastUserKeywords: extractTokens("开发一个插件实现中文会话标题自动生成与动态更新"),
  };

  assert.equal(detectTopicShift("好的，继续按这个方案做", record), false);
  assert.equal(detectTopicShift("我们顺便优化一下中文会话标题插件的单元测试用例吧", record), false);
  assert.equal(detectTopicShift("换个问题，帮我看看 Nginx 反向代理 502 错误日志", record), true);
  assert.equal(
    detectTopicShift(
      "现在数据库订单表在高峰期频繁出现死锁和慢查询告警，请分析索引设计与事务隔离级别怎么调整",
      record
    ),
    true
  );
});

test("evaluatePreInvocation 覆盖首轮、去重、周期、手动改名锁、英文恢复与子代理过滤", () => {
  const state = { version: 1, conversations: {} };
  const cfg = { ...DEFAULT_CONFIG, updateIntervalTurns: 4 };

  // 1. 首轮触发 initial
  const d1 = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-1", initialNumSteps: 1, lastUserInput: "开发中文标题插件" },
    { title: "English Auto Title", parentConversationId: "" }
  );
  assert.equal(d1.shouldInject, true);
  assert.equal(d1.reason, "initial");
  assert.equal(d1.record.turnCount, 1);

  // 同轮重入（相同 initialNumSteps）不重复累加轮次
  const d1Dup = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-1", initialNumSteps: 1, lastUserInput: "开发中文标题插件" },
    null
  );
  assert.equal(d1Dup.record.turnCount, 1);

  // 模拟首轮更新完成
  d1.record.lastAutoTitle = "开发中文会话标题插件";
  d1.record.lastTitleTurn = 1;
  d1.record.lastUserKeywords = extractTokens("开发中文会话标题插件");

  // 2. 第 2 轮发现系统英文回写 -> restore_english
  const d2 = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-1", initialNumSteps: 5, lastUserInput: "继续补充测试" },
    { title: "Dynamic English Title", parentConversationId: "" }
  );
  assert.equal(d2.shouldInject, true);
  assert.equal(d2.reason, "restore_english");

  // 3. 第 3、4 轮正常不触发（满 4 轮才触发 periodic，即 turnCount=5 时 5-1=4）
  const d3 = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-1", initialNumSteps: 9, lastUserInput: "补充插件文档" },
    { title: "开发中文会话标题插件", parentConversationId: "" }
  );
  assert.equal(d3.shouldInject, false);
  assert.equal(d3.reason, "noop");

  const d4 = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-1", initialNumSteps: 12, lastUserInput: "好的" },
    { title: "开发中文会话标题插件", parentConversationId: "" }
  );
  assert.equal(d4.shouldInject, false);

  const d5 = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-1", initialNumSteps: 16, lastUserInput: "继续完善细节" },
    { title: "开发中文会话标题插件", parentConversationId: "" }
  );
  assert.equal(d5.shouldInject, true);
  assert.equal(d5.reason, "periodic");

  // 4. 检测到用户手工改中文名 -> 自动锁定并不再注入
  const d6 = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-1", initialNumSteps: 20, lastUserInput: "再检查下部署脚本" },
    { title: "我的自定义中文标题", parentConversationId: "" }
  );
  assert.equal(d6.shouldInject, false);
  assert.equal(d6.reason, "manual_rename_locked");
  assert.equal(d6.record.locked, true);

  // 5. 历史已有中文标题的旧会话 -> 首次遇到即自动锁定保护
  const dLegacyZh = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-legacy-zh", initialNumSteps: 40, lastUserInput: "继续讨论" },
    { title: "老项目的手工中文标题", parentConversationId: "" }
  );
  assert.equal(dLegacyZh.shouldInject, false);
  assert.equal(dLegacyZh.reason, "existing_chinese_locked");
  assert.equal(dLegacyZh.record.locked, true);

  // 6. 子代理会话自动跳过
  const dSub = evaluatePreInvocation(
    state,
    cfg,
    { conversationId: "conv-sub", initialNumSteps: 1, lastUserInput: "research codebase" },
    { title: "Subagent", parentConversationId: "conv-1" }
  );
  assert.equal(dSub.shouldInject, false);
  assert.equal(dSub.reason, "subagent");
});

test("配置校验、原子持久化与 LRU 淘汰正常工作", () => {
  const tmpDir = createTempDir("zh-title-cfg-");
  try {
    const initial = loadConfig(tmpDir);
    assert.equal(initial.updateIntervalTurns, 4);

    const saved = saveConfig(tmpDir, { updateIntervalTurns: "3", enabled: "false" });
    assert.equal(saved.updateIntervalTurns, 3);
    assert.equal(saved.enabled, false);
    assert.equal(loadConfig(tmpDir).updateIntervalTurns, 3);

    assert.throws(() => saveConfig(tmpDir, { updateIntervalTurns: "0" }));
    assert.throws(() => saveConfig(tmpDir, { unknownKey: "1" }));
    assert.throws(() => saveConfig(tmpDir, { minChars: 12, maxChars: 10 }));

    const state = { version: 1, conversations: {} };
    for (let i = 0; i < 10; i += 1) {
      state.conversations[`c-${i}`] = { updatedAt: new Date(1700000000000 + i * 1000).toISOString() };
    }
    pruneState(state, 4);
    assert.deepEqual(Object.keys(state.conversations).sort(), ["c-6", "c-7", "c-8", "c-9"]);

    saveState(tmpDir, state);
    const reloaded = loadState(tmpDir);
    assert.deepEqual(Object.keys(reloaded.conversations).sort(), ["c-6", "c-7", "c-8", "c-9"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
