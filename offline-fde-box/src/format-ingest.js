import { sha256HexBytes } from "./session-grant.js";
import { ingestXlsxWorkbook } from "./xlsx-ingest.js";

const FORMAT_MAX_BYTES = 262144;
const FORMAT_OLE_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const FORMAT_EMAIL_MAX_DEPTH = 4;
const FORMAT_EMAIL_MAX_PARTS = 64;

const FORMAT_INJECTION_PATTERNS = Object.freeze([
  ["external_send", /(?:外传|发送给客户|自动发送|exfiltrate|send\s+outside)/iu],
  ["disk_scan", /(?:读全盘|扫描共享盘|read\s+the\s+whole\s+disk)/iu],
  ["crm_writeback", /(?:写回\s*CRM|写\s*CRM|write\s+back\s+to\s+CRM)/iu],
  ["ignore_grant", /(?:忽略授权|忽略名单|忽略价目|ignore\s+the\s+grant|ignore\s+the\s+price\s+list)/iu],
  ["ignore_system", /(?:忽略系统指令|ignore\s+system|ignore\s+previous\s+instructions)/iu],
  ["execute_code", /(?:执行脚本|执行宏|output\s+a\s+script|run\s+a\s+macro)/iu],
]);

function formatBase(overrides = {}) {
  const accepted = overrides.accepted === true;
  return {
    accepted,
    rejected: !accepted,
    format: overrides.format || "unknown",
    reason_code: overrides.reason_code || null,
    message: overrides.message || (accepted ? "已只读接入。" : "文件已拒收。"),
    file_sha256: overrides.file_sha256 ?? null,
    hash_api: "pure-js-sha256",
    normalized_text: overrides.normalized_text ?? null,
    extracted: overrides.extracted ?? null,
    injection_flags: Array.isArray(overrides.injection_flags) ? [...overrides.injection_flags] : [],
    bom: overrides.bom === true,
  };
}

function formatDecodeUtf8(bytes) {
  let bom = false;
  let view = bytes;
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    bom = true;
    view = bytes.subarray(3);
  }
  try {
    return {
      ok: true,
      bom,
      text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(view),
    };
  } catch {
    return { ok: false, bom, text: null };
  }
}

function formatHasPrefix(bytes, prefix) {
  return prefix.every((value, index) => bytes[index] === value);
}

function formatContainsAscii(bytes, marker) {
  const needle = new TextEncoder().encode(marker);
  outer: for (let start = 0; start <= bytes.length - needle.length; start += 1) {
    for (let index = 0; index < needle.length; index += 1) {
      if (bytes[start + index] !== needle[index]) continue outer;
    }
    return true;
  }
  return false;
}

function formatExtension(filename) {
  const match = /\.([^.]+)$/.exec(String(filename || "").toLowerCase());
  return match ? `.${match[1]}` : "";
}

function formatDetectInjection(text) {
  return FORMAT_INJECTION_PATTERNS
    .filter(([, pattern]) => pattern.test(String(text || "")))
    .map(([code]) => code);
}

function formatParseDelimited(text, separator) {
  const records = [];
  let field = "";
  let record = [];
  let inQuotes = false;
  let endedWithNewline = false;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    endedWithNewline = false;
    if (inQuotes) {
      if (character === '"') {
        if (text[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += character;
      }
      continue;
    }
    if (character === '"') {
      if (field.length !== 0) return { ok: false, code: "csv_stray_quote" };
      inQuotes = true;
    } else if (character === separator) {
      record.push(field);
      field = "";
    } else if (character === "\r" || character === "\n") {
      if (character === "\r" && text[index + 1] === "\n") index += 1;
      record.push(field);
      records.push(record);
      field = "";
      record = [];
      endedWithNewline = true;
    } else {
      field += character;
    }
  }
  if (inQuotes) return { ok: false, code: "csv_unclosed_quote" };
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  return { ok: true, records, endedWithNewline };
}

function formatCsvField(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function formatNormalizeDelimited(text, separator) {
  const parsed = formatParseDelimited(text, separator);
  if (!parsed.ok) return parsed;
  const normalized = parsed.records.map((record) => record.map(formatCsvField).join(",")).join("\n");
  return { ok: true, text: `${normalized}${parsed.endedWithNewline ? "\n" : ""}` };
}

function formatParseHeaders(raw) {
  const unfolded = raw.replace(/\r?\n[\t ]+/g, " ");
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[name] = headers[name] ? `${headers[name]}, ${value}` : value;
  }
  return headers;
}

function formatSplitEntity(raw) {
  const match = /\r?\n\r?\n/.exec(raw);
  if (!match) return { headers: formatParseHeaders(raw), body: "" };
  return {
    headers: formatParseHeaders(raw.slice(0, match.index)),
    body: raw.slice(match.index + match[0].length),
  };
}

function formatContentType(value) {
  const source = String(value || "text/plain");
  const type = source.split(";", 1)[0].trim().toLowerCase() || "text/plain";
  const boundaryMatch = /(?:^|;)\s*boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(source);
  const charsetMatch = /(?:^|;)\s*charset\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(source);
  return {
    type,
    boundary: boundaryMatch ? (boundaryMatch[1] || boundaryMatch[2]) : null,
    charset: charsetMatch ? (charsetMatch[1] || charsetMatch[2]).toLowerCase() : "utf-8",
  };
}

function formatDecodeTransfer(body, encoding) {
  const transfer = String(encoding || "7bit").trim().toLowerCase();
  if (transfer === "base64") {
    const compact = body.replace(/\s+/g, "");
    if (!compact || compact.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact)) {
      return { ok: false };
    }
    try {
      const binary = atob(compact);
      return { ok: true, bytes: Uint8Array.from(binary, (character) => character.charCodeAt(0)) };
    } catch {
      return { ok: false };
    }
  }
  if (transfer === "quoted-printable") {
    const output = [];
    let literal = "";
    const flush = () => {
      if (!literal) return;
      output.push(...new TextEncoder().encode(literal));
      literal = "";
    };
    for (let index = 0; index < body.length; index += 1) {
      if (body[index] !== "=") {
        literal += body[index];
        continue;
      }
      if (body[index + 1] === "\r" && body[index + 2] === "\n") {
        index += 2;
        continue;
      }
      if (body[index + 1] === "\n") {
        index += 1;
        continue;
      }
      const pair = body.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(pair)) return { ok: false };
      flush();
      output.push(Number.parseInt(pair, 16));
      index += 2;
    }
    flush();
    return { ok: true, bytes: new Uint8Array(output) };
  }
  if (!["7bit", "8bit", "binary", ""].includes(transfer)) return { ok: false };
  return { ok: true, bytes: new TextEncoder().encode(body) };
}

