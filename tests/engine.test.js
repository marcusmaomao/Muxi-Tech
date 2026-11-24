import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as engine from "../src/engine.js";
import {
  LIMITS,
  analyzeCsvText,
  buildReport,
  daysFromCivil,
  formatDurationMs,
  medianNumber,
  parseCsv,
  parseTimestamp,
  rowMatchesFilter,
  serializeEventsCsv,
} from "../src/engine.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MIN = 60000;
const positive = fs.readFileSync(path.join(root, "samples/positive-exact.csv"), "utf8");
const synthetic = fs.readFileSync(path.join(root, "samples/synthetic-quotation-events.csv"), "utf8");
const canonicalEvidenceCsv = [
  "case_id,activity,timestamp,role,source,evidence",
  "CASE-ALIAS-1,inquiry_received,2026-01-01T00:00:00Z,sales,email,E-1",
  "CASE-ALIAS-1,requirements_logged,2026-01-01T01:00:00Z,sales,email,E-2",
  "",
].join("\n");
const legacyEvidenceCsv = canonicalEvidenceCsv.replace(",evidence\n", ",evidence_id\n");

function jsonEvent(overrides = {}) {
  return {
    case_id: "CASE-JSONL-1",
    activity: "inquiry_received",
    timestamp: "2026-01-01T00:00:00Z",
    role: "sales",
    source: "email",
    evidence_id: "E-JSONL-1",
    ...overrides,
  };
}

function jsonl(...objects) {
  return `${objects.map((object) => JSON.stringify(object)).join("\n")}\n`;
}

function pair(analysis, from, to) {
  const found = analysis.aggregates.find((item) => item.from_activity === from && item.to_activity === to);
  assert.ok(found, `${from} -> ${to}`);
  return found;
}

function caseOf(analysis, id) {
  const found = analysis.cases.find((item) => item.case_id === id);
  assert.ok(found, id);
  return found;
}

test("civil day count for the unix epoch is zero", () => {
  assert.equal(daysFromCivil(1970, 1, 1), 0);
  assert.equal(daysFromCivil(1970, 1, 2), 1);
});

test("JSONL positive sample is analysis-equivalent to the CSV sample", () => {
  const positiveJsonl = fs.readFileSync(path.join(root, "samples/positive-exact.jsonl"), "utf8");
  assert.deepEqual(engine.analyzeJsonlText(positiveJsonl), analyzeCsvText(positive));
});

test("JSONL accepts either evidence key and preserves empty-evidence flags", () => {
  const legacy = jsonEvent();
  const canonical = { ...legacy, evidence: legacy.evidence_id };
  delete canonical.evidence_id;
  assert.deepEqual(engine.analyzeJsonlText(jsonl(canonical)), engine.analyzeJsonlText(jsonl(legacy)));

  const blankJson = engine.analyzeJsonlText(jsonl({ ...legacy, evidence_id: "" }));
  const blankCsv = analyzeCsvText([
    "case_id,activity,timestamp,role,source,evidence_id",
    "CASE-JSONL-1,inquiry_received,2026-01-01T00:00:00Z,sales,email,",
    "",
  ].join("\n"));
  assert.deepEqual(blankJson, blankCsv);
  assert.deepEqual(blankJson.rows[0].flags, ["excluded_from_duration", "missing_evidence_id"]);
});

test("JSONL object keys use CSV structural error ordering and messages", () => {
  const both = engine.analyzeJsonlText(jsonl({ ...jsonEvent(), evidence: "E-NEW" }));
  assert.deepEqual(both.errors[0], {
    code: "conflicting_evidence_columns",
    message: "表头不能同时包含 evidence 和 evidence_id。",
  });

  const noEvidence = jsonEvent();
  delete noEvidence.evidence_id;
  assert.deepEqual(engine.analyzeJsonlText(jsonl(noEvidence)).errors[0], {
    code: "missing_column",
    message: "表头缺少必要列。（evidence）",
    column: "evidence",
  });

  const timeOnly = jsonEvent({ time: "2026-01-01T00:00:00Z" });
  delete timeOnly.timestamp;
  assert.deepEqual(engine.analyzeJsonlText(jsonl(timeOnly)).errors[0], {
    code: "missing_column",
    message: "表头缺少必要列。（timestamp）",
    column: "timestamp",
  });

  const timestampAndTime = engine.analyzeJsonlText(jsonl(jsonEvent({ time: "2026-01-01T00:00:00Z" })));
  assert.deepEqual(timestampAndTime.errors[0], {
    code: "unexpected_column",
    message: "表头有本原型不读取的列。（time）",
    column: "time",
  });
});

test("JSONL ignores one opening BOM, CRLF, and physical blank lines", () => {
  const first = jsonEvent();
  const second = jsonEvent({
    activity: "requirements_logged",
    timestamp: "2026-01-01T01:00:00Z",
    evidence_id: "E-JSONL-2",
  });
  const plain = engine.analyzeJsonlText(jsonl(first, second));
  const decorated = engine.analyzeJsonlText(`\uFEFF\r\n${JSON.stringify(first)}\r\n \t\r\n${JSON.stringify(second)}\r\n`);
  assert.deepEqual(decorated, plain);
});

test("JSONL rejects a BOM in the body or after a BOM already removed by decoding", () => {
  const message = "JSONL 每个非空行必须是合法的 JSON 对象。";
  assert.deepEqual(engine.analyzeJsonlText(`\n\uFEFF\n${JSON.stringify(jsonEvent())}`).errors[0], {
    code: "jsonl_syntax",
    message,
    line: 2,
  });
  assert.deepEqual(engine.analyzeJsonlText("\uFEFF\uFEFF").errors[0], {
    code: "jsonl_syntax",
    message,
    line: 1,
  });
  const decoded = engine.decodeUtf8(new TextEncoder().encode(`\uFEFF\uFEFF${JSON.stringify(jsonEvent())}`));
  assert.equal(decoded.bom, true);
  assert.deepEqual(engine.analyzeText(decoded.text, {
    filename: "double-bom.jsonl",
    byteLength: decoded.byte_length,
    bomAlreadyRemoved: decoded.bom,
  }).errors[0], {
    code: "jsonl_syntax",
    message,
    line: 1,
  });
});

