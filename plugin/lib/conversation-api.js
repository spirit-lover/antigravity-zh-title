// @ts-check
"use strict";

const http = require("http");
const https = require("https");

const SERVICE_PREFIX = "/product.v1.ConversationService";

/**
 * 解析 ANTIGRAVITY_LS_ADDRESS（支持 host:port 或完整 http(s)://host:port）。
 * @param {string} address
 */
function parseServerAddress(address) {
  if (typeof address !== "string" || !address.trim()) {
    throw new Error("缺少 ANTIGRAVITY_LS_ADDRESS 环境变量");
  }
  const raw = address.trim();
  const hasScheme = /^https?:\/\//i.test(raw);
  const url = new URL(hasScheme ? raw : `http://${raw}`);
  return {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port ? Number(url.port) : (url.protocol === "https:" ? 443 : 80),
  };
}

/**
 * 调用官方 Connect HTTP+JSON ConversationService 接口。
 * 绝不在错误信息中回显 csrfToken。
 * @param {{
 *   address: string,
 *   csrfToken: string,
 *   method: string,
 *   body: Record<string, unknown>,
 *   timeoutMs?: number
 * }} params
 * @returns {Promise<Record<string, any>>}
 */
function callConversationService({ address, csrfToken, method, body, timeoutMs = 3000 }) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = parseServerAddress(address);
    } catch (err) {
      reject(err);
      return;
    }

    if (typeof csrfToken !== "string" || !csrfToken.trim()) {
      reject(new Error("缺少 ANTIGRAVITY_CSRF_TOKEN 环境变量"));
      return;
    }

    const payload = Buffer.from(JSON.stringify(body || {}), "utf8");
    const transport = target.protocol === "https:" ? https : http;

    const req = transport.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${SERVICE_PREFIX}/${method}`,
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": payload.length,
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken.trim(),
        },
      },
      (res) => {
        const chunks = [];
        let total = 0;
        res.on("data", (chunk) => {
          total += chunk.length;
          if (total <= 1024 * 1024) {
            chunks.push(chunk);
          }
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode || 0;
          if (status < 200 || status >= 300) {
            let detail = text.slice(0, 200).replace(/\s+/g, " ").trim();
            try {
              const parsedErr = JSON.parse(text);
              if (parsedErr && typeof parsedErr.message === "string") {
                detail = parsedErr.message;
              }
            } catch {
              // 保留截断原文
            }
            reject(new Error(`ConversationService/${method} 失败（HTTP ${status}）：${detail || "未知错误"}`));
            return;
          }
          try {
            const parsed = text.trim() ? JSON.parse(text) : {};
            resolve(parsed);
          } catch {
            reject(new Error(`ConversationService/${method} 返回了非法 JSON`));
          }
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`ConversationService/${method} 请求超时（${timeoutMs}ms）`));
    });
    req.on("error", (err) => {
      reject(new Error(`ConversationService/${method} 网络错误：${err.message}`));
    });

    req.write(payload);
    req.end();
  });
}

async function getConversation({ address, csrfToken, conversationId, timeoutMs = 3000 }) {
  return callConversationService({
    address,
    csrfToken,
    method: "GetConversation",
    body: { conversationId },
    timeoutMs,
  });
}

async function updateConversationTitle({ address, csrfToken, conversationId, title, timeoutMs = 3000 }) {
  return callConversationService({
    address,
    csrfToken,
    method: "UpdateConversation",
    body: {
      conversationId,
      annotations: { title },
    },
    timeoutMs,
  });
}

module.exports = {
  SERVICE_PREFIX,
  parseServerAddress,
  callConversationService,
  getConversation,
  updateConversationTitle,
};
