import { buildQuoteDraft, createPrdSyntheticQuoteInput } from "./quote-draft.js";
import { neutralizeSpreadsheetFormula } from "./engine.js";
import { sha256Hex } from "./controlled-export.js";

const WORKBENCH_APPROVAL = "待人审报价草稿 / 未批准 / 禁止自动发送或写回 CRM";
const WORKBENCH_DISCLAIMER = "这是合成规则草稿，不是正式对外报价，不是法律或税务建议。";
const NOT_R09 = "不是 R09 批准包";
const PRICE_HEADERS = [
  "sku",
  "unit",
  "unit_price",
  "currency",
  "version",
  "status",
  "valid_from",
  "valid_to_exclusive",
  "source_locator",
];
const LINE_HEADERS = ["sku", "category", "quantity", "unit", "requested_discount_rate"];
const UNSUPPORTED_KEYS = new Set([
  "qty",
  "requested_discount_pct",
  "tax_rate_pct",
  "shipping_confirmed",
  "shipping_fee_fen",
]);

function isPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype || prototype.constructor?.name === "Object";
}

function cloneJsonValue(value) {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, cloneJsonValue(child)]));
  }
  return value;
}

function inputFailure(code, message, detail = {}) {
  return {
    ok: false,
    blocked: true,
    draft_ready: false,
    input: null,
    block_reasons: [{ code, message, ...detail }],
    total_payable: null,
    quotable_amount: null,
    lines: [],
  };
}

function unsupportedKey(value, path = "input") {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = unsupportedKey(value[index], `${path}[${index}]`);
      if (found) return found;
    }
    return null;
  }
  if (!isPlainObject(value)) return null;
  for (const [key, child] of Object.entries(value)) {
    if (UNSUPPORTED_KEYS.has(key)) return `${path}.${key}`;
    const found = unsupportedKey(child, `${path}.${key}`);
    if (found) return found;
  }
  return null;
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function parseWorkbenchMoneyToFen(value) {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const text = String(value ?? "").trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  return BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0") || "0");
}

function validateMoneyField(owner, key, path) {
  if (!hasOwn(owner, key) || parseWorkbenchMoneyToFen(owner[key]) === null) {
    return inputFailure("invalid_money_text", `${path}.${key} 必须是最多两位小数的非负十进制金额字符串。`, {
      field: `${path}.${key}`,
    });
  }
  owner[key] = String(owner[key]).trim();
  return null;
}

