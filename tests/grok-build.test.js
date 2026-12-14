"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { test } = require("node:test");
const { execFileSync } = require("node:child_process");
const { patchRenderer, manage } = require("../grok-build.js");

const fixture = [
  'var data=makeStore({name:`models.catalog`,read:async()=>{subscribe();try{let v=parse(await api().models());return v}catch(e){throw e}}});',
  'function subscribe(){api().subscribe({models:x=>data.ingest(x)})}',
  'async function refresh(){data.ingest(await api().refreshModels())}',
].join("\n");

function makeApp(t, source = fixture) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "grok-test-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const app = path.join(home, "Test Cursor.app");
  const file = path.join(app, "Contents/Resources/app/molten/dist/renderer/assets/startup-shared-test.js");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  const target = path.join(home, "Applications/Grok Build (Claude).app");
  const directory = path.join(home, "Library/Application Support/cursor-opus-hack/grok-build");
  const bin = path.join(app, "Contents/MacOS");
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(home, ".Trash"));
  fs.writeFileSync(path.join(bin, "Cursor"), "#!/bin/sh\necho 43.8.9\n", { mode: 0o755 });
  fs.writeFileSync(path.join(app, "Contents/Resources/app/product.json"), '{"version":"3.34.14"}');
  // Supply a cached runtime so these tests never need a network connection.
  const dist = path.join(directory, "runtime/node_modules/electron/dist");
  const runtime = path.join(dist, "Electron.app/Contents");
  fs.mkdirSync(path.join(runtime, "MacOS"), { recursive: true });
  fs.mkdirSync(path.join(runtime, "Resources"));
  fs.writeFileSync(path.join(runtime, "MacOS/Electron"), "");
  fs.writeFileSync(path.join(dist, "version"), "43.8.9");
  fs.writeFileSync(path.join(runtime, "Info.plist"), "<plist version=\"1.0\"><dict/></plist>");
  const copy = path.join(target, path.relative(app, file));
  return { home, app, file, copy, directory, target, run: (action) => manage(action, app, home) };
}

test("the renderer merges initial, subscribed, and manually refreshed catalogs", async () => {
  const catalog = { fromCatalog: true, options: [{ id: "auto" }], picker: { models: [{ name: "auto" }] } };
  let updated, received;
  const context = {
    parse: (value) => value,
    makeStore: ({ read }) => ({ read, ingest: (value) => { received = value; } }),
    api: () => ({
      models: async () => catalog,
      subscribe: (handlers) => { updated = handlers.models; },
      refreshModels: async () => ({ ...catalog, refreshed: true }),
    }),
  };
  vm.runInNewContext(patchRenderer(fixture), context);
  const result = await context.data.read();
  assert.equal(result.options.length, 5);
  updated({ ...catalog, initialPush: true });
  assert.equal(received.picker.models.length, 5);
  assert.equal(received.initialPush, true);
  await context.refresh();
  assert.equal(received.options.length, 5);
  assert.equal(received.refreshed, true);
  updated({ ...catalog, lockedModel: { id: "auto" } });
  assert.equal(received.options.length, 1);
  assert.equal(catalog.options.length, 1);
});

test("unrecognized, incomplete and ambiguous builds fail before application writes", (t) => {
  for (const source of [fixture.repeat(2), fixture.replace(".models()", ".something()"),
    fixture.replace(".subscribe(", ".listen("), fixture.replace(".refreshModels()", ".refresh()"), fixture + "\nif ("]) {
    const { run, file } = makeApp(t, source);
    assert.throws(() => run("install"));
    assert.equal(fs.readFileSync(file, "utf8"), source);
  }
});

test("builds and updates a separate app, preserving the original and the previous build", (t) => {
  const { run, file, copy, target, home, directory } = makeApp(t);
  run("check");
  assert.equal(fs.existsSync(target), false);
  run("install");
  const compiled = fs.readFileSync(copy, "utf8");
  assert.equal(compiled, patchRenderer(fixture));
  assert.equal(fs.readFileSync(file, "utf8"), fixture);
  const backup = path.join(directory, fs.readdirSync(directory).find((name) => name.endsWith(".original.js")));
  assert.equal(fs.readFileSync(backup, "utf8"), fixture);
  assert.equal(fs.statSync(backup).mode & 0o077, 0);
  run("install");
  const trash = path.join(home, ".Trash");
  assert.deepEqual(fs.readdirSync(trash), []);
  fs.writeFileSync(file, fixture + "\n// upgrade");
  run("install");
  assert.equal(fs.readdirSync(trash).length, 1);
  assert.equal(fs.readFileSync(copy, "utf8"), patchRenderer(fixture + "\n// upgrade"));
  fs.rmSync(file);
  run("uninstall");
  run("uninstall");
  assert.equal(fs.existsSync(target), false);
  assert.equal(fs.readdirSync(trash).length, 2);
});

test("tampered backups, edited code and unrelated applications are never replaced", (t) => {
  const { run, copy, directory, target } = makeApp(t);
  run("install");
  const backup = path.join(directory, fs.readdirSync(directory).find((name) => name.endsWith(".original.js")));
  fs.writeFileSync(backup, "damaged");
  assert.throws(() => run("uninstall"), /校验失败/);
  fs.writeFileSync(backup, fixture);
  fs.appendFileSync(copy, "// another edit");
  assert.throws(() => run("uninstall"), /匹配备份/);
  assert.throws(() => run("install"), /匹配备份/);
  fs.writeFileSync(copy, patchRenderer(fixture));
  execFileSync("/usr/bin/plutil", ["-replace", "CFBundleIdentifier", "-string", "other.app", path.join(target, "Contents/Info.plist")]);
  assert.throws(() => run("install"), /同名应用/);
  assert.throws(() => run("uninstall"), /同名应用/);
  assert.equal(fs.readFileSync(copy, "utf8"), patchRenderer(fixture));
});

test("both shell commands leave the classic editor, extensions and agents alone", (t) => {
  const { app, home, file, copy } = makeApp(t);
  const run = (name) => execFileSync("/bin/bash", [path.join(__dirname, "..", name), "--grok-build"],
    { env: { ...process.env, HOME: home, CURSOR_APP: app } });
  run("install.sh");
  assert.equal(fs.readFileSync(copy, "utf8"), patchRenderer(fixture));
  assert.equal(fs.existsSync(path.join(home, ".cursor")), false);
  assert.equal(fs.existsSync(path.join(home, "Library/LaunchAgents")), false);
  run("uninstall.sh");
  assert.equal(fs.existsSync(copy), false);
  assert.equal(fs.readFileSync(file, "utf8"), fixture);
});
