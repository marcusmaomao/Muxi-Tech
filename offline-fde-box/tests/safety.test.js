import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  STATEMENTS,
  analyzeCsvText,
  buildReport,
  decodeUtf8,
  digestSha256,
  neutralizeSpreadsheetFormula,
  serializeEventsCsv,
  stringifyReport,
} from "../src/engine.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const synthetic = fs.readFileSync(path.join(root, "samples/synthetic-quotation-events.csv"), "utf8");

test("spreadsheet formula prefixes are neutralized on export only", () => {
  assert.equal(neutralizeSpreadsheetFormula("=1+1"), "'=1+1");
  assert.equal(neutralizeSpreadsheetFormula("+1+1"), "'+1+1");
  assert.equal(neutralizeSpreadsheetFormula("-1"), "'-1");
  assert.equal(neutralizeSpreadsheetFormula("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(neutralizeSpreadsheetFormula("\t=cmd"), "'\t=cmd");
  assert.equal(neutralizeSpreadsheetFormula("\r=cmd"), "'\r=cmd");
  assert.equal(neutralizeSpreadsheetFormula("  =1"), "'  =1");
  assert.equal(neutralizeSpreadsheetFormula("E-1001"), "E-1001");
  assert.equal(neutralizeSpreadsheetFormula("车间表（合成）"), "车间表（合成）");

  const analysis = analyzeCsvText(synthetic);
  const rawLink = analysis.rows.find((row) => row.raw.evidence_id === "E-7001").raw.source;
  assert.equal(rawLink.startsWith("="), true);
  const csv = serializeEventsCsv(analysis.rows);
  assert.match(csv, /"'=HYPERLINK\(""http:\/\/evil\.example"",""click""\)"/);
  assert.match(csv, /"'\+1\+1"/);
  assert.match(csv, /"'@SUM\(A1\)"/);
  assert.doesNotMatch(csv, /(^|\r\n|,)=HYPERLINK/);
  assert.match(csv, /<script>alert\(1\)<\/script>/);
  const parsed = csv.split("\r\n").filter(Boolean);
  assert.equal(parsed.length, analysis.rows.length + 1);
});

test("JSON report escapes markup and keeps the original text after parse", () => {
  const analysis = analyzeCsvText(synthetic);
  const report = buildReport(analysis, {
    filename: "synthetic-quotation-events.csv",
    inputKind: "embedded_sample",
    byteLength: Buffer.byteLength(synthetic),
    byteSource: "test",
    sha256: { status: "computed", hex: "a".repeat(64), api: "crypto.subtle" },
  });
  const text = stringifyReport(report);
  assert.equal(text.includes("<"), false);
  assert.equal(text.includes(">"), false);
  const parsed = JSON.parse(text);
  const row = parsed.rows.find((item) => item.evidence_id === "E-7002");
  assert.equal(row.raw.activity, "<script>alert(1)</script>");
  assert.equal(row.raw.source, "<img src=x onerror=alert(1)>");
  assert.equal(parsed.input_sha256, "a".repeat(64));
  assert.equal(parsed.model_used, false);
});

test("a fake hash is not written when subtle is missing or throws", async () => {
  const bytes = new TextEncoder().encode("abc");
  const missing = await digestSha256.call(undefined, bytes);
  const original = globalThis.crypto;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { configurable: true, value: {} });
  try {
    const result = await digestSha256(bytes);
    assert.equal(result.status, "unavailable");
    assert.equal(result.hex, null);
    const report = buildReport(analyzeCsvText("case_id,activity,timestamp,role,source,evidence_id\nC,inquiry_received,2026-01-01T00:00:00Z,r,s,E\n"), {
      sha256: result,
    });
    assert.equal(report.input_sha256, "unavailable");
    assert.match(report.input_sha256_reason, /not available/);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
    else globalThis.crypto = original;
  }
  assert.equal(missing.status, "computed");
  assert.equal(missing.hex, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("UTF-8 BOM is recorded and does not change the positive analysis", () => {
  const positive = fs.readFileSync(path.join(root, "samples/positive-exact.csv"));
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), positive]);
  const decoded = decodeUtf8(withBom);
  assert.equal(decoded.ok, true);
  assert.equal(decoded.bom, true);
  assert.deepEqual(analyzeCsvText(decoded.text).cases, analyzeCsvText(positive.toString("utf8")).cases);
  const bad = decodeUtf8(Uint8Array.from([0xff, 0xfe, 0x00]));
  assert.equal(bad.ok, false);
  assert.equal(bad.error, "invalid_utf8");
});

test("statements do not claim a measured benefit", () => {
  const blob = JSON.stringify(STATEMENTS);
  assert.match(blob, /没有计算节省的时间、金额或投资回报/);
  assert.equal(blob.includes("ROI"), false);
  assert.equal(blob.includes("提升了"), false);
  assert.equal(blob.includes("预计节省"), false);
});

test("JavaScript sources do not contain hard-coded local absolute paths", () => {
  const sourceDirectories = ["src", "scripts", "tests"];
  const forbiddenPaths = [
    "/" + "workspace" + "/",
    "/" + "Users" + "/",
    "/" + "home" + "/" + "box" + "/",
  ];
  const sourceFiles = [];
  const collectSourceFiles = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = path.join(directory, entry.name);
      if (entry.isDirectory()) collectSourceFiles(entryPath);
      else if (entry.isFile() && /\.m?js$/.test(entry.name)) sourceFiles.push(entryPath);
    }
  };

  sourceDirectories.forEach((directory) => collectSourceFiles(path.join(root, directory)));
  for (const file of sourceFiles) {
    const source = fs.readFileSync(file, "utf8");
    for (const forbiddenPath of forbiddenPaths) {
      assert.equal(
        source.includes(forbiddenPath),
        false,
        `${path.relative(root, file)} contains a hard-coded local path`,
      );
    }
  }
});
