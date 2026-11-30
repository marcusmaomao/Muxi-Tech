/**
 * FDE Evidence Box — BOX-W01 rules engine.
 * Algorithm version box-w01.1.1
 *
 * Durations are differences of absolute instants. Parsing does not use the
 * host timezone. Nothing in this file infers a missing activity, a cause,
 * or a benefit.
 */

export const ALGORITHM_VERSION = "box-w01.1.1";

export const LIMITS = Object.freeze({
  maxFileBytes: 262144,
  maxDataRows: 500,
  maxFieldChars: 500,
});

export const KNOWN_ACTIVITIES = Object.freeze([
  ["inquiry_received", "询价已记录"],
  ["requirements_logged", "需求已登记"],
  ["technical_clarification", "技术澄清"],
  ["configuration_drafted", "配置草拟"],
  ["cost_estimate_prepared", "成本估算"],
  ["quotation_drafted", "报价草拟"],
  ["quotation_reviewed", "报价复核"],
  ["quotation_sent", "报价已发出"],
  ["revision_requested", "收到修订请求"],
  ["quotation_revised", "报价已修订"],
  ["quotation_accepted", "报价已接受"],
  ["quotation_declined", "报价已拒绝"],
]);

const GLOSS = new Map(KNOWN_ACTIVITIES);
const KNOWN = new Set(KNOWN_ACTIVITIES.map(([code]) => code));
const START_ACTIVITY = "inquiry_received";
const TERMINAL = new Set(["quotation_accepted", "quotation_declined"]);

const REQUIRED_COLUMNS = Object.freeze([
  "case_id",
  "activity",
  "timestamp",
  "role",
  "source",
  "evidence_id",
]);
const REQUIRED_INPUT_COLUMNS = Object.freeze(REQUIRED_COLUMNS.slice(0, -1));
const EVIDENCE_INPUT_COLUMNS = Object.freeze(["evidence", "evidence_id"]);

const EXCLUSION_FLAGS = new Set([
  "missing_case_id",
  "missing_evidence_id",
  "missing_activity",
  "missing_timestamp",
  "invalid_timestamp",
  "invalid_timezone",
  "duplicate_evidence_id",
  "duplicate_row",
]);

export const ROW_FLAG_GLOSS = Object.freeze({
  missing_case_id: { tone: "warn", label: "缺少个案编号，无法连到个案" },
  missing_evidence_id: { tone: "warn", label: "缺少证据编号" },
  missing_activity: { tone: "warn", label: "缺少活动" },
  missing_timestamp: { tone: "warn", label: "缺少时间" },
  missing_role: { tone: "warn", label: "缺少角色" },
  missing_source: { tone: "warn", label: "缺少来源" },
  missing_provenance: { tone: "warn", label: "来源不完整（角色或来源为空）" },
  invalid_timestamp: { tone: "warn", label: "时间戳无法按严格格式解析" },
  invalid_timezone: { tone: "warn", label: "没有可用的显式时区偏移" },
  duplicate_evidence_id: { tone: "warn", label: "证据编号重复" },
  duplicate_row: { tone: "warn", label: "整行重复" },
  unknown_activity: { tone: "warn", label: "活动不在本原型词表内，保持原文" },
  simultaneous_timestamp: { tone: "warn", label: "与同个案另一条记录时刻相同，不排序" },
  file_order_differs_from_time: { tone: "warn", label: "文件中的先后与时间戳顺序不同" },
  excluded_from_duration: { tone: "info", label: "不进入间隔计算" },
});

export const CASE_FLAG_GLOSS = Object.freeze({
  ambiguous_timestamp: { tone: "warn", label: "存在同时刻记录，相关顺序间隔被停用" },
  contains_duplicate: { tone: "warn", label: "个案中有重复证据或重复行" },
  contains_excluded_rows: { tone: "info", label: "个案中有未进入间隔计算的行" },
  contains_missing_provenance: { tone: "warn", label: "个案中有来源不完整的行" },
  contains_unknown_activity: { tone: "warn", label: "个案中有词表外活动" },
  file_order_differs_from_time: { tone: "warn", label: "文件顺序与时间顺序不一致" },
  incomplete_vocabulary: {
    tone: "info",
    label: "未同时包含询价和接受或拒绝。这是本词表的完整定义，不是学出来的流程",
  },
  no_includable_event: { tone: "warn", label: "没有可纳入路径的记录" },
  no_ordered_step: { tone: "info", label: "没有可严格排序的步骤" },
  partial_case: { tone: "info", label: "可纳入路径的记录少于 2 条" },
});

export const ERROR_GLOSS = Object.freeze({
  empty_input: "输入是空的。",
  file_too_large: "文件超过字节上限，已整份拒绝，没有进入分析。",
  csv_unclosed_quote: "CSV 引号没有闭合。",
  csv_stray_quote: "CSV 字段中有无法解释的引号。",
  csv_bad_column_count: "某一行的列数不是 6。已整份拒绝，没有错位拼接。",
  jsonl_syntax: "JSONL 每个非空行必须是合法的 JSON 对象。",
  conflicting_evidence_columns: "表头不能同时包含 evidence 和 evidence_id。",
  conflicting_time_columns: "表头不能同时包含 timestamp 和 time。",
  missing_column: "表头缺少必要列。",
  unexpected_column: "表头有本原型不读取的列。",
  duplicate_header: "表头有重复列名。",
  too_many_rows: "数据行超过上限，已整份拒绝，没有截断后继续分析。",
  no_data_rows: "只有表头，没有数据行。",
  field_too_long: "有字段超过字数上限，已整份拒绝。",
  invalid_utf8: "文件不是合法的 UTF-8。",
});

