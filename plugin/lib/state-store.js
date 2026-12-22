// @ts-check
"use strict";

const path = require("path");
const { DEFAULT_CONFIG, getStatePath, readJsonSafe, writeJsonAtomic } = require("./config");

const STATE_VERSION = 1;
const MAX_CONVERSATIONS = 500;
const INITIAL_RACE_WINDOW_MS = 8000;

const CJK_REGEX = /[\u4e00-\u9fff]/;

const ZH_STOPWORDS = new Set([
  "帮我", "一下", "这个", "那个", "可以", "请问", "需要", "一个", "怎么", "如何",
  "什么", "没有", "还是", "就是", "以及", "然后", "现在", "如果", "我们", "你们",
  "他们", "是否", "这里", "那里", "因为", "所以", "但是", "或者", "已经", "不要",
  "应该", "能够", "进行", "使用", "当前", "问题", "一下", "看看", "谢谢", "麻烦",
]);

const SHORT_CONFIRMATION_REGEX = /^(?:好|好的|行|可以|嗯|嗯嗯|确认|同意|继续|通过|收到|没问题|就这样|按这个来|开始吧|执行吧|ok|okay|yes|yep|go|proceed|continue|done|approve|approved|[a-d][1-9]?|[1-9])$/i;

const EXPLICIT_TOPIC_SHIFT_REGEX = /(换个问题|换一个话题|换个话题|换个方向|另一个需求|另一个问题|新需求|新话题|顺便帮我|顺带帮我|接下来做|接下来帮我|现在开始做|现在帮我做|转到下一个|切换到另一个|除此之外再|另外帮我|另外再帮我)/;

const WRAPPER_PAIRS = [
  ["\"", "\""],
  ["'", "'"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
  ["`", "`"],
  ["《", "》"],
  ["【", "】"],
];

/**
 * 判断字符串是否包含中文汉字。
 * @param {unknown} text
 * @returns {boolean}
 */
function hasChinese(text) {
  return typeof text === "string" && CJK_REGEX.test(text);
}

/**
 * 剥离 Antigravity 内部可能包裹的用户输入标签。
 * @param {unknown} text
 * @returns {string}
 */
function stripUserRequestEnvelope(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 清洗并校验中文会话标题。
 * @param {unknown} raw
 * @param {Partial<typeof DEFAULT_CONFIG>} [config]
 */
function normalizeTitle(raw, config = DEFAULT_CONFIG) {
  const minChars = typeof config.minChars === "number" ? config.minChars : DEFAULT_CONFIG.minChars;
  const maxChars = typeof config.maxChars === "number" ? config.maxChars : DEFAULT_CONFIG.maxChars;

  if (typeof raw !== "string") {
    return { ok: false, error: "TITLE_EMPTY", message: "标题不能为空" };
  }

  let cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^(?:标题|会话标题|新标题|title)\s*[:：]\s*/i, "")
    .replace(/^[-•*]\s+/, "")
    .trim();

  let changed = true;
  while (changed && cleaned.length >= 2) {
    changed = false;
    for (const [left, right] of WRAPPER_PAIRS) {
      if (cleaned.startsWith(left) && cleaned.endsWith(right)) {
        cleaned = cleaned.slice(left.length, cleaned.length - right.length).trim();
        changed = true;
      }
    }
  }

  cleaned = cleaned.replace(/[。！？.!?，,；;：:、…~～]+$/g, "").trim();

  if (!cleaned) {
    return { ok: false, error: "TITLE_EMPTY", message: "清洗后的标题为空" };
  }
  if (!hasChinese(cleaned)) {
    return { ok: false, error: "TITLE_MUST_CONTAIN_CHINESE", message: "会话标题必须包含中文汉字" };
  }

  const chars = Array.from(cleaned);
  let truncated = false;
  let finalTitle = cleaned;
  if (chars.length > maxChars) {
    finalTitle = chars.slice(0, maxChars).join("").replace(/[\s\-_/.,，。！？:：；;]+$/g, "").trim();
    truncated = true;
  }

  const finalLen = Array.from(finalTitle).length;
  if (!hasChinese(finalTitle) || finalLen < minChars) {
    return {
      ok: false,
      error: "TITLE_TOO_SHORT",
      message: `标题长度至少需要 ${minChars} 个字符且包含中文（当前：${finalLen}）`,
    };
  }

  return {
    ok: true,
    title: finalTitle,
    truncated,
    length: finalLen,
  };
}

/**
 * 提取文本关键词（英文技术词 + 中文 2-gram），用于轻量主题变化检测。
 * @param {unknown} text
 * @returns {string[]}
 */
function extractTokens(text) {
  const cleaned = stripUserRequestEnvelope(text)
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/[A-Za-z]:\\[^\s"'`]+/g, " ")
    .replace(/\/[\w./-]+/g, " ");

  if (!cleaned) return [];

  /** @type {Set<string>} */
  const tokens = new Set();

  const enMatches = cleaned.match(/[A-Za-z][A-Za-z0-9_+-]{1,24}/g) || [];
  for (const word of enMatches) {
    const lower = word.toLowerCase();
    if (lower !== "the" && lower !== "and" && lower !== "for" && lower !== "with" && lower !== "this" && lower !== "that") {
      tokens.add(lower);
    }
  }

  const zhRuns = cleaned.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of zhRuns) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length - 1; i += 1) {
      const gram = chars[i] + chars[i + 1];
      if (!ZH_STOPWORDS.has(gram)) {
        tokens.add(gram);
      }
    }
  }

  return Array.from(tokens).slice(0, 48);
}

