// @ts-check
"use strict";

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const PLUGIN_ROOT = path.resolve(__dirname, "..", "plugin");
const HOOK_SCRIPT = path.join(PLUGIN_ROOT, "scripts", "hook-pre-invocation.js");

function runHookProcess(stdinText, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK_SCRIPT], {
      cwd: PLUGIN_ROOT,
      env: {
        ...process.env,
        ANTIGRAVITY_LS_ADDRESS: "",
        ANTIGRAVITY_CSRF_TOKEN: "",
        ANTIGRAVITY_ROOT_CONVERSATION_ID: "",
        PLUGIN_ROOT,
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        assert.equal(code, 0, `Hook 应以 0 退出，stderr=${stderr}`);
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(err);
      }
    });
    child.stdin.end(stdinText, "utf8");
  });
}

test("PreInvocation Hook 严格遵守 protojson 契约与门控条件", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zh-title-hook-"));
  try {
    // 1. 畸形输入 fail-open 返回 {}
    const bad = await runHookProcess("not-valid-json", { PLUGIN_DATA: dataDir });
    assert.deepEqual(bad, {});

    // 2. invocationNum > 0 直接静默返回 {}
    const midTurn = await runHookProcess(
      JSON.stringify({
        conversationId: "conv-a",
        invocationNum: 1,
        initialNumSteps: 5,
        lastUserInput: "开发新功能",
      }),
      { PLUGIN_DATA: dataDir }
    );
    assert.deepEqual(midTurn, {});

    // 3. 子代理（ROOT_CONVERSATION_ID 不一致）直接静默返回 {}
    const subagent = await runHookProcess(
      JSON.stringify({
        conversationId: "conv-child",
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: "search files",
      }),
      {
        PLUGIN_DATA: dataDir,
        ANTIGRAVITY_ROOT_CONVERSATION_ID: "conv-root",
      }
    );
    assert.deepEqual(subagent, {});

    // 4. 新会话首轮（invocationNum == 0）注入合法 PreInvocationHookResult
    const first = await runHookProcess(
      JSON.stringify({
        conversationId: "conv-a",
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: "帮我开发中文会话标题自动更新插件",
      }),
      { PLUGIN_DATA: dataDir }
    );
    assert.deepEqual(Object.keys(first), ["injectSteps"]);
    assert.equal(first.injectSteps.length, 1);
    const sysMsg = first.injectSteps[0].systemMessage.systemMessage;
    assert.match(sysMsg, /\[zh-conversation-title\]/);
    assert.match(sysMsg, /update-title\.js/);
    assert.match(sysMsg, /--title/);

    // 5. 关闭插件开关后静默返回 {}
    fs.writeFileSync(path.join(dataDir, "config.json"), JSON.stringify({ enabled: false }), "utf8");
    const disabled = await runHookProcess(
      JSON.stringify({
        conversationId: "conv-b",
        invocationNum: 0,
        initialNumSteps: 1,
        lastUserInput: "新会话测试",
      }),
      { PLUGIN_DATA: dataDir }
    );
    assert.deepEqual(disabled, {});
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("PreInvocation Hook 具备 LS 凭据时可提前识别手动改名与英文回写", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zh-title-hook-ls-"));
  let currentRemoteTitle = "我的手工中文标题";

  const server = http.createServer((req, res) => {
    if (req.url === "/product.v1.ConversationService/GetConversation") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "conv-live",
          metadata: { parentConversationId: "" },
          annotations: { title: currentRemoteTitle },
          state: { summary: "" },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const lsAddress = `127.0.0.1:${addr.port}`;

  try {
    // 预置上次自动写入记录
    fs.writeFileSync(
      path.join(dataDir, "state.json"),
      JSON.stringify({
        version: 1,
        conversations: {
          "conv-live": {
            turnCount: 1,
            lastTitleTurn: 1,
            lastSeenInitialNumSteps: 1,
            lastAutoTitle: "自动生成的中文标题",
            lastUserKeywords: ["自动", "标题"],
            locked: false,
            updatedAt: new Date().toISOString(),
          },
        },
      }),
      "utf8"
    );

    // 1. 远端被手工改为其他中文 -> 自动锁定并返回 {}
    const out1 = await runHookProcess(
      JSON.stringify({
        conversationId: "conv-live",
        invocationNum: 0,
        initialNumSteps: 4,
        lastUserInput: "继续下一步",
      }),
      {
        PLUGIN_DATA: dataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: "mock-token",
      }
    );
    assert.deepEqual(out1, {});
    const st1 = JSON.parse(fs.readFileSync(path.join(dataDir, "state.json"), "utf8"));
    assert.equal(st1.conversations["conv-live"].locked, true);

    // 2. 重置解锁并模拟系统英文回写 -> 注入恢复指令
    st1.conversations["conv-live"].locked = false;
    fs.writeFileSync(path.join(dataDir, "state.json"), JSON.stringify(st1), "utf8");
    currentRemoteTitle = "Auto Generated English Title";

    const out2 = await runHookProcess(
      JSON.stringify({
        conversationId: "conv-live",
        invocationNum: 0,
        initialNumSteps: 8,
        lastUserInput: "再看一眼",
      }),
      {
        PLUGIN_DATA: dataDir,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: "mock-token",
      }
    );
    assert.ok(out2.injectSteps && out2.injectSteps.length === 1);
    assert.match(out2.injectSteps[0].systemMessage.systemMessage, /--verify/);
  } finally {
    server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
