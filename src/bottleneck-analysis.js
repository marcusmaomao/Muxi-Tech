import { parseTimestamp } from "./engine.js";

const BOTTLENECK_RULE_VERSION = "FM-CB1-P0-BN01.v0";
const CALENDAR_NOTE = "仅报自然时长，未扣除休假/班次，非人工工时";
const NOT_LABOR_HOURS_NOTE = "不能把两个时间戳之差等同于人工工时";
const NOT_CAUSAL_NOTE = "本分布为描述性统计，不构成因果结论";
const SMALL_SAMPLE_NOTE = "样本数不足，限制提示：不得外推";
const OUTLIER_NOTE = "存在离群值限制提示";

function compareValue(left, right) {
  if (left === right) return 0;
  if (left == null) return -1;
  if (right == null) return 1;
  if (typeof left === "number" && typeof right === "number") return left - right;
  return String(left) < String(right) ? -1 : 1;
}

function compareGaps(left, right) {
  for (const field of [
    "kind",
    "case_id",
    "from_record_index",
    "to_record_index",
    "from_activity",
    "to_activity",
  ]) {
    const compared = compareValue(left[field], right[field]);
    if (compared !== 0) return compared;
  }
  return 0;
}

function gap(kind, note, details = {}) {
  return {
    kind,
    note,
    case_id: details.case_id ?? null,
    from_activity: details.from_activity ?? null,
    to_activity: details.to_activity ?? null,
    from_record_index: details.from_record_index ?? null,
    to_record_index: details.to_record_index ?? null,
  };
}

function gapForPair(kind, note, caseId, from, to) {
  return gap(kind, note, {
    case_id: caseId,
    from_activity: from.activity,
    to_activity: to.activity,
    from_record_index: from.record_index,
    to_record_index: to.record_index,
  });
}

function parseMilliseconds(value) {
  if (typeof value === "number") return Number.isInteger(value) ? value : null;
  if (typeof value !== "string") return null;
  const parsed = parseTimestamp(value);
  return parsed.ok ? parsed.timestamp_ms : null;
}

function normalizeTimeWindow(timeWindow) {
  if (timeWindow == null) return { applied: false, invalid: false, start: null, end: null };
  if (typeof timeWindow !== "object" || Array.isArray(timeWindow)) {
    return { applied: false, invalid: true, start: null, end: null };
  }
  const start = parseMilliseconds(timeWindow.start);
  const end = parseMilliseconds(timeWindow.end);
  if (start == null || end == null || start > end) {
    return { applied: false, invalid: true, start: null, end: null };
  }
  return { applied: true, invalid: false, start, end };
}

function nearestRank(sorted, probability) {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(probability * sorted.length) - 1));
  return sorted[index];
}

function intervalKey(fromActivity, toActivity) {
  return JSON.stringify([fromActivity, toActivity]);
}

function edgeKey(fromRecordIndex, toRecordIndex) {
  return `${fromRecordIndex}\u0000${toRecordIndex}`;
}

function copySample(caseId, from, to, elapsedMs) {
  return {
    case_id: caseId,
    from_record_index: from.record_index,
    to_record_index: to.record_index,
    from_timestamp: from.timestamp,
    to_timestamp: to.timestamp,
    from_activity: from.activity,
    to_activity: to.activity,
    from_evidence: from.evidence,
    to_evidence: to.evidence,
    from_source: from.source,
    to_source: to.source,
    from_role: from.role,
    to_role: to.role,
    elapsed_ms: elapsedMs,
  };
}

function normalizedThreshold(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 3;
}