/**
 * 判断用户输入是否为简短确认/选择回复（避免误判切题导致标题抖动）。
 * @param {unknown} text
 * @returns {boolean}
 */
function isShortConfirmation(text) {
  const cleaned = stripUserRequestEnvelope(text)
    .replace(/[。！？.!?，,；;：:、\s]+$/g, "")
    .trim();
  if (!cleaned) return true;
  if (SHORT_CONFIRMATION_REGEX.test(cleaned)) return true;
  const len = Array.from(cleaned).length;
  if (len <= 5 && !EXPLICIT_TOPIC_SHIFT_REGEX.test(cleaned)) {
    return true;
  }
  return false;
}

/**
 * 启发式判断本轮用户输入是否明显偏离上次改标题时的主题。
 * @param {unknown} lastUserInput
 * @param {Record<string, any>} record
 * @returns {boolean}
 */
function detectTopicShift(lastUserInput, record) {
  const cleaned = stripUserRequestEnvelope(lastUserInput);
  if (!cleaned || isShortConfirmation(cleaned)) return false;

  const turnsSinceLast = (record.turnCount || 0) - (record.lastTitleTurn || 0);
  if (turnsSinceLast < 1) return false;

  if (EXPLICIT_TOPIC_SHIFT_REGEX.test(cleaned)) {
    return true;
  }

  const charLen = Array.from(cleaned).length;
  if (turnsSinceLast < 2 || charLen < 24) {
    return false;
  }

  const baseTokens = new Set([
    ...(Array.isArray(record.lastUserKeywords) ? record.lastUserKeywords : []),
    ...extractTokens(record.lastAutoTitle || ""),
  ]);
  if (baseTokens.size < 3) return false;

  const newTokens = extractTokens(cleaned);
  if (newTokens.length < 4) return false;

  let overlapCount = 0;
  for (const tk of newTokens) {
    if (baseTokens.has(tk)) overlapCount += 1;
  }
  const denom = Math.min(newTokens.length, baseTokens.size);
  const ratio = denom > 0 ? overlapCount / denom : 1;
  return ratio < 0.15;
}

/**
 * 根据 Hook 输入与环境变量判断是否属于子代理会话。
 * @param {Record<string, any>} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
function isSubagentHookPayload(payload, env = process.env) {
  const cid = payload && typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const rootId = typeof env.ANTIGRAVITY_ROOT_CONVERSATION_ID === "string" ? env.ANTIGRAVITY_ROOT_CONVERSATION_ID.trim() : "";
  if (cid && rootId && cid !== rootId) {
    return true;
  }
  const tp = payload && typeof payload.transcriptPath === "string" ? payload.transcriptPath : "";
  if (tp && /(?:^|[\\/])subagents(?:[\\/]|$)/i.test(tp)) {
    return true;
  }
  return false;
}

function createEmptyState() {
  return {
    version: STATE_VERSION,
    conversations: {},
  };
}

function loadState(dataDir) {
  const raw = readJsonSafe(getStatePath(dataDir), null);
  if (!raw || typeof raw !== "object" || !raw.conversations || typeof raw.conversations !== "object") {
    return createEmptyState();
  }
  return {
    version: STATE_VERSION,
    conversations: { ...raw.conversations },
  };
}

/**
 * 按 updatedAt 做 LRU 淘汰，防止 state.json 无限增长。
 * @param {{ version: number, conversations: Record<string, any> }} state
 * @param {number} [maxEntries]
 */
function pruneState(state, maxEntries = MAX_CONVERSATIONS) {
  const entries = Object.entries(state.conversations || {});
  if (entries.length <= maxEntries) return state;
  entries.sort((a, b) => {
    const ta = Date.parse(a[1]?.updatedAt || "") || 0;
    const tb = Date.parse(b[1]?.updatedAt || "") || 0;
    return tb - ta;
  });
  state.conversations = Object.fromEntries(entries.slice(0, maxEntries));
  return state;
}

function saveState(dataDir, state) {
  pruneState(state);
  writeJsonAtomic(getStatePath(dataDir), state);
  return state;
}

