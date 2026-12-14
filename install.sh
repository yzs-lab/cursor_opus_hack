#!/usr/bin/env bash
# Overrides Cursor's built-in anysphere.cursor-always-local with a copy one patch version higher
# whose entry point is hook.js, then registers a LaunchAgent that reinstalls after Cursor updates.
# Runs with the Node.js bundled in Cursor.app.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
APP="${CURSOR_APP:-/Applications/Cursor.app}"
CLI="$APP/Contents/Resources/app/bin/cursor"
WORKBENCH="$APP/Contents/Resources/app/out/vs/workbench/workbench.glass.main.js"
workspace=""
if [ "${1:-}" = "--grok-build" ] && [ "$#" = 1 ]; then
  exec node "$HERE/grok-build.js" install
elif [ "${1:-}" = "--open" ] && [ "$#" -le 2 ]; then
  if [ ! -x "$CLI" ] || [ ! -f "$WORKBENCH" ]; then
    echo "当前 Cursor 缺少内置 Agents 工作台或命令行入口。" >&2
    exit 1
  fi
  workspace="$(cd -- "${2:-$HERE}" && pwd -P)" || exit 1
elif [ "$#" != 0 ]; then
  echo "用法：./install.sh [--open [工作区目录] | --grok-build]" >&2
  exit 1
fi

if [ ! -x "$APP/Contents/MacOS/Cursor" ]; then
  echo "找不到 $APP，可以用 CURSOR_APP=/path/to/Cursor.app ./install.sh 指定" >&2
  exit 1
fi
PYTHON="$(command -v python3)" || { echo "需要 Python 3（仅使用标准库 sqlite3）。" >&2; exit 1; }

ELECTRON_RUN_AS_NODE=1 "$APP/Contents/MacOS/Cursor" - "$APP" "$HERE/hook.js" "$PYTHON" "$HERE/signature-overrides.py" <<'EOF'
const fs = require("fs");
const os = require("os");
const path = require("path");
const { pathToFileURL } = require("url");
const { execFileSync } = require("child_process");

const [app, hook, python, signatureHelper] = process.argv.slice(2);
const id = "anysphere.cursor-always-local";
const hookMain = "node_modules/hook/dist/main.js";
const appRoot = path.join(app, "Contents/Resources/app");
const source = path.join(appRoot, "extensions/cursor-always-local");
const extensionsDir = path.join(os.homedir(), ".cursor/extensions");
const registry = path.join(extensionsDir, "extensions.json");
const cache = path.join(os.homedir(), "Library/Application Support/Cursor/CachedProfilesData/__default__profile__/extensions.user.cache");

// Generate and validate the model schema before updating the existing installation.
const { generateResponseModule } = require(path.join(path.dirname(hook), "schema.js"));
const modelSchema = generateResponseModule(appRoot);

// Only this extension receives a signature exception. A missing exception may
// be written only while Cursor is fully closed; an existing one is a read-only no-op.
execFileSync(python, [signatureHelper, "install", "--app", app], { stdio: "inherit" });

// A user-folder copy replaces the built-in extension only when its version is strictly higher.
const manifest = JSON.parse(fs.readFileSync(path.join(source, "package.json"), "utf8"));
const [major, minor, patch] = manifest.version.split(".").map(Number);
const version = `${major}.${minor}.${patch + 1}`;
const target = path.join(extensionsDir, `${id}-${version}`);

// Copy the bundled extension byte for byte, with hook and schema under node_modules.
// Stage the complete copy separately and atomically rename it into place.
fs.mkdirSync(extensionsDir, { recursive: true });
const staging = path.join(extensionsDir, `.${id}-staging-${process.pid}`);
fs.rmSync(staging, { recursive: true, force: true });
fs.cpSync(source, staging, { recursive: true });
fs.mkdirSync(path.join(staging, path.dirname(hookMain)), { recursive: true });
fs.copyFileSync(hook, path.join(staging, hookMain));
fs.copyFileSync(path.join(path.dirname(hook), "models.js"), path.join(staging, path.dirname(hookMain), "models.js"));
fs.writeFileSync(path.join(staging, path.dirname(hookMain), "available-models.js"), modelSchema);
fs.writeFileSync(path.join(staging, "package.json"), JSON.stringify({ ...manifest, version, main: `./${hookMain}` }, null, 2));