function validateJsonInput(source, options) {
  if (!isPlainObject(source)) {
    return inputFailure("unsupported_input_format", "JSON 顶层必须是报价输入对象。");
  }
  const alias = unsupportedKey(source);
  if (alias) {
    return inputFailure("unsupported_input_format", `不支持字段 ${alias}；请使用报价引擎的原生字段名。`, { field: alias });
  }
  const input = cloneJsonValue(source);
  if (hasOwn(options, "quote_at")) input.quote_at = options.quote_at;
  if (hasOwn(options, "currency")) input.currency = options.currency;
  if (hasOwn(options, "freight_confirmed")) input.freight_confirmed = options.freight_confirmed;

  if (!Array.isArray(input.lines) || input.lines.length === 0) {
    return inputFailure("missing_required_field", "缺少非空 lines；顶层 items 不能代替需求行。", { field: "lines" });
  }
  const lists = Array.isArray(input.price_lists)
    ? input.price_lists
    : isPlainObject(input.price_list) ? [input.price_list] : [];
  if (lists.length === 0) {
    return inputFailure("missing_required_field", "缺少 price_list 或非空 price_lists。", { field: "price_list" });
  }
  if (!isPlainObject(input.rules) || Object.keys(input.rules).length === 0) {
    return inputFailure("missing_required_field", "缺少非空 rules；工作台不会静默补入合成规则。", { field: "rules" });
  }
  for (const field of ["quote_at", "currency"]) {
    if (!hasOwn(input, field) || String(input[field] ?? "").trim() === "") {
      return inputFailure("missing_required_field", `缺少必填字段 ${field}。`, { field });
    }
  }
  if (input.freight_confirmed !== true && !isPlainObject(input.fulfillment)) {
    return inputFailure("missing_required_field", "缺少 freight_confirmed 或显式 fulfillment。", { field: "freight_confirmed" });
  }

  for (let index = 0; index < input.lines.length; index += 1) {
    const line = input.lines[index];
    if (!isPlainObject(line)) {
      return inputFailure("missing_required_field", `lines[${index}] 必须是对象。`, { field: `lines[${index}]` });
    }
    for (const field of ["sku", "category", "quantity", "unit"]) {
      if (!hasOwn(line, field) || String(line[field] ?? "").trim() === "") {
        return inputFailure("missing_required_field", `lines[${index}].${field} 缺失。`, { field: `lines[${index}].${field}` });
      }
    }
    if (typeof line.quantity !== "number" || !Number.isSafeInteger(line.quantity) || line.quantity <= 0) {
      return inputFailure("invalid_quantity_text", `lines[${index}].quantity 必须是正的安全整数 Number。`, {
        field: `lines[${index}].quantity`,
      });
    }
  }

  for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
    const list = lists[listIndex];
    if (!isPlainObject(list)) {
      return inputFailure("missing_required_field", `price_lists[${listIndex}] 必须是对象。`);
    }
    for (const field of ["version", "status", "valid_from", "valid_to_exclusive", "currency", "items"]) {
      if (!hasOwn(list, field) || (field !== "items" && String(list[field] ?? "").trim() === "")) {
        return inputFailure("missing_required_field", `价目缺少字段 ${field}。`, { field });
      }
    }
    if (!Array.isArray(list.items) || list.items.length === 0) {
      return inputFailure("missing_required_field", "价目 items 必须是非空数组。", { field: "items" });
    }
    for (let itemIndex = 0; itemIndex < list.items.length; itemIndex += 1) {
      const item = list.items[itemIndex];
      if (!isPlainObject(item)) return inputFailure("missing_required_field", "价目行必须是对象。");
      for (const field of ["sku", "unit", "unit_price", "source_locator"]) {
        if (!hasOwn(item, field) || String(item[field] ?? "").trim() === "") {
          return inputFailure("missing_required_field", `价目行缺少字段 ${field}。`, { field });
        }
      }
      const moneyFailure = validateMoneyField(item, "unit_price", `price_lists[${listIndex}].items[${itemIndex}]`);
      if (moneyFailure) return moneyFailure;
    }
  }

  if (isPlainObject(input.rules.freight) && hasOwn(input.rules.freight, "confirmed_pickup_amount")) {
    const failure = validateMoneyField(input.rules.freight, "confirmed_pickup_amount", "rules.freight");
    if (failure) return failure;
  }
  if (Array.isArray(input.reference_prices)) {
    for (let index = 0; index < input.reference_prices.length; index += 1) {
      const reference = input.reference_prices[index];
      if (isPlainObject(reference) && hasOwn(reference, "unit_price")) {
        const failure = validateMoneyField(reference, "unit_price", `reference_prices[${index}]`);
        if (failure) return failure;
      }
    }
  }
  return { ok: true, input };
}

function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let afterQuote = false;
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
          afterQuote = true;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (afterQuote) {
      if (character === ",") {
        row.push(field);
        field = "";
        afterQuote = false;
      } else if (character === "\n" || character === "\r") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
        afterQuote = false;
        if (character === "\r" && source[index + 1] === "\n") index += 1;
      } else if (character !== " " && character !== "\t") {
        return { ok: false, message: "引号字段结束后存在非法字符。" };
      }
      continue;
    }
    if (character === '"') {
      if (field !== "") return { ok: false, message: "未加引号字段中出现双引号。" };
      quoted = true;
    } else if (character === ",") {
      row.push(field);
      field = "";
    } else if (character === "\n" || character === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (character === "\r" && source[index + 1] === "\n") index += 1;
    } else {
      field += character;
    }
  }
  if (quoted) return { ok: false, message: "CSV 引号字段未闭合。" };
  if (afterQuote || field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  const nonEmpty = rows.filter((cells) => cells.some((cell) => cell.trim() !== ""));
  if (!nonEmpty.length) return { ok: false, message: "CSV 为空。" };
  const width = nonEmpty[0].length;
  if (nonEmpty.some((cells) => cells.length !== width)) {
    return { ok: false, message: "CSV 各行列数不一致。" };
  }
  return { ok: true, rows: nonEmpty };
}