function getOrCreateRecord(state, conversationId, nowIso = new Date().toISOString()) {
  if (!state.conversations[conversationId] || typeof state.conversations[conversationId] !== "object") {
    state.conversations[conversationId] = {
      turnCount: 0,
      lastTitleTurn: 0,
      lastSeenInitialNumSteps: null,
      lastAutoTitle: "",
      lastUserKeywords: [],
      lastUserInputPreview: "",
      locked: false,
      lockReason: "",
      manualTitleObserved: "",
      isSubagent: false,
      needsVerify: false,
      verifiedAfterInitial: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
  }
  return state.conversations[conversationId];
}

/**
 * 评估 PreInvocation 事件是否应向 Agent 注入中文标题更新提示。
 * @param {{ version: number, conversations: Record<string, any> }} state
 * @param {typeof DEFAULT_CONFIG} config
 * @param {Record<string, any>} payload
 * @param {{ title?: string, summary?: string, parentConversationId?: string } | null} [liveConversation]
 * @param {string} [nowIso]
 */
function evaluatePreInvocation(state, config, payload, liveConversation = null, nowIso = new Date().toISOString()) {
  const cid = typeof payload?.conversationId === "string" ? payload.conversationId.trim() : "";
  if (!cid) {
    return { shouldInject: false, reason: "missing_conversation_id", record: null };
  }

  const record = getOrCreateRecord(state, cid, nowIso);
  record.updatedAt = nowIso;

  if (liveConversation && liveConversation.parentConversationId) {
    record.isSubagent = true;
    return { shouldInject: false, reason: "subagent", record };
  }
  if (record.isSubagent) {
    return { shouldInject: false, reason: "subagent", record };
  }

  // 仅在新回合步骤数变化时递增轮次，确保同轮重入幂等
  const initialNumSteps = typeof payload.initialNumSteps === "number" ? payload.initialNumSteps : null;
  if (initialNumSteps === null || initialNumSteps !== record.lastSeenInitialNumSteps) {
    record.turnCount = (record.turnCount || 0) + 1;
    if (initialNumSteps !== null) {
      record.lastSeenInitialNumSteps = initialNumSteps;
    }
  }

  const cleanedInput = stripUserRequestEnvelope(payload.lastUserInput || "");
  if (cleanedInput && !isShortConfirmation(cleanedInput)) {
    record.lastUserInputPreview = Array.from(cleanedInput).slice(0, 140).join("");
  }

  if (record.locked) {
    return { shouldInject: false, reason: "locked", record };
  }

  if (liveConversation) {
    const liveTitle = typeof liveConversation.title === "string" ? liveConversation.title.trim() : "";
    if (config.respectManualRename && liveTitle && hasChinese(liveTitle)) {
      if (record.lastAutoTitle && liveTitle !== record.lastAutoTitle) {
        record.locked = true;
        record.lockReason = "manual_rename_detected";
        record.manualTitleObserved = liveTitle;
        record.needsVerify = false;
        return { shouldInject: false, reason: "manual_rename_locked", record };
      }
      if (!record.lastAutoTitle) {
        record.locked = true;
        record.lockReason = "existing_chinese_title";
        record.manualTitleObserved = liveTitle;
        record.needsVerify = false;
        return { shouldInject: false, reason: "existing_chinese_locked", record };
      }
    }

    if (record.lastAutoTitle && (!liveTitle || !hasChinese(liveTitle))) {
      return { shouldInject: true, reason: "restore_english", record };
    }

    if (record.lastAutoTitle && liveTitle === record.lastAutoTitle && record.needsVerify) {
      record.needsVerify = false;
      record.verifiedAfterInitial = true;
    }
  }

  if (!record.lastAutoTitle) {
    return { shouldInject: true, reason: "initial", record };
  }

  if (record.needsVerify && !record.verifiedAfterInitial) {
    return { shouldInject: true, reason: "verify_initial", record };
  }

  const turnsSinceLast = (record.turnCount || 0) - (record.lastTitleTurn || 0);
  if (turnsSinceLast >= config.updateIntervalTurns) {
    return { shouldInject: true, reason: "periodic", record };
  }

  if (config.topicShiftDetection && detectTopicShift(payload.lastUserInput, record)) {
    return { shouldInject: true, reason: "topic_shift_candidate", record };
  }

  return { shouldInject: false, reason: "noop", record };
}

/**
 * 格式化命令路径（统一正斜杠，兼容 Windows PowerShell 与 Unix shell）。
 * @param {string} p
 * @returns {string}
 */
function toPosixPath(p) {
  return path.resolve(p).replace(/\\/g, "/");
}

module.exports = {
  STATE_VERSION,
  MAX_CONVERSATIONS,
  INITIAL_RACE_WINDOW_MS,
  hasChinese,
  stripUserRequestEnvelope,
  normalizeTitle,
  extractTokens,
  isShortConfirmation,
  detectTopicShift,
  isSubagentHookPayload,
  createEmptyState,
  loadState,
  pruneState,
  saveState,
  getOrCreateRecord,
  evaluatePreInvocation,
  toPosixPath,
};
