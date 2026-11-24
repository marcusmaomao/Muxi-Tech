import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { analyzeCsvText, analyzeText } from "../src/engine.js";
import { buildHtml } from "../scripts/build-html.mjs";
import { autoplayAllowed } from "../src/ui.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const htmlPath = path.join(root, "offline-demo.html");
const sample = fs.readFileSync(path.join(root, "samples/synthetic-quotation-events.csv"), "utf8");

test("committed HTML matches the build and stays self-contained", () => {
  const built = buildHtml();
  const onDisk = fs.readFileSync(htmlPath, "utf8");
  assert.equal(onDisk, built);
  assert.equal((onDisk.match(/<script\b/gi) || []).length, 1);
  assert.equal((onDisk.match(/<\/script>/gi) || []).length, 1);
  assert.equal((onDisk.match(/<link\b/gi) || []).length, 0);
  assert.doesNotMatch(onDisk, /<script[^>]+src=/i);
  assert.equal(onDisk.includes("@import"), false);
  assert.equal(onDisk.includes("innerHTML"), false);
  assert.equal(onDisk.includes("insertAdjacentHTML"), false);
  assert.equal(onDisk.includes("document.write"), false);
  assert.equal(onDisk.includes("localStorage"), false);
  assert.equal(onDisk.includes("sessionStorage"), false);
  assert.equal(onDisk.includes("indexedDB"), false);
  assert.equal(onDisk.includes("serviceWorker"), false);
  assert.equal(onDisk.includes("XMLHttpRequest"), false);
  assert.equal(onDisk.includes("WebSocket"), false);
  assert.equal(onDisk.includes("sendBeacon"), false);
  assert.equal(onDisk.includes("fetch("), false);
  assert.equal(onDisk.includes("eval("), false);
  assert.equal(onDisk.includes("new Function"), false);
  const urls = onDisk.match(/https?:\/\/[^\s"'\\)<]+/g) || [];
  assert.deepEqual([...new Set(urls)], ["http://evil.example"]);
  assert.match(onDisk, /connect-src 'none'/);
  assert.match(onDisk, /需要启用 JavaScript/);
});

test("the HTML script is the same engine and does not analyze on load", () => {
  const html = fs.readFileSync(htmlPath, "utf8");
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.indexOf("</script>");
  const code = html.slice(start, end);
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
  vm.runInContext(code, sandbox, { filename: "offline-demo.html" });
  assert.equal(sandbox.FDE_EMBEDDED_SAMPLE_CSV, sample);
  assert.equal(sandbox.FDE_EVIDENCE.ALGORITHM_VERSION, "box-w01.1.1");
  const fromArtifact = sandbox.FDE_EVIDENCE.analyzeCsvText(sandbox.FDE_EMBEDDED_SAMPLE_CSV);
  const fromSource = analyzeCsvText(sample);
  assert.equal(sample.startsWith("case_id,activity,timestamp,role,source,evidence_id\n"), true);
  assert.equal(fromArtifact.ok, true);
  assert.equal(fromArtifact.rows.length, 47);
  assert.equal(fromArtifact.cases.length, 13);
  assert.deepEqual(JSON.parse(JSON.stringify(fromArtifact)), JSON.parse(JSON.stringify(fromSource)));
  assert.equal(autoplayAllowed(true), false);
  assert.equal(autoplayAllowed(false), true);
});

test("the built HTML exposes JSONL dispatch and offers JSONL file selection", () => {
  const html = buildHtml();
  assert.match(html, /accept: "\.csv,text\/csv,text\/plain,\.jsonl"/);
  assert.match(html, /bomAlreadyRemoved: loaded\.bom/);
  const start = html.indexOf("<script>") + "<script>".length;
  const end = html.indexOf("</script>");
  const sandbox = { console, crypto, TextEncoder, TextDecoder, URL, Blob, Uint8Array, Date, Map, Set };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(html.slice(start, end), sandbox, { filename: "built-offline-demo.html" });
  const jsonl = '{"case_id":"C","activity":"inquiry_received","timestamp":"2026-01-01T00:00:00Z","role":"r","source":"s","evidence_id":"E"}\n';
  assert.equal(typeof sandbox.FDE_EVIDENCE.analyzeText, "function");
  assert.equal(typeof sandbox.FDE_EVIDENCE.analyzeJsonlText, "function");
  assert.deepEqual(
    JSON.parse(JSON.stringify(sandbox.FDE_EVIDENCE.analyzeText(jsonl, { filename: "events.jsonl" }))),
    JSON.parse(JSON.stringify(analyzeText(jsonl, { filename: "events.jsonl" }))),
  );
});

test("source files do not call the network or interpolate markup", () => {
  const files = ["src/engine.js", "src/ui.js", "src/styles.css", "scripts/build-html.mjs"];
  const banned = ["innerHTML", "insertAdjacentHTML", "document.write", "localStorage", "sessionStorage", "indexedDB", "serviceWorker", "XMLHttpRequest", "WebSocket", "sendBeacon", "fetch(", "eval(", "new Function", "@import"];
  for (const file of files) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    for (const token of banned) assert.equal(text.includes(token), false, `${file} contains ${token}`);
  }
});
