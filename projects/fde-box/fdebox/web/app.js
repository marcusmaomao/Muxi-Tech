"use strict";

const $ = (selector) => document.querySelector(selector);
const byId = (id) => document.getElementById(id);
const state = { revision: null, tab: "checks", model: false, busy: false, replay: null };
const labels = {
  missing_document: "缺少材料", wrong_version: "适用版本缺失", version_conflict: "同版本内容冲突",
  missing_field: "必填字段缺失", ambiguous_field: "字段出现多个值", field_mismatch: "字段与规则不符",
};
const activities = { submitted: "提交", returned: "退回", supplemented: "补交", accepted: "接收" };
const hours = (seconds) => new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 3 }).format(seconds / 3600);
const scopeName = { rules: "规则", events: "事件", documents: "材料" };

function h(tag, attributes = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (name === "onClick") node.addEventListener("click", value);
    else if (value !== false) node.setAttribute(name, value === true ? "" : value);
  }
  node.append(...children.flat().filter((child) => child !== null && child !== undefined));
  return node;
}

async function request(path, options) {
  const result = await fetch(path, options);
  if (!result.ok) throw new Error((await result.json()).error || "本机请求失败");
  return result;
}

async function json(path, body) {
  const options = body === undefined ? undefined : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  };
  return (await request(path, options)).json();
}

function notice(message, error = false) {
  const el = byId("notice");
  el.textContent = message;
  el.classList.toggle("error", error);
}

async function run(control, operation, onError = (error) => notice(error.message, true)) {
  if (state.busy) return;
  state.busy = true;
  if (control) control.disabled = true;
  try {
    await operation();
  } catch (error) {
    onError(error);
  } finally {
    state.busy = false;
    if (control) control.disabled = false;
  }
}

function badge(text, tone = "") {
  return h("span", { class: "badge " + tone }, text);
}

function metric(value, label) {
  return h("div", { class: "metric" }, h("b", {}, String(value)), h("span", {}, label));
}

function meta(items) {
  return h("dl", { class: "meta" }, items.flatMap(([label, value]) => [h("dt", {}, label), h("dd", {}, value)]));
}

function table(columns, rows) {
  return h("div", { class: "table-wrap", tabindex: "0", role: "region", "aria-label": columns.join("、") },
    h("table", {},
      h("thead", {}, h("tr", {}, columns.map((column) => h("th", { scope: "col" }, column)))),
      h("tbody", {}, rows.map((row) => h("tr", {}, row.map((cell) => h("td", {}, cell)))))));
}

function short(code) {
  return code.slice(0, 12) + "…";
}

function revisionPath(suffix = "") {
  return "/api/revisions/" + state.revision.id + suffix;
}

async function refresh(id, tab = "checks") {
  const { cases, model_enabled } = await json("/api/cases");
  state.model = model_enabled;
  const select = byId("case-select");
  select.replaceChildren(...cases.map((item) => h("option", { value: item.id }, item.case_id)));
  if (!cases.length) {
    select.append(h("option", { value: "" }, "暂无资料包"));
    select.disabled = true;
    return;
  }
  select.disabled = false;
  const detail = await json("/api/revisions/" + (id ?? cases[0].id));
  const current = cases.find((item) => item.case_id === detail.case_id);
  select.value = String(current.id);
  state.revision = detail;
  state.tab = tab;
  byId("empty").hidden = true;
  byId("case-view").hidden = false;
  render();
}

async function importBundle(bytes, actor) {
  const response = await request("/api/import", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-FDE-Consent": "confirmed",
      "X-FDE-Importer": encodeURIComponent(actor),
    },
    body: bytes,
  });
  const result = await response.json();
  await refresh(result.current_id);
  if (!result.duplicate) notice("资料包已导入，已生成预检与流程记录。");
  else if (result.id === result.current_id) notice("该文件已在当前批次，复核和交付记录已保留。");
  else notice("该文件已归档为历史批次。工作台继续显示当前批次。");
}

function stopReplay() {
  clearInterval(state.replay);
  state.replay = null;
}

