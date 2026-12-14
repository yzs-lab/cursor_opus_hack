"use strict";

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { createHash, randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const { INSERT_BEFORE_MODEL } = require("./models.js");
const { entries, mergeCatalog } = require("./grok-catalog.js");

const marker = "/* cursor-opus-hack:grok-build ";
const helper = "__cursorOpusHackCatalog";
const hash = (data) => createHash("sha256").update(data).digest("hex");

// Restrict the edit to the renderer's models.catalog store. The engine's RPCs,
// cached catalog, account and policy state are left alone.
function patchRenderer(source) {
  if (source.includes(helper) || source.includes(marker)) throw new Error("模型列表已有补丁，不能重复套用。");
  const stores = [...source.matchAll(/\b(?:var|let|const) ([\w$]+)=[\w$]+\(\{name:[`"']models\.catalog[`"'],read:async\(\)=>\{[^{}]{0,100}try\{let [\w$]+=[\w$]+\(await ([\w$]+)\(\)\.models\(\)\)/g)];
  if (stores.length !== 1) throw new Error("无法唯一识别 Grok Build 的模型列表加载逻辑。");
  const [, id, api] = stores[0];
  const start = stores[0].index;
  const prefix = api + "().subscribe({models:";
  const from = source.indexOf(prefix, start);
  const param = from < 0 ? null : /^[\w$]+(?==>)/.exec(source.slice(from + prefix.length, from + prefix.length + 80));
  if (!param) throw new Error("无法识别 Grok Build 的模型列表订阅。");

  const read = "await " + api + "().models()";
  const refresh = "await " + api + "().refreshModels()";
  const push = prefix + param[0] + "=>" + id + ".ingest(";
  const edits = [
    [read, helper + "(" + read + ")"],
    [push + param[0] + ")", push + helper + "(" + param[0] + "))"],
    [id + ".ingest(" + refresh + ")", id + ".ingest(" + helper + "(" + refresh + "))"],
  ];
  let patched = source;
  for (const [before, after] of edits) {
    const at = source.indexOf(before);
    if (at < start || at > start + 3000 || at !== source.lastIndexOf(before)) {
      throw new Error("Grok Build 的模型列表加载或刷新逻辑已变更，未写入。");
    }
    patched = patched.replace(before, () => after);
  }

  // Hoisting makes the helper available to the store without moving the imports.
  return patched + "\n" + marker + hash(source) + " */\n" +
    `function ${helper}(catalog) {
      try {
        const entries = ${JSON.stringify(entries)};
        const INSERT_BEFORE_MODEL = ${JSON.stringify(INSERT_BEFORE_MODEL)};
        ${mergeCatalog.toString()}
        return mergeCatalog(catalog);
      } catch (error) {
        console.error("[Cursor Opus Hack] Grok Build catalog:", error);
        return catalog;
      }
    }\n`;
}

function findRenderer(app) {
  const dir = path.join(app, "Contents/Resources/app/molten/dist/renderer/assets");
  const files = fs.readdirSync(dir).filter((file) => /^startup-shared-[\w-]+\.js$/.test(file));
  if (files.length !== 1) throw new Error("无法唯一定位 Grok Build 的 startup-shared 模块。");
  return path.join(dir, files[0]);
}

function checkSyntax(source) {
  execFileSync(process.execPath, ["--input-type=module", "--check"], {
    input: source, stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
}

const name = "Grok Build (Claude)";
const identifier = "local.yzs.cursor-opus-hack.grok-build";
const read = (file) => fs.readFileSync(file, "utf8");
const resources = (app) => path.join(app, "Contents/Resources/app");
const plist = (app) => path.join(app, "Contents/Info.plist");

function getRuntime(app, directory) {
  const version = execFileSync(path.join(app, "Contents/MacOS/Cursor"), ["-p", "process.versions.electron"], {
    encoding: "utf8", env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  }).trim();
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("无法确定 Cursor 的 Electron 版本。");
  const cwd = path.join(directory, "runtime");
  const dist = path.join(cwd, "node_modules/electron/dist");
  const runtime = path.join(dist, "Electron.app");
  const ready = () => fs.existsSync(path.join(runtime, "Contents/MacOS/Electron")) &&
    fs.existsSync(path.join(dist, "version")) && read(path.join(dist, "version")).trim() === version;
  if (!ready()) {
    fs.mkdirSync(cwd, { recursive: true });
    execFileSync("npm", ["install", "--prefix", cwd, "--no-audit", "--no-fund", "--no-save",
      "--no-package-lock", "electron@" + version], { cwd, stdio: "inherit" });
    // Recent npm packages download the platform binary on first use.
    execFileSync(process.execPath, ["-e", "require('electron')"], { cwd, stdio: "inherit" });
    if (!ready()) throw new Error("Electron 运行时版本校验失败。");
  }
  return runtime;
}

function verifyCopy(target, directory) {
  if (!fs.lstatSync(target).isDirectory() ||
      execFileSync("/usr/bin/plutil", ["-extract", "CFBundleIdentifier", "raw", plist(target)], { encoding: "utf8" }).trim() !== identifier) {
    throw new Error("同名应用不是本项目的本地构建，未改动。");
  }
  const current = read(findRenderer(target));
  const backup = path.join(directory, hash(current) + ".original.js");
  if (!fs.existsSync(backup)) throw new Error("本地构建已被改动或找不到匹配备份，未覆盖应用。");
  if (!current.includes(marker + hash(fs.readFileSync(backup)) + " */")) throw new Error("原文件备份校验失败，未覆盖应用。");
  return current;
}

function retire(target, home) {
  const processes = execFileSync("/bin/ps", ["-axo", "comm="], { encoding: "utf8" });
  if (processes.includes(target + "/Contents/")) throw new Error("请先完整退出 " + name + "，未替换正在运行的应用。");
  const trash = path.join(home, ".Trash", name + "-" + randomUUID() + ".app");
  fs.renameSync(target, trash);
  return trash;
}

// Assemble a separate local Electron build. Never write into the signed Cursor.app.
function manage(action, app, home = os.homedir()) {
  if (!["check", "install", "uninstall"].includes(action)) throw new Error("用法：node grok-build.js check|install|uninstall");
  const directory = path.join(home, "Library/Application Support/cursor-opus-hack/grok-build");
  const target = path.join(home, "Applications", name + ".app");
  const current = fs.existsSync(target) ? verifyCopy(target, directory) : null;
  if (action === "uninstall") {
    if (current === null) return "未发现本项目的 Grok Build 本地构建。";
    retire(target, home);
    return "已将本地构建移至废纸篓。请从原版 Cursor.app 启动。";
  }

  const original = read(findRenderer(app));
  const patched = patchRenderer(original);
  checkSyntax(patched);
  const product = (root) => read(path.join(resources(root), "product.json"));
  if (current === patched && product(app) === product(target)) return "本地构建的模型列表已就绪：" + target;
  if (action === "check") return "当前 Cursor 可生成或更新 Grok Build 本地构建，未写入。";
  const version = JSON.parse(product(app)).version;
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const backup = path.join(directory, hash(patched) + ".original.js");
  if (!fs.existsSync(backup)) fs.writeFileSync(backup, original, { flag: "wx", mode: 0o600 });
  if (read(backup) !== original) throw new Error("原文件备份校验失败，未生成本地构建。");

  const runtime = getRuntime(app, directory);
  const tmp = fs.mkdtempSync(path.join(directory, "build-"));
  const stage = path.join(tmp, name + ".app");
  try {
    execFileSync("/bin/cp", ["-cR", runtime, stage]);
    execFileSync("/bin/cp", ["-cR", resources(app), resources(stage)]);
    const renderer = findRenderer(stage);
    if (read(renderer) !== original || fs.realpathSync(renderer) !== fs.realpathSync(stage) + renderer.slice(stage.length)) {
      throw new Error("复制期间应用文件发生变化或路径异常，已停止。");
    }
    fs.writeFileSync(renderer, patched);
    for (const [key, value] of Object.entries({
      CFBundleIdentifier: identifier, CFBundleName: name, CFBundleDisplayName: name,
      CFBundleShortVersionString: version, CFBundleVersion: version,
    })) {
      execFileSync("/usr/bin/plutil", ["-replace", key, "-string", value, plist(stage)]);
    }
    verifyCopy(stage, directory);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if ((fs.existsSync(target) ? verifyCopy(target, directory) : null) !== current) {
      throw new Error("本地构建在操作期间发生变化，已停止。");
    }
    const previous = current === null ? null : retire(target, home);
    try {
      fs.renameSync(stage, target);
    } catch (error) {
      if (previous && !fs.existsSync(target)) fs.renameSync(previous, target);
      throw error;
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return "已生成独立本地构建：" + target + "\n请先完整退出原版再打开。原始模型列表代码备份位于 " + backup;
}

if (require.main === module) {
  try {
    console.log(manage(process.argv[2], process.env.CURSOR_APP || "/Applications/Cursor.app"));
  } catch (error) {
    console.error(error.message.slice(0, 500));
    process.exitCode = 1;
  }
}

module.exports = { patchRenderer, findRenderer, manage };
