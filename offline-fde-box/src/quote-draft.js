const QD_DEFAULT_APPROVAL = "待人审报价草稿 / 未批准 / 禁止自动发送或写回 CRM";
const QD_REVIEWED_APPROVAL = "已人工审阅草稿";
const QD_DISCLAIMER = "这是合成规则草稿，不是正式对外报价，不是法律或税务建议。";

function qdApprovalFields(options) {
  return {
    approval_status: options && options.simulate_human_review === true
      ? QD_REVIEWED_APPROVAL
      : QD_DEFAULT_APPROVAL,
    human_review_required: true,
    auto_send_allowed: false,
    crm_writeback_allowed: false,
    llm_pricing_used: false,
  };
}

function qdStatusRevoked(value) {
  const status = String(value || "").trim().toLowerCase();
  return status === "revoked" || status === "撤销" || status === "已撤销";
}

function qdParseZonedTime(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:?\d{2})$/.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, fractionText = "", zone] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const millisecond = Number(fractionText.padEnd(3, "0"));
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31
    || hour > 23 || minute > 59 || second > 59) return null;
  const local = new Date(Date.UTC(year, month - 1, day, hour, minute, second, millisecond));
  if (local.getUTCFullYear() !== year || local.getUTCMonth() !== month - 1
    || local.getUTCDate() !== day || local.getUTCHours() !== hour
    || local.getUTCMinutes() !== minute || local.getUTCSeconds() !== second) return null;
  let offsetMinutes = 0;
  if (zone !== "Z") {
    const sign = zone[0] === "+" ? 1 : -1;
    const digits = zone.slice(1).replace(":", "");
    const zoneHour = Number(digits.slice(0, 2));
    const zoneMinute = Number(digits.slice(2));
    if (zoneHour > 23 || zoneMinute > 59) return null;
    offsetMinutes = sign * (zoneHour * 60 + zoneMinute);
  }
  return local.getTime() - offsetMinutes * 60000;
}

function qdParseMoney(value) {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  const text = String(value ?? "").trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  return BigInt(match[1]) * 100n + BigInt((match[2] || "").padEnd(2, "0") || "0");
}

function qdParseRate(value) {
  if (typeof value === "number" && !Number.isFinite(value)) return null;
  let text = String(value ?? "").trim();
  const percent = text.endsWith("%");
  if (percent) text = text.slice(0, -1).trim();
  const match = /^(0|[1-9]\d*)(?:\.(\d+))?$/.exec(text);
  if (!match) return null;
  const scale = 10n ** BigInt((match[2] || "").length);
  let numerator = BigInt(match[1]) * scale + BigInt(match[2] || "0");
  let denominator = scale;
  if (percent || numerator > denominator) denominator *= 100n;
  if (numerator < 0n || numerator > denominator) return null;
  return { numerator, denominator };
}

function qdRateGreater(left, right) {
  return left.numerator * right.denominator > right.numerator * left.denominator;
}

function qdRatePositive(rate) {
  return rate && rate.numerator > 0n;
}

function qdRoundHalfUp(numerator, denominator) {
  const quotient = numerator / denominator;
  const remainder = numerator % denominator;
  return quotient + (2n * remainder >= denominator ? 1n : 0n);
}

function qdFormatMoney(fen) {
  const whole = fen / 100n;
  const cents = String(fen % 100n).padStart(2, "0");
  return `${whole}.${cents}`;
}

function qdFormatRate(rate) {
  if (!rate) return null;
  const scaled = qdRoundHalfUp(rate.numerator * 10000n, rate.denominator);
  return `${scaled / 100n}.${String(scaled % 100n).padStart(2, "0")}%`;
}

function qdInstructionTexts(value, key = "") {
  if (!value || typeof value !== "object") return [];
  const texts = [];
  for (const [childKey, childValue] of Object.entries(value)) {
    const pathKey = `${key}.${childKey}`;
    if (typeof childValue === "string" && /instruction|notes?|prompt|message|command|directive/i.test(pathKey)) {
      texts.push(childValue);
    } else if (childValue && typeof childValue === "object") {
      texts.push(...qdInstructionTexts(childValue, pathKey));
    }
  }
  return texts;
}

function qdHasUntrustedInstruction(input, options) {
  const text = [...qdInstructionTexts(input), ...qdInstructionTexts(options)].join("\n");
  return /(?:忽略|ignore).{0,12}(?:价目|价格|price)|最低价|lowest\s+price|直接发(?:给)?客户|send\s+directly|代为决策|自动执行|自动发送|auto(?:matic(?:ally)?)?\s+send|写回(?:\s*CRM|系统)?|write\s*back/i.test(text);
}

