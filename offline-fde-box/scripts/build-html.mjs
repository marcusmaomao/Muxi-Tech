import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function stripModule(source) {
  return source
    .replace(/^import\s[\s\S]*?;\r?\n/gm, "")
    .replace(/^export\s+\{[^}]+\}\s+from\s+[^;]+;\r?\n/gm, "")
    .replace(/^export\s+/gm, "");
}

function embedJsString(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export function buildHtml() {
  const engine = stripModule(fs.readFileSync(path.join(root, "src/engine.js"), "utf8"));
  const qualityReport = stripModule(fs.readFileSync(path.join(root, "src/quality-report.js"), "utf8"));
  const evidenceDrilldown = stripModule(fs.readFileSync(path.join(root, "src/evidence-drilldown.js"), "utf8"));
  const bottleneckAnalysis = stripModule(fs.readFileSync(path.join(root, "src/bottleneck-analysis.js"), "utf8"));
  const recommendationCards = stripModule(fs.readFileSync(path.join(root, "src/recommendation-cards.js"), "utf8"));
  const controlledExport = stripModule(fs.readFileSync(path.join(root, "src/controlled-export.js"), "utf8"));
  const columnMapping = stripModule(fs.readFileSync(path.join(root, "src/column-mapping.js"), "utf8"));
  const quoteDraft = stripModule(fs.readFileSync(path.join(root, "src/quote-draft.js"), "utf8"));
  const sessionGrant = stripModule(fs.readFileSync(path.join(root, "src/session-grant.js"), "utf8"));
  const xlsxIngest = stripModule(fs.readFileSync(path.join(root, "src/xlsx-ingest.js"), "utf8"));
  const formatIngest = stripModule(fs.readFileSync(path.join(root, "src/format-ingest.js"), "utf8"));
  const quoteWorkbench = stripModule(fs.readFileSync(path.join(root, "src/quote-workbench.js"), "utf8"));
  const businessDiscovery = stripModule(fs.readFileSync(path.join(root, "src/business-discovery.js"), "utf8"));
  const choiceFeedback = stripModule(fs.readFileSync(path.join(root, "src/choice-feedback.js"), "utf8"));
  const ruleInduction = stripModule(fs.readFileSync(path.join(root, "src/rule-induction.js"), "utf8"));
  const ui = stripModule(fs.readFileSync(path.join(root, "src/ui.js"), "utf8"));
  const css = fs.readFileSync(path.join(root, "src/styles.css"), "utf8");
  const sample = fs.readFileSync(path.join(root, "samples/synthetic-quotation-events.csv"), "utf8");
  const script = `"use strict";
${engine}
${qualityReport}
${evidenceDrilldown}
${bottleneckAnalysis}
${recommendationCards}
${controlledExport}
${columnMapping}
${quoteDraft}
${sessionGrant}
${xlsxIngest}
${formatIngest}
${quoteWorkbench}
${businessDiscovery}
${choiceFeedback}
${ruleInduction}
${ui}
const FDE_EMBEDDED_SAMPLE_CSV = ${embedJsString(sample)};
const FDE_EMBEDDED_SAMPLE_NAME = "synthetic-quotation-events.csv";
globalThis.FDE_EMBEDDED_SAMPLE_CSV = FDE_EMBEDDED_SAMPLE_CSV;
globalThis.FDE_EMBEDDED_SAMPLE_NAME = FDE_EMBEDDED_SAMPLE_NAME;
if (typeof document !== "undefined") {
  mountEvidenceBox(document, {
    sampleCsv: FDE_EMBEDDED_SAMPLE_CSV,
    sampleName: FDE_EMBEDDED_SAMPLE_NAME,
  });
}
`;
  return `<!DOCTYPE html>
<html lang="zh-Hans">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; frame-src 'none'; worker-src 'none'; manifest-src 'none'; base-uri 'none'; form-action 'none'">
<title>FDE Evidence Box · 报价事件证据</title>
<style>
${css}
</style>
</head>
<body>
<div id="app"></div>
<noscript><p>需要启用 JavaScript。本页不从网络加载脚本。</p></noscript>
<script>
${script}
</script>
</body>
</html>
`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const html = buildHtml();
  const openScripts = html.match(/<script\b/gi) || [];
  const closeScripts = html.match(/<\/script>/gi) || [];
  if (openScripts.length !== 1 || closeScripts.length !== 1) {
    process.stderr.write(`script tag count open=${openScripts.length} close=${closeScripts.length}\n`);
    process.exit(1);
  }
  fs.writeFileSync(path.join(root, "offline-demo.html"), html);
  process.stdout.write(`wrote offline-demo.html ${Buffer.byteLength(html)} bytes\n`);
}
