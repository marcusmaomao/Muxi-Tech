import { parseCsv } from "./engine.js";
import { sha256Hex } from "./controlled-export.js";

const TARGET_FIELDS = Object.freeze([
  "case_id",
  "activity",
  "timestamp",
  "role",
  "source",
  "evidence",
]);
const TARGET_FIELD_SET = new Set(TARGET_FIELDS);

function isColumnMappingPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function mappingFailure(code, message, mappingAudit) {
  const result = {
    ok: false,
    code,
    message,
    mapping_applied: false,
    text: null,
  };
  if (mappingAudit) result.mapping_audit = mappingAudit;
  return result;
}

function csvField(value) {
  const text = String(value).replace(/\r\n?/g, "\n");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function parseJsonlForMapping(source) {
  const records = [];
  const sourceKeys = new Set();
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      return { ok: false, detail: `JSONL 第 ${index + 1} 行不是有效 JSON。` };
    }
    if (!isColumnMappingPlainObject(record)) {
      return { ok: false, detail: `JSONL 第 ${index + 1} 行必须是对象。` };
    }
    for (const [key, value] of Object.entries(record)) {
      if (typeof value !== "string") {
        return { ok: false, detail: `JSONL 第 ${index + 1} 行字段“${key}”必须是字符串。` };
      }
      sourceKeys.add(key);
    }
    records.push(record);
  }
  return { ok: true, records, sourceKeys: [...sourceKeys].sort() };
}

function validateMappingTargets(entries) {
  const usedTargets = new Set();
  for (const [source, target] of entries) {
    if (typeof target !== "string" || !TARGET_FIELD_SET.has(target)) {
      return mappingFailure(
        "unknown_target_field",
        `列映射目标“${String(target)}”不在允许的六个标准字段中（源列“${source}”）。`,
      );
    }
    if (usedTargets.has(target)) {
      return mappingFailure(
        "duplicate_target",
        `多个源列被映射到同一目标字段“${target}”。`,
      );
    }
    usedTargets.add(target);
  }
  return null;
}

function makeAudit(entries, sourceColumns, inputFormat) {
  const headerValue = sourceColumns.join(",");
  const mappedSources = new Set(entries.map(([source]) => source));
  return {
    input_format: inputFormat,
    mapping_table: entries.map(([source, target]) => ({ source, target })),
    source_columns: [...sourceColumns],
    unmapped_columns: sourceColumns.filter((column) => !mappedSources.has(column)),
    source_header_sha256: sha256Hex(headerValue),
  };
}

function validateMappingSources(entries, sourceColumns, audit) {
  const sourceSet = new Set(sourceColumns);
  for (const [source] of entries) {
    if (!sourceSet.has(source)) {
      return mappingFailure(
        "missing_source_column",
        `列映射源列／源键“${source}”在输入中不存在。`,
        audit,
      );
    }
  }
  const mappedSources = new Set(entries.map(([source]) => source));
  for (const [, target] of entries) {
    if (sourceSet.has(target) && !mappedSources.has(target)) {
      return mappingFailure(
        "target_conflicts_with_unmapped_standard_column",
        `目标字段“${target}”与输入中未映射的同名标准列冲突。`,
        audit,
      );
    }
  }
  return null;
}

function normalizeCsv(records, entries) {
  const header = records[0];
  if (!header) return { ok: false, detail: "CSV 缺少表头。" };
  if (new Set(header).size !== header.length) {
    return { ok: false, detail: "CSV 表头含有重复列名，无法唯一确定映射源列。" };
  }
  for (let index = 1; index < records.length; index += 1) {
    if (records[index].length !== header.length) {
      return { ok: false, detail: `CSV 第 ${index + 1} 行的字段数与表头不一致。` };
    }
  }
  const sourceIndexes = new Map(header.map((column, index) => [column, index]));
  const sourceByTarget = new Map(entries.map(([source, target]) => [target, source]));
  const output = [TARGET_FIELDS.join(",")];
  for (const record of records.slice(1)) {
    output.push(TARGET_FIELDS.map((target) => {
      const source = sourceByTarget.get(target);
      return csvField(source == null ? "" : record[sourceIndexes.get(source)]);
    }).join(","));
  }
  return { ok: true, text: `${output.join("\n")}\n`, sourceColumns: header };
}

function normalizeJsonl(records, entries) {
  const orderedEntries = TARGET_FIELDS.flatMap((target) => {
    const match = entries.find(([, candidate]) => candidate === target);
    return match ? [match] : [];
  });
  return records.map((record) => {
    const normalized = {};
    for (const [source, target] of orderedEntries) normalized[target] = record[source] ?? "";
    return JSON.stringify(normalized);
  }).join("\n");
}

export function applyColumnMapping(rawText, mapping, options = {}) {
  if (mapping == null) {
    return { ok: true, text: rawText, mapping_applied: false, mapping_audit: null };
  }
  if (!isColumnMappingPlainObject(mapping)) {
    return mappingFailure("invalid_mapping", "列映射必须是普通 JSON 对象。");
  }
  const entries = Object.entries(mapping);
  if (!entries.length) {
    return { ok: true, text: rawText, mapping_applied: false, mapping_audit: null };
  }

  const targetFailure = validateMappingTargets(entries);
  if (targetFailure) return targetFailure;

  const source = String(rawText ?? "").replace(/^\uFEFF/, "");
  const filename = typeof options.filename === "string" ? options.filename : "";
  const isJsonl = filename.toLowerCase().endsWith(".jsonl") || source.trimStart().startsWith("{");

  if (isJsonl) {
    const parsed = parseJsonlForMapping(source);
    if (!parsed.ok) {
      return mappingFailure("parse_failure", `显式列映射无法解析输入：${parsed.detail}`);
    }
    const audit = makeAudit(entries, parsed.sourceKeys, "jsonl");
    const sourceFailure = validateMappingSources(entries, parsed.sourceKeys, audit);
    if (sourceFailure) return sourceFailure;
    return {
      ok: true,
      text: normalizeJsonl(parsed.records, entries),
      mapping_applied: true,
      mapping_audit: audit,
    };
  }

  const parsed = parseCsv(source);
  if (!parsed.ok) {
    return mappingFailure("parse_failure", `显式列映射无法解析 CSV：${parsed.code}。`);
  }
  const normalized = normalizeCsv(parsed.records, entries);
  if (!normalized.ok) {
    return mappingFailure("parse_failure", `显式列映射无法解析输入：${normalized.detail}`);
  }
  const audit = makeAudit(entries, normalized.sourceColumns, "csv");
  const sourceFailure = validateMappingSources(entries, normalized.sourceColumns, audit);
  if (sourceFailure) return sourceFailure;
  return {
    ok: true,
    text: normalized.text,
    mapping_applied: true,
    mapping_audit: audit,
  };
}
