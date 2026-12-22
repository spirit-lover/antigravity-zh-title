// @ts-check
"use strict";

const assert = require("node:assert/strict");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const REPO_ROOT = path.resolve(__dirname, "..");
const UPDATE_SCRIPT = path.join(REPO_ROOT, "plugin", "scripts", "update-title.js");
const INSTALL_SCRIPT = path.join(REPO_ROOT, "scripts", "install.mjs");

function createMockConversationServer(initialStore) {
  const store = new Map(Object.entries(initialStore));
  const calls = [];
  const expectedToken = "secret-csrf-token-do-not-leak";

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const token = req.headers["x-antigravity-csrf-token"];
      const protocol = req.headers["connect-protocol-version"];
      if (token !== expectedToken || protocol !== "1") {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "forbidden" }));
        return;
      }

      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      calls.push({ url: req.url, body });

      const cid = body.conversationId;
      const item = store.get(cid);
      if (!item) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ message: "not found" }));
        return;
      }

      if (req.url === "/product.v1.ConversationService/GetConversation") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(item));
        return;
      }

      if (req.url === "/product.v1.ConversationService/UpdateConversation") {
        if (body.annotations && typeof body.annotations.title === "string") {
          item.annotations.title = body.annotations.title;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(item));
        return;
      }

      res.writeHead(404);
      res.end("{}");
    });
  });

  return { server, store, calls, expectedToken };
}

function runUpdateCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [UPDATE_SCRIPT, ...args], {
      env: {
        ...process.env,
        ANTIGRAVITY_ROOT_CONVERSATION_ID: "",
        ...env,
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
        resolve({
          exitCode: code,
          json: JSON.parse(stdout.trim()),
          stderr,
        });
      } catch (err) {
        reject(new Error(`解析输出失败 (code=${code}, stdout=${stdout}, stderr=${stderr}): ${err.message}`));
      }
    });
  });
}