function render() {
  stopReplay();
  const { report, id, current, review, delivered_at: delivered, grant_active: active } = state.revision;
  let businessState = "待人工复核";
  if (report.preflight.status === "blocked") businessState = "有待补正项";
  if (review) businessState = review.decision === "approve" ? "人工已确认" : "已退回";
  if (delivered) businessState = "已准备交付文件";
  if (!active) businessState += " · 授权已到期";
  byId("case-summary").replaceChildren(
    h("div", {}, h("h3", {}, report.case_id),
      h("p", {}, "批次 " + id + " · " + (current ? "当前" : "历史") + " · 规则 " + report.rules.version)),
    h("div", { class: "actions" }, badge(report.dataset === "synthetic" ? "合成数据" : "本地资料"), badge(businessState)));
  byId("flow-case").textContent = report.case_id;
  const phase = delivered ? 3 : review ? 2 : 1;
  document.querySelectorAll("[data-flow]").forEach((item) => {
    item.classList.toggle("is-active", Number(item.dataset.flow) === phase);
  });
  document.querySelectorAll("[data-tab]").forEach((tab) => {
    tab.setAttribute("aria-pressed", String(tab.dataset.tab === state.tab));
  });
  byId("panel").replaceChildren(...panels[state.tab](report).filter(Boolean));
}

function checks(report) {
  const { findings, selected } = report.preflight;
  return [
    h("h3", {}, "材料预检"),
    h("div", { class: "metric-grid" },
      metric(report.rules.required.length, "应核对材料"),
      metric(selected.length, "找到单一适用版本"),
      metric(findings.length, "待补正项")),
    findings.length ? h("ul", { class: "clean-list" }, findings.map((issue) => h("li", {},
      badge(labels[issue.code], "warn"), " ", h("strong", {}, issue.kind + " · " + issue.version),
      issue.field && h("p", {}, "字段 " + issue.field, issue.expected ? " · 期望 " + issue.expected : ""),
      issue.refs?.map((ref) => h("p", {}, "第 " + ref.line + " 行 · " + ref.value)) || [],
      issue.evidence.length ? h("p", {}, "原文指纹 " + issue.evidence.map(short).join(" / ")) : null))) :
      h("p", {}, "已通过当前规则的版本、必填项和字段核对，可以进入人工复核。"),
    findings.length ? h("p", {}, "请由责任人核对材料与规则后，重新导入完整补正快照。") : null,
    h("h4", {}, "已核对的原文与行号"),
    selected.length ? table(["材料", "版本", "原文标记", "字段出处"], selected.map((item) => [
      item.kind, item.version, h("code", {}, short(item.sha256)),
      Object.entries(item.fields).flatMap(([key, refs]) => refs.map((ref) =>
        key + " · 第 " + ref.line + " 行 · " + ref.value)).join(" / ") || "无可定位字段",
    ])) : h("p", {}, "尚无可用的适用版本。"),
  ];
}

function timeline(report) {
  const data = report.timeline;
  const groups = new Map();
  for (const event of data.events) {
    const time = event.occurred_at;
    if (!groups.has(time)) groups.set(time, []);
    groups.get(time).push(event);
  }
  const steps = Array.from(groups, ([time, events]) => h("li", {},
    h("time", { datetime: time }, time.replace("T", " ").replace("+00:00", " UTC")),
    h("strong", {}, events.map((event) => activities[event.activity]).join(" / ")),
    h("div", {}, events.map((event) => event.source + " · #" + event.row).join(" / "))));
  const status = h("p", { role: "status" }, steps.length ? "按事件时间重放，时间相同时并列显示。" : "缺少历史事件。");
  const play = h("button", { class: "button secondary", type: "button", disabled: !steps.length }, "播放流程");
  let index = -1;
  function advance() {
    index = (index + 1) % steps.length;
    steps.forEach((step, position) => {
      step.classList.toggle("is-active", position === index);
      if (position === index) step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
    });
    status.textContent = "第 " + (index + 1) + " 个时间点，共 " + steps.length + " 个。";
    if (index === steps.length - 1) {
      stopReplay();
      play.textContent = "重新播放";
    }
  }
  play.addEventListener("click", () => {
    if (state.replay) {
      stopReplay();
      play.textContent = "继续播放";
    } else {
      play.textContent = "暂停";
      state.replay = setInterval(advance, 950);
      advance();
    }
  });
  const next = h("button", { class: "button secondary", type: "button", disabled: !steps.length, onClick: () => {
    stopReplay();
    play.textContent = "继续播放";
    advance();
  } }, "下一步");
  return [
    h("h3", {}, "观察到的业务流程"),
    h("div", { class: "metric-grid" },
      metric(data.raw_rows, "原始事件行"), metric(data.events.length, "有效事件"),
      metric(data.duplicate_rows, "重复行"), metric(data.quarantined.length, "隔离行"),
      metric(data.returns, "已记录退回"), metric(data.observed_seconds === null ? "—" : hours(data.observed_seconds) + " h", "观察跨度")),
    h("div", { class: "actions" }, play, next), h("ol", { class: "timeline" }, steps), status,
    h("p", {}, "观察跨度和补交间隔来自保留事件的时间差。主动工时、未记录活动和原因需另行核实。",
      data.tied_timestamps ? " 含 " + data.tied_timestamps + " 个并列时间点，相关转移不计入统计。" : ""),
    data.supplement_gaps.length ? h("p", {}, "观察到的退回至补交间隔 · " + data.supplement_gaps.map((gap) =>
      hours(gap.seconds) + " 小时（行 " + gap.from_row + " → " + gap.to_row + "）").join("，")) : null,
    data.transitions.length ? table(["观察转移", "次数"], data.transitions.map((pair) =>
      [activities[pair.from] + " → " + activities[pair.to], String(pair.count)])) : null,
    data.quarantined.length ? h("details", {}, h("summary", {}, "查看隔离记录"),
      table(["事件行", "隔离原因"], data.quarantined.map((issue) => [String(issue.row), issue.reason]))) : null,
  ];
}

