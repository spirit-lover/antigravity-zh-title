// @ts-check
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const PLUGIN_DIR_NAME = "zh-conversation-title";
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SOURCE_DIR = path.join(REPO_ROOT, "plugin");

const IGNORED_NAMES = new Set([".git", "node_modules", ".DS_Store", "Thumbs.db"]);

function getDefaultTargetDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "config", "plugins", PLUGIN_DIR_NAME);
}

function getDefaultDataDir(homeDir = os.homedir()) {
  return path.join(homeDir, ".gemini", "antigravity", "plugin_data", PLUGIN_DIR_NAME);
}

function parseArgs(argv) {
  const opts = {
    target: getDefaultTargetDir(),
    dryRun: false,
    uninstall: false,
    purgeData: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--target" && i + 1 < argv.length) {
      opts.target = path.resolve(argv[++i]);
    } else if (arg.startsWith("--target=")) {
      opts.target = path.resolve(arg.slice("--target=".length));
    } else if (arg === "--dry-run") {
      opts.dryRun = true;
    } else if (arg === "--uninstall") {
      opts.uninstall = true;
    } else if (arg === "--purge-data") {
      opts.purgeData = true;
    } else if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return opts;
}

/**
 * 递归列出目录下所有相对文件路径（正斜杠）。
 * @param {string} rootDir
 * @param {string} [relPrefix]
 * @returns {string[]}
 */
function listRelativeFiles(rootDir, relPrefix = "") {
  if (!fs.existsSync(rootDir)) return [];
  const results = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name) || entry.name.endsWith(".tmp")) continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listRelativeFiles(full, rel));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results.sort();
}

function removeEmptyDirs(dirPath, stopAtDir) {
  if (!fs.existsSync(dirPath)) return;
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      removeEmptyDirs(path.join(dirPath, entry.name), stopAtDir);
    }
  }
  if (path.resolve(dirPath) !== path.resolve(stopAtDir)) {
    const remaining = fs.readdirSync(dirPath);
    if (remaining.length === 0) {
      fs.rmdirSync(dirPath);
    }
  }
}

function assertSafeTargetDir(targetDir) {
  const resolved = path.resolve(targetDir);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root || resolved === path.resolve(os.homedir())) {
    throw new Error(`拒绝操作危险目标目录：${resolved}`);
  }
  if (path.basename(resolved) !== PLUGIN_DIR_NAME) {
    throw new Error(`目标目录名必须以 ${PLUGIN_DIR_NAME} 结尾（当前：${resolved}）`);
  }
}

function syncPlugin({ sourceDir, targetDir, dryRun }) {
  assertSafeTargetDir(targetDir);
  if (!fs.existsSync(path.join(sourceDir, "plugin.json"))) {
    throw new Error(`源插件目录缺少 plugin.json：${sourceDir}`);
  }

  const sourceFiles = listRelativeFiles(sourceDir);
  const targetFiles = listRelativeFiles(targetDir);
  const sourceSet = new Set(sourceFiles);

  const added = [];
  const updated = [];
  const unchanged = [];
  const removed = [];

  for (const rel of sourceFiles) {
    const srcPath = path.join(sourceDir, rel);
    const dstPath = path.join(targetDir, rel);
    const srcBuf = fs.readFileSync(srcPath);
    if (!fs.existsSync(dstPath)) {
      added.push(rel);
      if (!dryRun) {
        fs.mkdirSync(path.dirname(dstPath), { recursive: true });
        fs.writeFileSync(dstPath, srcBuf);
      }
    } else {
      const dstBuf = fs.readFileSync(dstPath);
      if (srcBuf.equals(dstBuf)) {
        unchanged.push(rel);
      } else {
        updated.push(rel);
        if (!dryRun) {
          fs.writeFileSync(dstPath, srcBuf);
        }
      }
    }
  }

  for (const rel of targetFiles) {
    if (!sourceSet.has(rel)) {
      removed.push(rel);
      if (!dryRun) {
        fs.unlinkSync(path.join(targetDir, rel));
      }
    }
  }

  if (!dryRun && fs.existsSync(targetDir)) {
    removeEmptyDirs(targetDir, targetDir);
  }

  return { sourceDir, targetDir, dryRun, added, updated, unchanged, removed };
}

function uninstallPlugin({ targetDir, dryRun, purgeData }) {
  assertSafeTargetDir(targetDir);
  const existed = fs.existsSync(targetDir);
  if (existed && !dryRun) {
    fs.rmSync(targetDir, { recursive: true, force: true });
  }
  const dataDir = getDefaultDataDir();
  let dataPurged = false;
  if (purgeData && fs.existsSync(dataDir)) {
    dataPurged = true;
    if (!dryRun) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
  return { targetDir, existed, dryRun, dataDir, dataPurged };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      "用法: node scripts/install.mjs [选项]",
      `  --target <dir>   指定安装目录（默认：${getDefaultTargetDir()}）`,
      "  --dry-run        仅预览变更，不写入磁盘",
      "  --uninstall      卸载目标插件目录（默认保留用户配置与会话状态）",
      "  --purge-data     搭配 --uninstall 一并清理持久化数据目录",
    ].join("\n"));
    return;
  }

  if (opts.uninstall) {
    const res = uninstallPlugin({
      targetDir: opts.target,
      dryRun: opts.dryRun,
      purgeData: opts.purgeData,
    });
    console.log(JSON.stringify({ ok: true, action: "uninstall", ...res }, null, 2));
    return;
  }

  const res = syncPlugin({
    sourceDir: SOURCE_DIR,
    targetDir: opts.target,
    dryRun: opts.dryRun,
  });
  console.log(
    JSON.stringify(
      {
        ok: true,
        action: "install",
        ...res,
        dataDirPreserved: getDefaultDataDir(),
        managementLink: `[${PLUGIN_DIR_NAME}](customization://${PLUGIN_DIR_NAME})`,
      },
      null,
      2
    )
  );
}

main();