test("JSONL syntax failures have the exact message and physical line", () => {
  const message = "JSONL 每个非空行必须是合法的 JSON 对象。";
  const inputs = [
    ["invalid JSON", "\n{broken", 2],
    ["null line", "\nnull", 2],
    ["array line", "\n[]", 2],
    ["string line", "\n\"value\"", 2],
    ["number field", `\n${JSON.stringify(jsonEvent({ role: 1 }))}`, 2],
    ["boolean field", `\n${JSON.stringify(jsonEvent({ role: true }))}`, 2],
    ["null field", `\n${JSON.stringify(jsonEvent({ role: null }))}`, 2],
    ["array field", `\n${JSON.stringify(jsonEvent({ role: [] }))}`, 2],
    ["object field", `\n${JSON.stringify(jsonEvent({ role: {} }))}`, 2],
  ];
  for (const [name, text, line] of inputs) {
    const result = engine.analyzeJsonlText(text);
    assert.equal(result.ok, false, name);
    assert.deepEqual(result.errors[0], { code: "jsonl_syntax", message, line }, name);
  }
});

test("JSONL validates every later object's own keys", () => {
  const valid = jsonEvent();
  const missing = jsonEvent({ evidence_id: "E-2" });
  delete missing.role;
  assert.equal(engine.analyzeJsonlText(jsonl(valid, missing)).errors[0].column, "role");

  const extra = jsonEvent({ evidence_id: "E-2", extra: "value" });
  assert.deepEqual(engine.analyzeJsonlText(jsonl(valid, extra)).errors[0], {
    code: "unexpected_column",
    message: "表头有本原型不读取的列。（extra）",
    column: "extra",
  });

  const conflict = jsonEvent({ evidence_id: "E-2", evidence: "E-OTHER" });
  assert.equal(engine.analyzeJsonlText(jsonl(valid, conflict)).errors[0].code, "conflicting_evidence_columns");
});

test("JSONL empty forms and existing limits match CSV rejection contracts", () => {
  assert.equal(engine.analyzeJsonlText("").errors[0].code, "empty_input");
  assert.equal(engine.analyzeJsonlText("\uFEFF \r\n\t\n").errors[0].code, "empty_input");
  assert.equal(engine.analyzeJsonlText("{", { byteLength: LIMITS.maxFileBytes + 1 }).errors[0].code, "file_too_large");
  const tooManyRows = Array.from({ length: LIMITS.maxDataRows + 1 }, (_, index) => jsonEvent({ evidence_id: `E-${index}` }));
  assert.equal(engine.analyzeJsonlText(jsonl(...tooManyRows)).errors[0].code, "too_many_rows");
  const long = "x".repeat(LIMITS.maxFieldChars + 1);
  tooManyRows[0].source = long;
  assert.equal(engine.analyzeJsonlText(jsonl(...tooManyRows)).errors[0].code, "too_many_rows");
  const fieldFailure = engine.analyzeJsonlText(jsonl(jsonEvent({ source: long })));
  assert.equal(fieldFailure.errors[0].code, "field_too_long");
  assert.equal(fieldFailure.errors[0].column, "source");
  const canonical = jsonEvent({ evidence: long });
  delete canonical.evidence_id;
  assert.equal(engine.analyzeJsonlText(jsonl(canonical)).errors[0].column, "evidence");
  assert.equal(engine.analyzeJsonlText(jsonl(jsonEvent({ evidence_id: long }))).errors[0].column, "evidence_id");
});

test("analyzeText dispatches by JSONL filename or first non-whitespace object character", () => {
  const forced = engine.analyzeText('"not an object"', { filename: "folder/INPUT.JsOnL" });
  assert.equal(forced.errors[0].code, "jsonl_syntax");
  assert.notEqual(forced.errors[0].code, "csv_stray_quote");

  const sniffed = engine.analyzeText(`\uFEFF \n${JSON.stringify(jsonEvent())}`);
  assert.deepEqual(sniffed, engine.analyzeJsonlText(`\uFEFF \n${JSON.stringify(jsonEvent())}`));
  assert.deepEqual(engine.analyzeText(canonicalEvidenceCsv), analyzeCsvText(canonicalEvidenceCsv));
  assert.notEqual(analyzeCsvText(JSON.stringify(jsonEvent())).errors[0].code, "jsonl_syntax");
});