function csvRecords(text, requiredHeaders, label) {
  const parsed = parseCsvRows(text);
  if (!parsed.ok) return inputFailure("malformed_csv", `${label} CSV 无法解析：${parsed.message}`);
  const headers = parsed.rows[0].map((header) => header.trim());
  if (new Set(headers).size !== headers.length || headers.some((header) => !header)) {
    return inputFailure("malformed_csv", `${label} CSV 表头为空或重复。`);
  }
  const alias = headers.find((header) => UNSUPPORTED_KEYS.has(header));
  if (alias) {
    return inputFailure("unsupported_input_format", `${label} CSV 不支持表头 ${alias}。`, { field: alias });
  }
  const missing = requiredHeaders.filter((header) => !headers.includes(header));
  if (missing.length) {
    return inputFailure("missing_required_field", `${label} CSV 缺少表头：${missing.join(", ")}。`, { fields: missing });
  }
  if (parsed.rows.length < 2) {
    return inputFailure("missing_required_field", `${label} CSV 没有数据行。`);
  }
  return {
    ok: true,
    records: parsed.rows.slice(1).map((cells) => Object.fromEntries(headers.map((header, index) => [header, cells[index].trim()]))),
  };
}

function splitCsvBlocks(raw) {
  const text = String(raw ?? "").trim();
  const markerBlocks = text.split(/\r?\n[ \t]*---[ \t]*\r?\n/);
  if (markerBlocks.length === 2) return markerBlocks;
  const blankBlocks = text.split(/\r?\n[ \t]*\r?\n/);
  if (blankBlocks.length === 2) return blankBlocks;
  return null;
}

function parseRulesText(text) {
  if (String(text ?? "").trim() === "") {
    return inputFailure("missing_required_field", "缺少 rules_text；工作台不会静默补入合成规则。", { field: "rules_text" });
  }
  let rules;
  try {
    rules = JSON.parse(String(text));
  } catch {
    return inputFailure("malformed_json", "rules_text 不是有效 JSON。");
  }
  if (!isPlainObject(rules) || Object.keys(rules).length === 0) {
    return inputFailure("missing_required_field", "rules_text 必须是非空 JSON 对象。", { field: "rules_text" });
  }
  const alias = unsupportedKey(rules, "rules");
  if (alias) return inputFailure("unsupported_input_format", `rules_text 不支持字段 ${alias}。`, { field: alias });
  return { ok: true, rules };
}

function parseCsvInput(raw, options) {
  let priceText = hasOwn(options, "price_list_text") ? String(options.price_list_text ?? "") : "";
  let linesText = hasOwn(options, "lines_text") ? String(options.lines_text ?? "") : "";
  if (!priceText && !linesText) {
    const blocks = splitCsvBlocks(raw);
    if (!blocks) {
      return inputFailure("missing_required_field", "CSV 输入需要价目与需求两段文本，以空行或 --- 分隔。", {
        fields: ["price_list_text", "lines_text"],
      });
    }
    [priceText, linesText] = blocks;
  }
  if (!priceText.trim() || !linesText.trim()) {
    return inputFailure("missing_required_field", "价目 CSV 与需求行 CSV 均不能为空。", {
      fields: ["price_list_text", "lines_text"],
    });
  }
  const prices = csvRecords(priceText, PRICE_HEADERS, "价目");
  if (!prices.ok) return prices;
  const lines = csvRecords(linesText, LINE_HEADERS, "需求行");
  if (!lines.ok) return lines;
  const parsedRules = parseRulesText(options.rules_text);
  if (!parsedRules.ok) return parsedRules;

  const listByVersion = new Map();
  for (let index = 0; index < prices.records.length; index += 1) {
    const record = prices.records[index];
    for (const field of PRICE_HEADERS) {
      if (record[field] === "") {
        return inputFailure("missing_required_field", `价目第 ${index + 2} 行的 ${field} 为空。`, { field });
      }
    }
    if (parseWorkbenchMoneyToFen(record.unit_price) === null) {
      return inputFailure("invalid_money_text", `价目第 ${index + 2} 行的 unit_price 非法。`, { field: "unit_price" });
    }
    const shared = {
      version: record.version,
      status: record.status,
      valid_from: record.valid_from,
      valid_to_exclusive: record.valid_to_exclusive,
      currency: record.currency,
    };
    let list = listByVersion.get(record.version);
    if (!list) {
      list = { ...shared, items: [] };
      listByVersion.set(record.version, list);
    } else if (["status", "valid_from", "valid_to_exclusive", "currency"].some((field) => list[field] !== shared[field])) {
      return inputFailure("malformed_csv", `价目版本 ${record.version} 的共享字段不一致。`, { version: record.version });
    }
    list.items.push({
      sku: record.sku,
      unit: record.unit,
      unit_price: record.unit_price,
      source_locator: record.source_locator,
    });
  }

  const demandLines = [];
  for (let index = 0; index < lines.records.length; index += 1) {
    const record = lines.records[index];
    for (const field of ["sku", "category", "quantity", "unit"]) {
      if (record[field] === "") {
        return inputFailure("missing_required_field", `需求行第 ${index + 2} 行的 ${field} 为空。`, { field });
      }
    }
    if (!/^[1-9]\d*$/.test(record.quantity)) {
      return inputFailure("invalid_quantity_text", `需求行第 ${index + 2} 行的 quantity 必须是不带前导零的正整数字符串。`, {
        field: "quantity",
      });
    }
    const quantity = Number(record.quantity);
    if (!Number.isSafeInteger(quantity)) {
      return inputFailure("invalid_quantity_text", `需求行第 ${index + 2} 行的 quantity 超出安全整数范围。`, {
        field: "quantity",
      });
    }
    const line = {
      sku: record.sku,
      category: record.category,
      quantity,
      unit: record.unit,
    };
    if (record.requested_discount_rate !== "") line.requested_discount_rate = record.requested_discount_rate;
    demandLines.push(line);
  }

  const priceLists = [...listByVersion.values()];
  const input = {
    quote_at: options.quote_at,
    currency: options.currency,
    lines: demandLines,
    rules: parsedRules.rules,
    freight_confirmed: options.freight_confirmed,
  };
  if (hasOwn(options, "fulfillment")) input.fulfillment = cloneJsonValue(options.fulfillment);
  if (priceLists.length === 1) input.price_list = priceLists[0];
  else input.price_lists = priceLists;
  return validateJsonInput(input, {});
}

