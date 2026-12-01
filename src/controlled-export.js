import { buildBottleneckAnalysisFromReport } from "./bottleneck-analysis.js";
import { buildRecommendationCardsFromReport } from "./recommendation-cards.js";

const CONTROLLED_EXPORT_RULE_VERSION = "FM-CB1-P0-EXP01.v0";
const REMOTE_ERASE_DISCLAIMER = "无法技术保证已离箱副本远程擦除";
const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):?(\d{2}))$/;
const EMAIL = /([A-Z0-9.!#$%&'*+/=?^_`{|}~-]+)@([A-Z0-9.-]+\.[A-Z]{2,})/gi;
const PHONE = /(?<!\d)1[3-9]\d(?:[- ]?\d){8}(?!\d)/g;
const ID_OR_ACCOUNT = /(?<![0-9A-Za-z])(?:\d{17}[0-9Xx]|\d{15,19})(?![0-9A-Za-z])/g;
const ATTACHMENT_VALUE = /(?:^|[^A-Za-z0-9])[^\s/\\]+\.(?:pdf|docx?|xlsx?|pptx?|zip|rar|7z|png|jpe?g|tiff?)(?:$|[?#\s])/i;

function isControlledExportPlainObject(value) {
  if (value == null
    || typeof value !== "object"
    || Array.isArray(value)
    || Object.prototype.toString.call(value) !== "[object Object]") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype.constructor?.name === "Object";
}

function rotateRight(value, count) {
  return (value >>> count) | (value << (32 - count));
}

export function sha256Hex(value) {
  const bytes = new TextEncoder().encode(String(value));
  const bitLength = bytes.length * 8;
  const paddedLength = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const high = Math.floor(bitLength / 0x100000000);
  const low = bitLength >>> 0;
  const lengthView = new DataView(padded.buffer);
  lengthView.setUint32(paddedLength - 8, high, false);
  lengthView.setUint32(paddedLength - 4, low, false);

  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) {
      words[index] = lengthView.getUint32(offset + index * 4, false);
    }
    for (let index = 16; index < 64; index += 1) {
      const previous15 = words[index - 15];
      const previous2 = words[index - 2];
      const sigma0 = rotateRight(previous15, 7) ^ rotateRight(previous15, 18) ^ (previous15 >>> 3);
      const sigma1 = rotateRight(previous2, 17) ^ rotateRight(previous2, 19) ^ (previous2 >>> 10);
      words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index += 1) {
      const upper1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + upper1 + choice + constants[index] + words[index]) >>> 0;
      const upper0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (upper0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  return hash.map((word) => word.toString(16).padStart(8, "0")).join("");
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(",")}}`;
  }
  return JSON.stringify(value);
}

function maskPhone(value) {
  let remaining = 7;
  return [...value].map((character) => {
    if (/\d/.test(character) && remaining > 0) {
      remaining -= 1;
      return "*";
    }
    return character;
  }).join("");
}

function maskIdOrAccount(value, fieldName) {
  const normalizedField = String(fieldName || "").toLowerCase();
  const accountField = normalizedField.includes("account")
    || normalizedField.includes("card")
    || normalizedField.includes("账号")
    || normalizedField.includes("卡号");
  const identityShape = !accountField && (value.length === 15 || value.length === 18);
  const leading = identityShape ? 3 : 4;
  return `${value.slice(0, leading)}${"*".repeat(value.length - leading - 4)}${value.slice(-4)}`;
}

function redactString(value, counts, fieldName = "") {
  return value
    .replace(ID_OR_ACCOUNT, (match) => {
      counts.id_or_account += 1;
      return maskIdOrAccount(match, fieldName);
    })
    .replace(PHONE, (match) => {
      counts.phone += 1;
      return maskPhone(match);
    })
    .replace(EMAIL, (_match, local, domain) => {
      counts.email += 1;
      return `${local.slice(0, 1)}${"*".repeat(Math.max(0, local.length - 1))}@${domain}`;
    });
}

function pathLabel(parts) {
  return parts.reduce((label, part) => (
    typeof part === "number" ? `${label}[${part}]` : (label ? `${label}.${part}` : part)
  ), "");
}

function uncoveredReason(key) {
  const normalized = key.toLowerCase();
  if (normalized.includes("attachment") || key.includes("附件") || normalized.includes("filename")) {
    return "attachment_or_filename_field";
  }
  if (normalized.includes("hidden_identifier")
    || normalized.includes("implicit_identifier")
    || normalized.includes("secret")
    || normalized.includes("password")
    || normalized.includes("credential")
    || normalized.includes("high_sensitive")
    || key.includes("隐性标识")
    || key.includes("高敏")) return "uncovered_sensitive_field";
  return null;
}

function isStandardInputFilename(parts) {
  return parts.length === 3
    && parts[0] === "quality_report_summary"
    && parts[1] === "input"
    && parts[2] === "filename";
}

function redactValue(value, context, parts = []) {
  if (typeof value === "string") {
    const standardFilename = isStandardInputFilename(parts);
    if (!standardFilename && ATTACHMENT_VALUE.test(value)) {
      context.addUncovered(pathLabel(parts), "attachment_like_value");
    }
    return redactString(value, context.counts, parts.at(-1));
  }
  if (value == null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) {
    return value.map((item, index) => redactValue(item, context, [...parts, index]));
  }
  if (!isControlledExportPlainObject(value)) return String(value);

  const copy = {};
  for (const key of Object.keys(value)) {
    const nextParts = [...parts, key];
    const standardFilename = isStandardInputFilename(nextParts);
    const reason = standardFilename ? null : uncoveredReason(key);
    if (reason) context.addUncovered(pathLabel(nextParts), reason);
    copy[key] = redactValue(value[key], context, nextParts);
  }
  return copy;
}

function validInstant(value) {
  if (typeof value !== "string") return null;
  const match = ISO_INSTANT.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[7] == null ? 0 : Number(match[7]);
  const offsetMinute = match[8] == null ? 0 : Number(match[8]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1
    || month > 12
    || day < 1
    || day > daysInMonth[month - 1]
    || hour > 23
    || minute > 59
    || second > 59
    || offsetHour > 23
    || offsetMinute > 59) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function defaultRedaction(manualReviewRequired = false) {
  return {
    hit_counts: { email: 0, phone: 0, id_or_account: 0, uncovered: 0 },
    uncovered_items: [],
    manual_review_required: manualReviewRequired,
  };
}

function closedResult() {
  return {
    rule_version: CONTROLLED_EXPORT_RULE_VERSION,
    report_id: null,
    package_hash: null,
    preview: {},
    redaction: defaultRedaction(true),
    exported: false,
    exported_count: 0,
    denial_reason: "manual_review_required",
    denial_reasons: ["manual_review_required"],
    export_record: null,
    disclaimers: { remote_erase: REMOTE_ERASE_DISCLAIMER },
  };
}

export function buildControlledExportFromReport(report, options = {}) {
  if (!isControlledExportPlainObject(report) || Object.keys(report).length === 0) return closedResult();
  const safeOptions = isControlledExportPlainObject(options) ? options : {};
  const policy = isControlledExportPlainObject(safeOptions.policy) ? safeOptions.policy : {};
  const approval = isControlledExportPlainObject(safeOptions.approval) ? safeOptions.approval : {};
  let bottleneck;
  let recommendations;
  try {
    bottleneck = Object.hasOwn(safeOptions, "bottleneck")
      ? safeOptions.bottleneck
      : buildBottleneckAnalysisFromReport(report);
    recommendations = Object.hasOwn(safeOptions, "recommendations")
      ? safeOptions.recommendations
      : buildRecommendationCardsFromReport(report);
  } catch {
    return closedResult();
  }

  const counts = { email: 0, phone: 0, id_or_account: 0, uncovered: 0 };
  const uncoveredItems = [];
  const uncoveredPaths = new Set();
  const context = {
    counts,
    addUncovered(itemPath, reason) {
      if (uncoveredPaths.has(itemPath)) return;
      uncoveredPaths.add(itemPath);
      uncoveredItems.push({ path: itemPath, reason });
      counts.uncovered += 1;
    },
  };
  const redactedContent = redactValue({
    quality_report_summary: report,
    bottleneck_summary: bottleneck,
    recommendation_summary: recommendations,
  }, context);
  const redactedReportId = typeof report.report_id === "string"
    ? redactString(report.report_id, counts)
    : null;
  const redaction = {
    hit_counts: { ...counts },
    uncovered_items: uncoveredItems.map((item) => ({ ...item })),
    manual_review_required: uncoveredItems.length > 0,
  };
  const preview = {
    rule_version: CONTROLLED_EXPORT_RULE_VERSION,
    report_id: redactedReportId,
    ...redactedContent,
    redaction: {
      hit_counts: { ...redaction.hit_counts },
      uncovered_items: redaction.uncovered_items.map((item) => ({ ...item })),
      manual_review_required: redaction.manual_review_required,
    },
  };
  const packageHash = sha256Hex(canonicalJson(preview));
  const now = validInstant(approval.now);
  const expiresAt = validInstant(approval.expires_at);
  const allowedRecipients = Array.isArray(policy.allowed_recipients) ? policy.allowed_recipients : [];
  const allowedPurposes = Array.isArray(policy.allowed_purposes) ? policy.allowed_purposes : [];
  const recipientAuthorized = typeof approval.recipient === "string"
    && approval.recipient.length > 0
    && allowedRecipients.includes(approval.recipient);
  const purposeAuthorized = typeof approval.purpose === "string"
    && approval.purpose.length > 0
    && allowedPurposes.includes(approval.purpose);
  const denialReasons = [];
  if (policy.export_allowed !== true) denialReasons.push("export_forbidden");
  if (approval.approved !== true) denialReasons.push("approval_missing");
  if (now == null || expiresAt == null || now > expiresAt) denialReasons.push("approval_expired");
  if (approval.package_hash !== packageHash) denialReasons.push("package_hash_mismatch");
  if (!recipientAuthorized) denialReasons.push("unauthorized_recipient");
  if (!purposeAuthorized) denialReasons.push("unauthorized_purpose");
  if (redaction.manual_review_required) denialReasons.push("manual_review_required");
  const exported = denialReasons.length === 0;

  return {
    rule_version: CONTROLLED_EXPORT_RULE_VERSION,
    report_id: typeof report.report_id === "string" ? report.report_id : null,
    package_hash: packageHash,
    preview,
    redaction,
    exported,
    exported_count: exported ? 1 : 0,
    denial_reason: denialReasons[0] || null,
    denial_reasons: denialReasons,
    export_record: exported ? {
      rule_version: CONTROLLED_EXPORT_RULE_VERSION,
      package_hash: packageHash,
      recipient: approval.recipient,
      purpose: approval.purpose,
      approval_checked_at: approval.now,
      remote_erase_disclaimer: REMOTE_ERASE_DISCLAIMER,
    } : null,
    disclaimers: { remote_erase: REMOTE_ERASE_DISCLAIMER },
  };
}
