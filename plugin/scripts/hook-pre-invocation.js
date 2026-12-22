// @ts-check
"use strict";

const path = require("path");
const { getDefaultDataDir, loadConfig, resolveDataDir } = require("../lib/config");
const {
  evaluatePreInvocation,
  isSubagentHookPayload,
  loadState,
  saveState,
  toPosixPath,
} = require("../lib/state-store");
const { getConversation } = require("../lib/conversation-api");

/**
 * 构建极简的更新命令字符串。
 * @param {string} scriptPath
 * @param {string} dataDir
 * @param {string} defaultDataDir
 */
function buildBaseCommand(scriptPath, dataDir, defaultDataDir) {
  const normalizedScript = toPosixPath(scriptPath);
  const normalizedData = toPosixPath(dataDir);
  const normalizedDefault = toPosixPath(defaultDataDir);
  if (normalizedData !== normalizedDefault) {
    return `node "${normalizedScript}" --data-dir "${normalizedData}"`;
  }
  return `node "${normalizedScript}"`;
}

/**
 * 按触发原因构建精简 systemMessage，严控 token 体积。
 * @param {{
 *   reason: string,
 *   baseCmd: string,
 *   config: { preferredMinChars: number, preferredMaxChars: number },
 *   record: Record<string, any>
 * }} params
 */
function buildInjectionMessage({ reason, baseCmd, config, record }) {
  const lenRange = `${config.preferredMinChars}~${config.preferredMaxChars}字`;
  const prevTitle = record.lastAutoTitle ? `（当前标题：“${record.lastAutoTitle}”）` : "";

  switch (reason) {
    case "initial":
      return `[zh-conversation-title] 新会话需设置中文标题（${lenRange}精炼短语，无句末标点）。请在本轮核心工作临近完成、输出最终回复前执行：${baseCmd} --title "<中文标题>"（不要向用户播报改名过程；子代理忽略）。`;
    case "verify_initial":
      return `[zh-conversation-title] 请本轮顺手执行一次轻量标题核验防止首轮英文回写：${baseCmd} --verify（无需向用户播报）。`;
    case "restore_english":
      return `[zh-conversation-title] 检测到当前会话标题回退为英文，请本轮顺手执行恢复：${baseCmd} --verify（若主题已演进可直接用 --title "<${lenRange}中文标题>" 覆盖，无需播报）。`;
    case "periodic":
      return `[zh-conversation-title] 会话已推进多轮${prevTitle}。请结合最新完整进展提炼 ${lenRange}精炼中文短语（无句末标点），本轮顺手执行：${baseCmd} --title "<中文标题>"（若主题未变可保持精炼同步，无需向用户播报）。`;
    case "topic_shift_candidate":
      return `[zh-conversation-title] 检测到本轮用户输入可能切换了主题${prevTitle}。仅当核心任务或阶段确已变化时，本轮顺手执行：${baseCmd} --title "<${lenRange}中文标题>"；若仍属原主题则忽略（无需播报）。`;
    default:
      return "";
  }
}

/**
 * 处理 PreInvocation Hook 输入，返回严格符合 PreInvocationHookResult protojson 的对象。
 * @param {Record<string, any>} payload
 * @param {{
 *   env?: NodeJS.ProcessEnv,
 *   pluginRoot?: string,
 *   dataDir?: string,
 *   homeDir?: string,
 *   getConversationFn?: typeof getConversation,
 *   nowIso?: string
 * }} [opts]
 */
async function handlePreInvocation(payload, opts = {}) {
  const env = opts.env || process.env;

  if (!payload || typeof payload !== "object") {
    return {};
  }
  if (typeof payload.invocationNum === "number" && payload.invocationNum !== 0) {
    return {};
  }
  if (typeof payload.conversationId !== "string" || !payload.conversationId.trim()) {
    return {};
  }
  if (isSubagentHookPayload(payload, env)) {
    return {};
  }

  const defaultDataDir = getDefaultDataDir(opts.homeDir);
  const dataDir = resolveDataDir(opts.dataDir, env, opts.homeDir);
  const config = loadConfig(dataDir);
  if (!config.enabled) {
    return {};
  }

  const state = loadState(dataDir);

  // 若 Hook 子进程自身被官方注入了 LS 凭据，优先做一次短超时只读查询以提前识别手动改名/英文回写/子代理
  let liveConversation = null;
  const address = env.ANTIGRAVITY_LS_ADDRESS;
  const csrfToken = env.ANTIGRAVITY_CSRF_TOKEN;
  if (address && csrfToken) {
    const getter = opts.getConversationFn || getConversation;
    try {
      const conv = await getter({
        address,
        csrfToken,
        conversationId: payload.conversationId.trim(),
        timeoutMs: 600,
      });
      if (conv && typeof conv === "object") {
        liveConversation = {
          title: conv.annotations && typeof conv.annotations.title === "string" ? conv.annotations.title : "",
          summary: conv.state && typeof conv.state.summary === "string" ? conv.state.summary : "",
          parentConversationId:
            conv.metadata && typeof conv.metadata.parentConversationId === "string"
              ? conv.metadata.parentConversationId
              : "",
        };
      }
    } catch {
      // 探测失败静默回退到纯本地状态机（绝不阻塞对话）
      liveConversation = null;
    }
  }

  const decision = evaluatePreInvocation(state, config, payload, liveConversation, opts.nowIso);
  saveState(dataDir, state);

  if (!decision.shouldInject || !decision.record) {
    return {};
  }

  const pluginRoot = opts.pluginRoot || env.PLUGIN_ROOT || path.resolve(__dirname, "..");
  const scriptPath = path.join(pluginRoot, "scripts", "update-title.js");
  const baseCmd = buildBaseCommand(scriptPath, dataDir, defaultDataDir);
  const message = buildInjectionMessage({
    reason: decision.reason,
    baseCmd,
    config,
    record: decision.record,
  });

  if (!message) {
    return {};
  }

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: message,
        },
      },
    ],
  };
}

async function readStdinJson() {
  const chunks = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    total += chunk.length;
    if (total <= 1024 * 1024) {
      chunks.push(chunk);
    } else {
      return null;
    }
  }
  if (!chunks.length) return null;
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return null;
  return JSON.parse(text);
}

async function main() {
  try {
    const payload = await readStdinJson();
    const result = await handlePreInvocation(payload);
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch {
    // 严格 fail-open：任何异常都返回合法空对象，确保绝不影响主对话流
    process.stdout.write("{}\n");
  }
}

if (require.main === module) {
  main();
}

module.exports = {
  buildBaseCommand,
  buildInjectionMessage,
  handlePreInvocation,
};