test("time alias stays off by default and for every non-strict opt-in value", () => {
  const csvInputs = [
    ...fs.readdirSync(path.join(root, "samples"))
      .filter((name) => name.endsWith(".csv"))
      .map((name) => fs.readFileSync(path.join(root, "samples", name), "utf8")),
    canonicalEvidenceCsv.replace(",timestamp,", ",time,"),
    canonicalEvidenceCsv.replace(",timestamp,", ",timestamp,time,").replace(",role,", ",2026-01-01T00:00:00Z,role,"),
    "",
    "broken,\"quote",
  ];
  const jsonlInputs = [
    fs.readFileSync(path.join(root, "samples/positive-exact.jsonl"), "utf8"),
    jsonl((() => {
      const object = jsonEvent({ time: "2026-01-01T00:00:00Z" });
      delete object.timestamp;
      return object;
    })()),
    jsonl(jsonEvent({ time: "2026-01-01T00:00:00Z" })),
    "{broken",
  ];
  const disabledValues = [undefined, false, 0, "true", "1", null, {}, []];
  for (const text of csvInputs) {
    const baseline = analyzeCsvText(text);
    for (const value of disabledValues) {
      assert.deepEqual(analyzeCsvText(text, { acceptTimeAlias: value }), baseline);
    }
  }
  for (const text of jsonlInputs) {
    const baseline = engine.analyzeJsonlText(text);
    for (const value of disabledValues) {
      assert.deepEqual(engine.analyzeJsonlText(text, { acceptTimeAlias: value }), baseline);
    }
  }

  const csvTimeOnly = analyzeCsvText(canonicalEvidenceCsv.replace(",timestamp,", ",time,"));
  assert.deepEqual(csvTimeOnly.errors[0], {
    code: "missing_column",
    message: "表头缺少必要列。（timestamp）",
    column: "timestamp",
  });
  const csvBoth = analyzeCsvText([
    "case_id,activity,timestamp,time,role,source,evidence_id",
    "C,inquiry_received,2026-01-01T00:00:00Z,2026-01-01T00:00:00Z,sales,email,E-1",
    "",
  ].join("\n"));
  assert.deepEqual(csvBoth.errors[0], {
    code: "unexpected_column",
    message: "表头有本原型不读取的列。（time）",
    column: "time",
  });
});

test("strict time alias normalizes CSV and JSONL to canonical timestamp results", () => {
  const canonicalCsv = canonicalEvidenceCsv;
  const aliasCsv = canonicalCsv.replace(",timestamp,", ",time,");
  const canonicalCsvAnalysis = analyzeCsvText(canonicalCsv);
  const aliasCsvAnalysis = analyzeCsvText(aliasCsv, { acceptTimeAlias: true });
  assert.deepEqual(aliasCsvAnalysis, canonicalCsvAnalysis);
  assert.equal(JSON.stringify(aliasCsvAnalysis).includes('"time"'), false);
  assert.deepEqual(serializeEventsCsv(aliasCsvAnalysis.rows), serializeEventsCsv(canonicalCsvAnalysis.rows));
  assert.deepEqual(
    engine.analyzeText(aliasCsv, { filename: "events.csv", acceptTimeAlias: true }),
    canonicalCsvAnalysis,
  );

  const canonicalObject = jsonEvent();
  const aliasObject = { ...canonicalObject, time: canonicalObject.timestamp };
  delete aliasObject.timestamp;
  const canonicalJsonlAnalysis = engine.analyzeJsonlText(jsonl(canonicalObject));
  const aliasJsonlAnalysis = engine.analyzeJsonlText(jsonl(aliasObject), { acceptTimeAlias: true });
  assert.deepEqual(aliasJsonlAnalysis, canonicalJsonlAnalysis);
  assert.deepEqual(serializeEventsCsv(aliasJsonlAnalysis.rows), serializeEventsCsv(canonicalJsonlAnalysis.rows));
  assert.deepEqual(
    engine.analyzeText(jsonl(aliasObject), { filename: "events.jsonl", acceptTimeAlias: true }),
    canonicalJsonlAnalysis,
  );
  assert.deepEqual(buildReport(aliasJsonlAnalysis), buildReport(canonicalJsonlAnalysis));

  assert.deepEqual(analyzeCsvText(canonicalCsv, { acceptTimeAlias: true }), canonicalCsvAnalysis);
  assert.deepEqual(engine.analyzeJsonlText(jsonl(canonicalObject), { acceptTimeAlias: true }), canonicalJsonlAnalysis);
});

test("strict time alias rejects conflicting or absent time columns with fixed shapes", () => {
  const conflictMessage = "表头不能同时包含 timestamp 和 time。";
  const csvBoth = [
    "case_id,activity,timestamp,time,role,source,evidence_id",
    "C,inquiry_received,2026-01-01T00:00:00Z,2026-01-01T00:00:00Z,sales,email,E-1",
    "",
  ].join("\n");
  const expectedConflict = { code: "conflicting_time_columns", message: conflictMessage };
  assert.deepEqual(analyzeCsvText(csvBoth, { acceptTimeAlias: true }).errors[0], expectedConflict);
  assert.equal(Object.hasOwn(analyzeCsvText(csvBoth, { acceptTimeAlias: true }).errors[0], "line"), false);
  assert.deepEqual(
    engine.analyzeJsonlText(jsonl(jsonEvent({ time: "2026-01-01T00:00:00Z" })), { acceptTimeAlias: true }).errors[0],
    expectedConflict,
  );

  const noTimeCsv = [
    "case_id,activity,role,source,evidence_id",
    "C,inquiry_received,sales,email,E-1",
    "",
  ].join("\n");
  const expectedMissing = {
    code: "missing_column",
    message: "表头缺少必要列。（timestamp）",
    column: "timestamp",
  };
  assert.deepEqual(analyzeCsvText(noTimeCsv, { acceptTimeAlias: true }).errors[0], expectedMissing);
  const noTimeObject = jsonEvent();
  delete noTimeObject.timestamp;
  assert.deepEqual(engine.analyzeJsonlText(jsonl(noTimeObject), { acceptTimeAlias: true }).errors[0], expectedMissing);

  const duplicateTime = [
    "case_id,activity,time,time,role,source,evidence_id",
    "C,inquiry_received,one,two,sales,email,E-1",
    "",
  ].join("\n");
  assert.equal(analyzeCsvText(duplicateTime, { acceptTimeAlias: true }).errors[0].code, "duplicate_header");
});