export const STATEMENTS = Object.freeze({
  observed: Object.freeze([
    "表中的字段是这次导入的原文，没有被改写成别的活动。",
    "间隔只在时间戳通过校验、证据编号没有重复、并且前后时刻可以严格分出先后时才计算。",
    "每个间隔都保留两端的证据编号，方便回到原始行。",
  ]),
  not_inferred: Object.freeze([
    "没有补上文件里没出现的活动。",
    "没有把等待解释成某个角色、部门或人员的责任。",
    "没有从这一份文件判断整条销售工作流已经被理解。",
    "没有计算节省的时间、金额或投资回报。",
    "提案动画是绘图，不是观测到的改善。",
  ]),
});

export const FUTURE_CAPABILITIES = Object.freeze([
  Object.freeze({ id: "model_integration", label: "模型集成", delivered: false }),
  Object.freeze({ id: "ocr", label: "OCR", delivered: false }),
  Object.freeze({ id: "crm_writeback", label: "CRM 回写", delivered: false }),
  Object.freeze({ id: "encryption_and_auth", label: "加密与身份认证", delivered: false }),
]);

export const DELIVERED_CAPABILITIES = Object.freeze([
  Object.freeze({ id: "local_csv_import", label: "本地 CSV 导入", delivered: true, method: "rules" }),
  Object.freeze({ id: "quality_flags", label: "数据质量旗标", delivered: true, method: "rules" }),
  Object.freeze({ id: "timestamp_durations", label: "由有效时间戳计算的间隔", delivered: true, method: "rules" }),
  Object.freeze({ id: "json_report", label: "本地 JSON 报告", delivered: true, method: "rules" }),
]);

export const PROPOSAL_ANIMATION = Object.freeze({
  id: "proposal-parallel-clarification",
  delivered: "visual_storyboard_only",
  measured_improvement: false,
  title: "提案绘图：技术澄清与配置草拟并列",
  note: "并列和较紧的间距只是绘图。它不改变任何观测数字，也不是已经发生的改善。",
  beats: Object.freeze([
    Object.freeze({ id: "p1", label: "询价已记录", code: "inquiry_received" }),
    Object.freeze({ id: "p2", label: "需求已登记", code: "requirements_logged" }),
    Object.freeze({
      id: "p3",
      label: "技术澄清",
      code: "technical_clarification",
      alongside_label: "配置草拟",
      alongside_code: "configuration_drafted",
    }),
    Object.freeze({
      id: "p4",
      label: "成本、草拟、复核、发出画在一起",
      code: "quotation_sent",
      compact: true,
    }),
  ]),
});

const BOTTLENECK_NOTE = "中位数最长只描述已记录且可排序的已知活动间隔，不是原因归属。";

const TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/;

export function activityGloss(activity) {
  if (!activity) return "";
  return GLOSS.get(activity) || "词表外活动";
}

export function formatDurationMs(ms) {
  if (typeof ms !== "number" || !Number.isInteger(ms) || ms < 0) return null;
  const day = 86400000;
  const hour = 3600000;
  const minute = 60000;
  const second = 1000;
  const days = Math.floor(ms / day);
  let rest = ms % day;
  const hours = Math.floor(rest / hour);
  rest %= hour;
  const minutes = Math.floor(rest / minute);
  rest %= minute;
  const seconds = Math.floor(rest / second);
  const milliseconds = rest % second;
  const parts = [];
  if (days) parts.push(`${days} 天`);
  if (hours) parts.push(`${hours} 小时`);
  if (minutes) parts.push(`${minutes} 分`);
  if (seconds || milliseconds || parts.length === 0) {
    parts.push(milliseconds ? `${seconds}.${String(milliseconds).padStart(3, "0")} 秒` : `${seconds} 秒`);
  }
  return {
    ms,
    days,
    hours,
    minutes,
    seconds,
    milliseconds,
    text: parts.join(" "),
    note: "1 天 = 86400000 毫秒，按绝对时刻差，不是工作日",
  };
}

export function formatDurationValue(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "无法换算";
  if (Number.isInteger(ms)) return formatDurationMs(ms).text;
  return `${ms} 毫秒`;
}