test("update-title.js 端到端覆盖改名、手动改名保护、首轮竞态恢复、子代理跳过与配置管理", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "zh-title-cli-"));
  const oldCreateTime = new Date(Date.now() - 60_000).toISOString();
  const freshCreateTime = new Date(Date.now() - 1_000).toISOString();

  const mock = createMockConversationServer({
    "conv-main": {
      id: "conv-main",
      metadata: { createTime: oldCreateTime, parentConversationId: "" },
      annotations: { title: "Dynamic Chinese Chat Title Generator" },
      state: { summary: "hello", runState: "RUN_STATE_RUNNING" },
    },
    "conv-race": {
      id: "conv-race",
      metadata: { createTime: freshCreateTime, parentConversationId: "" },
      annotations: { title: "" },
      state: { summary: "hi", runState: "RUN_STATE_RUNNING" },
    },
    "conv-legacy-zh": {
      id: "conv-legacy-zh",
      metadata: { createTime: oldCreateTime, parentConversationId: "" },
      annotations: { title: "历史手工中文标题" },
      state: { summary: "old", runState: "RUN_STATE_IDLE" },
    },
    "conv-sub": {
      id: "conv-sub",
      metadata: { createTime: oldCreateTime, parentConversationId: "conv-main" },
      annotations: { title: "Subagent Research" },
      state: { summary: "sub", runState: "RUN_STATE_RUNNING" },
    },
  });

  await new Promise((resolve) => mock.server.listen(0, "127.0.0.1", resolve));
  const address = `127.0.0.1:${mock.server.address().port}`;
  const baseEnv = {
    ANTIGRAVITY_LS_ADDRESS: address,
    ANTIGRAVITY_CSRF_TOKEN: mock.expectedToken,
    ANTIGRAVITY_CONVERSATION_ID: "conv-main",
    ZH_TITLE_DATA_DIR: dataDir,
  };

  try {
    // 1. 首轮覆盖英文标题
    const r1 = await runUpdateCli(["--title", "开发中文会话标题自动更新插件。"], baseEnv);
    assert.equal(r1.exitCode, 0);
    assert.equal(r1.json.status, "updated");
    assert.equal(r1.json.title, "开发中文会话标题自动更新插件");
    assert.equal(r1.json.needsVerify, false);
    assert.equal(mock.store.get("conv-main").annotations.title, "开发中文会话标题自动更新插件");

    // 2. 使用 --title-b64 更新标题
    const b64 = Buffer.from("完善中文标题插件测试与部署", "utf8").toString("base64");
    const rB64 = await runUpdateCli(["--title-b64", b64], baseEnv);
    assert.equal(rB64.exitCode, 0);
    assert.equal(rB64.json.status, "updated");
    assert.equal(mock.store.get("conv-main").annotations.title, "完善中文标题插件测试与部署");

    // 3. 拒绝纯英文标题
    const rBad = await runUpdateCli(["--title", "English Only Title"], baseEnv);
    assert.equal(rBad.exitCode, 1);
    assert.equal(rBad.json.error, "TITLE_MUST_CONTAIN_CHINESE");

    // 4. 模拟用户在侧边栏手工改为自定义中文标题 -> 下次更新自动锁定并跳过
    mock.store.get("conv-main").annotations.title = "我的自定义中文名称";
    const rManual = await runUpdateCli(["--title", "尝试覆盖手工标题"], baseEnv);
    assert.equal(rManual.exitCode, 0);
    assert.equal(rManual.json.status, "skipped_manual_title");
    assert.equal(rManual.json.locked, true);
    assert.equal(mock.store.get("conv-main").annotations.title, "我的自定义中文名称");

    // 5. --force 可强制覆盖并解除锁定
    const rForce = await runUpdateCli(["--title", "强制刷新后的中文标题", "--force"], baseEnv);
    assert.equal(rForce.exitCode, 0);
    assert.equal(rForce.json.status, "updated");
    assert.equal(mock.store.get("conv-main").annotations.title, "强制刷新后的中文标题");

    // 6. --lock / --unlock / --status
    assert.equal((await runUpdateCli(["--lock"], baseEnv)).json.status, "locked");
    assert.equal((await runUpdateCli(["--title", "锁定后应被跳过"], baseEnv)).json.status, "skipped_locked");
    assert.equal((await runUpdateCli(["--unlock"], baseEnv)).json.status, "unlocked");
    const rStatus = await runUpdateCli(["--status"], baseEnv);
    assert.equal(rStatus.exitCode, 0);
    assert.equal(rStatus.json.remote.title, "强制刷新后的中文标题");
    assert.equal(rStatus.json.localState.locked, false);

    // 7. 历史已有中文标题自动保护
    const rLegacy = await runUpdateCli(["--title", "尝试改历史中文", "--conversation-id", "conv-legacy-zh"], baseEnv);
    assert.equal(rLegacy.exitCode, 0);
    assert.equal(rLegacy.json.status, "skipped_existing_chinese_title");
    assert.equal(mock.store.get("conv-legacy-zh").annotations.title, "历史手工中文标题");

    // 8. 子代理会话自动跳过且不发出 UpdateConversation
    const callsBeforeSub = mock.calls.length;
    const rSub = await runUpdateCli(["--title", "子代理不应改名", "--conversation-id", "conv-sub"], baseEnv);
    assert.equal(rSub.exitCode, 0);
    assert.equal(rSub.json.status, "skipped_subagent");
    assert.equal(
      mock.calls.slice(callsBeforeSub).some((c) => c.url.includes("UpdateConversation")),
      false
    );

    // 9. 首轮极速完成触发 needsVerify，并模拟系统英文覆盖后用 --verify 自动恢复
    const rRace1 = await runUpdateCli(["--title", "首轮快速中文标题", "--conversation-id", "conv-race"], baseEnv);
    assert.equal(rRace1.exitCode, 0);
    assert.equal(rRace1.json.needsVerify, true);
    mock.store.get("conv-race").annotations.title = "Delayed English Auto Title";
    const rVerify = await runUpdateCli(["--verify", "--conversation-id", "conv-race"], baseEnv);
    assert.equal(rVerify.exitCode, 0);
    assert.equal(rVerify.json.status, "restored_title");
    assert.equal(mock.store.get("conv-race").annotations.title, "首轮快速中文标题");

    // 10. 配置读取与修改
    const rCfgSet = await runUpdateCli(["--config-set", "updateIntervalTurns=3", "--config-set", "topicShiftDetection=false"], baseEnv);
    assert.equal(rCfgSet.exitCode, 0);
    assert.equal(rCfgSet.json.config.updateIntervalTurns, 3);
    assert.equal(rCfgSet.json.config.topicShiftDetection, false);
    const rCfgGet = await runUpdateCli(["--config-get"], baseEnv);
    assert.equal(rCfgGet.json.config.updateIntervalTurns, 3);

    // 11. 错误回显不得泄露 CSRF Token
    const rAuthErr = await runUpdateCli(["--title", "鉴权失败测试"], {
      ...baseEnv,
      ANTIGRAVITY_CSRF_TOKEN: "wrong-secret-token-xyz",
    });
    assert.equal(rAuthErr.exitCode, 1);
    assert.equal(JSON.stringify(rAuthErr.json).includes("wrong-secret-token-xyz"), false);
  } finally {
    mock.server.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("install.mjs 支持干跑预演、镜像同步、清理陈旧文件与安全卸载", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "zh-title-inst-"));
  const targetDir = path.join(tmpRoot, "zh-conversation-title");
  try {
    const dry = spawnSync(process.execPath, [INSTALL_SCRIPT, "--target", targetDir, "--dry-run"], {
      encoding: "utf8",
    });
    assert.equal(dry.status, 0, dry.stderr);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.ok(dryJson.added.includes("plugin.json"));
    assert.equal(fs.existsSync(targetDir), false);

    const inst = spawnSync(process.execPath, [INSTALL_SCRIPT, "--target", targetDir], {
      encoding: "utf8",
    });
    assert.equal(inst.status, 0, inst.stderr);
    assert.equal(fs.existsSync(path.join(targetDir, "plugin.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "hooks.json")), true);
    assert.equal(fs.existsSync(path.join(targetDir, "scripts", "update-title.js")), true);

    // 写入陈旧文件，再次同步应自动清理
    const stale = path.join(targetDir, "obsolete.txt");
    fs.writeFileSync(stale, "old", "utf8");
    const sync2 = spawnSync(process.execPath, [INSTALL_SCRIPT, "--target", targetDir], {
      encoding: "utf8",
    });
    assert.equal(sync2.status, 0);
    const sync2Json = JSON.parse(sync2.stdout);
    assert.deepEqual(sync2Json.removed, ["obsolete.txt"]);
    assert.equal(fs.existsSync(stale), false);

    // 卸载
    const uninst = spawnSync(process.execPath, [INSTALL_SCRIPT, "--target", targetDir, "--uninstall"], {
      encoding: "utf8",
    });
    assert.equal(uninst.status, 0);
    assert.equal(fs.existsSync(targetDir), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