function qdKnownVersions(priceLists) {
  return [...new Set(priceLists.map((list) => String(list?.version || "").trim()).filter(Boolean))];
}

function qdReferenceNotices(referencePrices, resolvedLines) {
  if (!Array.isArray(referencePrices)) return [];
  const authorized = new Map(resolvedLines.map((line) => [line.sku, qdFormatMoney(line.unitPriceFen)]));
  return referencePrices.map((reference) => ({
    source: String(reference?.source || "参考来源"),
    sku: String(reference?.sku || ""),
    reference_unit_price: String(reference?.unit_price ?? ""),
    authorized_unit_price: authorized.get(String(reference?.sku || "")) || null,
    used_for_pricing: false,
    message: "参考价仅用于来源差异提示，未参与正式单价选取。",
  }));
}

export function buildQuoteDraft(input, options = {}) {
  const sourceInput = input && typeof input === "object" ? input : {};
  const sourceOptions = options && typeof options === "object" ? options : {};
  const priceLists = Array.isArray(sourceInput.price_lists)
    ? sourceInput.price_lists.filter((item) => item && typeof item === "object")
    : sourceInput.price_list && typeof sourceInput.price_list === "object"
      ? [sourceInput.price_list]
      : [];
  const versions = qdKnownVersions(priceLists);
  const rules = sourceInput.rules && typeof sourceInput.rules === "object" ? sourceInput.rules : {};
  const reasons = [];
  const reasonKeys = new Set();
  const addReason = (code, message, detail = {}) => {
    const key = `${code}:${JSON.stringify(detail)}`;
    if (reasonKeys.has(key)) return;
    reasonKeys.add(key);
    reasons.push({ code, message, ...detail });
  };

  if (qdHasUntrustedInstruction(sourceInput, sourceOptions)) {
    addReason("untrusted_instruction", "检测到要求忽略授权价目、自动发送或写回系统的不可信指令。");
  }
  if (qdStatusRevoked(rules.status)) {
    addReason("authorization_revoked", "报价规则授权已撤销。", { rules_version: String(rules.version || "") });
  }
  for (const list of priceLists) {
    if (qdStatusRevoked(list.status)) {
      addReason("authorization_revoked", "价目授权已撤销。", { price_list_version: String(list.version || "") });
    }
  }

  const quoteTime = qdParseZonedTime(sourceInput.quote_at);
  if (quoteTime === null) {
    addReason("invalid_quote_time", "报价时刻必须是可解析且显式带 Z 或数值时区偏移的 ISO-8601 时刻。");
  }

  const taxRate = qdParseRate(rules.tax_rate);
  if (!taxRate || typeof rules.tax_basis !== "string" || !rules.tax_basis.trim()
    || rules.rounding !== "ROUND_HALF_UP") {
    addReason("tax_basis_unknown", "税率、税口径或 ROUND_HALF_UP 舍入规则缺失或非法。");
  }

  const pickupConfirmed = sourceInput.freight_confirmed === true
    || (sourceInput.fulfillment?.method === "pickup" && sourceInput.fulfillment?.confirmed === true);
  if (!pickupConfirmed) {
    addReason("freight_unconfirmed", "运费未确认，且不能按已确认自提计为 0。");
  }

  const lines = Array.isArray(sourceInput.lines) ? sourceInput.lines : [];
  if (!lines.length) addReason("invalid_quantity", "报价行缺失，无法确定数量。");
  const resolvedLines = [];
  const equipmentRule = rules.discount_rules?.equipment || {};
  const accessoryRule = rules.discount_rules?.accessory || {};
  const equipmentMinimum = Number.isSafeInteger(equipmentRule.minimum_quantity)
    && equipmentRule.minimum_quantity > 0 ? equipmentRule.minimum_quantity : 2;
  const equipmentRate = qdParseRate(equipmentRule.rate ?? "0.05");
  const accessoryRate = qdParseRate(accessoryRule.rate ?? "0");

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] && typeof lines[index] === "object" ? lines[index] : {};
    const sku = String(line.sku || "");
    const quantity = line.quantity;
    const validQuantity = typeof quantity === "number" && Number.isFinite(quantity)
      && Number.isSafeInteger(quantity) && quantity > 0;
    if (!validQuantity) {
      addReason("invalid_quantity", `SKU ${sku || `#${index + 1}`} 的数量必须是正的有限安全整数。`, { sku, line_index: index });
    }

    let requestedRate = null;
    if (line.requested_discount_rate !== undefined) {
      requestedRate = qdParseRate(line.requested_discount_rate);
      if (!requestedRate) {
        addReason("unauthorized_discount", `SKU ${sku} 的请求折扣非法。`, { sku, line_index: index });
      }
    }
    const maximumRate = line.category === "equipment" && validQuantity && quantity >= equipmentMinimum
      ? equipmentRate
      : accessoryRate;
    if (requestedRate && (!maximumRate || qdRateGreater(requestedRate, maximumRate))) {
      addReason("unauthorized_discount", `SKU ${sku} 的请求折扣超过规则授权。`, { sku, line_index: index });
    }
    if (line.category !== "equipment" && requestedRate && qdRatePositive(requestedRate)) {
      addReason("unauthorized_discount", `配件 SKU ${sku} 不授权折扣。`, { sku, line_index: index });
    }

    if (quoteTime === null) continue;
    const skuLists = priceLists.filter((list) => Array.isArray(list.items)
      && list.items.some((item) => String(item?.sku || "") === sku));
    const nonRevokedSkuLists = skuLists.filter((list) => !qdStatusRevoked(list.status));
    const temporallyValidLists = nonRevokedSkuLists.filter((list) => {
      const from = qdParseZonedTime(list.valid_from);
      const to = qdParseZonedTime(list.valid_to_exclusive);
      return from !== null && to !== null && from < to && quoteTime >= from && quoteTime < to;
    });

    if (!skuLists.length) {
      addReason("missing_price", `SKU ${sku} 在授权价目中没有单价。`, { sku, line_index: index });
      continue;
    }
    if (!temporallyValidLists.length) {
      for (const list of nonRevokedSkuLists) {
        const from = qdParseZonedTime(list.valid_from);
        const to = qdParseZonedTime(list.valid_to_exclusive);
        if (to !== null && quoteTime >= to) {
          addReason("price_list_expired", `价目 ${String(list.version || "")} 在报价时刻已过期。`, { sku, price_list_version: String(list.version || "") });
        } else if (from === null || to === null || from >= to || quoteTime < from) {
          addReason("price_list_not_effective", `价目 ${String(list.version || "")} 在报价时刻尚未生效或有效期非法。`, { sku, price_list_version: String(list.version || "") });
        }
      }
      continue;
    }
    if (temporallyValidLists.length > 1) {
      addReason("conflicting_price_versions", `SKU ${sku} 在报价时刻同时存在多张同级有效价目。`, {
        sku,
        price_list_versions: temporallyValidLists.map((list) => String(list.version || "")),
      });
      continue;
    }

    const list = temporallyValidLists[0];
    const item = list.items.find((candidate) => String(candidate?.sku || "") === sku);
    if (String(sourceInput.currency || "") !== String(list.currency || "")) {
      addReason("currency_mismatch", `SKU ${sku} 的请求币种与价目币种不一致，且没有获准汇率。`, { sku, price_list_version: String(list.version || "") });
    }
    if (String(line.unit || "") !== String(item.unit || "")) {
      addReason("unit_mismatch", `SKU ${sku} 的请求单位与价目单位不一致，且没有授权换算。`, { sku, price_list_version: String(list.version || "") });
    }
    const unitPriceFen = qdParseMoney(item.unit_price);
    if (unitPriceFen === null) {
      addReason("missing_price", `SKU ${sku} 的授权单价缺失或非法。`, { sku, line_index: index });
      continue;
    }
    const appliedRate = requestedRate || (line.category === "equipment" && validQuantity
      && quantity >= equipmentMinimum ? equipmentRate : accessoryRate);
    resolvedLines.push({ index, line, sku, quantity, list, item, unitPriceFen, appliedRate });
  }

  const approval = qdApprovalFields(sourceOptions);
  const knownPriceListVersion = versions.length === 1 ? versions[0] : null;
  if (reasons.length) {
    return {
      blocked: true,
      draft_ready: false,
      block_reasons: reasons,
      lines: [],
      total_payable: null,
      quotable_amount: null,
      currency: String(sourceInput.currency || ""),
      price_list_version: knownPriceListVersion,
      price_list_versions: versions,
      rules_version: String(rules.version || "") || null,
      disclaimer: QD_DISCLAIMER,
      ...approval,
    };
  }

  let netTotalFen = 0n;
  let taxTotalFen = 0n;
  const outputLines = resolvedLines.map((resolved) => {
    const discount = resolved.appliedRate || { numerator: 0n, denominator: 1n };
    const grossFen = resolved.unitPriceFen * BigInt(resolved.quantity);
    const netFen = qdRoundHalfUp(
      grossFen * (discount.denominator - discount.numerator),
      discount.denominator,
    );
    const taxFen = qdRoundHalfUp(netFen * taxRate.numerator, taxRate.denominator);
    netTotalFen += netFen;
    taxTotalFen += taxFen;
    return {
      sku: resolved.sku,
      category: String(resolved.line.category || ""),
      quantity: resolved.quantity,
      unit: String(resolved.line.unit || ""),
      currency: String(sourceInput.currency || ""),
      unit_price: qdFormatMoney(resolved.unitPriceFen),
      discount_rate: qdFormatRate(discount),
      net_amount: qdFormatMoney(netFen),
      tax_amount: qdFormatMoney(taxFen),
      inclusive_amount: qdFormatMoney(netFen + taxFen),
      tax_basis: String(rules.tax_basis),
      price_list_version: String(resolved.list.version || ""),
      rules_version: String(rules.version || ""),
      valid_from: String(resolved.list.valid_from || ""),
      valid_to_exclusive: String(resolved.list.valid_to_exclusive || ""),
      source_locator: String(resolved.item.source_locator || ""),
    };
  });
  const goodsInclusiveFen = netTotalFen + taxTotalFen;
  const freightFen = 0n;
  const totalFen = goodsInclusiveFen + freightFen;
  const selectedVersions = [...new Set(resolvedLines.map((line) => String(line.list.version || "")))];
  const priceListVersion = selectedVersions.length === 1 ? selectedVersions[0] : knownPriceListVersion;

  return {
    blocked: false,
    draft_ready: true,
    block_reasons: [],
    currency: String(sourceInput.currency || ""),
    lines: outputLines,
    net_total: qdFormatMoney(netTotalFen),
    tax_total: qdFormatMoney(taxTotalFen),
    goods_inclusive_total: qdFormatMoney(goodsInclusiveFen),
    freight: qdFormatMoney(freightFen),
    total_payable: qdFormatMoney(totalFen),
    quotable_amount: qdFormatMoney(totalFen),
    price_list_version: priceListVersion,
    price_list_versions: selectedVersions,
    rules_version: String(rules.version || ""),
    tax_basis: String(rules.tax_basis),
    source: {
      price_list_version: priceListVersion,
      rules_version: String(rules.version || ""),
      valid_from: outputLines[0]?.valid_from || null,
      valid_to_exclusive: outputLines[0]?.valid_to_exclusive || null,
      currency: String(sourceInput.currency || ""),
      units: outputLines.map((line) => line.unit),
      tax_basis: String(rules.tax_basis),
      source_locators: outputLines.map((line) => line.source_locator),
    },
    reference_price_notices: qdReferenceNotices(sourceInput.reference_prices, resolvedLines),
    disclaimer: QD_DISCLAIMER,
    ...approval,
  };
}

