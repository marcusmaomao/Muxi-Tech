import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const port = 9334;
const profile = "/tmp/fde-chrome-box-w01";
const downloadDir = "/tmp/fde-box-downloads";
const shotDir = path.join(root, "evidence", "screenshots");
const htmlPath = path.join(root, "offline-demo.html");
const samplePath = path.join(root, "samples", "synthetic-quotation-events.csv");
const invalidPath = path.join(root, "samples", "invalid-header.csv");
const oversizePath = "/tmp/fde-oversize.csv";
const badUtf8Path = "/tmp/fde-bad-utf8.bin";
const log = [];
const requests = [];
const exceptions = [];
const dialogs = [];

function note(message) {
  log.push(message);
  process.stdout.write(`${message}\n`);
}

function fail(message) {
  note(`FAIL ${message}`);
  throw new Error(message);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cdp(ws) {
  let seq = 0;
  const pending = new Map();
  const listeners = [];
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners) listener(message);
    }
  });
  return {
    send(method, params = {}, timeout = 15000) {
      const id = ++seq;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout ${method}`));
        }, timeout);
        pending.set(id, {
          resolve: (value) => { clearTimeout(timer); resolve(value); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        ws.send(JSON.stringify({ id, method, params }));
      });
    },
    on(listener) { listeners.push(listener); },
  };
}

async function connectSocket(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  return cdp(ws);
}

async function waitFor(client, expression, predicate, label, timeout = 8000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeout) {
    last = await evaluate(client, expression);
    if (predicate(last)) return last;
    await sleep(40);
  }
  fail(`timeout ${label}: ${JSON.stringify(last)}`);
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (result.exceptionDetails) {
    fail(`evaluate ${expression.slice(0, 180)} :: ${JSON.stringify(result.exceptionDetails)}`);
  }
  return result.result.value;
}

async function shot(client, name) {
  const image = await client.send("Page.captureScreenshot", { format: "png" });
  fs.mkdirSync(shotDir, { recursive: true });
  const file = path.join(shotDir, name);
  fs.writeFileSync(file, Buffer.from(image.data, "base64"));
  note(`screenshot ${file}`);
}

async function clickSelector(client, selector) {
  const clicked = await evaluate(client, `(() => {
    const node = document.querySelector(${JSON.stringify(selector)});
    if (!node) return false;
    node.click();
    return true;
  })()`);
  if (!clicked) fail(`missing ${selector}`);
}

async function setFile(client, filePath) {
  const documentNode = await client.send("DOM.getDocument", { depth: 1 });
  const found = await client.send("DOM.querySelector", {
    nodeId: documentNode.root.nodeId,
    selector: "#file-input",
  });
  if (!found.nodeId) fail("file input missing");
  await client.send("DOM.setFileInputFiles", { nodeId: found.nodeId, files: [filePath] });
}

async function main() {
  fs.rmSync(profile, { recursive: true, force: true });
  fs.rmSync(downloadDir, { recursive: true, force: true });
  fs.mkdirSync(downloadDir, { recursive: true });
  fs.writeFileSync(oversizePath, Buffer.alloc(262145, 0x61));
  fs.writeFileSync(badUtf8Path, Buffer.from([0xff, 0xfe, 0x00, 0x41]));
  const chrome = spawn("/usr/bin/google-chrome", [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-sync",
    "--disable-extensions",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-client-side-phishing-detection",
    "--metrics-recording-only",
    "--no-pings",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--remote-allow-origins=*",
    "--disable-features=Translate,OptimizationHints,MediaRouter",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--window-size=1440,1200",
    "about:blank",
  ], { stdio: ["ignore", "pipe", "pipe"] });
  let chromeLog = "";
  chrome.stderr.on("data", (chunk) => { chromeLog += chunk.toString(); });
  try {
    let version;
    for (let attempt = 0; attempt < 50; attempt += 1) {
      try {
        version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
        break;
      } catch {
        await sleep(100);
      }
    }
    if (!version) fail(`chrome debug port did not open\n${chromeLog}`);
    note(`chrome ${version.Browser}`);
    const browser = await connectSocket(version.webSocketDebuggerUrl);
    const created = await browser.send("Target.createTarget", { url: "about:blank" });
    const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    const page = targets.find((target) => target.id === created.targetId);
    const client = await connectSocket(page.webSocketDebuggerUrl);
    client.on((message) => {
      if (message.method === "Network.requestWillBeSent") requests.push(message.params);
      if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails);
      if (message.method === "Page.javascriptDialogOpening") dialogs.push(message.params);
    });
    await client.send("Page.enable");
    await client.send("Runtime.enable");
    await client.send("Network.enable");
    await client.send("DOM.enable");
    try {
      await client.send("Network.emulateNetworkConditions", {
        offline: true,
        latency: 0,
        downloadThroughput: 0,
        uploadThroughput: 0,
      });
      note("network emulation offline=true");
    } catch (error) {
      note(`network emulation not applied: ${error.message}`);
    }
    try {
      await client.send("Page.setDownloadBehavior", { behavior: "allow", downloadPath: downloadDir });
      note(`download path ${downloadDir}`);
    } catch (error) {
      note(`download behavior not applied: ${error.message}`);
    }
    await client.send("Page.addScriptToEvaluateOnNewDocument", {
      source: `(() => {
        const Original = FileReader;
        let reads = 0;
        window.FileReader = class extends Original {
          readAsArrayBuffer(...args) { reads += 1; return super.readAsArrayBuffer(...args); }
          readAsText(...args) { reads += 1; return super.readAsText(...args); }
          readAsDataURL(...args) { reads += 1; return super.readAsDataURL(...args); }
        };
        Object.defineProperty(window, "__fdeFileReads", { get() { return reads; } });
        window.__xss = 0;
        window.addEventListener("error", () => { window.__xss += 1; });
      })();`,
    });
    const loaded = new Promise((resolve) => {
      client.on((message) => { if (message.method === "Page.loadEventFired") resolve(); });
    });
    const fileUrl = `file://${htmlPath}`;
    await client.send("Page.navigate", { url: fileUrl });
    await Promise.race([loaded, sleep(8000).then(() => { throw new Error("load timeout"); })]);
    await waitFor(client, "document.querySelector('#import-button') ? document.querySelector('#status-line').textContent : ''", (value) => value.includes("还没有导入"), "initial status");
    const before = await evaluate(client, "document.body.innerText");
    if (before.includes("E-1001")) fail("sample evidence was visible before import");
    if (await evaluate(client, "window.__fdeFileReads") !== 0) fail("file was read before selection");
    const storageBefore = await evaluate(client, `(() => { try { return { local: Object.keys(localStorage), session: Object.keys(sessionStorage) }; } catch (error) { return { error: String(error) }; } })()`);
    note(`storage before ${JSON.stringify(storageBefore)}`);

    await setFile(client, samplePath);
    await waitFor(client, "document.querySelector('#choice-line').textContent", (value) => value.includes("尚未读取"), "file selected but not read");
    if (await evaluate(client, "window.__fdeFileReads") !== 0) fail("selecting a file read it");
    if (await evaluate(client, "document.querySelector('#import-button').disabled") !== true) fail("import was enabled before confirmation");
    await clickSelector(client, "#import-button");
    if (await evaluate(client, "window.__fdeFileReads") !== 0) fail("disabled import read the file");

    await clickSelector(client, "#confirm-rights");
    await clickSelector(client, "#import-button");
    await waitFor(client, "document.querySelector('#status-line').textContent", (value) => value.includes("导入完成"), "import finished");
    if (await evaluate(client, "window.__fdeFileReads") !== 1) fail("expected exactly one file read");
    const visible = await evaluate(client, "document.body.innerText");
    for (const needle of ["E-1001", "E-2013", "4 天 6 小时 20 分", "7 天 1 小时", "2 天 16 小时 30 分", "1 / 4", "2 / 4", "<script>alert(1)</script>", "=HYPERLINK(\"http://evil.example\",\"click\")", "词表外活动", "不是原因归属"]) {
      if (!visible.includes(needle)) fail(`missing visible text ${needle}`);
    }
    if (visible.includes("ROI") || visible.includes("预计节省") || visible.includes("提升了")) fail("benefit claim visible");
    const domSafety = await evaluate(client, `({
      images: document.images.length,
      scripts: document.scripts.length,
      xss: window.__xss,
      kind: document.querySelector("#input-kind").textContent,
      sha: document.querySelector("#sha256-status").textContent,
      subtle: Boolean(crypto && crypto.subtle),
      checked: document.querySelector("#confirm-rights").checked,
      importDisabled: document.querySelector("#import-button").disabled
    })`);
    note(`dom ${JSON.stringify(domSafety)}`);
    if (domSafety.images !== 0) fail("image element created from imported text");
    if (domSafety.scripts !== 1) fail(`script count ${domSafety.scripts}`);
    if (domSafety.xss !== 0) fail("window error during import");
    if (!domSafety.kind.includes("用户选择的本地文件")) fail("local file was labeled as the embedded sample");
    if (domSafety.checked !== false || domSafety.importDisabled !== true) fail("confirmation was not consumed");
    const expectedHash = crypto.createHash("sha256").update(fs.readFileSync(samplePath)).digest("hex");
    if (!domSafety.subtle) {
      if (!domSafety.sha.includes("unavailable")) fail(`sha was not unavailable: ${domSafety.sha}`);
      if (/[0-9a-f]{64}/.test(domSafety.sha)) fail("hex hash present while subtle is missing");
    } else if (!domSafety.sha.includes("unavailable")) {
      if (domSafety.sha.trim() !== expectedHash) fail(`sha mismatch ${domSafety.sha}`);
    }
    const hostileParent = await evaluate(client, `(() => {
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const hits = [];
      while (walker.nextNode()) {
        if (walker.currentNode.nodeValue.includes("<script>alert(1)</script>")) {
          const parent = walker.currentNode.parentElement;
          if (parent && parent.closest("script,style")) continue;
          hits.push(parent.tagName);
        }
      }
      return hits;
    })()`);
    if (!hostileParent.length) fail("hostile script text was not a text node");
    note(`hostile text parents ${hostileParent.join(",")}`);

    await shot(client, "imported-evidence-top.png");
    await evaluate(client, `(() => {
      const row = [...document.querySelectorAll("tbody tr")].find((tr) => tr.textContent.includes("<script>alert(1)</script>"));
      row.scrollIntoView({ block: "center", behavior: "instant" });
      return true;
    })()`);
    await sleep(80);
    await shot(client, "imported-hostile-row.png");
    await clickSelector(client, "#bottleneck-primary .evidence-jump");
    const hits = await evaluate(client, `(() => [...document.querySelectorAll("tbody tr.is-hit")].map((tr) => tr.textContent))()`);
    if (!hits.length || !hits.some((text) => text.includes("E-2012") || text.includes("E-2013"))) fail(`highlight missed evidence ${JSON.stringify(hits)}`);
    await evaluate(client, `(() => {
      const row = document.querySelector("tbody tr.is-hit");
      row.scrollIntoView({ block: "center", behavior: "instant" });
      return row.textContent.slice(0, 80);
    })()`);
    await sleep(80);
    await shot(client, "bottleneck-highlight.png");
    await evaluate(client, `document.querySelector("#theater").scrollIntoView({ block: "start", behavior: "instant" })`);
    await sleep(80);
    await shot(client, "replay-theater.png");

    await evaluate(client, `document.querySelector("#theater").focus()`);
    const beforeStep = await evaluate(client, "document.querySelector('#observed-step-label').textContent");
    await evaluate(client, `document.querySelector("#theater").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))`);
    const afterStep = await evaluate(client, "document.querySelector('#observed-step-label').textContent");
    if (beforeStep === afterStep) fail("keyboard step did not change the observed label");
    note(`step ${beforeStep} -> ${afterStep}`);
    await evaluate(client, `document.querySelector("#speed").value = "2"; document.querySelector("#speed").dispatchEvent(new Event("change"))`);
    await clickSelector(client, "#play-toggle");
    await sleep(700);
    const played = await evaluate(client, "document.querySelector('#proposal-step-label').textContent");
    await clickSelector(client, "#play-toggle");
    if (!played.includes("提案示意")) fail("proposal label missing");
    note(`playback ${played}`);

    await evaluate(client, `(() => {
      const original = URL.createObjectURL.bind(URL);
      URL.createObjectURL = function(blob) { window.__lastBlob = blob; return original(blob); };
      return true;
    })()`);
    await clickSelector(client, "#export-json");
    const reportText = await evaluate(client, "window.__lastBlob ? window.__lastBlob.text() : ''");
    if (!reportText) fail("JSON export produced no blob");
    const report = JSON.parse(reportText);
    if (report.algorithm_version !== "box-w01.1.0") fail("report version");
    if (report.model_used !== false) fail("report claims a model");
    if (report.proposal_animation.measured_improvement !== false) fail("report claims measured improvement");
    if (report.bottleneck.primary.median_ms !== 3870 * 60000) fail("report median");
    if (report.bottleneck.denominator_known_step_cases !== 4) fail("report denominator");
    if (!domSafety.subtle && report.input_sha256 !== "unavailable") fail("report faked sha256");
    if (domSafety.subtle && report.input_sha256 !== "unavailable" && report.input_sha256 !== expectedHash) fail("report sha mismatch");
    if (reportText.includes("<script")) fail("raw script tag in JSON text");
    const parsedHostile = report.rows.find((row) => row.evidence_id === "E-7002");
    if (parsedHostile.raw.activity !== "<script>alert(1)</script>") fail("JSON lost hostile text");
    note(`report sha ${report.input_sha256_status} kind ${report.input_kind}`);
    await clickSelector(client, "#export-csv");
    const csvText = await evaluate(client, "window.__lastBlob ? window.__lastBlob.text() : ''");
    if (!csvText.includes(`'=HYPERLINK`)) fail("CSV export did not neutralize the formula");
    if (/(^|\r\n|,)=HYPERLINK/.test(csvText)) fail("CSV still has a bare formula");
    const downloads = fs.readdirSync(downloadDir);
    note(`download dir ${JSON.stringify(downloads)}`);

    await clickSelector(client, "#clear-session");
    const cleared = await evaluate(client, "document.body.innerText");
    if (cleared.includes("E-1001") || cleared.includes("导入完成")) fail("clear left imported evidence visible");
    if (!cleared.includes("已清除")) fail("clear status missing");
    const storageAfter = await evaluate(client, `(() => { try { return { local: Object.keys(localStorage), session: Object.keys(sessionStorage) }; } catch (error) { return { error: String(error) }; } })()`);
    if (JSON.stringify(storageBefore) !== JSON.stringify(storageAfter)) fail(`storage changed ${JSON.stringify(storageAfter)}`);

    await setFile(client, invalidPath);
    await clickSelector(client, "#confirm-rights");
    await clickSelector(client, "#import-button");
    await waitFor(client, "document.querySelector('#error-box').textContent", (value) => value.includes("表头"), "invalid header error");
    const errorText = await evaluate(client, "document.querySelector('#error-box').textContent");
    if (await evaluate(client, "document.querySelector('#results').hidden") !== true) fail("rejected file still showed results");
    await shot(client, "rejected-header.png");
    note(`header error ${errorText}`);

    const readsBeforeOversize = await evaluate(client, "window.__fdeFileReads");
    await setFile(client, oversizePath);
    await clickSelector(client, "#confirm-rights");
    await clickSelector(client, "#import-button");
    await waitFor(client, "document.querySelector('#error-box').textContent", (value) => value.includes("字节"), "oversize error");
    if (await evaluate(client, "window.__fdeFileReads") !== readsBeforeOversize) fail("oversize file was read");

    await setFile(client, badUtf8Path);
    await clickSelector(client, "#confirm-rights");
    await clickSelector(client, "#import-button");
    await waitFor(client, "document.querySelector('#error-box').textContent", (value) => value.includes("UTF-8"), "utf8 error");

    await client.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    const reducedMatches = await evaluate(client, "window.matchMedia('(prefers-reduced-motion: reduce)').matches");
    note(`prefers-reduced-motion matches ${reducedMatches}`);
    if (reducedMatches !== true) fail("browser did not emulate prefers-reduced-motion");
    const readsBeforeSample = await evaluate(client, "window.__fdeFileReads");
    await clickSelector(client, "#arm-sample");
    await clickSelector(client, "#confirm-rights");
    await clickSelector(client, "#import-button");
    await waitFor(client, "document.querySelector('#status-line').textContent", (value) => value.includes("导入完成"), "sample import");
    const sampleKind = await evaluate(client, "document.querySelector('#input-kind').textContent");
    if (!sampleKind.includes("内嵌合成样本")) fail("embedded sample was not labeled");
    if (await evaluate(client, "window.__fdeFileReads") !== readsBeforeSample) fail("embedded sample read a local file");
    const labelBefore = await evaluate(client, "document.querySelector('#proposal-step-label').textContent");
    await clickSelector(client, "#play-toggle");
    await sleep(800);
    const labelAfter = await evaluate(client, "document.querySelector('#proposal-step-label').textContent");
    const reducedStatus = await evaluate(client, "document.querySelector('#status-line').textContent");
    if (labelBefore !== labelAfter) fail("reduced motion autoplay advanced the proposal");
    if (!reducedStatus.includes("减少动态")) fail(`reduced motion status missing: ${reducedStatus}`);
    await clickSelector(client, "#step-forward");
    const stepped = await evaluate(client, "document.querySelector('#proposal-step-label').textContent");
    if (stepped === labelAfter) fail("reduced motion blocked manual step");
    note(`reduced motion held at ${labelAfter} then stepped`);

    if (exceptions.length) fail(`page exceptions ${JSON.stringify(exceptions).slice(0, 2000)}`);
    if (dialogs.length) fail(`dialogs ${JSON.stringify(dialogs)}`);
    const httpFromPage = requests.filter((entry) => {
      const url = entry.request.url;
      const remote = /^https?:/i.test(url) || /^wss?:/i.test(url);
      const fromFile = entry.initiator && entry.initiator.url && entry.initiator.url.startsWith("file:");
      return remote && (fromFile || entry.initiator.type === "parser" || entry.initiator.type === "script");
    });
    note(`network requests ${requests.length}`);
    for (const entry of requests) note(`request ${entry.request.url} via ${entry.initiator && entry.initiator.type}`);
    if (httpFromPage.length) fail(`page made a network request ${httpFromPage.map((entry) => entry.request.url).join(" ")}`);
    note("browser file:// assertions passed");
  } finally {
    chrome.kill("SIGKILL");
    fs.writeFileSync(path.join(root, "evidence", "browser-file-protocol.log"), `${log.join("\n")}\n`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error.stack || error}\n`);
  try {
    fs.mkdirSync(path.join(root, "evidence"), { recursive: true });
    fs.writeFileSync(path.join(root, "evidence", "browser-file-protocol.log"), `${log.join("\n")}\n${error.stack || error}\n`);
  } catch { /* log path may still be unavailable */ }
  process.exit(1);
});
