import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
fs.mkdirSync(path.join(root, "evidence"), { recursive: true });

function run(command, args, logName) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: root, env: process.env });
    const chunks = [];
    child.stdout.on("data", (chunk) => { chunks.push(chunk); process.stdout.write(chunk); });
    child.stderr.on("data", (chunk) => { chunks.push(chunk); process.stderr.write(chunk); });
    child.on("close", (code) => {
      const text = Buffer.concat(chunks).toString("utf8");
      fs.writeFileSync(path.join(root, "evidence", logName), text);
      resolve(code ?? 1);
    });
  });
}

const nodeCode = await run(process.execPath, ["--test", "tests/engine.test.js", "tests/safety.test.js", "tests/html-artifact.test.js"], "node-test.log");
const browserCode = await run(process.execPath, ["tests/browser-file-protocol.mjs"], "browser-file-protocol.console.log");
const summary = `node_test_exit=${nodeCode}\nbrowser_file_protocol_exit=${browserCode}\n`;
fs.writeFileSync(path.join(root, "evidence", "exit-codes.txt"), summary);
process.stdout.write(summary);
process.exit(nodeCode || browserCode ? 1 : 0);