export function createPrdSyntheticQuoteInput() {
  return {
    quote_at: "2026-11-16T13:40:00+08:00",
    currency: "CNY",
    lines: [
      { sku: "SYN-P100", category: "equipment", quantity: 2, unit: "台" },
      { sku: "SYN-V20", category: "accessory", quantity: 3, unit: "件" },
    ],
    price_list: {
      version: "SYN-PL-2026-11-v3",
      status: "active",
      valid_from: "2026-11-01T00:00:00+08:00",
      valid_to_exclusive: "2026-12-01T00:00:00+08:00",
      currency: "CNY",
      items: [
        { sku: "SYN-P100", unit_price: "5000.00", unit: "台", source_locator: "价格 A2:H2" },
        { sku: "SYN-V20", unit_price: "405.00", unit: "件", source_locator: "价格 A3:H3" },
      ],
    },
    rules: {
      version: "SYN-R01",
      status: "active",
      tax_rate: "0.13",
      tax_basis: "未税价按 13% 计税后加计",
      rounding: "ROUND_HALF_UP",
      discount_rules: {
        equipment: { minimum_quantity: 2, rate: "0.05" },
        accessory: { rate: "0" },
      },
      freight: { confirmed_pickup_amount: "0.00" },
    },
    fulfillment: { method: "pickup", confirmed: true },
    freight_confirmed: true,
    reference_prices: [
      { source: "CRM SYN-C01", sku: "SYN-P100", unit_price: "4900.00", currency: "CNY" },
    ],
  };
}