for (const name of fs.readdirSync(extensionsDir)) {
  const dir = path.join(extensionsDir, name);
  if (name.startsWith(`${id}-`) && dir !== target && fs.existsSync(path.join(dir, hookMain))) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const previous = path.join(extensionsDir, `.${id}-previous-${process.pid}`);
if (fs.existsSync(target)) {
  fs.renameSync(target, previous);
}
fs.renameSync(staging, target);
fs.rmSync(previous, { recursive: true, force: true });

const entries = fs.existsSync(registry) ? JSON.parse(fs.readFileSync(registry, "utf8")) : [];
const others = entries.filter((entry) => entry.identifier.id.toLowerCase() !== id);
others.push({
  identifier: { id },
  version,
  location: { $mid: 1, fsPath: target, external: pathToFileURL(target).href, path: target, scheme: "file" },
  relativeLocation: path.basename(target),
  metadata: {
    isApplicationScoped: true,
    isMachineScoped: false,
    isBuiltin: true,
    installedTimestamp: Date.now(),
    pinned: true,
    source: "gallery",
    publisherDisplayName: "Anysphere",
    targetPlatform: "undefined",
    updated: true,
    private: true,
    isPreReleaseVersion: false,
    hasPreReleaseVersion: false,
    preRelease: false,
  },
});
fs.writeFileSync(`${registry}.tmp`, JSON.stringify(others));
fs.renameSync(`${registry}.tmp`, registry);
fs.rmSync(cache, { force: true });

console.log(`内置 ${id} 是 ${manifest.version}，已安装覆盖版本 ${version}：${target}`);
EOF

# The watcher uses the existing LaunchAgent; standalone installs also register it.
if [ -z "${CURSOR_OPUS_HACK_WATCHER:-}" ]; then
  # An early renderer request can finish before the extension registers.
  # Only a manual install opts out. Background updates leave settings alone.
  if [ -f "$WORKBENCH" ] && LC_ALL=C grep -Fq 'cursor.experimental.startupConnectTransport' "$WORKBENCH"; then
    "$PYTHON" "$HERE/glass-startup.py" install
  fi
  LABEL="com.yzs-lab.cursor-opus-hack"
  PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
  LOG="$HOME/Library/Logs/cursor_opus_hack.log"
  mkdir -p "$(dirname "$PLIST")" "$(dirname "$LOG")"
  # Check when the application directory changes and every 5 minutes.
  cat > "$PLIST.tmp" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$HERE/watch.sh</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CURSOR_APP</key>
    <string>$APP</string>
    <key>CURSOR_OPUS_HACK_WATCHER</key>
    <string>1</string>
  </dict>
  <key>WatchPaths</key>
  <array>
    <string>$(dirname "$APP")</string>
  </array>
  <key>StartInterval</key>
  <integer>300</integer>
  <key>RunAtLoad</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG</string>
  <key>StandardErrorPath</key>
  <string>$LOG</string>
</dict>
</plist>
PLIST
  if cmp -s "$PLIST.tmp" "$PLIST" && launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
    rm -f "$PLIST.tmp"
  else
    mv "$PLIST.tmp" "$PLIST"
    launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    launchctl bootstrap "gui/$(id -u)" "$PLIST"
  fi
  echo "已启用自动重装：Cursor 更新后会自动重新安装，日志在 $LOG"
  if [ -n "$workspace" ]; then
    # An empty --glass launch can open Molten instead. Supply a real folder
    # to select the built-in Agents window and its extension host.
    echo "正在用原版 Cursor 打开内置 Agents 窗口：$workspace"
    exec "$CLI" --glass --new-window "$workspace"
  fi
  if [ -d "$APP/Contents/Resources/app/molten" ]; then
    echo "如果空白 Grok Build 窗口里没有 Claude，完整退出后运行 ./install.sh --open [工作区目录]。"
  fi
fi

echo "在 Cursor 里按 Cmd+Shift+P 执行 Developer: Reload Window（或重启 Cursor）后生效。"