function evidence(report) {
  const revision = state.revision;
  const auth = report.authorization;
  const source = h("pre", { id: "material-preview", tabindex: "0", "aria-label": "原文预览", hidden: true });
  const path = revisionPath();
  return [
    h("h3", {}, "证据和版本账本"),
    meta([
      ["授权编号", auth.reference], ["范围", auth.scopes.map((scope) => scopeName[scope]).join("、")],
      ["授权责任人", auth.authorized_by], ["授权截止", auth.valid_until],
      ["导入人和时间", revision.importer + " · " + revision.imported_at],
      ["输入 SHA-256", h("code", {}, revision.input_sha)],
      ["报告 SHA-256", h("code", {}, revision.report_sha)],
    ]),
    h("a", { class: "button secondary", href: path + "/bundle", download: true }, "下载原始资料包"),
    h("h4", {}, "本批材料"),
    report.documents.length ? table(["材料", "来源", "版本", "原文 SHA-256", "原文"], report.documents.map((doc) => [
      doc.kind, doc.source, doc.version, h("code", {}, doc.sha256),
      h("button", { class: "button secondary", type: "button", onClick: (event) => run(event.currentTarget, async () => {
        const material = await json(path + "/materials/" + doc.row);
        source.textContent = material.kind + " · " + material.version + "\n\n" +
          material.text.split("\n").map((line, index) => (index + 1) + "  " + line).join("\n");
        source.hidden = false;
        source.focus();
      }) }, "查看第 " + doc.row + " 份"),
    ])) : h("p", {}, "本批未带入材料。"),
    source,
    h("h4", {}, "资料包历史"),
    table(["批次", "导入时间（UTC）", "输入 SHA-256", "查看"], revision.history.map((item) => [
      String(item.id) + (item.id === revision.history[0].id ? " · 当前" : ""),
      item.imported_at, h("code", {}, item.input_sha),
      h("button", { class: "button secondary", type: "button", disabled: item.id === revision.id,
        onClick: (event) => run(event.currentTarget, () => refresh(item.id, "evidence")) }, "打开批次 " + item.id),
    ])),
  ];
}

function prepareDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = h("a", { href: url, download: name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function review(report) {
  const revision = state.revision;
  const details = [];
  const path = revisionPath();
  const fingerprint = { report_sha: revision.report_sha };
  if (revision.review) {
    const decision = revision.review;
    details.push(meta([
      ["复核状态", decision.decision === "approve" ? "人工确认通过" : "人工退回"],
      ["复核人", decision.actor], ["复核说明", decision.note], ["UTC 时间", decision.decided_at],
      ["确认的报告", h("code", {}, revision.report_sha)],
    ]));
  }
  if (!revision.current || !revision.grant_active) {
    details.push(h("p", {}, revision.current ? "授权已过期。补齐有效授权后导入新批次。" : "这是历史批次。请打开当前批次继续操作。"));
  } else if (!revision.review) {
    const actor = h("input", { required: true, maxlength: "80", id: "review-actor" });
    const note = h("textarea", { required: true, maxlength: "500", id: "review-note" });
    const form = h("form", {},
      h("div", { class: "review-fields" }, h("label", {}, "复核人", actor), h("label", {}, "复核说明", note)),
      h("div", { class: "actions" },
        h("button", { type: "submit", value: "approve", class: "button primary", disabled: report.preflight.status === "blocked" }, "确认通过"),
        h("button", { type: "submit", value: "reject", class: "button danger" }, "退回补正")));
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const button = event.submitter;
      run(button, async () => {
        const saved = await json(path + "/review", { ...fingerprint, decision: button.value, actor: actor.value, note: note.value });
        await refresh(revision.id, "review");
        notice(saved.decision === "approve" ? "复核确认已保存。" : "退回说明已保存，补正后请导入新批次。");
      });
    });
    details.push(form);
  } else if (revision.review.decision === "approve") {
    details.push(h("div", { class: "actions" }, h("button", { type: "button", class: "button primary",
      onClick: (event) => run(event.currentTarget, async () => {
        const result = await request(path + "/deliver", {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(fingerprint),
        });
        prepareDownload(await result.blob(), "fde-handoff-" + revision.id + ".json");
        await refresh(revision.id, "review");
        notice("交付文件已生成并请求下载。请由负责人转交。");
      }) }, revision.delivered_at ? "重新下载交付文件" : "生成并下载交付文件")));
    if (revision.delivered_at) details.push(h("p", {}, "文件准备时间 " + revision.delivered_at + " · 接收结果由交接人员核对。"));
  }
  if (state.model && report.dataset === "synthetic") {
    const hint = h("p", { role: "status" });
    details.push(h("h4", {}, "本地模型建议"), h("p", {}, "模型仅接收合成问题类别和计数。"),
      h("button", { type: "button", class: "button secondary", onClick: (event) => run(event.currentTarget, async () => {
        hint.textContent = "正在等待本机模型…";
        const result = await json(path + "/suggest", {});
        hint.textContent = result.status === "available" ? result.text : "本机模型暂不可用，可按原流程继续复核。";
      }, (error) => { hint.textContent = error.message; }) }, "生成核对建议"), hint);
  }
  return [h("h3", {}, "人工复核与交付"),
    h("p", {}, "人工核对材料、适用规则和事件隔离情况。确认仅对当前批次有效，业务交接由负责人完成。"),
    report.timeline.quarantined.length ? h("p", {}, "请先查看流程回放，当前批次有 " + report.timeline.quarantined.length + " 行事件被隔离。") : null,
    ...details];
}

const panels = { checks, timeline, evidence, review };

byId("import-form").addEventListener("submit", (event) => {
  event.preventDefault();
  run(event.submitter, async () => {
    const file = byId("bundle-file").files[0];
    if (!file || !byId("consent").checked) return;
    if (file.size > 1024 * 1024) throw new Error("资料包大小上限为 1 MiB");
    await importBundle(file, byId("importer").value);
    event.target.reset();
  });
});
for (const variant of ["needs-fix", "ready"]) {
  const control = byId("demo-" + variant);
  control.addEventListener("click", () => run(control, async () => {
    const fixture = await request("/api/demo/" + variant);
    await importBundle(await fixture.arrayBuffer(), "演示导入员");
  }));
}
byId("case-select").addEventListener("change", (event) => {
  run(event.target, () => refresh(event.target.value));
});
document.querySelectorAll("[data-tab]").forEach((tab) => tab.addEventListener("click", () => {
  if (state.busy) return;
  state.tab = tab.dataset.tab;
  render();
}));

function describeEvaluation(result) {
  const codes = result.codes.map((code) => labels[code]).join("、") || "无预检问题";
  const times = result.supplement_hours.length ? result.supplement_hours.join("、") + " 小时" : "无可统计间隔";
  return [codes, "有效 " + result.events + " / 重复 " + result.duplicates + " / 隔离 " + result.quarantined, times].join(" · ");
}

const evaluate = byId("run-eval");
evaluate.addEventListener("click", () => run(evaluate, async () => {
  const result = await json("/api/evaluation");
  byId("eval-result").replaceChildren(h("article", { class: "card" },
    h("h3", {}, "通过 " + result.passing + " / " + result.cases.length),
    table(["合成样本", "预期", "实际", "结果"], result.cases.map((row) => [
      row.name, describeEvaluation(row.expected), describeEvaluation(row.actual),
      badge(row.pass ? "通过" : "不符", row.pass ? "ok" : "warn"),
    ]))));
}, (error) => { byId("eval-result").textContent = error.message; }));

async function init() {
  try {
    const scenarios = await json("/api/scenarios");
    byId("scenes").replaceChildren(...scenarios.map(([id, name, stage, description]) => h("details", { class: "card" },
      h("summary", {}, id + " " + name), badge(stage), h("p", {}, description))));
    await refresh();
  } catch (error) {
    notice(error.message, true);
  }
}

init();