test("strict time alias uses canonical timestamp empty-value flags", () => {
  const aliasCsv = [
    "case_id,activity,time,role,source,evidence_id",
    "C,inquiry_received,   ,sales,email,E-1",
    "",
  ].join("\n");
  const canonicalCsv = aliasCsv.replace(",time,", ",timestamp,");
  const csvResult = analyzeCsvText(aliasCsv, { acceptTimeAlias: true });
  assert.deepEqual(csvResult, analyzeCsvText(canonicalCsv));
  assert.deepEqual(csvResult.rows[0].flags, ["excluded_from_duration", "missing_timestamp"]);

  const blankAlias = jsonEvent({ time: "   " });
  delete blankAlias.timestamp;
  const blankCanonical = jsonEvent({ timestamp: "   " });
  const jsonResult = engine.analyzeJsonlText(jsonl(blankAlias), { acceptTimeAlias: true });
  assert.deepEqual(jsonResult, engine.analyzeJsonlText(jsonl(blankCanonical)));
  assert.deepEqual(jsonResult.rows[0].flags, ["excluded_from_duration", "missing_timestamp"]);

  const nullAlias = jsonEvent({ time: null });
  delete nullAlias.timestamp;
  assert.deepEqual(
    engine.analyzeJsonlText(jsonl(nullAlias), { acceptTimeAlias: true }).errors[0],
    { code: "jsonl_syntax", message: "JSONL 每个非空行必须是合法的 JSON 对象。", line: 1 },
  );
});

test("JSONL time alias is decided independently for every later object", () => {
  const first = jsonEvent();
  const secondCanonical = jsonEvent({
    activity: "requirements_logged",
    timestamp: "2026-01-01T01:00:00Z",
    evidence_id: "E-JSONL-2",
  });
  const secondAlias = { ...secondCanonical, time: secondCanonical.timestamp };
  delete secondAlias.timestamp;
  const mixed = engine.analyzeJsonlText(jsonl(first, secondAlias), { acceptTimeAlias: true });
  assert.deepEqual(mixed, engine.analyzeJsonlText(jsonl(first, secondCanonical)));

  const laterConflict = { ...secondCanonical, time: secondCanonical.timestamp };
  const conflict = engine.analyzeJsonlText(jsonl(first, laterConflict), { acceptTimeAlias: true });
  assert.deepEqual(conflict.errors[0], {
    code: "conflicting_time_columns",
    message: "表头不能同时包含 timestamp 和 time。",
  });
  assert.equal(Object.hasOwn(conflict.errors[0], "line"), false);

  const laterMissing = { ...secondCanonical };
  delete laterMissing.timestamp;
  assert.deepEqual(engine.analyzeJsonlText(jsonl(first, laterMissing), { acceptTimeAlias: true }).errors[0], {
    code: "missing_column",
    message: "表头缺少必要列。（timestamp）",
    column: "timestamp",
  });
});

test("nearby time-like names never become aliases", () => {
  for (const column of ["Time", "TIME", "times", "datetime", "date", "created_at", "时间"]) {
    const csv = canonicalEvidenceCsv.replace(",timestamp,", `,${column},`);
    const expected = analyzeCsvText(csv);
    assert.deepEqual(analyzeCsvText(csv, { acceptTimeAlias: true }), expected, column);
    assert.equal(expected.errors[0].code, "missing_column", column);
    assert.equal(expected.errors[0].column, "timestamp", column);
  }

  for (const column of ["Time", "created_at"]) {
    const object = jsonEvent({ [column]: "2026-01-01T00:00:00Z" });
    delete object.timestamp;
    assert.deepEqual(
      engine.analyzeJsonlText(jsonl(object), { acceptTimeAlias: true }),
      engine.analyzeJsonlText(jsonl(object)),
      column,
    );
  }
});

test("all existing CSV samples retain their baseline analyzeCsvText results", () => {
  const baseline = {
    "invalid-header.csv": "69a1af74cd7f4dffef6c914f485f1ca413703f0b29c074e234adc85c16fc43a4",
    "issue-rows.csv": "69a1af74cd7f4dffef6c914f485f1ca413703f0b29c074e234adc85c16fc43a4",
    "positive-exact.csv": "596b416ffea3168c0853982b97dc7a40318a7f4493337d43aa0cc1aafbc702ef",
    "synthetic-quotation-events.csv": "996a5e1dc4afccd4451abeb6e853d4f97c746fbd7eccda8db65ec5bed89bb648",
    "unclosed-quote.csv": "c347c1f4e7c0bfbc3f83d9cf0643213cc86d0f486ffd0d4dd2b74d46b05461d3",
  };
  for (const [name, expected] of Object.entries(baseline)) {
    const text = fs.readFileSync(path.join(root, "samples", name), "utf8");
    const actual = crypto.createHash("sha256").update(JSON.stringify(analyzeCsvText(text))).digest("hex");
    assert.equal(actual, expected, name);
  }
});

test("parser agrees with an independent python clock", () => {
  const probe = execFileSync("python3", ["-c", `
from datetime import datetime, timezone, timedelta
samples = [
    ("2026-03-02T09:00:00+08:00", datetime(2026,3,2,9,0,tzinfo=timezone(timedelta(hours=8)))),
    ("2026-05-01T02:30:00Z", datetime(2026,5,1,2,30,tzinfo=timezone.utc)),
    ("2000-01-01T00:00:00-05:00", datetime(2000,1,1,0,0,tzinfo=timezone(timedelta(hours=-5)))),
    ("2024-02-29T12:00:00Z", datetime(2024,2,29,12,0,tzinfo=timezone.utc)),
]
for raw, dt in samples:
    print(f"{raw} {int(dt.timestamp()*1000)}")
`], { encoding: "utf8" });
  for (const line of probe.trim().split("\n")) {
    const [raw, ms] = line.split(" ");
    const parsed = parseTimestamp(raw);
    assert.equal(parsed.ok, true, raw);
    assert.equal(parsed.timestamp_ms, Number(ms), raw);
    assert.equal(parsed.timestamp_utc, new Date(Number(ms)).toISOString());
  }
  const start = parseTimestamp("2026-05-01T00:00:00Z");
  const end = parseTimestamp("2026-05-01T02:30:00Z");
  assert.equal(end.timestamp_ms - start.timestamp_ms, 150 * MIN);
});

