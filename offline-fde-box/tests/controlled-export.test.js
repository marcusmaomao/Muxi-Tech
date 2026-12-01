import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildHtml } from "../scripts/build-html.mjs";
import {
  buildControlledExportFromReport,
  sha256Hex,
} from "../src/controlled-export.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const disclaimer = "无法技术保证已离箱副本远程擦除";

function report(overrides = {}) {
  return {
    report_id: "qr01-controlled-export",
    input: { filename: "events.csv", accept_time_alias: false },
    counts: {
      submitted_row_count: 1,
      determined_process_count: 1,
      rejected_or_isolated_count: 0,
      file_rejected: false,
    },
    missing_fields: { rate: 0 },
    coverage: { coverage_rate: 1, coverage_rate_reason: "one determined row" },
    reconstruction: {
      cannot_reconstruct_complete_process: true,
      workflow_completeness_claim: "not_claimed",
    },
    elapsed_claim: { labor_hours: false, causal: false, benefit: false },
    cases: [],
    nodes: [],
    edges: [],
    ...overrides,
  };
}

function summaries(overrides = {}) {
  return {
    bottleneck: {
      rule_version: "FM-CB1-P0-BN01.v0",
      report_id: "qr01-controlled-export",
      counts: { valid_hop_count: 0 },
      intervals: [],
      gaps_and_counterevidence: [],
    },
    recommendations: {
      rule_version: "FM-CB1-P0-REC01.v0",
      report_id: "qr01-controlled-export",
      counts: { recommendation_draft_count: 0 },
      cards: [],
      blocks: [],
    },
    ...overrides,
  };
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

function policy(overrides = {}) {
  return {
    export_allowed: true,
    allowed_recipients: ["audit@example.com"],
    allowed_purposes: ["case-review"],
    ...overrides,
  };
}

function approval(packageHash, overrides = {}) {
  return {
    approved: true,
    package_hash: packageHash,
    recipient: "audit@example.com",
    purpose: "case-review",
    now: "2026-12-01T09:00:00+08:00",
    expires_at: "2026-12-01T10:00:00+08:00",
    ...overrides,
  };
}

function packageFor(sourceReport, extra = {}) {
  return buildControlledExportFromReport(sourceReport, { ...summaries(), ...extra });
}

test("controlled export is deterministic and does not mutate any input", () => {
  const sourceReport = report();
  const supplied = summaries();
  const exportPolicy = policy();
  const exportApproval = approval("wrong-hash");
  const before = structuredClone({ sourceReport, supplied, exportPolicy, exportApproval });
  const options = {
    ...supplied,
    policy: exportPolicy,
    approval: exportApproval,
  };

  const first = buildControlledExportFromReport(sourceReport, options);
  const second = buildControlledExportFromReport(sourceReport, options);

  assert.deepStrictEqual(first, second);
  assert.deepStrictEqual(
    { sourceReport, supplied, exportPolicy, exportApproval },
    before,
  );
  assert.doesNotThrow(() => JSON.stringify(first));
  assert.equal(first.rule_version, "FM-CB1-P0-EXP01.v0");
});

test("redaction masks email, compact and separated phones, IDs, and accounts deterministically", () => {
  const sourceReport = report({
    contact: "alice@example.com / a@x.cn",
    phones: ["13800138000", "138-0013-8000", "138 0013 8000"],
    citizen_id: "11010519491231002X",
    account_number: "6222021234567890123",
    backup_account: "622202123456789012",
  });

  const result = packageFor(sourceReport);
  const preview = JSON.stringify(result.preview);
  assert.match(preview, /a\*\*\*\*@example\.com/);
  assert.match(preview, /a@x\.cn/);
  assert.match(preview, /\*{7}8000/);
  assert.match(preview, /\*{2}-\*{4}-8000/);
  assert.match(preview, /\*{2} \*{4} 8000/);
  assert.match(preview, /110\*{11}002X/);
  assert.match(preview, /6222\*{11}0123/);
  assert.match(preview, /6222\*{10}9012/);
  for (const secret of [
    "alice@example.com",
    "13800138000",
    "138-0013-8000",
    "138 0013 8000",
    "11010519491231002X",
    "6222021234567890123",
    "622202123456789012",
  ]) assert.equal(preview.includes(secret), false, secret);
  assert.deepStrictEqual(result.redaction.hit_counts, {
    email: 2,
    phone: 3,
    id_or_account: 3,
    uncovered: 0,
  });
  assert.equal(result.redaction.manual_review_required, false);
});

test("package hash is SHA-256 of canonical UTF-8 preview and changes with any package content", () => {
  const first = packageFor(report({ note: "alpha" }));
  const second = packageFor(report({ note: "beta" }));
  const expected = crypto.createHash("sha256")
    .update(Buffer.from(canonicalJson(first.preview), "utf8"))
    .digest("hex");

  assert.equal(first.package_hash, expected);
  assert.match(first.package_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(first.package_hash, second.package_hash);
  assert.equal(
    sha256Hex("abc"),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("default and explicit deny policies collect failures in the frozen order", () => {
  const defaultResult = packageFor(report());
  assert.equal(defaultResult.exported, false);
  assert.equal(defaultResult.exported_count, 0);
  assert.equal(defaultResult.export_record, null);
  assert.deepStrictEqual(defaultResult.denial_reasons, [
    "export_forbidden",
    "approval_missing",
    "approval_expired",
    "package_hash_mismatch",
    "unauthorized_recipient",
    "unauthorized_purpose",
  ]);
  assert.equal(defaultResult.denial_reason, "export_forbidden");
  assert.equal(defaultResult.disclaimers.remote_erase, disclaimer);

  const explicit = packageFor(report(), {
    policy: policy({ export_allowed: false }),
    approval: { approved: false },
  });
  assert.equal(explicit.denial_reasons[0], "export_forbidden");
  assert.ok(explicit.denial_reasons.includes("approval_missing"));
});

test("an approval for a different candidate package is rejected", () => {
  const candidate = packageFor(report());
  const result = packageFor(report(), {
    policy: policy(),
    approval: approval(`${candidate.package_hash.slice(0, 63)}0`),
  });
  assert.equal(result.exported, false);
  assert.ok(result.denial_reasons.includes("package_hash_mismatch"));
});

test("expired, timezone-free, malformed, and non-string clocks are rejected", () => {
  const candidate = packageFor(report());
  const invalidClocks = [
    { now: "2026-12-01T10:00:01Z", expires_at: "2026-12-01T10:00:00Z" },
    { now: "2026-12-01T09:00:00", expires_at: "2026-12-01T10:00:00Z" },
    { now: "2026-02-30T09:00:00Z", expires_at: "2026-12-01T10:00:00Z" },
    { now: "not-a-time", expires_at: "2026-12-01T10:00:00Z" },
    { now: 1796115600000, expires_at: "2026-12-01T10:00:00Z" },
  ];
  for (const clocks of invalidClocks) {
    const result = packageFor(report(), {
      policy: policy(),
      approval: approval(candidate.package_hash, clocks),
    });
    assert.ok(result.denial_reasons.includes("approval_expired"), JSON.stringify(clocks));
  }

  const offsetCandidate = packageFor(report());
  const validOffset = packageFor(report(), {
    policy: policy(),
    approval: approval(offsetCandidate.package_hash, {
      now: "2026-12-01T17:59:59+08:00",
      expires_at: "2026-12-01T10:00:00Z",
    }),
  });
  assert.equal(validOffset.denial_reasons.includes("approval_expired"), false);

  const basicOffset = packageFor(report(), {
    policy: policy(),
    approval: approval(offsetCandidate.package_hash, {
      now: "2026-12-01T17:59:59+0800",
      expires_at: "2026-12-01T10:00:00Z",
    }),
  });
  assert.equal(basicOffset.denial_reasons.includes("approval_expired"), false);
});

test("recipient and purpose authorization require exact non-empty strings", () => {
  const candidate = packageFor(report());
  for (const recipient of [null, "", "Audit@example.com", "audit@example.com "]) {
    const result = packageFor(report(), {
      policy: policy(),
      approval: approval(candidate.package_hash, { recipient }),
    });
    assert.ok(result.denial_reasons.includes("unauthorized_recipient"), String(recipient));
  }
  for (const purpose of [null, "", "Case-review", "case-review "]) {
    const result = packageFor(report(), {
      policy: policy(),
      approval: approval(candidate.package_hash, { purpose }),
    });
    assert.ok(result.denial_reasons.includes("unauthorized_purpose"), String(purpose));
  }
});

test("attachment and hidden identifier remnants require manual review except standard input filename", () => {
  const safe = packageFor(report());
  assert.equal(safe.redaction.manual_review_required, false);

  for (const sourceReport of [
    report({ attachment: "customer-scan.pdf" }),
    report({ nested: { filename: "customer-scan.pdf" } }),
    report({ nested: { input: { filename: "customer-scan.pdf" } } }),
    report({ hidden_identifier: "unclassified-person-key" }),
    report({ note: "remaining-evidence.zip" }),
  ]) {
    const result = packageFor(sourceReport);
    assert.equal(result.redaction.manual_review_required, true);
    assert.ok(result.redaction.hit_counts.uncovered > 0);
    assert.ok(result.redaction.uncovered_items.length > 0);
    assert.ok(result.denial_reasons.includes("manual_review_required"));
  }
});

test("the unique passing path emits one in-memory record with the remote erase disclaimer", () => {
  const candidate = packageFor(report());
  const result = packageFor(report(), {
    policy: policy(),
    approval: approval(candidate.package_hash),
  });

  assert.equal(result.exported, true);
  assert.equal(result.exported_count, 1);
  assert.equal(result.denial_reason, null);
  assert.deepStrictEqual(result.denial_reasons, []);
  assert.equal(result.export_record.package_hash, result.package_hash);
  assert.equal(result.export_record.recipient, "audit@example.com");
  assert.equal(result.export_record.purpose, "case-review");
  assert.equal(result.export_record.remote_erase_disclaimer, disclaimer);
  const serialized = JSON.stringify(result.export_record);
  for (const key of ["url", "cookie", "storage", "path", "delivered", "retrievable"]) {
    assert.equal(serialized.toLowerCase().includes(`\"${key}`), false, key);
  }
});

test("missing, non-object, array, and empty reports close without inventing a package", () => {
  for (const invalid of [undefined, null, "report", [], {}, new Date(0)]) {
    assert.doesNotThrow(() => buildControlledExportFromReport(invalid));
    const result = buildControlledExportFromReport(invalid);
    assert.equal(result.exported, false);
    assert.equal(result.exported_count, 0);
    assert.equal(result.package_hash, null);
    assert.equal(result.report_id, null);
    assert.equal(result.export_record, null);
    assert.deepStrictEqual(result.preview, {});
  }
});

test("source and test remain portable and the controlled export module has no forbidden capabilities", () => {
  const sourcePath = path.join(root, "src", "controlled-export.js");
  const testPath = fileURLToPath(import.meta.url);
  const source = fs.readFileSync(sourcePath, "utf8");
  const testSource = fs.readFileSync(testPath, "utf8");
  const localPrefixes = [
    "/" + "workspace" + "/",
    "/" + "Users" + "/",
    "/" + "home" + "/" + "box" + "/",
  ];
  for (const prefix of localPrefixes) {
    assert.equal(source.includes(prefix), false);
    assert.equal(testSource.includes(prefix), false);
  }
  const forbidden = [
    "inner" + "HTML",
    "insertAdjacent" + "HTML",
    "document." + "write",
    "document." + "cookie",
    "local" + "Storage",
    "session" + "Storage",
    "indexed" + "DB",
    "fet" + "ch(",
    "XMLHttp" + "Request",
    "Web" + "Socket",
    "send" + "Beacon",
    "ev" + "al(",
    "new " + "Function",
    "node:" + "crypto",
    "crypto." + "subtle",
    "globalThis." + "crypto",
  ];
  for (const token of forbidden) assert.equal(source.includes(token), false, token);
});

test("built single page exposes the same controlled export result as the source module", () => {
  const html = buildHtml();
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.indexOf("</script>");
  const sandbox = {
    console,
    crypto,
    TextEncoder,
    TextDecoder,
    URL,
    Blob,
    Uint8Array,
    Date,
    Map,
    Set,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(html.slice(start, end), sandbox, { filename: "offline-demo.html" });
  assert.equal(typeof sandbox.buildControlledExportFromReport, "function");
  const sourceReport = report({ note: "alice@example.com 138-0013-8000" });
  const options = summaries();
  assert.deepStrictEqual(
    JSON.parse(JSON.stringify(sandbox.buildControlledExportFromReport(sourceReport, options))),
    JSON.parse(JSON.stringify(buildControlledExportFromReport(sourceReport, options))),
  );
  assert.equal((html.match(/buildQualityReportFromText\(/g) || []).length, 2);
  assert.equal((html.match(/buildEvidenceDrilldownFromReport\(/g) || []).length, 2);
});
