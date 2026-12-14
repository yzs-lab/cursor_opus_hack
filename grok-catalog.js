"use strict";

const { MODEL_SPECS, INSERT_BEFORE_MODEL, buildModel } = require("./models.js");

// Grok Build uses separate records for the picker, settings, and saved model names.
// Its renderer expects pre-parsed labels, so never give it raw HTML as a fallback.
function buildEntry(spec) {
  const model = buildModel(spec);
  const parameters = model.parameterDefinitions.map(({ id, name, parameterType, isCycleableByHotkey }) => ({
    id,
    label: name,
    values: (parameterType.enumParameter ?? parameterType.booleanParameter).values.map(({ value, displayName }) => ({
      value, label: displayName || value,
    })),
    ...(isCycleableByHotkey ? { cycleable: true } : {}),
  }));
  const standard = model.variants.find((variant) => variant.isDefaultNonMaxConfig);
  const max = model.variants.find((variant) => variant.isDefaultMaxConfig);
  const params = (variant) => Object.fromEntries(variant.parameterValues.map(({ id, value }) => [id, value]));
  const option = {
    id: model.name, label: model.inputboxShortModelName, group: "other",
    defaults: params(standard), maxDefaults: params(max), defaultOn: model.defaultOn,
    parameters,
    contextWindow: { standard: model.contextTokenLimit, max: model.contextTokenLimitForMaxMode },
    clientDisplayName: model.clientDisplayName, serverModelName: model.serverModelName,
    knownNames: [model.name, model.clientDisplayName, ...model.idAliases, ...model.legacySlugs],
  };
  const names = {};
  const markdown = {};
  for (const variant of model.variants) {
    const title = variant.displayName.replace(/<[^>]*>/g, "");
    variant.displayName = variant.displayNameOutsidePicker = title;
    const prefix = model.clientDisplayName + " ";
    markdown[title] = [{ tag: "p", children: [
      prefix, { tag: "span", style: { color: "var(--cursor-text-tertiary)" }, children: [title.slice(prefix.length)] },
    ] }];
    // Legacy slugs are shared between the standard and 1M configurations.
    if (!variant.isMaxMode) names[variant.legacySlug] = title;
  }
  for (const id of [model.name, ...model.idAliases]) names[id] = standard.displayName;
  for (const tooltip of [model.tooltipData, model.tooltipDataForMaxMode, ...model.variants.map((v) => v.tooltipData)]) {
    tooltip.markdownContent = tooltip.markdownContent.replace(/<br \/>/g, "\n").replace(/<[^>]*>|\*/g, "");
  }
  return { option, model, names, markdown };
}

const entries = MODEL_SPECS.map(buildEntry);

function mergeCatalog(catalog, additions = entries, before = INSERT_BEFORE_MODEL) {
  if (catalog?.fromCatalog !== true || catalog.lockedModel || catalog.picker?.displayConfiguration?.lockedSelection ||
      !Array.isArray(catalog.options) || !Array.isArray(catalog.picker?.models) ||
      !catalog.options.length || !catalog.picker.models.length) return catalog;
  const ids = new Set([...catalog.options.map((o) => o.id), ...catalog.picker.models.map((m) => m.name)]);
  const missing = additions.filter(({ model }) => !ids.has(model.name));
  if (!missing.length) return catalog;
  function insert(list, key, field) {
    const items = list.slice();
    const index = items.findIndex((item) => item[key] === before);
    items.splice(index < 0 ? Math.min(4, items.length) : index, 0, ...missing.map((entry) => entry[field]));
    return items;
  }
  return {
    ...catalog,
    options: insert(catalog.options, "id", "option"),
    names: Object.assign({}, ...missing.map((entry) => entry.names), catalog.names),
    picker: {
      ...catalog.picker,
      models: insert(catalog.picker.models, "name", "model"),
      markdown: Object.assign({}, ...missing.map((entry) => entry.markdown), catalog.picker.markdown),
    },
  };
}

module.exports = { mergeCatalog, entries };