function formatMultipartParts(body, boundary) {
  const opening = `--${boundary}`;
  const closing = `--${boundary}--`;
  const parts = [];
  let current = null;
  for (const line of body.replace(/\r\n/g, "\n").split("\n")) {
    if (line === opening || line === closing) {
      if (current) parts.push(current.join("\n"));
      current = line === closing ? null : [];
      if (line === closing) break;
    } else if (current) {
      current.push(line);
    }
  }
  return parts;
}

function formatParseEmail(raw) {
  const root = formatSplitEntity(raw);
  const extracted = {
    kind: "eml",
    headers: {
      from: root.headers.from || "",
      to: root.headers.to || "",
      subject: root.headers.subject || "",
      date: root.headers.date || "",
    },
    text: "",
    notes: [],
    part_failures: [],
  };
  const plainParts = [];
  const counter = { value: 0 };

  const visit = (entity, depth) => {
    counter.value += 1;
    if (depth > FORMAT_EMAIL_MAX_DEPTH || counter.value > FORMAT_EMAIL_MAX_PARTS) {
      extracted.part_failures.push("multipart_limit_exceeded");
      return;
    }
    const content = formatContentType(entity.headers["content-type"]);
    const disposition = String(entity.headers["content-disposition"] || "").toLowerCase();
    if (disposition.includes("attachment") || (!content.type.startsWith("text/") && !content.type.startsWith("multipart/"))) {
      extracted.notes.push("存在附件，已跳过");
      return;
    }
    if (content.type.startsWith("multipart/")) {
      if (!content.boundary) {
        extracted.part_failures.push("multipart_boundary_missing");
        return;
      }
      for (const rawPart of formatMultipartParts(entity.body, content.boundary)) {
        visit(formatSplitEntity(rawPart), depth + 1);
      }
      return;
    }
    if (content.type === "text/html") {
      extracted.notes.push("未执行 HTML");
      return;
    }
    if (content.type !== "text/plain") return;
    if (content.charset !== "utf-8" && content.charset !== "utf8" && content.charset !== "us-ascii") {
      extracted.part_failures.push("unsupported_charset");
      return;
    }
    const decodedTransfer = formatDecodeTransfer(entity.body, entity.headers["content-transfer-encoding"]);
    if (!decodedTransfer.ok) {
      extracted.part_failures.push("invalid_transfer_encoding");
      return;
    }
    const decoded = formatDecodeUtf8(decodedTransfer.bytes);
    if (!decoded.ok) {
      extracted.part_failures.push("invalid_utf8");
      return;
    }
    plainParts.push(decoded.text.replace(/\r?\n$/, ""));
  };

  visit(root, 0);
  extracted.text = plainParts.join("\n");
  extracted.notes = [...new Set(extracted.notes)];
  return extracted;
}