test("invalid clocks and timezones are distinguished", () => {
  assert.equal(parseTimestamp("2026-02-30T10:00:00Z").flag, "invalid_timestamp");
  assert.equal(parseTimestamp("2023-02-29T00:00:00Z").flag, "invalid_timestamp");
  assert.equal(parseTimestamp("2026-04-05T11:00:00").flag, "invalid_timezone");
  assert.equal(parseTimestamp("2026-04-08T10:00:00+08").flag, "invalid_timezone");
  assert.equal(parseTimestamp("2026-04-09T10:00:00 Asia/Shanghai").flag, "invalid_timezone");
  assert.equal(parseTimestamp("not-a-time").flag, "invalid_timestamp");
  assert.equal(parseTimestamp("2026-03-02T24:00:00Z").flag, "invalid_timestamp");
  assert.equal(parseTimestamp("2024-02-29T00:00:00Z").ok, true);
});

test("canonical evidence input normalizes to the legacy internal field", () => {
  const analysis = analyzeCsvText(canonicalEvidenceCsv);
  assert.equal(analysis.ok, true);
  assert.equal(analysis.algorithm_version, "box-w01.1.1");
  assert.equal(analysis.rows[0].raw.evidence_id, "E-1");
  assert.equal(Object.hasOwn(analysis.rows[0].raw, "evidence"), false);
});

test("canonical and legacy evidence inputs produce equivalent analysis", () => {
  const canonical = analyzeCsvText(canonicalEvidenceCsv);
  const legacy = analyzeCsvText(legacyEvidenceCsv);
  assert.equal(legacy.ok, true);
  assert.deepEqual(canonical.rows.map((row) => row.raw.evidence_id), legacy.rows.map((row) => row.raw.evidence_id));
  assert.deepEqual(canonical.rows.map((row) => row.flags), legacy.rows.map((row) => row.flags));
  assert.deepEqual(canonical.cases, legacy.cases);
  assert.deepEqual(canonical.aggregates, legacy.aggregates);
});

test("evidence and evidence_id together are rejected as conflicting columns", () => {
  const analysis = analyzeCsvText([
    "case_id,activity,timestamp,role,source,evidence,evidence_id",
    "C,inquiry_received,2026-01-01T00:00:00Z,sales,email,E-1,OLD-1",
    "",
  ].join("\n"));
  assert.equal(analysis.ok, false);
  assert.equal(analysis.errors[0].code, "conflicting_evidence_columns");
  assert.equal(analysis.errors[0].message, "表头不能同时包含 evidence 和 evidence_id。");
  assert.equal(analysis.rows.length, 0);
});

test("missing both evidence columns reports the canonical column", () => {
  const analysis = analyzeCsvText([
    "case_id,activity,timestamp,role,source",
    "C,inquiry_received,2026-01-01T00:00:00Z,sales,email",
    "",
  ].join("\n"));
  assert.equal(analysis.ok, false);
  assert.equal(analysis.errors[0].code, "missing_column");
  assert.equal(analysis.errors[0].column, "evidence");
  assert.equal(analysis.errors[0].message, "表头缺少必要列。（evidence）");
  assert.equal(analysis.rows.length, 0);
});

test("blank canonical evidence keeps the existing exclusion flags", () => {
  const analysis = analyzeCsvText([
    "case_id,activity,timestamp,role,source,evidence",
    "C,inquiry_received,2026-01-01T00:00:00Z,sales,email,",
    "",
  ].join("\n"));
  assert.equal(analysis.ok, true);
  assert.deepEqual(analysis.rows[0].flags, ["excluded_from_duration", "missing_evidence_id"]);
  assert.equal(analysis.rows[0].excluded_from_duration, true);
});

test("evidence alias does not expand timestamp or role behavior", () => {
  const timeAlias = analyzeCsvText(canonicalEvidenceCsv.replace(",timestamp,", ",time,"));
  assert.equal(timeAlias.ok, false);
  assert.equal(timeAlias.errors[0].code, "missing_column");
  assert.equal(timeAlias.errors[0].column, "timestamp");

  const missingRole = analyzeCsvText([
    "case_id,activity,timestamp,source,evidence",
    "C,inquiry_received,2026-01-01T00:00:00Z,email,E-1",
    "",
  ].join("\n"));
  assert.equal(missingRole.ok, false);
  assert.equal(missingRole.errors[0].code, "missing_column");
  assert.equal(missingRole.errors[0].column, "role");

  const blankRole = analyzeCsvText(canonicalEvidenceCsv.replace(",sales,email,E-1", ",,email,E-1"));
  assert.equal(blankRole.ok, true);
  assert.deepEqual(blankRole.rows[0].flags, ["missing_provenance", "missing_role"]);
});

test("reports and sanitized CSV retain evidence_id output fields", () => {
  const analysis = analyzeCsvText(canonicalEvidenceCsv);
  const report = buildReport(analysis);
  assert.equal(report.rows[0].evidence_id, "E-1");
  assert.equal(report.rows[0].raw.evidence_id, "E-1");
  assert.equal(Object.hasOwn(report.rows[0].raw, "evidence"), false);
  assert.equal(report.cases[0].known_steps[0].from_evidence_id, "E-1");
  assert.equal(report.cases[0].known_steps[0].to_evidence_id, "E-2");

  const csv = serializeEventsCsv(analysis.rows);
  assert.equal(csv.startsWith('"case_id","activity","timestamp","role","source","evidence_id"'), true);
  assert.equal(csv.includes('"evidence"'), false);
});

