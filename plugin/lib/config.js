// @ts-check
"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PLUGIN_NAME = "zh-conversation-title";

const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  updateIntervalTurns: 4,
  topicShiftDetection: true,
  respectManualRename: true,
  minChars: 4,
  maxChars: 20,
  preferredMinChars: 8,
  preferredMaxChars: 18,
});

const CONFIG_SCHEMA = Object.freeze({
  enabled: { type: "boolean" },
  updateIntervalTurns: { type: "integer", min: 1, max: 50 },
  topicShiftDetection: { type: "boolean" },
  respectManualRename: { type: "boolean" },
  minChars: { type: "integer", min: 2, max: 12 },
  maxChars: { type: "integer", min: 8, max: 40 },
  preferredMinChars: { type: "integer", min: 4, max: 20 },
  preferredMaxChars: { type: "integer", min: 6, max: 32 },
});

/**
 * 返回默认持久化数据目录（独立于插件源码目录，防止同步部署覆盖用户配置与状态）。
 * @param {string} [homeDir]
 * @returns {string}
 */
function getDefaultDataDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "antigravity", "plugin_data", PLUGIN_NAME);
}

/**
 * 解析数据目录：显式参数 > ZH_TITLE_DATA_DIR > PLUGIN_DATA > 默认全局插件数据目录。
 * @param {string} [overrideDir]
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [homeDir]
 * @returns {string}
 */
function resolveDataDir(overrideDir, env = process.env, homeDir = os.homedir()) {
  const candidates = [overrideDir, env.ZH_TITLE_DATA_DIR, env.PLUGIN_DATA];
  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) {
      return path.resolve(item.trim());
    }
  }
  return path.resolve(getDefaultDataDir(homeDir));
}

function getConfigPath(dataDir) {
  return path.join(dataDir, "config.json");
}

function getStatePath(dataDir) {
  return path.join(dataDir, "state.json");
}

/**
 * 安全读取 JSON 文件，不存在或损坏时返回 fallback。
 * @template T
 * @param {string} filePath
 * @param {T} fallback
 * @returns {T}
 */
function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * 原子写入 JSON 文件（tmp + rename，兼容 Windows 短暂锁文件回退）。
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const tmpPath = `${filePath}.${suffix}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : "";
      if (code === "EPERM" || code === "EBUSY" || code === "EXDEV") {
        fs.copyFileSync(tmpPath, filePath);
        try {
          fs.unlinkSync(tmpPath);
        } catch {
          // 忽略临时文件清理失败
        }
      } else {
        throw err;
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略清理异常
      }
    }
  }
}

/**
 * 解析字符串形式的配置值（用于 CLI `--config-set key=value`）。
 * @param {string} key
 * @param {unknown} rawValue
 */
function parseConfigValue(key, rawValue) {
  const rule = CONFIG_SCHEMA[key];
  if (!rule) {
    throw new Error(`未知配置项：${key}（支持项：${Object.keys(CONFIG_SCHEMA).join(", ")}）`);
  }
  if (rule.type === "boolean") {
    if (typeof rawValue === "boolean") return rawValue;
    const normalized = String(rawValue).trim().toLowerCase();
    if (normalized === "true" || normalized === "1" || normalized === "on" || normalized === "yes") {
      return true;
    }
    if (normalized === "false" || normalized === "0" || normalized === "off" || normalized === "no") {
      return false;
    }
    throw new Error(`配置项 ${key} 需要布尔值（true/false），实际收到：${rawValue}`);
  }
  if (rule.type === "integer") {
    const num = typeof rawValue === "number" ? rawValue : Number(String(rawValue).trim());
    if (!Number.isInteger(num) || num < rule.min || num > rule.max) {
      throw new Error(`配置项 ${key} 需要 ${rule.min}~${rule.max} 的整数，实际收到：${rawValue}`);
    }
    return num;
  }
  throw new Error(`不支持的配置类型：${key}`);
}

/**
 * 规整并兜底配置对象。
 * @param {Record<string, unknown> | null | undefined} input
 */
function sanitizeConfig(input) {
  const result = { ...DEFAULT_CONFIG };
  if (input && typeof input === "object") {
    for (const key of Object.keys(CONFIG_SCHEMA)) {
      if (Object.prototype.hasOwnProperty.call(input, key) && input[key] !== undefined) {
        try {
          result[key] = parseConfigValue(key, input[key]);
        } catch {
          // 单个字段损坏时回退默认值，保证 fail-open
        }
      }
    }
  }
  if (result.minChars > result.maxChars) {
    result.minChars = Math.min(DEFAULT_CONFIG.minChars, result.maxChars);
  }
  if (result.preferredMinChars < result.minChars) {
    result.preferredMinChars = result.minChars;
  }
  if (result.preferredMaxChars > result.maxChars) {
    result.preferredMaxChars = result.maxChars;
  }
  if (result.preferredMinChars > result.preferredMaxChars) {
    result.preferredMinChars = result.preferredMaxChars;
  }
  return result;
}

function loadConfig(dataDir) {
  const raw = readJsonSafe(getConfigPath(dataDir), null);
  return sanitizeConfig(raw);
}

/**
 * 合并并严格校验后保存配置。
 * @param {string} dataDir
 * @param {Record<string, unknown>} patch
 */
function saveConfig(dataDir, patch) {
  const current = loadConfig(dataDir);
  const next = { ...current };
  for (const [key, rawValue] of Object.entries(patch || {})) {
    next[key] = parseConfigValue(key, rawValue);
  }
  if (next.minChars > next.maxChars) {
    throw new Error(`minChars(${next.minChars}) 不能大于 maxChars(${next.maxChars})`);
  }
  if (next.preferredMinChars > next.preferredMaxChars) {
    next.preferredMinChars = Math.min(next.preferredMinChars, next.preferredMaxChars);
  }
  const sanitized = sanitizeConfig(next);
  writeJsonAtomic(getConfigPath(dataDir), sanitized);
  return sanitized;
}

module.exports = {
  PLUGIN_NAME,
  DEFAULT_CONFIG,
  CONFIG_SCHEMA,
  getDefaultDataDir,
  resolveDataDir,
  getConfigPath,
  getStatePath,
  readJsonSafe,
  writeJsonAtomic,
  parseConfigValue,
  sanitizeConfig,
  loadConfig,
  saveConfig,
};