export function medianNumber(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  if (n % 2 === 1) return sorted[(n - 1) / 2];
  return (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

export function daysFromCivil(year, month, day) {
  let yy = year;
  let mm = month;
  if (mm <= 2) yy -= 1;
  mm = mm > 2 ? mm - 3 : mm + 9;
  const era = Math.floor((yy >= 0 ? yy : yy - 399) / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * mm + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function isLeap(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function validCivilClock(year, month, day, hour, minute, second) {
  if (year < 1 || year > 9999) return false;
  if (month < 1 || month > 12) return false;
  const dim = [0, 31, isLeap(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (day < 1 || day > dim[month]) return false;
  if (hour < 0 || hour > 23) return false;
  if (minute < 0 || minute > 59) return false;
  if (second < 0 || second > 59) return false;
  return true;
}

function formatUtc(ms) {
  return new Date(ms).toISOString();
}

export function parseTimestamp(raw) {
  const text = raw == null ? "" : String(raw);
  if (!text) return { ok: false, flag: "missing_timestamp" };
  const match = TIMESTAMP_RE.exec(text);
  if (!match) {
    if (/^\d{4}-\d{2}-\d{2}T/.test(text)) return { ok: false, flag: "invalid_timezone" };
    return { ok: false, flag: "invalid_timestamp" };
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const fraction = match[7] ? match[7].padEnd(3, "0") : "000";
  const zone = match[8];
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = match[9] === "-" ? -1 : 1;
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) return { ok: false, flag: "invalid_timezone" };
    offsetMinutes = sign * (offsetHour * 60 + offsetMinute);
  }
  if (!validCivilClock(year, month, day, hour, minute, second)) {
    return { ok: false, flag: "invalid_timestamp" };
  }
  const localAsUtc = daysFromCivil(year, month, day) * 86400000
    + ((hour * 60 + minute) * 60 + second) * 1000
    + Number(fraction);
  const timestampMs = localAsUtc - offsetMinutes * 60000;
  return {
    ok: true,
    timestamp_ms: timestampMs,
    offset_minutes: offsetMinutes,
    timestamp_utc: formatUtc(timestampMs),
  };
}

export function neutralizeSpreadsheetFormula(value) {
  const text = String(value ?? "");
  const head = text.trimStart().charAt(0);
  if (head === "=" || head === "+" || head === "-" || head === "@" || head === "\t" || head === "\r") {
    return `'${text}`;
  }
  return text;
}

function quoteCsvField(value) {
  return `"${neutralizeSpreadsheetFormula(value).replaceAll('"', '""')}"`;
}

export function serializeEventsCsv(rows) {
  const header = [
    ...REQUIRED_COLUMNS,
    "timestamp_utc",
    "flags",
    "excluded_from_duration",
  ];
  const lines = [header.map(quoteCsvField).join(",")];
  for (const row of rows || []) {
    const raw = row.raw || {};
    const values = [
      raw.case_id ?? "",
      raw.activity ?? "",
      raw.timestamp ?? "",
      raw.role ?? "",
      raw.source ?? "",
      raw.evidence_id ?? "",
      row.timestamp_utc ?? "",
      (row.flags || []).join("|"),
      row.excluded_from_duration ? "yes" : "no",
    ];
    lines.push(values.map(quoteCsvField).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

export function decodeUtf8(bytes) {
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bom = false;
  let view = arr;
  if (arr.length >= 3 && arr[0] === 0xef && arr[1] === 0xbb && arr[2] === 0xbf) {
    bom = true;
    view = arr.subarray(3);
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(view);
    return { ok: true, bom, text, byte_length: arr.length };
  } catch (error) {
    return {
      ok: false,
      bom,
      text: null,
      byte_length: arr.length,
      error: "invalid_utf8",
      detail: error && error.message ? String(error.message) : "invalid utf-8",
    };
  }
}

export async function digestSha256(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle || typeof subtle.digest !== "function") {
    return {
      algorithm: "SHA-256",
      api: "crypto.subtle",
      status: "unavailable",
      hex: null,
      reason: "crypto.subtle is not available in this context",
    };
  }
  try {
    const digest = await subtle.digest("SHA-256", bytes);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (!/^[0-9a-f]{64}$/.test(hex)) {
      return {
        algorithm: "SHA-256",
        api: "crypto.subtle",
        status: "unavailable",
        hex: null,
        reason: "digest format was not a 64-digit hex string",
      };
    }
    return { algorithm: "SHA-256", api: "crypto.subtle", status: "computed", hex, reason: null };
  } catch (error) {
    const name = error && error.name ? error.name : "Error";
    const message = error && error.message ? error.message : String(error);
    return {
      algorithm: "SHA-256",
      api: "crypto.subtle",
      status: "unavailable",
      hex: null,
      reason: `${name}: ${message}`,
    };
  }
}

export function parseCsv(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "");
  const records = [];
  let field = "";
  let record = [];
  let inQuotes = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (inQuotes) {
      if (char === '"') {
        if (source[i + 1] === '"') {
          field += '"';
          i += 1;
          continue;
        }
        inQuotes = false;
        continue;
      }
      field += char;
      continue;
    }
    if (char === '"') {
      if (field.length !== 0) {
        return { ok: false, code: "csv_stray_quote", record_index: records.length + 1 };
      }
      inQuotes = true;
      continue;
    }
    if (char === ",") {
      record.push(field);
      field = "";
      continue;
    }
    if (char === "\r" || char === "\n") {
      if (char === "\r" && source[i + 1] === "\n") i += 1;
      record.push(field);
      field = "";
      records.push(record);
      record = [];
      continue;
    }
    field += char;
  }
  if (inQuotes) {
    return { ok: false, code: "csv_unclosed_quote", record_index: records.length + 1 };
  }
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return { ok: true, records };
}

function sortedUnique(items) {
  return [...items].sort();
}

function emptyRanks() {
  return {
    by_median: [],
    primary: null,
    repeated_case_median: null,
    denominator_known_step_cases: 0,
    denominator_all_cases: 0,
    note: BOTTLENECK_NOTE,
  };
}

function failure(code, extra = {}) {
  const error = {
    code,
    message: extra.message || ERROR_GLOSS[code] || code,
  };
  for (const key of ["record_index", "line", "column", "field_length", "byte_length", "row_count", "limit"]) {
    if (extra[key] != null) error[key] = extra[key];
  }
  if (extra.prefix != null) error.prefix = extra.prefix;
  return {
    ok: false,
    algorithm_version: ALGORITHM_VERSION,
    limits: { ...LIMITS },
    errors: [error],
    rows: [],
    unlinked_record_indexes: [],
    cases: [],
    aggregates: [],
    ranks: emptyRanks(),
    quality_counts: {},
    case_quality_counts: {},
    statements: STATEMENTS,
    input: {
      data_row_count: 0,
    },
  };
}

export function rejection(code, extra = {}) {
  return failure(code, extra);
}

function encodedByteLength(text) {
  return new TextEncoder().encode(text).byteLength;
}

export function analyzeCsvText(text, options = {}) {
  if (typeof text !== "string" || text.trim() === "") return failure("empty_input");
  const declared = Number.isFinite(options.byteLength) ? options.byteLength : null;
  if (declared != null && declared > LIMITS.maxFileBytes) {
    return failure("file_too_large", { byte_length: declared, limit: LIMITS.maxFileBytes });
  }
  const utf8Bytes = encodedByteLength(text);
  if (utf8Bytes > LIMITS.maxFileBytes) {
    return failure("file_too_large", { byte_length: utf8Bytes, limit: LIMITS.maxFileBytes });
  }

  const parsed = parseCsv(text);
  if (!parsed.ok) return failure(parsed.code, { record_index: parsed.record_index });
  if (parsed.records.length === 0) return failure("empty_input");

  return analyzeRecords(parsed.records, options);
}

function analyzeRecords(records, options = {}, recordEvidenceColumns = null) {
  const header = records[0].map((cell) => cell.trim());
  if (new Set(header).size !== header.length) return failure("duplicate_header");
  const hasCanonicalEvidence = header.includes("evidence");
  const hasLegacyEvidence = header.includes("evidence_id");
  if (hasCanonicalEvidence && hasLegacyEvidence) return failure("conflicting_evidence_columns");
  const acceptTimeAlias = options.acceptTimeAlias === true;
  const hasTimestamp = header.includes("timestamp");
  const hasTime = header.includes("time");
  if (acceptTimeAlias && hasTimestamp && hasTime) return failure("conflicting_time_columns");
  const errors = [];
  for (const column of REQUIRED_INPUT_COLUMNS) {
    if (column === "timestamp" && acceptTimeAlias && hasTime) continue;
    if (!header.includes(column)) errors.push({ column, code: "missing_column" });
  }
  if (!hasCanonicalEvidence && !hasLegacyEvidence) errors.push({ column: "evidence", code: "missing_column" });
  for (const column of header) {
    if (column === "time" && acceptTimeAlias && !hasTimestamp) continue;
    if (!REQUIRED_INPUT_COLUMNS.includes(column) && !EVIDENCE_INPUT_COLUMNS.includes(column)) {
      errors.push({ column, code: "unexpected_column" });
    }
  }
  if (errors.length) {
    const first = errors[0];
    return failure(first.code, {
      column: first.column,
      message: `${ERROR_GLOSS[first.code]}（${first.column}）`,
    });
  }

  const dataRecords = records.slice(1);
  if (dataRecords.length === 0) return failure("no_data_rows");
  if (dataRecords.length > LIMITS.maxDataRows) {
    return failure("too_many_rows", { row_count: dataRecords.length, limit: LIMITS.maxDataRows });
  }

  const indexOf = Object.fromEntries(header.map((name, index) => [name, index]));
  const evidenceInputColumn = hasCanonicalEvidence ? "evidence" : "evidence_id";
  const timestampInputColumn = acceptTimeAlias && !hasTimestamp && hasTime ? "time" : "timestamp";
  const preliminary = [];
  for (let i = 0; i < dataRecords.length; i += 1) {
    const record = dataRecords[i];
    if (record.length !== REQUIRED_COLUMNS.length) {
      return failure("csv_bad_column_count", { record_index: i + 1 });
    }
    const raw = {};
    for (const column of REQUIRED_COLUMNS) {
      const valueColumn = column === "evidence_id"
        ? evidenceInputColumn
        : (column === "timestamp" ? timestampInputColumn : column);
      const inputColumn = column === "evidence_id"
        ? (recordEvidenceColumns ? recordEvidenceColumns[i] : evidenceInputColumn)
        : valueColumn;
      raw[column] = record[indexOf[valueColumn]].trim();
      if ([...raw[column]].length > LIMITS.maxFieldChars) {
        return failure("field_too_long", {
          record_index: i + 1,
          column: inputColumn,
          field_length: [...raw[column]].length,
          limit: LIMITS.maxFieldChars,
          prefix: [...raw[column]].slice(0, 60).join(""),
        });
      }
    }
    preliminary.push(raw);
  }

  const evidenceCounts = new Map();
  const signatureCounts = new Map();
  for (const raw of preliminary) {
    if (raw.evidence_id) evidenceCounts.set(raw.evidence_id, (evidenceCounts.get(raw.evidence_id) || 0) + 1);
    const signature = JSON.stringify(REQUIRED_COLUMNS.map((column) => raw[column]));
    signatureCounts.set(signature, (signatureCounts.get(signature) || 0) + 1);
  }

  const rows = preliminary.map((raw, index) => {
    const flags = new Set();
    if (!raw.case_id) flags.add("missing_case_id");
    if (!raw.evidence_id) flags.add("missing_evidence_id");
    if (!raw.activity) flags.add("missing_activity");
    if (!raw.role) flags.add("missing_role");
    if (!raw.source) flags.add("missing_source");
    if (!raw.role || !raw.source) flags.add("missing_provenance");
    if (raw.activity && !KNOWN.has(raw.activity)) flags.add("unknown_activity");
    if (raw.evidence_id && evidenceCounts.get(raw.evidence_id) > 1) flags.add("duplicate_evidence_id");
    const signature = JSON.stringify(REQUIRED_COLUMNS.map((column) => raw[column]));
    if (signatureCounts.get(signature) > 1) flags.add("duplicate_row");

    let timestampMs = null;
    let timestampUtc = null;
    let offsetMinutes = null;
    if (!raw.timestamp) {
      flags.add("missing_timestamp");
    } else {
      const parsedTime = parseTimestamp(raw.timestamp);
      if (!parsedTime.ok) flags.add(parsedTime.flag);
      else {
        timestampMs = parsedTime.timestamp_ms;
        timestampUtc = parsedTime.timestamp_utc;
        offsetMinutes = parsedTime.offset_minutes;
      }
    }

    const exclusion = [];
    for (const flag of flags) {
      if (EXCLUSION_FLAGS.has(flag)) exclusion.push(flag);
    }
    exclusion.sort();
    const excluded = exclusion.length > 0;
    if (excluded) flags.add("excluded_from_duration");

    return {
      record_index: index + 1,
      raw,
      flags: sortedUnique(flags),
      excluded_from_duration: excluded,
      exclusion_reasons: exclusion,
      timestamp_ms: timestampMs,
      timestamp_utc: timestampUtc,
      offset_minutes: offsetMinutes,
      activity_gloss: activityGloss(raw.activity),
      known_activity: Boolean(raw.activity) && KNOWN.has(raw.activity),
    };
  });

  const rowsByCase = new Map();
  const caseOrder = [];
  const unlinked = [];
  for (const row of rows) {
    if (!row.raw.case_id) {
      unlinked.push(row.record_index);
      continue;
    }
    if (!rowsByCase.has(row.raw.case_id)) {
      rowsByCase.set(row.raw.case_id, []);
      caseOrder.push(row.raw.case_id);
    }
    rowsByCase.get(row.raw.case_id).push(row);
  }

  const cases = [];
  for (const caseId of caseOrder) {
    const caseRows = rowsByCase.get(caseId);
    const included = caseRows
      .filter((row) => !row.excluded_from_duration && row.timestamp_ms != null)
      .sort((a, b) => a.timestamp_ms - b.timestamp_ms || a.record_index - b.record_index);

    const byFile = included.map((row) => row.record_index).sort((a, b) => a - b);
    const byTime = included.map((row) => row.record_index);
    const fileOrderDiffers = byTime.some((recordIndex, i) => recordIndex !== byFile[i]);

    const layers = [];
    for (const row of included) {
      const last = layers[layers.length - 1];
      if (last && last.timestamp_ms === row.timestamp_ms) last.events.push(row);
      else layers.push({ timestamp_ms: row.timestamp_ms, timestamp_utc: row.timestamp_utc, events: [row] });
    }
    const ambiguousIds = new Set();
    for (const layer of layers) {
      if (layer.events.length > 1) {
        for (const row of layer.events) ambiguousIds.add(row.record_index);
      }
    }

    const knownSteps = [];
    const unknownSteps = [];
    const orderedSteps = [];
    const withheldSteps = [];
    for (let i = 0; i < layers.length - 1; i += 1) {
      const earlier = layers[i];
      const later = layers[i + 1];
      const gap = later.timestamp_ms - earlier.timestamp_ms;
      if (earlier.events.length !== 1 || later.events.length !== 1) {
        withheldSteps.push({
          reason: "ambiguous_timestamp",
          earlier_record_indexes: earlier.events.map((row) => row.record_index),
          later_record_indexes: later.events.map((row) => row.record_index),
          earlier_utc: earlier.timestamp_utc,
          later_utc: later.timestamp_utc,
          clock_gap_ms: gap,
          used_as_wait: false,
        });
        continue;
      }
      const from = earlier.events[0];
      const to = later.events[0];
      if (gap <= 0) throw new Error("invariant_duration");
      const step = {
        from_record_index: from.record_index,
        to_record_index: to.record_index,
        from_evidence_id: from.raw.evidence_id,
        to_evidence_id: to.raw.evidence_id,
        from_activity: from.raw.activity,
        to_activity: to.raw.activity,
        from_timestamp_raw: from.raw.timestamp,
        to_timestamp_raw: to.raw.timestamp,
        from_utc: from.timestamp_utc,
        to_utc: to.timestamp_utc,
        duration_ms: gap,
        duration_text: formatDurationMs(gap).text,
        known_vocabulary: KNOWN.has(from.raw.activity) && KNOWN.has(to.raw.activity),
      };
      if (step.known_vocabulary) knownSteps.push(step);
      else unknownSteps.push(step);
      orderedSteps.push(step);
    }

    if (fileOrderDiffers) {
      for (const row of included) addFlag(row, "file_order_differs_from_time");
    }
    for (const row of included) {
      if (ambiguousIds.has(row.record_index)) addFlag(row, "simultaneous_timestamp");
    }

    const caseFlags = new Set();
    if (ambiguousIds.size) caseFlags.add("ambiguous_timestamp");
    if (caseRows.some((row) => row.flags.includes("duplicate_evidence_id") || row.flags.includes("duplicate_row"))) {
      caseFlags.add("contains_duplicate");
    }
    if (caseRows.some((row) => row.excluded_from_duration)) caseFlags.add("contains_excluded_rows");
    if (caseRows.some((row) => row.flags.includes("missing_provenance"))) caseFlags.add("contains_missing_provenance");
    if (caseRows.some((row) => row.flags.includes("unknown_activity"))) caseFlags.add("contains_unknown_activity");
    if (fileOrderDiffers) caseFlags.add("file_order_differs_from_time");
    const vocabularyComplete = included.some((row) => row.raw.activity === START_ACTIVITY)
      && included.some((row) => TERMINAL.has(row.raw.activity));
    if (!vocabularyComplete) caseFlags.add("incomplete_vocabulary");
    if (included.length === 0) caseFlags.add("no_includable_event");
    if (included.length < 2) caseFlags.add("partial_case");
    if (knownSteps.length + unknownSteps.length === 0) caseFlags.add("no_ordered_step");

    const span = included.length >= 2
      ? included[included.length - 1].timestamp_ms - included[0].timestamp_ms
      : null;
    const knownSum = knownSteps.length ? knownSteps.reduce((sum, step) => sum + step.duration_ms, 0) : null;
    const spanEquals = knownSum != null
      && unknownSteps.length === 0
      && withheldSteps.length === 0
      && span === knownSum;

    cases.push({
      case_id: caseId,
      record_indexes: caseRows.map((row) => row.record_index),
      included_record_indexes: included.map((row) => row.record_index),
      flags: sortedUnique(caseFlags),
      vocabulary_complete: vocabularyComplete,
      earliest_utc: included.length ? included[0].timestamp_utc : null,
      latest_utc: included.length ? included[included.length - 1].timestamp_utc : null,
      observed_span_ms: span,
      observed_span_text: span == null ? null : formatDurationMs(span).text,
      observed_span_kind: span == null ? null : "order_independent_clock_range",
      known_step_sum_ms: knownSum,
      known_step_sum_text: knownSum == null ? null : formatDurationMs(knownSum).text,
      span_equals_known_step_sum: spanEquals,
      known_steps: knownSteps,
      unknown_steps: unknownSteps,
      ordered_steps: orderedSteps,
      withheld_steps: withheldSteps,
    });
  }

  const pairMap = new Map();
  for (const caseItem of cases) {
    for (const step of caseItem.known_steps) {
      const key = `${step.from_activity}\u0000${step.to_activity}`;
      if (!pairMap.has(key)) {
        pairMap.set(key, {
          from_activity: step.from_activity,
          to_activity: step.to_activity,
          durations: [],
          caseIds: new Set(),
          evidence: [],
        });
      }
      const bucket = pairMap.get(key);
      bucket.durations.push(step.duration_ms);
      bucket.caseIds.add(caseItem.case_id);
      bucket.evidence.push({
        case_id: caseItem.case_id,
        from_evidence_id: step.from_evidence_id,
        to_evidence_id: step.to_evidence_id,
        from_record_index: step.from_record_index,
        to_record_index: step.to_record_index,
        duration_ms: step.duration_ms,
      });
    }
  }

  const aggregates = [...pairMap.values()].map((bucket) => {
    const durations = bucket.durations;
    const evidence = bucket.evidence.sort((a, b) => a.case_id.localeCompare(b.case_id) || a.from_record_index - b.from_record_index);
    return {
      from_activity: bucket.from_activity,
      to_activity: bucket.to_activity,
      from_gloss: activityGloss(bucket.from_activity),
      to_gloss: activityGloss(bucket.to_activity),
      step_count: durations.length,
      case_count: bucket.caseIds.size,
      case_ids: [...bucket.caseIds].sort(),
      min_ms: Math.min(...durations),
      max_ms: Math.max(...durations),
      sum_ms: durations.reduce((sum, value) => sum + value, 0),
      median_ms: medianNumber(durations),
      median_text: formatDurationValue(medianNumber(durations)),
      evidence,
    };
  }).sort((a, b) => a.from_activity.localeCompare(b.from_activity) || a.to_activity.localeCompare(b.to_activity));

  const byMedian = [...aggregates].sort((a, b) => {
    if (b.median_ms !== a.median_ms) return b.median_ms - a.median_ms;
    if (b.max_ms !== a.max_ms) return b.max_ms - a.max_ms;
    if (b.step_count !== a.step_count) return b.step_count - a.step_count;
    return `${a.from_activity}\u0000${a.to_activity}`.localeCompare(`${b.from_activity}\u0000${b.to_activity}`);
  });
  const knownStepCases = cases.filter((item) => item.known_steps.length > 0).length;
  const ranks = {
    by_median: byMedian,
    primary: byMedian[0] || null,
    repeated_case_median: byMedian.find((item) => item.case_count >= 2) || null,
    denominator_known_step_cases: knownStepCases,
    denominator_all_cases: cases.length,
    note: BOTTLENECK_NOTE,
  };

  return {
    ok: true,
    algorithm_version: ALGORITHM_VERSION,
    limits: { ...LIMITS },
    errors: [],
    input: { data_row_count: rows.length },
    rows,
    unlinked_record_indexes: unlinked,
    cases,
    aggregates,
    ranks,
    quality_counts: countFlags(rows.map((row) => row.flags)),
    case_quality_counts: countFlags(cases.map((item) => item.flags)),
    statements: STATEMENTS,
  };
}

function jsonlStructureFailure(object, options = {}) {
  const keys = Object.keys(object);
  const hasCanonicalEvidence = keys.includes("evidence");
  const hasLegacyEvidence = keys.includes("evidence_id");
  if (hasCanonicalEvidence && hasLegacyEvidence) return failure("conflicting_evidence_columns");
  const acceptTimeAlias = options.acceptTimeAlias === true;
  const hasTimestamp = keys.includes("timestamp");
  const hasTime = keys.includes("time");
  if (acceptTimeAlias && hasTimestamp && hasTime) return failure("conflicting_time_columns");
  for (const column of REQUIRED_INPUT_COLUMNS) {
    if (column === "timestamp" && acceptTimeAlias && hasTime) continue;
    if (!keys.includes(column)) {
      return failure("missing_column", {
        column,
        message: `${ERROR_GLOSS.missing_column}（${column}）`,
      });
    }
  }
  if (!hasCanonicalEvidence && !hasLegacyEvidence) {
    return failure("missing_column", {
      column: "evidence",
      message: `${ERROR_GLOSS.missing_column}（evidence）`,
    });
  }
  for (const column of keys) {
    if (column === "time" && acceptTimeAlias && !hasTimestamp) continue;
    if (!REQUIRED_INPUT_COLUMNS.includes(column) && !EVIDENCE_INPUT_COLUMNS.includes(column)) {
      return failure("unexpected_column", {
        column,
        message: `${ERROR_GLOSS.unexpected_column}（${column}）`,
      });
    }
  }
  return null;
}

export function analyzeJsonlText(text, options = {}) {
  if (typeof text !== "string") return failure("empty_input");
  const source = options.bomAlreadyRemoved ? text : text.replace(/^\uFEFF/, "");
  if (!source.includes("\uFEFF") && source.trim() === "") return failure("empty_input");
  const declared = Number.isFinite(options.byteLength) ? options.byteLength : null;
  if (declared != null && declared > LIMITS.maxFileBytes) {
    return failure("file_too_large", { byte_length: declared, limit: LIMITS.maxFileBytes });
  }
  const utf8Bytes = encodedByteLength(text);
  if (utf8Bytes > LIMITS.maxFileBytes) {
    return failure("file_too_large", { byte_length: utf8Bytes, limit: LIMITS.maxFileBytes });
  }

  const records = [REQUIRED_COLUMNS];
  const recordEvidenceColumns = [];
  const lines = source.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.includes("\uFEFF") && line.trim() === "") continue;
    let object;
    try {
      object = JSON.parse(line);
    } catch {
      return failure("jsonl_syntax", { line: index + 1 });
    }
    if (object === null || typeof object !== "object" || Array.isArray(object)) {
      return failure("jsonl_syntax", { line: index + 1 });
    }
    if (Object.values(object).some((value) => typeof value !== "string")) {
      return failure("jsonl_syntax", { line: index + 1 });
    }
    const structural = jsonlStructureFailure(object, options);
    if (structural) return structural;
    const evidenceInputColumn = Object.hasOwn(object, "evidence") ? "evidence" : "evidence_id";
    const timestampInputColumn = options.acceptTimeAlias === true
      && !Object.hasOwn(object, "timestamp")
      && Object.hasOwn(object, "time")
      ? "time"
      : "timestamp";
    records.push(REQUIRED_COLUMNS.map((column) => {
      if (column === "evidence_id") return object[evidenceInputColumn];
      if (column === "timestamp") return object[timestampInputColumn];
      return object[column];
    }));
    recordEvidenceColumns.push(evidenceInputColumn);
  }
  if (records.length === 1) return failure("empty_input");
  return analyzeRecords(records, options, recordEvidenceColumns);
}

export function analyzeText(text, options = {}) {
  const filename = typeof options.filename === "string"
    ? options.filename.split(/[\\/]/).at(-1)
    : "";
  const source = typeof text === "string" && !options.bomAlreadyRemoved ? text.replace(/^\uFEFF/, "") : text;
  const content = typeof source === "string" ? source.replace(/^[^\S\uFEFF]+/, "") : source;
  if (/\.jsonl$/i.test(filename) || (typeof content === "string" && content.startsWith("{"))) {
    return analyzeJsonlText(text, options);
  }
  return analyzeCsvText(text, options);
}

function addFlag(row, flag) {
  if (!row.flags.includes(flag)) row.flags.push(flag);
  row.flags.sort();
}

function countFlags(groups) {
  const counts = {};
  for (const flags of groups) {
    for (const flag of flags) counts[flag] = (counts[flag] || 0) + 1;
  }
  return counts;
}

export function buildReport(analysis, meta = {}) {
  const sha = meta.sha256 || {
    status: "unavailable",
    hex: null,
    reason: "sha256 was not requested",
    api: "crypto.subtle",
    algorithm: "SHA-256",
  };
  return {
    report_kind: "fde-evidence-box.box-w01",
    algorithm_version: ALGORITHM_VERSION,
    delivered_by: "rules",
    model_used: false,
    input_kind: meta.inputKind || "unspecified",
    input_label: meta.filename || null,
    input_byte_length: Number.isFinite(meta.byteLength) ? meta.byteLength : null,
    input_byte_source: meta.byteSource || null,
    input_bom: Boolean(meta.bom),
    input_sha256: sha.status === "computed" ? sha.hex : "unavailable",
    input_sha256_api: "crypto.subtle",
    input_sha256_status: sha.status === "computed" ? "computed" : "unavailable",
    input_sha256_reason: sha.status === "computed" ? null : (sha.reason || "unavailable"),
    limits: analysis.limits,
    statements: analysis.statements,
    delivered_capabilities: DELIVERED_CAPABILITIES,
    future_capabilities: FUTURE_CAPABILITIES,
    proposal_animation: {
      id: PROPOSAL_ANIMATION.id,
      delivered: PROPOSAL_ANIMATION.delivered,
      measured_improvement: false,
      title: PROPOSAL_ANIMATION.title,
      note: PROPOSAL_ANIMATION.note,
    },
    summary: {
      ok: analysis.ok,
      data_row_count: analysis.input ? analysis.input.data_row_count : 0,
      case_count: analysis.cases.length,
      known_step_case_count: analysis.ranks.denominator_known_step_cases,
      vocabulary_complete_case_count: analysis.cases.filter((item) => item.vocabulary_complete).length,
      unlinked_event_count: analysis.unlinked_record_indexes.length,
      known_step_count: analysis.cases.reduce((sum, item) => sum + item.known_steps.length, 0),
      quality_counts: analysis.quality_counts,
      case_quality_counts: analysis.case_quality_counts,
    },
    bottleneck: {
      primary: briefPair(analysis.ranks.primary),
      repeated_case_median: briefPair(analysis.ranks.repeated_case_median),
      denominator_known_step_cases: analysis.ranks.denominator_known_step_cases,
      denominator_all_cases: analysis.ranks.denominator_all_cases,
      note: analysis.ranks.note,
    },
    cases: analysis.cases.map((item) => ({
      case_id: item.case_id,
      flags: item.flags,
      vocabulary_complete: item.vocabulary_complete,
      observed_span_ms: item.observed_span_ms,
      observed_span_text: item.observed_span_text,
      observed_span_kind: item.observed_span_kind,
      known_step_sum_ms: item.known_step_sum_ms,
      span_equals_known_step_sum: item.span_equals_known_step_sum,
      known_steps: item.known_steps,
      unknown_steps: item.unknown_steps,
      ordered_steps: item.ordered_steps,
      withheld_steps: item.withheld_steps,
    })),
    rows: analysis.rows.map((row) => ({
      record_index: row.record_index,
      raw: row.raw,
      flags: row.flags,
      excluded_from_duration: row.excluded_from_duration,
      exclusion_reasons: row.exclusion_reasons,
      timestamp_utc: row.timestamp_utc,
      offset_minutes: row.offset_minutes,
      evidence_id: row.raw.evidence_id,
    })),
    errors: analysis.errors,
    non_deterministic: {
      exported_at_iso: meta.exportedAt || null,
      note: "exported_at_iso 来自导出时的时钟，不参与间隔计算。",
    },
  };
}

function briefPair(pair) {
  if (!pair) return null;
  return {
    from_activity: pair.from_activity,
    to_activity: pair.to_activity,
    from_gloss: pair.from_gloss,
    to_gloss: pair.to_gloss,
    median_ms: pair.median_ms,
    median_text: pair.median_text,
    min_ms: pair.min_ms,
    max_ms: pair.max_ms,
    sum_ms: pair.sum_ms,
    step_count: pair.step_count,
    case_count: pair.case_count,
    case_ids: pair.case_ids,
    evidence: pair.evidence,
  };
}

export function stringifyReport(report) {
  return `${JSON.stringify(report, null, 2).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026")}\n`;
}

export function rowMatchesFilter(row, filter) {
  const selectedCase = filter && filter.caseId ? filter.caseId : "";
  const selectedFlag = filter && filter.flag ? filter.flag : "";
  const text = filter && filter.text ? filter.text : "";
  if (selectedCase && row.raw.case_id !== selectedCase) return false;
  if (selectedFlag && !row.flags.includes(selectedFlag)) return false;
  if (filter && filter.flaggedOnly && row.flags.length === 0) return false;
  if (text) {
    const haystack = [
      row.raw.case_id,
      row.raw.activity,
      row.raw.timestamp,
      row.raw.role,
      row.raw.source,
      row.raw.evidence_id,
      row.activity_gloss,
      row.flags.join(" "),
    ].join("\n");
    if (!haystack.includes(text)) return false;
  }
  return true;
}

export function installEvidenceApi(target = globalThis) {
  target.FDE_EVIDENCE = {
    ALGORITHM_VERSION,
    LIMITS,
    analyzeText,
    analyzeCsvText,
    analyzeJsonlText,
    buildReport,
    stringifyReport,
    decodeUtf8,
    digestSha256,
    serializeEventsCsv,
    neutralizeSpreadsheetFormula,
    formatDurationMs,
    formatDurationValue,
    parseTimestamp,
    rowMatchesFilter,
    STATEMENTS,
    FUTURE_CAPABILITIES,
    DELIVERED_CAPABILITIES,
    PROPOSAL_ANIMATION,
    ROW_FLAG_GLOSS,
    CASE_FLAG_GLOSS,
  };
}

installEvidenceApi();