test("positive sample durations are the hand-calculated minute counts", () => {
  const analysis = analyzeCsvText(positive);
  assert.equal(analysis.ok, true);
  assert.equal(analysis.algorithm_version, "box-w01.1.1");
  assert.equal(analysis.rows.length, 26);
  assert.equal(analysis.cases.length, 4);

  const q1 = caseOf(analysis, "CASE-Q-1001");
  assert.deepEqual(q1.known_steps.map((step) => step.duration_ms), [150, 1350, 1740, 1110, 390, 1140, 260].map((m) => m * MIN));
  assert.equal(q1.observed_span_ms, 6140 * MIN);
  assert.equal(q1.observed_span_text, "4 天 6 小时 20 分");
  assert.equal(q1.known_step_sum_ms, 6140 * MIN);
  assert.equal(q1.span_equals_known_step_sum, true);
  assert.equal(q1.vocabulary_complete, false);
  assert.deepEqual(q1.flags, ["incomplete_vocabulary"]);
  assert.equal(q1.unknown_steps.length, 0);
  assert.equal(q1.withheld_steps.length, 0);

  const q2 = caseOf(analysis, "CASE-Q-1002");
  assert.deepEqual(
    q2.known_steps.map((step) => step.duration_ms),
    [40, 320, 1140, 240, 270, 990, 75, 1725, 1140, 240, 90, 3870].map((m) => m * MIN),
  );
  assert.equal(q2.observed_span_ms, 10140 * MIN);
  assert.equal(q2.observed_span_text, "7 天 1 小时");
  assert.equal(q2.vocabulary_complete, true);
  assert.deepEqual(q2.flags, []);
  assert.equal(q2.known_steps.at(-1).to_activity, "quotation_accepted");
  assert.equal(q2.known_steps.at(-1).to_evidence_id, "E-2013");
  assert.equal(q2.known_steps.at(-1).from_evidence_id, "E-2012");

  const q3 = caseOf(analysis, "CASE-Q-1003");
  assert.deepEqual(q3.known_steps.map((step) => [step.from_activity, step.to_activity, step.duration_ms]), [
    ["inquiry_received", "requirements_logged", 480 * MIN],
    ["requirements_logged", "quotation_drafted", 960 * MIN],
  ]);
  assert.equal(q3.observed_span_ms, 1440 * MIN);
  assert.equal(q3.vocabulary_complete, false);
  for (const absent of ["technical_clarification", "configuration_drafted", "quotation_reviewed", "quotation_sent"]) {
    assert.equal(JSON.stringify(q3).includes(absent), false, absent);
  }

  const q13 = caseOf(analysis, "CASE-Q-1013");
  assert.deepEqual(q13.known_steps.map((step) => step.duration_ms), [150 * MIN]);
  assert.equal(q13.earliest_utc, "2026-05-01T00:00:00.000Z");
  assert.equal(q13.latest_utc, "2026-05-01T02:30:00.000Z");

  assert.equal(analysis.cases.filter((item) => item.vocabulary_complete).length, 1);
});

test("positive sample aggregates use explicit denominators and medians", () => {
  const analysis = analyzeCsvText(positive);
  const hand = {
    "inquiry_received|requirements_logged": { minutes: [150, 40, 480, 150], median: 150, cases: 4 },
    "requirements_logged|technical_clarification": { minutes: [1350, 320], median: 835, cases: 2 },
    "technical_clarification|configuration_drafted": { minutes: [1740, 1140], median: 1440, cases: 2 },
    "configuration_drafted|cost_estimate_prepared": { minutes: [1110, 240], median: 675, cases: 2 },
    "cost_estimate_prepared|quotation_drafted": { minutes: [390, 270], median: 330, cases: 2 },
    "quotation_drafted|quotation_reviewed": { minutes: [1140, 990], median: 1065, cases: 2 },
    "quotation_reviewed|quotation_sent": { minutes: [260, 75, 90], median: 90, cases: 2 },
    "quotation_sent|revision_requested": { minutes: [1725], median: 1725, cases: 1 },
    "revision_requested|quotation_revised": { minutes: [1140], median: 1140, cases: 1 },
    "quotation_revised|quotation_reviewed": { minutes: [240], median: 240, cases: 1 },
    "quotation_sent|quotation_accepted": { minutes: [3870], median: 3870, cases: 1 },
    "requirements_logged|quotation_drafted": { minutes: [960], median: 960, cases: 1 },
  };
  assert.equal(analysis.aggregates.length, Object.keys(hand).length);
  let stepSum = 0;
  for (const [key, spec] of Object.entries(hand)) {
    const [from, to] = key.split("|");
    const found = pair(analysis, from, to);
    assert.deepEqual([...found.evidence.map((item) => item.duration_ms / MIN)].sort((a, b) => a - b), [...spec.minutes].sort((a, b) => a - b));
    assert.equal(found.step_count, spec.minutes.length);
    assert.equal(found.case_count, spec.cases);
    assert.equal(found.median_ms, spec.median * MIN);
    assert.equal(found.median_ms, medianNumber(spec.minutes.map((m) => m * MIN)));
    stepSum += found.step_count;
  }
  assert.equal(stepSum, 22);
  assert.equal(analysis.aggregates.reduce((sum, item) => sum + item.sum_ms, 0), (6140 + 10140 + 1440 + 150) * MIN);
  assert.equal(analysis.ranks.denominator_known_step_cases, 4);
  assert.equal(analysis.ranks.denominator_all_cases, 4);
  assert.equal(analysis.ranks.primary.from_activity, "quotation_sent");
  assert.equal(analysis.ranks.primary.to_activity, "quotation_accepted");
  assert.equal(analysis.ranks.primary.median_ms, 3870 * MIN);
  assert.equal(analysis.ranks.primary.case_count, 1);
  assert.deepEqual(analysis.ranks.primary.case_ids, ["CASE-Q-1002"]);
  assert.deepEqual(analysis.ranks.primary.evidence.map((item) => [item.from_evidence_id, item.to_evidence_id]), [["E-2012", "E-2013"]]);
  assert.equal(analysis.ranks.repeated_case_median.from_activity, "technical_clarification");
  assert.equal(analysis.ranks.repeated_case_median.to_activity, "configuration_drafted");
  assert.equal(analysis.ranks.repeated_case_median.median_ms, 1440 * MIN);
  assert.equal(analysis.ranks.repeated_case_median.case_count, 2);
  assert.deepEqual(analysis.ranks.repeated_case_median.case_ids, ["CASE-Q-1001", "CASE-Q-1002"]);
  assert.match(analysis.ranks.note, /不是原因归属/);
});