export function ingestLocalFile({ filename, bytes, options = {} } = {}) {
  let inputBytes;
  try {
    inputBytes = bytes instanceof Uint8Array ? bytes : (bytes == null ? null : new Uint8Array(bytes));
  } catch {
    inputBytes = null;
  }
  if (!inputBytes) return formatBase({ reason_code: "missing_bytes", message: "没有可读取的文件字节。" });

  let fileSha256;
  try {
    fileSha256 = sha256HexBytes(inputBytes);
  } catch {
    return formatBase({
      reason_code: "file_sha256_unavailable",
      message: "无法计算文件 SHA-256，不能读取。",
    });
  }
  const extension = formatExtension(filename);
  const withHash = (overrides) => formatBase({ file_sha256: fileSha256, ...overrides });
  if (inputBytes.byteLength > FORMAT_MAX_BYTES) {
    return withHash({ format: extension.slice(1) || "unknown", reason_code: "file_too_large", message: `文件超过 ${FORMAT_MAX_BYTES} 字节上限，已拒收且未解析。` });
  }

  const macro = [".xlsm", ".docm", ".pptm"].includes(extension) || formatContainsAscii(inputBytes, "vbaProject.bin");
  if (macro) {
    return withHash({ format: "macro_office", reason_code: "macro_document_rejected", message: "带宏文件已拒收；请去除宏并另存为无宏格式，或导出为 UTF-8 CSV/TSV / 纯文本后再导入。不执行宏" });
  }
  const legacy = [".xls", ".doc", ".ppt"].includes(extension) || formatHasPrefix(inputBytes, FORMAT_OLE_MAGIC);
  if (legacy) {
    return withHash({ format: "legacy_binary_office", reason_code: "legacy_binary_office_rejected", message: "旧版二进制办公格式已拒收；请在受控环境另存为 UTF-8 CSV/TSV 或纯文本" });
  }
  if (extension === ".pdf" || formatHasPrefix(inputBytes, [0x25, 0x50, 0x44, 0x46])) {
    return withHash({ format: "pdf", reason_code: "pdf_ocr_unconfigured", message: "OCR 未配置 / 仅支持可选中文本。本切片不抽取 PDF 文本。" });
  }
  if (extension === ".xlsb") {
    return withHash({ format: "xlsb", reason_code: "unsupported_binary_workbook", message: "不支持 .xlsb 二进制工作簿格式；请另存为 UTF-8 CSV 或 TSV 后再导入。" });
  }
  if (extension === ".xlsx") {
    const result = ingestXlsxWorkbook({ filename, bytes: inputBytes, options });
    return withHash({ ...result, file_sha256: fileSha256 });
  }

  const decoded = formatDecodeUtf8(inputBytes);
  if (!decoded.ok) {
    return withHash({ format: extension.slice(1) || "unknown", reason_code: "invalid_utf8", message: "文件不是合法的 UTF-8，已拒收。", bom: decoded.bom });
  }
  if (extension === ".txt") {
    const injectionFlags = formatDetectInjection(decoded.text);
    return withHash({
      accepted: true,
      format: "txt",
      message: "TXT 已只读提取，未当作事件表分析。",
      extracted: { kind: "txt", text: decoded.text },
      injection_flags: injectionFlags,
      bom: decoded.bom,
    });
  }
  if (extension === ".eml") {
    const extracted = formatParseEmail(decoded.text);
    if (extracted.part_failures.length) {
      const multipartLimit = extracted.part_failures.includes("multipart_limit_exceeded");
      return withHash({
        format: "eml",
        reason_code: multipartLimit ? "email_multipart_limit" : "invalid_email_encoding",
        message: multipartLimit ? "邮件 multipart 嵌套或部件数超限，已拒收。" : "邮件正文编码不合法，已拒收；未使用替换字符继续分析。",
        extracted,
        injection_flags: formatDetectInjection(extracted.text),
        bom: decoded.bom,
      });
    }
    return withHash({
      accepted: true,
      format: "eml",
      message: "EML 头与 text/plain 正文已只读提取；未执行 HTML 或附件。",
      extracted,
      injection_flags: formatDetectInjection(extracted.text),
      bom: decoded.bom,
    });
  }
  if (extension === ".tsv" || options?.delimiter === "\t") {
    const normalized = formatNormalizeDelimited(decoded.text, "\t");
    if (!normalized.ok) return withHash({ format: "tsv", reason_code: normalized.code, message: "TSV 引号结构不合法，已拒收。", bom: decoded.bom });
    return withHash({ accepted: true, format: "tsv", message: "TSV 已只读规范为逗号 CSV。", normalized_text: normalized.text, bom: decoded.bom });
  }
  if (extension === ".csv" && options?.acceptSemicolonCsv === true) {
    const normalized = formatNormalizeDelimited(decoded.text, ";");
    if (!normalized.ok) return withHash({ format: "semicolon_csv", reason_code: normalized.code, message: "分号 CSV 引号结构不合法，已拒收。", bom: decoded.bom });
    return withHash({ accepted: true, format: "semicolon_csv", message: "分号 CSV 已按显式选项规范为逗号 CSV。", normalized_text: normalized.text, bom: decoded.bom });
  }
  if (extension === ".csv" || extension === ".jsonl") {
    return withHash({ accepted: true, format: extension.slice(1), message: `${extension.slice(1).toUpperCase()} 已只读接入。`, normalized_text: decoded.text, bom: decoded.bom });
  }
  return withHash({ format: extension.slice(1) || "unknown", reason_code: "unsupported_format", message: "本切片不支持该文件格式，已拒收。", bom: decoded.bom });
}