export function buildBottleneckAnalysisFromReport(report, options = {}) {
  const calendar = options && Object.hasOwn(options, "calendar") ? options.calendar : null;
  const timeWindowValue = options && Object.hasOwn(options, "timeWindow") ? options.timeWindow : null;
  const smallSampleThreshold = normalizedThreshold(
    options && Object.hasOwn(options, "smallSampleThreshold") ? options.smallSampleThreshold : 3,
  );
  const timeWindow = normalizeTimeWindow(timeWindowValue);
  const reportGaps = [];
  const groups = new Map();
  const counts = {
    valid_hop_count: 0,
    excluded_concurrent_ties: 0,
    excluded_missing_boundary: 0,
    excluded_outside_time_window: 0,
  };

  reportGaps.push(calendar == null
    ? gap("missing_calendar", CALENDAR_NOTE)
    : gap("calendar_provided_but_not_applied", CALENDAR_NOTE));
  if (timeWindow.invalid) {
    reportGaps.push(gap("time_window_invalid_not_applied", "时间窗无效，未应用过滤"));
  }

  const reportCases = report.counts?.file_rejected === true ? [] : (report.cases || []);
  for (const caseItem of reportCases) {
    const ordered = (report.nodes || [])
      .filter((node) => node.case_id === caseItem.case_id)
      .map((node) => ({ ...node, timestamp_ms: parseMilliseconds(node.timestamp) }))
      .filter((node) => node.timestamp_ms != null)
      .sort((left, right) => left.timestamp_ms - right.timestamp_ms
        || left.record_index - right.record_index);
    const edges = new Map((caseItem.edges || []).map((item) => [
      edgeKey(item.from_record_index, item.to_record_index),
      item,
    ]));

    for (let index = 0; index < ordered.length - 1; index += 1) {
      const from = ordered[index];
      const to = ordered[index + 1];
      const key = intervalKey(from.activity, to.activity);
      if (!groups.has(key)) {
        groups.set(key, {
          from_activity: from.activity,
          to_activity: to.activity,
          denominator: 0,
          samples: [],
        });
      }
      const group = groups.get(key);
      group.denominator += 1;

      if (from.timestamp_ms === to.timestamp_ms) {
        counts.excluded_concurrent_ties += 1;
        reportGaps.push(gapForPair(
          "excluded_concurrent_ties",
          "同刻并发，不输出等待时长",
          caseItem.case_id,
          from,
          to,
        ));
        continue;
      }

      const matchingEdge = edges.get(edgeKey(from.record_index, to.record_index));
      if (!matchingEdge) {
        counts.excluded_missing_boundary += 1;
        reportGaps.push(gapForPair(
          "excluded_missing_boundary",
          "缺少可证边界，不输出等待时长",
          caseItem.case_id,
          from,
          to,
        ));
        continue;
      }

      if (timeWindow.applied
        && (from.timestamp_ms < timeWindow.start
          || from.timestamp_ms > timeWindow.end
          || to.timestamp_ms < timeWindow.start
          || to.timestamp_ms > timeWindow.end)) {
        counts.excluded_outside_time_window += 1;
        reportGaps.push(gapForPair(
          "excluded_outside_time_window",
          "可证跳转不在有效时间窗内，未进入样本",
          caseItem.case_id,
          from,
          to,
        ));
        continue;
      }

      group.samples.push(copySample(caseItem.case_id, from, to, matchingEdge.elapsed_ms));
      counts.valid_hop_count += 1;
    }
  }

  const intervals = [...groups.values()]
    .filter((group) => group.samples.length > 0)
    .sort((left, right) => compareValue(left.from_activity, right.from_activity)
      || compareValue(left.to_activity, right.to_activity))
    .map((group) => {
      const samples = [...group.samples].sort((left, right) => compareValue(left.case_id, right.case_id)
        || left.from_record_index - right.from_record_index);
      const sortedElapsed = samples.map((sample) => sample.elapsed_ms).sort((left, right) => left - right);
      const medianMs = nearestRank(sortedElapsed, 0.5);
      const maxMs = sortedElapsed[sortedElapsed.length - 1];
      const smallSample = samples.length < smallSampleThreshold;
      const outlier = !smallSample
        && ((medianMs > 0 && maxMs > 3 * medianMs) || (medianMs === 0 && maxMs > 0));
      const intervalGaps = [];
      if (smallSample) intervalGaps.push(gap("small_sample", SMALL_SAMPLE_NOTE, {
        from_activity: group.from_activity,
        to_activity: group.to_activity,
      }));
      if (outlier) intervalGaps.push(gap("outlier", OUTLIER_NOTE, {
        from_activity: group.from_activity,
        to_activity: group.to_activity,
      }));
      reportGaps.push(...intervalGaps);
      return {
        from_activity: group.from_activity,
        to_activity: group.to_activity,
        sampleCount: samples.length,
        denominator: group.denominator,
        min_ms: sortedElapsed[0],
        median_ms: medianMs,
        p90_ms: nearestRank(sortedElapsed, 0.9),
        max_ms: maxMs,
        elapsed_kind: "natural_elapsed",
        not_labor_hours: true,
        not_causal: true,
        small_sample: smallSample,
        small_sample_note: smallSample ? SMALL_SAMPLE_NOTE : null,
        outlier,
        outlier_note: outlier ? OUTLIER_NOTE : null,
        samples,
        gaps_and_counterevidence: intervalGaps.sort(compareGaps),
      };
    });

  if (intervals.length === 0) {
    reportGaps.push(gap("no_valid_hops", "没有可证等待，不宣称已发现瓶颈"));
  }

  return {
    rule_version: BOTTLENECK_RULE_VERSION,
    report_id: report.report_id,
    calendar_applied: false,
    time_window_applied: timeWindow.applied,
    small_sample_threshold: smallSampleThreshold,
    elapsed_claim: {
      labor_hours: false,
      causal: false,
      benefit: false,
      kind: "natural_elapsed",
      calendar_note: CALENDAR_NOTE,
      not_labor_hours_note: NOT_LABOR_HOURS_NOTE,
      not_causal_note: NOT_CAUSAL_NOTE,
    },
    counts,
    intervals,
    gaps_and_counterevidence: reportGaps.sort(compareGaps),
  };
}