test("quoted commas and escaped quotes stay inside one field", () => {
  const analysis = analyzeCsvText(positive);
  const email = analysis.rows.find((row) => row.raw.evidence_id === "E-1003");
  assert.equal(email.raw.source, "email_log, thread-A");
  const chinese = analysis.rows.find((row) => row.raw.evidence_id === "E-1002");
  assert.equal(chinese.raw.source, "车间表（合成）");
  const hostile = analyzeCsvText(synthetic).rows.find((row) => row.raw.evidence_id === "E-7001");
  assert.equal(hostile.raw.source, '=HYPERLINK("http://evil.example","click")');
});

test("multiline quoted CSV and column mismatches are structural", () => {
  const parsed = parseCsv('case_id,activity,timestamp,role,source,evidence_id\nC,a,2026-01-01T00:00:00Z,r,"line1\nline2",E\n');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.records[1][4], "line1\nline2");
  const mismatch = analyzeCsvText("case_id,activity,timestamp,role,source,evidence_id\nonly,three,cells\n");
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errors[0].code, "csv_bad_column_count");
  const unclosed = analyzeCsvText(fs.readFileSync(path.join(root, "samples/unclosed-quote.csv"), "utf8"));
  assert.equal(unclosed.errors[0].code, "csv_unclosed_quote");
  const header = analyzeCsvText(fs.readFileSync(path.join(root, "samples/invalid-header.csv"), "utf8"));
  assert.equal(header.ok, false);
  assert.equal(header.errors[0].code, "missing_column");
  assert.equal(header.rows.length, 0);
});

test("oversized input is rejected before a broken payload can be parsed", () => {
  const broken = '"';
  const rejected = analyzeCsvText(broken, { byteLength: LIMITS.maxFileBytes + 1 });
  assert.equal(rejected.errors[0].code, "file_too_large");
  const huge = `case_id,activity,timestamp,role,source,evidence_id\n${"x".repeat(LIMITS.maxFileBytes)}`;
  assert.equal(analyzeCsvText(huge).errors[0].code, "file_too_large");
});

test("row count and field length reject the whole file", () => {
  const header = "case_id,activity,timestamp,role,source,evidence_id\n";
  const line = "C,inquiry_received,2026-01-01T00:00:00Z,role,source,E\n";
  const tooMany = analyzeCsvText(header + line.repeat(LIMITS.maxDataRows + 1));
  assert.equal(tooMany.errors[0].code, "too_many_rows");
  assert.equal(tooMany.rows.length, 0);
  const tail = "TAIL-UNIQUE-9f3c";
  const longValue = `${"A".repeat(LIMITS.maxFieldChars - tail.length + 1)}${tail}`;
  const tooLong = analyzeCsvText(`${header}C,inquiry_received,2026-01-01T00:00:00Z,role,${longValue},E-1\n`);
  assert.equal(tooLong.errors[0].code, "field_too_long");
  assert.equal(JSON.stringify(tooLong).includes(tail), false);
  assert.equal(tooLong.errors[0].prefix.length <= 60, true);
});

