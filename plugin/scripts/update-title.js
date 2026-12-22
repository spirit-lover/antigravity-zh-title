// @ts-check
"use strict";

const { loadConfig, resolveDataDir, saveConfig } = require("../lib/config");
const {
  INITIAL_RACE_WINDOW_MS,
  extractTokens,
  getOrCreateRecord,
  hasChinese,
  loadState,
  normalizeTitle,
  saveState,
} = require("../lib/state-store");
const { getConversation, updateConversationTitle } = require("../lib/conversation-api");

/**
 * 解析命令行参数。
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const opts = {
    title: null,
    titleB64: null,
    force: false,
    verify: false,
    lock: false,
    unlock: false,
    status: false,
    configGet: false,
    configSet: /** @type {string[]} */ ([]),
    conversationId: null,
    dataDir: null,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--title" && i + 1 < argv.length) {
      opts.title = argv[++i];
    } else if (arg.startsWith("--title=")) {
      opts.title = arg.slice("--title=".length);
    } else if (arg === "--title-b64" && i + 1 < argv.length) {
      opts.titleB64 = argv[++i];
    } else if (arg.startsWith("--title-b64=")) {
      opts.titleB64 = arg.slice("--title-b64=".length);
    } else if (arg === "--force") {
      opts.force = true;
    } else if (arg === "--verify") {
      opts.verify = true;
    } else if (arg === "--lock") {
      opts.lock = true;
    } else if (arg === "--unlock") {
      opts.unlock = true;
    } else if (arg === "--status") {
      opts.status = true;
    } else if (arg === "--config-get") {
      opts.configGet = true;
    } else if (arg === "--config-set" && i + 1 < argv.length) {
      opts.configSet.push(argv[++i]);
    } else if (arg.startsWith("--config-set=")) {
      opts.configSet.push(arg.slice("--config-set=".length));
    } else if (arg === "--conversation-id" && i + 1 < argv.length) {
      opts.conversationId = argv[++i];
    } else if (arg.startsWith("--conversation-id=")) {
      opts.conversationId = arg.slice("--conversation-id=".length);
    } else if (arg === "--data-dir" && i + 1 < argv.length) {
      opts.dataDir = argv[++i];
    } else if (arg.startsWith("--data-dir=")) {
      opts.dataDir = arg.slice("--data-dir=".length);
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }

  return opts;
}

function getHelpText() {
  return [
    "用法: node update-title.js [选项]",
    "  --title <中文标题>         设置当前会话中文标题（默认启用手动改名保护）",
    "  --title-b64 <base64>       以 UTF-8 Base64 传入中文标题",
    "  --force                    强制覆盖标题并解除锁定",
    "  --verify                   核验首轮中文标题是否被系统英文覆写并自动恢复",
    "  --lock / --unlock          锁定或解锁当前会话的自动标题更新",
    "  --status                   查看当前会话远端标题与本地状态",
    "  --config-get               查看当前全局配置",
    "  --config-set key=value     修改全局配置项（可重复传入）",
    "  --conversation-id <id>     显式指定会话 ID（默认读取 ANTIGRAVITY_CONVERSATION_ID）",
    "  --data-dir <dir>           显式指定数据目录",
  ].join("\n");
}

/**
 * 解析并执行 update-title 核心业务逻辑。
 * @param {string[]} argv
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   homeDir?: string,
 *   now?: () => number,
 *   api?: { getConversation: typeof getConversation, updateConversationTitle: typeof updateConversationTitle }
 * }} [deps]
 */
