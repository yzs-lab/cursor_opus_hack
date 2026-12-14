"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mergeCatalog, entries } = require("../grok-catalog.js");

const ids = ["claude-opus-5-5", "claude-sonnet-5-5", "claude-opus-5", "claude-opus-4-8"];

function catalog() {
  return {
    fromCatalog: true,
    defaultModel: "auto",
    options: [{ id: "auto" }, { id: "gpt-5.6-sol" }],
    names: { auto: "Auto" },
    picker: {
      models: [{ name: "auto" }, { name: "gpt-5.6-sol" }],
      markdown: { Auto: ["Auto"] },
      displayConfiguration: { hideSearchBar: true },
    },
  };
}

test("merges both model lists once and preserves the original catalog", () => {
  const input = catalog();
  const original = structuredClone(input);
  const merged = mergeCatalog(input);
  const expected = ["auto", ...ids, "gpt-5.6-sol"];
  assert.deepEqual(merged.options.map((option) => option.id), expected);
  assert.deepEqual(merged.picker.models.map((model) => model.name), expected);
  assert.equal(merged.defaultModel, "auto");
  assert.equal(merged.names.auto, "Auto");
  assert.deepEqual(merged.picker.markdown.Auto, ["Auto"]);
  assert.deepEqual(merged.picker.displayConfiguration, original.picker.displayConfiguration);
  assert.deepEqual(input, original);
  assert.equal(mergeCatalog(merged), merged);
});

test("server entries, aliases and formatted labels take precedence", () => {
  const input = catalog();
  input.options.push({ id: ids[0], label: "Custom Opus" });
  input.picker.models.push({ name: ids[0], defaultOn: false });
  input.names["sonnet-5.5"] = "Custom Sonnet";
  input.picker.markdown["Claude Sonnet 5.5 High"] = ["Server label"];
  const merged = mergeCatalog(input);
  assert.deepEqual(merged.options.filter((o) => o.id === ids[0]), [input.options.at(-1)]);
  assert.deepEqual(merged.picker.models.filter((m) => m.name === ids[0]), [input.picker.models.at(-1)]);
  assert.equal(merged.names["sonnet-5.5"], "Custom Sonnet");
  assert.deepEqual(merged.picker.markdown["Claude Sonnet 5.5 High"], ["Server label"]);
  assert.ok(merged.options.some((o) => o.id === ids[1]));
});

test("picker options include standard and 1M defaults, aliases and formatted titles", () => {
  const [opus, sonnet, older] = entries;
  const { option, names, markdown } = opus;
  assert.deepEqual(option.defaults, { context: "300k", effort: "high", fast: "false" });
  assert.deepEqual(option.maxDefaults, { ...option.defaults, context: "1m" });
  assert.deepEqual(option.contextWindow, { standard: 300000, max: 1000000 });
  assert.deepEqual(option.parameters.map((p) => p.values.map((v) => v.value)), [
    ["300k", "1m"], ["low", "medium", "high", "xhigh", "max"], ["false", "true"],
  ]);
  assert.equal(sonnet.option.defaults.context, "200k");
  assert.equal(older.option.defaults.thinking, "true");
  for (const alias of ["opus-5.5", "claude-opus-5.5", "claude-opus-5-5-high"]) {
    assert.ok(option.knownNames.includes(alias));
    assert.equal(names[alias], "Claude Opus 5.5 High");
  }
  assert.ok(markdown[names[option.id]]);
  assert.ok(markdown["Claude Opus 5.5 1M Max Fast"]);
});

test("locked, non-catalog and incomplete responses pass through unchanged", () => {
  const input = catalog();
  for (const value of [
    null, {}, { ...input, fromCatalog: false }, { ...input, lockedModel: "auto" },
    { ...input, picker: { ...input.picker, displayConfiguration: { lockedSelection: true } } },
    { ...input, options: [] }, { ...input, picker: { models: [] } },
  ]) assert.equal(mergeCatalog(value), value);
});