test("synthetic file keeps positive paths and flags bad rows instead of repairing them", () => {
  assert.ok(synthetic.startsWith(positive.trimEnd()));
  const positiveAnalysis = analyzeCsvText(positive);
  const analysis = analyzeCsvText(synthetic);
  assert.equal(analysis.rows.length, 47);
  assert.equal(analysis.cases.length, 13);
  for (const id of ["CASE-Q-1001", "CASE-Q-1002", "CASE-Q-1003", "CASE-Q-1013"]) {
    assert.deepEqual(caseOf(analysis, id).known_steps, caseOf(positiveAnalysis, id).known_steps);
  }
  assert.equal(analysis.ranks.denominator_known_step_cases, 4);
  assert.equal(analysis.ranks.denominator_all_cases, 13);
  assert.equal(analysis.ranks.primary.median_ms, 3870 * MIN);
  assert.equal(analysis.ranks.repeated_case_median.median_ms, 1440 * MIN);

  const flags = Object.fromEntries(analysis.rows.map((row) => [row.raw.evidence_id || `row-${row.record_index}`, row.flags]));
  assert.deepEqual(flags["E-4001"], ["file_order_differs_from_time", "simultaneous_timestamp"]);
  assert.deepEqual(flags["E-4002"], ["file_order_differs_from_time", "simultaneous_timestamp"]);
  assert.deepEqual(flags["E-4003"], ["file_order_differs_from_time"]);
  assert.deepEqual(flags["E-6001"], ["duplicate_evidence_id", "excluded_from_duration"]);
  assert.deepEqual(flags["E-8001"], ["excluded_from_duration", "missing_case_id"]);
  assert.deepEqual(flags["E-8002"], ["excluded_from_duration", "missing_activity"]);
  assert.deepEqual(flags["E-8003"], ["excluded_from_duration", "invalid_timezone"]);
  assert.deepEqual(flags["E-8004"], ["excluded_from_duration", "invalid_timestamp"]);
  assert.deepEqual(flags["E-8005"], ["missing_provenance", "missing_role"]);
  assert.deepEqual(flags["E-8006"], ["missing_provenance", "missing_source"]);
  assert.deepEqual(flags["E-9001"], ["duplicate_evidence_id", "duplicate_row", "excluded_from_duration"]);
  assert.deepEqual(flags["E-10111"], ["excluded_from_duration", "invalid_timestamp"]);
  assert.deepEqual(flags["E-10112"], ["excluded_from_duration", "invalid_timezone"]);
  assert.deepEqual(flags["E-10121"], ["excluded_from_duration", "invalid_timezone"]);
  assert.deepEqual(flags["E-7002"], ["file_order_differs_from_time", "unknown_activity"]);
  assert.equal(analysis.rows.find((row) => row.raw.evidence_id === "E-7002").raw.activity, "<script>alert(1)</script>");
  assert.equal(analysis.rows.filter((row) => row.raw.evidence_id === "E-6001").every((row) => row.excluded_from_duration), true);

  const blank = analysis.rows.find((row) => row.raw.case_id === "CASE-Q-1009" && row.raw.evidence_id === "");
  assert.deepEqual(blank.flags, ["excluded_from_duration", "missing_evidence_id"]);
  const unlinked = analysis.rows.find((row) => row.raw.evidence_id === "E-8001");
  assert.deepEqual(analysis.unlinked_record_indexes, [unlinked.record_index]);

  const ambiguous = caseOf(analysis, "CASE-Q-1004");
  assert.equal(ambiguous.known_steps.length, 0);
  assert.equal(ambiguous.ordered_steps.length, 0);
  assert.equal(ambiguous.withheld_steps.length, 1);
  assert.equal(ambiguous.withheld_steps[0].used_as_wait, false);
  assert.equal(ambiguous.observed_span_ms, 24 * 60 * MIN);
  assert.equal(ambiguous.span_equals_known_step_sum, false);

  const unknown = caseOf(analysis, "CASE-Q-1007");
  assert.equal(unknown.known_steps.length, 0);
  assert.deepEqual(unknown.unknown_steps.map((step) => step.duration_ms), [60 * MIN, 120 * MIN]);
  assert.equal(unknown.unknown_steps[0].from_activity, "inquiry_received");
  assert.equal(unknown.unknown_steps[0].to_activity, "verbal_discount");
  assert.equal(unknown.known_step_sum_ms, null);
  assert.equal(JSON.stringify(analysis.aggregates).includes("verbal_discount"), false);
  assert.equal(JSON.stringify(analysis.aggregates).includes("<script>"), false);

  const partial = caseOf(analysis, "CASE-Q-1005");
  assert.equal(partial.observed_span_ms, null);
  assert.ok(partial.flags.includes("partial_case"));
  assert.equal(partial.vocabulary_complete, false);
});

test("the same text analyzes identically twice", () => {
  assert.deepEqual(analyzeCsvText(synthetic), analyzeCsvText(synthetic));
});

test("duration formatter names units and does not call a day a business day", () => {
  assert.equal(formatDurationMs(6140 * MIN).text, "4 天 6 小时 20 分");
  assert.equal(formatDurationMs(150 * MIN).text, "2 小时 30 分");
  assert.equal(formatDurationMs(40 * MIN).text, "40 分");
  assert.equal(formatDurationMs(90 * MIN).text, "1 小时 30 分");
  assert.match(formatDurationMs(0).note, /不是工作日/);
  assert.equal(medianNumber([40, 150, 150, 480]), 150);
  assert.equal(medianNumber([320, 1350]), 835);
  assert.equal(medianNumber([75, 90, 260]), 90);
});

test("display filter is a literal substring and does not change the caller", () => {
  const analysis = analyzeCsvText(synthetic);
  const hostile = analysis.rows.find((row) => row.raw.evidence_id === "E-7002");
  assert.equal(rowMatchesFilter(hostile, { text: "<script>alert(1)</script>" }), true);
  assert.equal(rowMatchesFilter(hostile, { text: ".*" }), false);
  assert.equal(rowMatchesFilter(analysis.rows[0], { caseId: "CASE-Q-1002" }), false);
  assert.equal(rowMatchesFilter(analysis.rows[0], { flaggedOnly: true }), false);
  const before = JSON.stringify(analysis);
  rowMatchesFilter(hostile, { text: "(" });
  assert.equal(JSON.stringify(analysis), before);
});

test("report clock is separate from durations", () => {
  const analysis = analyzeCsvText(positive);
  const report = buildReport(analysis, {
    filename: "positive-exact.csv",
    inputKind: "local_file",
    byteLength: Buffer.byteLength(positive),
    byteSource: "test",
    sha256: { status: "unavailable", reason: "not requested", api: "crypto.subtle" },
  });
  assert.equal(report.input_sha256, "unavailable");
  assert.equal(report.model_used, false);
  assert.equal(report.proposal_animation.measured_improvement, false);
  assert.equal(report.non_deterministic.exported_at_iso, null);
  assert.equal(report.bottleneck.primary.median_ms, 3870 * MIN);
  assert.equal(report.future_capabilities.every((item) => item.delivered === false), true);
});

test("host timezone does not change positive-sample instants", () => {
  const script = `
    import { analyzeCsvText } from ${JSON.stringify(path.join(root, "src/engine.js"))};
    import fs from "node:fs";
    const text = fs.readFileSync(${JSON.stringify(path.join(root, "samples/positive-exact.csv"))}, "utf8");
    const analysis = analyzeCsvText(text);
    process.stdout.write(JSON.stringify(analysis.cases.map((item) => ({
      id: item.case_id,
      span: item.observed_span_ms,
      earliest: item.earliest_utc,
      steps: item.known_steps.map((step) => step.duration_ms),
    }))));
  `;
  const run = (tz) => execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    env: { ...process.env, TZ: tz },
    encoding: "utf8",
  });
  const utc = run("UTC");
  assert.equal(run("Pacific/Kiritimati"), utc);
  assert.equal(run("America/New_York"), utc);
});