async function runCli(argv, deps = {}) {
  const env = deps.env || process.env;
  const nowFn = deps.now || Date.now;
  const api = deps.api || { getConversation, updateConversationTitle };
  const opts = parseArgs(argv);

  if (opts.help) {
    return { exitCode: 0, output: { ok: true, status: "help", help: getHelpText() } };
  }

  const dataDir = resolveDataDir(opts.dataDir, env, deps.homeDir);

  // 1. 纯配置查询 / 修改（无需会话 ID 或 LS 连接）
  if (opts.configGet || opts.configSet.length > 0) {
    if (opts.configSet.length > 0) {
      /** @type {Record<string, string>} */
      const patch = {};
      for (const pair of opts.configSet) {
        const eqIdx = pair.indexOf("=");
        if (eqIdx <= 0) {
          return {
            exitCode: 1,
            output: { ok: false, status: "invalid_config_arg", message: `配置参数格式须为 key=value，收到：${pair}` },
          };
        }
        const key = pair.slice(0, eqIdx).trim();
        const val = pair.slice(eqIdx + 1).trim();
        patch[key] = val;
      }
      const updated = saveConfig(dataDir, patch);
      return { exitCode: 0, output: { ok: true, status: "config_updated", dataDir, config: updated } };
    }
    const config = loadConfig(dataDir);
    return { exitCode: 0, output: { ok: true, status: "config_read", dataDir, config } };
  }

  const conversationId = (opts.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || "").trim();
  if (!conversationId) {
    return {
      exitCode: 1,
      output: { ok: false, status: "missing_conversation_id", message: "缺少会话 ID（ANTIGRAVITY_CONVERSATION_ID 或 --conversation-id）" },
    };
  }

  const nowMs = nowFn();
  const nowIso = new Date(nowMs).toISOString();
  const config = loadConfig(dataDir);
  const state = loadState(dataDir);
  const record = getOrCreateRecord(state, conversationId, nowIso);

  // 2. 锁定 / 解锁（纯本地状态操作）
  if (opts.lock && opts.unlock) {
    return { exitCode: 1, output: { ok: false, status: "invalid_args", message: "不能同时指定 --lock 与 --unlock" } };
  }
  if (opts.lock) {
    record.locked = true;
    record.lockReason = "user_locked";
    record.needsVerify = false;
    record.updatedAt = nowIso;
    saveState(dataDir, state);
    return { exitCode: 0, output: { ok: true, status: "locked", conversationId, locked: true } };
  }
  if (opts.unlock) {
    record.locked = false;
    record.lockReason = "";
    record.updatedAt = nowIso;
    saveState(dataDir, state);
    return { exitCode: 0, output: { ok: true, status: "unlocked", conversationId, locked: false } };
  }

  const address = (env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrfToken = (env.ANTIGRAVITY_CSRF_TOKEN || "").trim();

  // 3. 状态查看
  if (opts.status) {
    let remote = null;
    let remoteError = null;
    if (address && csrfToken) {
      try {
        const conv = await api.getConversation({ address, csrfToken, conversationId });
        remote = {
          title: conv?.annotations?.title || "",
          summary: conv?.state?.summary || "",
          runState: conv?.state?.runState || "",
          createTime: conv?.metadata?.createTime || "",
          parentConversationId: conv?.metadata?.parentConversationId || "",
        };
      } catch (err) {
        remoteError = err instanceof Error ? err.message : String(err);
      }
    }
    return {
      exitCode: 0,
      output: {
        ok: true,
        status: "ok",
        conversationId,
        dataDir,
        config,
        remote,
        remoteError,
        localState: record,
      },
    };
  }

  // 以下操作均需要访问官方 ConversationService
  if (!address || !csrfToken) {
    return {
      exitCode: 1,
      output: {
        ok: false,
        status: "missing_ls_env",
        message: "缺少 ANTIGRAVITY_LS_ADDRESS 或 ANTIGRAVITY_CSRF_TOKEN 环境变量",
      },
    };
  }

  const rootId = (env.ANTIGRAVITY_ROOT_CONVERSATION_ID || "").trim();
  if (!opts.force && rootId && rootId !== conversationId) {
    record.isSubagent = true;
    record.updatedAt = nowIso;
    saveState(dataDir, state);
    return { exitCode: 0, output: { ok: true, status: "skipped_subagent", conversationId } };
  }

  const liveConv = await api.getConversation({ address, csrfToken, conversationId });
  const parentId = liveConv?.metadata?.parentConversationId || "";
  if (!opts.force && parentId) {
    record.isSubagent = true;
    record.updatedAt = nowIso;
    saveState(dataDir, state);
    return { exitCode: 0, output: { ok: true, status: "skipped_subagent", conversationId } };
  }

  const currentTitle = typeof liveConv?.annotations?.title === "string" ? liveConv.annotations.title.trim() : "";

  // 4. --verify 模式：仅核验首轮中文标题是否被系统英文异步回写，若回写则自动恢复
  if (opts.verify) {
    if (!record.lastAutoTitle) {
      record.needsVerify = false;
      record.updatedAt = nowIso;
      saveState(dataDir, state);
      return { exitCode: 0, output: { ok: true, status: "verify_no_cached_title", conversationId, currentTitle } };
    }
    if (currentTitle && hasChinese(currentTitle)) {
      if (config.respectManualRename && currentTitle !== record.lastAutoTitle) {
        record.locked = true;
        record.lockReason = "manual_rename_detected";
        record.manualTitleObserved = currentTitle;
        record.needsVerify = false;
        record.verifiedAfterInitial = true;
        record.updatedAt = nowIso;
        saveState(dataDir, state);
        return {
          exitCode: 0,
          output: { ok: true, status: "locked_manual_title", conversationId, currentTitle },
        };
      }
      record.needsVerify = false;
      record.verifiedAfterInitial = true;
      record.updatedAt = nowIso;
      saveState(dataDir, state);
      return { exitCode: 0, output: { ok: true, status: "verified_ok", conversationId, currentTitle } };
    }

    // 当前远端标题为空或纯英文，自动恢复为本地记录的中文标题
    await api.updateConversationTitle({
      address,
      csrfToken,
      conversationId,
      title: record.lastAutoTitle,
    });
    record.needsVerify = false;
    record.verifiedAfterInitial = true;
    record.updatedAt = nowIso;
    saveState(dataDir, state);
    return {
      exitCode: 0,
      output: {
        ok: true,
        status: "restored_title",
        conversationId,
        previousTitle: currentTitle,
        title: record.lastAutoTitle,
      },
    };
  }

  // 5. 更新标题模式（--title 或 --title-b64）
  let rawTitle = opts.title;
  if (opts.titleB64 !== null) {
    try {
      rawTitle = Buffer.from(opts.titleB64, "base64").toString("utf8");
    } catch {
      return { exitCode: 1, output: { ok: false, status: "invalid_base64", message: "--title-b64 解码失败" } };
    }
  }
  if (rawTitle === null) {
    return {
      exitCode: 1,
      output: { ok: false, status: "missing_action", message: "请提供 --title、--verify、--lock、--unlock、--status 或 --config-get/--config-set" },
    };
  }

  const normalized = normalizeTitle(rawTitle, config);
  if (!normalized.ok) {
    return {
      exitCode: 1,
      output: {
        ok: false,
        status: "invalid_title",
        error: normalized.error,
        message: normalized.message,
      },
    };
  }

  if (!opts.force && config.respectManualRename) {
    if (record.locked) {
      return {
        exitCode: 0,
        output: {
          ok: true,
          status: "skipped_locked",
          conversationId,
          lockReason: record.lockReason || "locked",
          currentTitle,
        },
      };
    }

    if (currentTitle && hasChinese(currentTitle)) {
      if (record.lastAutoTitle && currentTitle !== record.lastAutoTitle) {
        record.locked = true;
        record.lockReason = "manual_rename_detected";
        record.manualTitleObserved = currentTitle;
        record.needsVerify = false;
        record.updatedAt = nowIso;
        saveState(dataDir, state);
        return {
          exitCode: 0,
          output: {
            ok: true,
            status: "skipped_manual_title",
            conversationId,
            currentTitle,
            locked: true,
          },
        };
      }
      if (!record.lastAutoTitle) {
        record.locked = true;
        record.lockReason = "existing_chinese_title";
        record.manualTitleObserved = currentTitle;
        record.needsVerify = false;
        record.updatedAt = nowIso;
        saveState(dataDir, state);
        return {
          exitCode: 0,
          output: {
            ok: true,
            status: "skipped_existing_chinese_title",
            conversationId,
            currentTitle,
            locked: true,
          },
        };
      }
    }
  }

  const hadAutoTitle = Boolean(record.lastAutoTitle);
  if (currentTitle === normalized.title) {
    record.lastAutoTitle = normalized.title;
    record.lastTitleTurn = Math.max(record.turnCount || 1, 1);
    record.lastUserKeywords = extractTokens(`${record.lastUserInputPreview || ""} ${normalized.title}`);
    if (opts.force) {
      record.locked = false;
      record.lockReason = "";
    }
    record.updatedAt = nowIso;
    saveState(dataDir, state);
    return {
      exitCode: 0,
      output: {
        ok: true,
        status: "unchanged",
        conversationId,
        title: normalized.title,
      },
    };
  }

  await api.updateConversationTitle({
    address,
    csrfToken,
    conversationId,
    title: normalized.title,
  });

  const createMs = Date.parse(liveConv?.metadata?.createTime || "");
  const withinRaceWindow = Number.isFinite(createMs) && (nowMs - createMs) < INITIAL_RACE_WINDOW_MS;

  record.lastAutoTitle = normalized.title;
  record.lastTitleTurn = Math.max(record.turnCount || 1, 1);
  record.lastUserKeywords = extractTokens(`${record.lastUserInputPreview || ""} ${normalized.title}`);
  if (opts.force) {
    record.locked = false;
    record.lockReason = "";
  }
  if (!hadAutoTitle && withinRaceWindow) {
    record.needsVerify = true;
    record.verifiedAfterInitial = false;
  } else {
    record.needsVerify = false;
    record.verifiedAfterInitial = true;
  }
  record.updatedAt = nowIso;
  saveState(dataDir, state);

  return {
    exitCode: 0,
    output: {
      ok: true,
      status: "updated",
      conversationId,
      previousTitle: currentTitle,
      title: normalized.title,
      truncated: normalized.truncated,
      needsVerify: record.needsVerify,
    },
  };
}

async function main() {
  try {
    const res = await runCli(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(res.output)}\n`);
    process.exitCode = res.exitCode;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(`${JSON.stringify({ ok: false, status: "error", message: msg })}\n`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  parseArgs,
  runCli,
};