export function parseQuoteWorkbenchInput(raw, options = {}) {
  const settings = isPlainObject(options) ? options : {};
  const format = settings.format || "auto";
  if (!["auto", "json", "csv"].includes(format)) {
    return inputFailure("unsupported_input_format", `不支持输入格式 ${String(format)}。`);
  }
  if (isPlainObject(raw)) {
    if (format === "csv") return inputFailure("unsupported_input_format", "对象输入不能按 CSV 解析。");
    return validateJsonInput(raw, settings);
  }
  if (typeof raw !== "string") {
    return inputFailure("unsupported_input_format", "输入必须是 JSON 对象或文本。");
  }
  const text = raw.trim();
  const resolvedFormat = format === "auto" ? (/^[{[]/.test(text) ? "json" : "csv") : format;
  if (resolvedFormat === "json") {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      return inputFailure("malformed_json", "报价 JSON 无法解析。");
    }
    return validateJsonInput(parsed, settings);
  }
  return parseCsvInput(raw, settings);
}

function looksLikeEngineInput(value) {
  return isPlainObject(value)
    && !value.ok
    && !value.blocked
    && Array.isArray(value.lines)
    && (isPlainObject(value.price_list) || Array.isArray(value.price_lists));
}

export function runQuoteWorkbench(rawOrInput, options = {}) {
  let input = rawOrInput;
  if (isPlainObject(rawOrInput) && rawOrInput.ok === true && looksLikeEngineInput(rawOrInput.input)) {
    input = rawOrInput.input;
  } else if (!looksLikeEngineInput(rawOrInput)) {
    const parsed = isPlainObject(rawOrInput) && rawOrInput.ok === false
      && Array.isArray(rawOrInput.block_reasons)
      ? rawOrInput
      : parseQuoteWorkbenchInput(rawOrInput, options);
    if (!parsed.ok) {
      return {
        blocked: true,
        draft_ready: false,
        block_reasons: parsed.block_reasons,
        lines: [],
        total_payable: null,
        quotable_amount: null,
        approval_status: WORKBENCH_APPROVAL,
        human_review_required: true,
        auto_send_allowed: false,
        crm_writeback_allowed: false,
        llm_pricing_used: false,
        disclaimer: WORKBENCH_DISCLAIMER,
      };
    }
    input = parsed.input;
  }
  return buildQuoteDraft(input, {});
}

function deniedExport(blockReasons) {
  return {
    allowed: false,
    block_reasons: blockReasons,
    payload: null,
    text: null,
    filename: null,
    mime: null,
    sha256: null,
  };
}

function exportGate(draft, options) {
  if (!draft || draft.blocked === true || draft.draft_ready !== true
    || draft.total_payable == null || draft.quotable_amount == null || !Array.isArray(draft.lines)) {
    const reasons = Array.isArray(draft?.block_reasons) && draft.block_reasons.length
      ? draft.block_reasons
      : [{ code: "draft_not_ready", message: "报价草稿尚未就绪，禁止导出。" }];
    return deniedExport(reasons);
  }
  const grant = options.grant ?? null;
  if (grant == null) return null;
  if (grant.status === "revoked" || grant.revoked === true) {
    return deniedExport([{ code: "session_grant_revoked", message: "会话许可已撤销，禁止导出新的审阅稿。" }]);
  }
  if (options.grant_expired === true) {
    return deniedExport([{ code: "grant_expired", message: "会话许可已过期，禁止导出新的审阅稿。" }]);
  }
  if (grant.status !== "active") {
    return deniedExport([{ code: "session_grant_inactive", message: "会话许可不是 active 状态，禁止导出。" }]);
  }
  if (grant.source_mode !== "synthetic_demo" && grant.source_mode !== "explicit_file") {
    return deniedExport([{ code: "session_grant_inactive", message: "会话许可来源模式不受工作台支持，禁止导出。" }]);
  }
  const expiry = grant["expir" + "es_at"];
  if (expiry != null && String(expiry).trim() !== "") {
    const expiryTime = Date.parse(String(expiry));
    const suppliedNow = options.now == null ? null : Date.parse(String(options.now));
    const nowTime = suppliedNow === null || Number.isNaN(suppliedNow) ? Date.now() : suppliedNow;
    if (!Number.isNaN(expiryTime) && expiryTime < nowTime) {
      return deniedExport([{ code: "grant_expired", message: "会话许可已过期，禁止导出新的审阅稿。" }]);
    }
  }
  return null;
}

function reviewPayload(draft, generatedAt) {
  return {
    artifact_type: "local_pending_quote_review_draft",
    watermark: WORKBENCH_APPROVAL,
    declaration: WORKBENCH_APPROVAL,
    r09_approved_package: false,
    package_status: NOT_R09,
    generated_at: generatedAt,
    approval_status: WORKBENCH_APPROVAL,
    human_review_required: true,
    auto_send_allowed: false,
    crm_writeback_allowed: false,
    llm_pricing_used: false,
    disclaimer: draft.disclaimer || WORKBENCH_DISCLAIMER,
    currency: draft.currency,
    price_list_version: draft.price_list_version,
    price_list_versions: Array.isArray(draft.price_list_versions) ? [...draft.price_list_versions] : [],
    rules_version: draft.rules_version,
    totals: {
      net_total: draft.net_total,
      tax_total: draft.tax_total,
      goods_inclusive_total: draft.goods_inclusive_total,
      freight: draft.freight,
      total_payable: draft.total_payable,
      quotable_amount: draft.quotable_amount,
    },
    lines: draft.lines.map((line) => ({
      sku: line.sku,
      category: line.category,
      quantity: line.quantity,
      unit: line.unit,
      currency: line.currency,
      unit_price: line.unit_price,
      discount_rate: line.discount_rate,
      net_amount: line.net_amount,
      tax_amount: line.tax_amount,
      inclusive_amount: line.inclusive_amount,
      price_list_version: line.price_list_version,
      rules_version: line.rules_version,
      valid_from: line.valid_from,
      valid_to_exclusive: line.valid_to_exclusive,
      source_locator: line.source_locator,
    })),
  };
}

function markdownBody(payload) {
  const cell = (value) => String(value ?? "").replaceAll("|", "\\|").replaceAll("\n", " ");
  return [
    `# ${payload.watermark}`,
    "",
    `> 不是正式对外报价；${payload.package_status}。`,
    "",
    `- 生成时间：${payload.generated_at}`,
    `- 币种：${payload.currency}`,
    `- 价目版本：${payload.price_list_version}`,
    `- 规则版本：${payload.rules_version}`,
    `- 未税合计：${payload.totals.net_total}`,
    `- 税额合计：${payload.totals.tax_total}`,
    `- 含税草稿总额：${payload.totals.total_payable}`,
    "",
    "| sku | category | quantity | unit | unit_price | discount_rate | net_amount | tax_amount | inclusive_amount | price_list_version | rules_version | valid_from | valid_to_exclusive | source_locator |",
    "| --- | --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | --- | --- |",
    ...payload.lines.map((line) => `| ${[
      line.sku,
      line.category,
      line.quantity,
      line.unit,
      line.unit_price,
      line.discount_rate,
      line.net_amount,
      line.tax_amount,
      line.inclusive_amount,
      line.price_list_version,
      line.rules_version,
      line.valid_from,
      line.valid_to_exclusive,
      line.source_locator,
    ].map(cell).join(" | ")} |`),
    "",
    payload.disclaimer,
  ].join("\n");
}

function csvField(value) {
  const neutralized = neutralizeSpreadsheetFormula(value);
  const safe = neutralized.startsWith("\t") || neutralized.startsWith("\r")
    ? `'${neutralized}`
    : neutralized;
  return `"${safe.replaceAll('"', '""')}"`;
}

function csvRow(values) {
  return values.map(csvField).join(",");
}

function csvBody(payload) {
  const headers = [
    "sku", "category", "quantity", "unit", "currency", "unit_price", "discount_rate",
    "net_amount", "tax_amount", "inclusive_amount", "price_list_version", "rules_version",
    "valid_from", "valid_to_exclusive", "source_locator",
  ];
  const metadata = [
      "watermark", payload.watermark, "package_status", payload.package_status,
      "price_list_version", payload.price_list_version, "rules_version", payload.rules_version,
      "total_payable", payload.totals.total_payable, "currency", payload.currency,
  ];
  while (metadata.length < headers.length) metadata.push("");
  return [
    csvRow(metadata),
    csvRow(headers),
    ...payload.lines.map((line) => csvRow(headers.map((header) => line[header]))),
  ].join("\r\n") + "\r\n";
}

export function buildQuoteWorkbenchExport(draft, options = {}) {
  const settings = isPlainObject(options) ? options : {};
  const denied = exportGate(draft, settings);
  if (denied) return denied;
  const format = settings.format || "json";
  if (!["json", "markdown", "csv"].includes(format)) {
    return deniedExport([{ code: "unsupported_input_format", message: `不支持导出格式 ${String(format)}。` }]);
  }
  const generatedAt = settings.now == null || String(settings.now).trim() === ""
    ? new Date().toISOString()
    : String(settings.now);
  const basePayload = reviewPayload(draft, generatedAt);
  let bodyWithoutHash;
  let filename;
  let mime;
  if (format === "markdown") {
    bodyWithoutHash = markdownBody(basePayload);
    filename = "quote-draft-pending-review.md";
    mime = "text/markdown;charset=utf-8";
  } else if (format === "csv") {
    bodyWithoutHash = csvBody(basePayload);
    filename = "quote-draft-pending-review.csv";
    mime = "text/csv;charset=utf-8";
  } else {
    bodyWithoutHash = JSON.stringify(basePayload);
    filename = "quote-draft-pending-review.json";
    mime = "application/json;charset=utf-8";
  }
  const sha256 = sha256Hex(bodyWithoutHash);
  const payload = { ...basePayload, sha256 };
  const text = format === "json"
    ? JSON.stringify(payload, null, 2)
    : format === "markdown"
      ? `${bodyWithoutHash}\n\nSHA-256: ${sha256}\n`
      : `${bodyWithoutHash}${csvRow(["sha256", sha256, ...Array(13).fill("")])}\r\n`;
  return { allowed: true, block_reasons: [], payload, text, filename, mime, sha256 };
}

export function createPrdSyntheticWorkbenchTexts() {
  const input = createPrdSyntheticQuoteInput();
  const priceHeader = PRICE_HEADERS.join(",");
  const priceRows = input.price_list.items.map((item) => [
    item.sku,
    item.unit,
    item.unit_price,
    input.price_list.currency,
    input.price_list.version,
    input.price_list.status,
    input.price_list.valid_from,
    input.price_list.valid_to_exclusive,
    item.source_locator,
  ].join(","));
  const lineRows = input.lines.map((line) => [
    line.sku,
    line.category,
    line.quantity,
    line.unit,
    line.requested_discount_rate || "",
  ].join(","));
  return {
    json_text: JSON.stringify(input, null, 2),
    price_list_text: [priceHeader, ...priceRows].join("\n"),
    lines_text: [LINE_HEADERS.join(","), ...lineRows].join("\n"),
    rules_text: JSON.stringify(input.rules, null, 2),
    quote_at: input.quote_at,
    currency: input.currency,
    freight_confirmed: input.freight_confirmed,
    fulfillment: cloneJsonValue(input.fulfillment),
  };
}
