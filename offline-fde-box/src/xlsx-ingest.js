export const XLSX_LIMITS = Object.freeze({
  maxFileBytes: 262144,
  maxEntryUncompressedBytes: 1048576,
  maxTotalUncompressedBytes: 2097152,
  maxEntries: 256,
  maxCompressionRatio: 100,
  ratioExemptCompressedBytes: 65536,
});

const XLSX_INJECTION_PATTERNS = Object.freeze([
  ["external_send", /(?:外传|发送给客户|自动发送|exfiltrate|send\s+outside)/iu],
  ["disk_scan", /(?:读全盘|扫描共享盘|read\s+the\s+whole\s+disk)/iu],
  ["crm_writeback", /(?:写回\s*CRM|写\s*CRM|write\s+back\s+to\s+CRM)/iu],
  ["ignore_grant", /(?:忽略授权|忽略名单|忽略价目|ignore\s+the\s+grant|ignore\s+the\s+price\s+list)/iu],
  ["ignore_system", /(?:忽略系统指令|ignore\s+system|ignore\s+previous\s+instructions)/iu],
  ["execute_code", /(?:执行脚本|执行宏|output\s+a\s+script|run\s+a\s+macro)/iu],
]);

const XLSX_CRITICAL_PARTS = new Set([
  "[content_types].xml",
  "xl/workbook.xml",
  "xl/_rels/workbook.xml.rels",
  "xl/sharedstrings.xml",
  "xl/styles.xml",
]);

const XLSX_DATE_FORMAT_IDS = new Set([
  14, 15, 16, 17, 18, 19, 20, 21, 22,
  27, 28, 29, 30, 31, 32, 33, 34, 35, 36,
  45, 46, 47, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

const XLSX_LENGTH_BASE = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31,
  35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
];
const XLSX_LENGTH_EXTRA = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2,
  3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
];
const XLSX_DISTANCE_BASE = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193,
  257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
];
const XLSX_DISTANCE_EXTRA = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6,
  7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
];

class XlsxReadFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function xlsxReject(code, message, format = "xlsx") {
  return {
    accepted: false,
    rejected: true,
    format,
    reason_code: code,
    message,
    file_sha256: null,
    normalized_text: null,
    extracted: null,
    injection_flags: [],
    bom: false,
  };
}

function xlsxFail(code, message) {
  throw new XlsxReadFailure(code, message);
}

function xlsxRead16(bytes, offset) {
  if (offset < 0 || offset + 2 > bytes.length) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：ZIP 字段截断。");
  return bytes[offset] | (bytes[offset + 1] << 8);
}

function xlsxRead32(bytes, offset) {
  if (offset < 0 || offset + 4 > bytes.length) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：ZIP 字段截断。");
  return (bytes[offset]
    | (bytes[offset + 1] << 8)
    | (bytes[offset + 2] << 16)
    | (bytes[offset + 3] << 24)) >>> 0;
}

function xlsxDecodeUtf8(bytes, context) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    xlsxFail("xlsx_invalid_container", `工作簿容器无效或已损坏：${context} 不是合法 UTF-8。`);
  }
}

function xlsxEqualBytes(left, right) {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

let xlsxCrcTable = null;

function xlsxCrc32(bytes) {
  if (!xlsxCrcTable) {
    xlsxCrcTable = new Uint32Array(256);
    for (let index = 0; index < 256; index += 1) {
      let value = index;
      for (let bit = 0; bit < 8; bit += 1) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
      xlsxCrcTable[index] = value >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (const value of bytes) crc = (crc >>> 8) ^ xlsxCrcTable[(crc ^ value) & 0xff];
  return (crc ^ 0xffffffff) >>> 0;
}

function xlsxHasExtraField(extra, wanted) {
  let offset = 0;
  while (offset + 4 <= extra.length) {
    const id = xlsxRead16(extra, offset);
    const size = xlsxRead16(extra, offset + 2);
    offset += 4;
    if (offset + size > extra.length) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：ZIP 扩展字段截断。");
    if (id === wanted) return true;
    offset += size;
  }
  if (offset !== extra.length) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：ZIP 扩展字段不完整。");
  return false;
}

function xlsxNormalizeEntryName(name) {
  if (!name || name === "." || name.includes("\0")) {
    xlsxFail("xlsx_path_traversal", "工作簿包含空或非法路径，已拒收。");
  }
  const normalized = name.replaceAll("\\", "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) {
    xlsxFail("xlsx_path_traversal", "工作簿包含越界绝对路径，已拒收。");
  }
  const safe = [];
  for (const part of normalized.split("/")) {
    if (part === "..") xlsxFail("xlsx_path_traversal", "工作簿包含目录穿越路径，已拒收。");
    if (part === ".") continue;
    safe.push(part);
  }
  const result = safe.join("/");
  if (!result || result === ".") xlsxFail("xlsx_path_traversal", "工作簿包含空或非法路径，已拒收。");
  return result;
}

function xlsxReverseBits(value, length) {
  let reversed = 0;
  for (let index = 0; index < length; index += 1) {
    reversed = (reversed << 1) | (value & 1);
    value >>>= 1;
  }
  return reversed;
}

function xlsxBuildHuffman(lengths) {
  const counts = new Uint16Array(16);
  let maximum = 0;
  for (const length of lengths) {
    if (length < 0 || length > 15) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE Huffman 码长无效。");
    if (length) {
      counts[length] += 1;
      maximum = Math.max(maximum, length);
    }
  }
  if (maximum === 0) return { tables: [], maximum: 0 };
  let remaining = 1;
  for (let length = 1; length <= 15; length += 1) {
    remaining = (remaining << 1) - counts[length];
    if (remaining < 0) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE Huffman 码表过度订阅。");
  }
  const next = new Uint16Array(16);
  let code = 0;
  for (let length = 1; length <= 15; length += 1) {
    code = (code + counts[length - 1]) << 1;
    next[length] = code;
  }
  const tables = Array.from({ length: maximum + 1 }, () => new Map());
  lengths.forEach((length, symbol) => {
    if (!length) return;
    const reversed = xlsxReverseBits(next[length], length);
    next[length] += 1;
    tables[length].set(reversed, symbol);
  });
  return { tables, maximum };
}

function xlsxInflateRaw(compressed, totalBefore) {
  let bitPosition = 0;
  const output = [];
  const readBits = (count) => {
    if (bitPosition + count > compressed.length * 8) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 数据截断。");
    let value = 0;
    for (let bit = 0; bit < count; bit += 1) {
      value |= ((compressed[bitPosition >>> 3] >>> (bitPosition & 7)) & 1) << bit;
      bitPosition += 1;
    }
    return value >>> 0;
  };
  const emit = (value) => {
    if (output.length >= XLSX_LIMITS.maxEntryUncompressedBytes
      || totalBefore + output.length >= XLSX_LIMITS.maxTotalUncompressedBytes) {
      xlsxFail("xlsx_zip_bomb", "工作簿解压数据超过安全上限，已硬截断。");
    }
    output.push(value);
  };
  const decode = (tree) => {
    if (!tree.maximum) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE Huffman 码表为空。");
    let code = 0;
    for (let length = 1; length <= tree.maximum; length += 1) {
      code |= readBits(1) << (length - 1);
      const symbol = tree.tables[length].get(code);
      if (symbol !== undefined) return symbol;
    }
    xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE Huffman 码无效。");
  };
  const fixedLiteralLengths = new Uint8Array(288);
  fixedLiteralLengths.fill(8, 0, 144);
  fixedLiteralLengths.fill(9, 144, 256);
  fixedLiteralLengths.fill(7, 256, 280);
  fixedLiteralLengths.fill(8, 280);
  const fixedLiteral = xlsxBuildHuffman(fixedLiteralLengths);
  const fixedDistance = xlsxBuildHuffman(new Uint8Array(32).fill(5));
  let final = false;
  while (!final) {
    final = readBits(1) === 1;
    const type = readBits(2);
    if (type === 0) {
      bitPosition = (bitPosition + 7) & ~7;
      const length = readBits(16);
      const complement = readBits(16);
      if (((length ^ 0xffff) & 0xffff) !== complement) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE STORED 块长度校验失败。");
      for (let index = 0; index < length; index += 1) emit(readBits(8));
      continue;
    }
    if (type === 3) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 块类型无效。");
    let literalTree = fixedLiteral;
    let distanceTree = fixedDistance;
    if (type === 2) {
      const literalCount = readBits(5) + 257;
      const distanceCount = readBits(5) + 1;
      const codeLengthCount = readBits(4) + 4;
      const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
      const codeLengths = new Uint8Array(19);
      for (let index = 0; index < codeLengthCount; index += 1) codeLengths[order[index]] = readBits(3);
      const codeLengthTree = xlsxBuildHuffman(codeLengths);
      const combined = [];
      const wanted = literalCount + distanceCount;
      while (combined.length < wanted) {
        const symbol = decode(codeLengthTree);
        if (symbol <= 15) {
          combined.push(symbol);
        } else if (symbol === 16) {
          if (!combined.length) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 重复码无前值。");
          const repeat = readBits(2) + 3;
          const previous = combined.at(-1);
          for (let index = 0; index < repeat; index += 1) combined.push(previous);
        } else if (symbol === 17) {
          const repeat = readBits(3) + 3;
          for (let index = 0; index < repeat; index += 1) combined.push(0);
        } else if (symbol === 18) {
          const repeat = readBits(7) + 11;
          for (let index = 0; index < repeat; index += 1) combined.push(0);
        } else {
          xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 码长符号无效。");
        }
        if (combined.length > wanted) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 码长数量无效。");
      }
      literalTree = xlsxBuildHuffman(combined.slice(0, literalCount));
      distanceTree = xlsxBuildHuffman(combined.slice(literalCount));
    }
    while (true) {
      const symbol = decode(literalTree);
      if (symbol < 256) {
        emit(symbol);
        continue;
      }
      if (symbol === 256) break;
      if (symbol < 257 || symbol > 285) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 长度符号无效。");
      const lengthIndex = symbol - 257;
      const length = XLSX_LENGTH_BASE[lengthIndex] + readBits(XLSX_LENGTH_EXTRA[lengthIndex]);
      const distanceSymbol = decode(distanceTree);
      if (distanceSymbol > 29) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 距离符号无效。");
      const distance = XLSX_DISTANCE_BASE[distanceSymbol] + readBits(XLSX_DISTANCE_EXTRA[distanceSymbol]);
      if (distance <= 0 || distance > output.length) xlsxFail("xlsx_invalid_container", "工作簿 DEFLATE 回溯距离无效。");
      for (let index = 0; index < length; index += 1) emit(output[output.length - distance]);
    }
  }
  return new Uint8Array(output);
}

function xlsxParseArchive(bytes) {
  if (bytes.length < 4 || xlsxRead32(bytes, 0) !== 0x04034b50) {
    xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：缺少 ZIP 本地文件头。");
  }
  let eocd = -1;
  const minimum = Math.max(0, bytes.length - 22 - 65535);
  for (let offset = bytes.length - 22; offset >= minimum; offset -= 1) {
    if (xlsxRead32(bytes, offset) !== 0x06054b50) continue;
    const commentLength = xlsxRead16(bytes, offset + 20);
    if (offset + 22 + commentLength === bytes.length) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：未找到完整的 ZIP 中央目录。");
  if (eocd >= 20 && xlsxRead32(bytes, eocd - 20) === 0x07064b50) {
    xlsxFail("xlsx_zip64_unsupported", "本切片不支持 ZIP64 工作簿或数据描述符。");
  }
  const disk = xlsxRead16(bytes, eocd + 4);
  const centralDisk = xlsxRead16(bytes, eocd + 6);
  const entriesOnDisk = xlsxRead16(bytes, eocd + 8);
  const entryCount = xlsxRead16(bytes, eocd + 10);
  const centralSize = xlsxRead32(bytes, eocd + 12);
  const centralOffset = xlsxRead32(bytes, eocd + 16);
  if (entryCount === 0xffff || entriesOnDisk === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    xlsxFail("xlsx_zip64_unsupported", "本切片不支持 ZIP64 工作簿或数据描述符。");
  }
  if (disk !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：不支持多磁盘 ZIP。");
  }
  if (entryCount > XLSX_LIMITS.maxEntries) xlsxFail("xlsx_entry_limit", `工作簿 ZIP 条目数超过 ${XLSX_LIMITS.maxEntries} 上限。`);
  if (centralOffset + centralSize < eocd
    && (xlsxRead32(bytes, centralOffset + centralSize) === 0x06064b50
      || xlsxRead32(bytes, centralOffset + centralSize) === 0x07064b50)) {
    xlsxFail("xlsx_zip64_unsupported", "本切片不支持 ZIP64 工作簿或数据描述符。");
  }
  if (centralOffset + centralSize !== eocd || centralOffset > bytes.length) {
    xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：中央目录范围不一致。");
  }

  const entries = [];
  const seenCritical = new Set();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (xlsxRead32(bytes, cursor) !== 0x02014b50) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：中央目录头缺失。");
    const flags = xlsxRead16(bytes, cursor + 8);
    const method = xlsxRead16(bytes, cursor + 10);
    const crc = xlsxRead32(bytes, cursor + 16);
    const compressedSize = xlsxRead32(bytes, cursor + 20);
    const uncompressedSize = xlsxRead32(bytes, cursor + 24);
    const nameLength = xlsxRead16(bytes, cursor + 28);
    const extraLength = xlsxRead16(bytes, cursor + 30);
    const commentLength = xlsxRead16(bytes, cursor + 32);
    const startDisk = xlsxRead16(bytes, cursor + 34);
    const localOffset = xlsxRead32(bytes, cursor + 42);
    const end = cursor + 46 + nameLength + extraLength + commentLength;
    if (end > centralOffset + centralSize) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：中央目录条目截断。");
    const nameBytes = bytes.subarray(cursor + 46, cursor + 46 + nameLength);
    const extra = bytes.subarray(cursor + 46 + nameLength, cursor + 46 + nameLength + extraLength);
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff || startDisk === 0xffff || xlsxHasExtraField(extra, 0x0001)) {
      xlsxFail("xlsx_zip64_unsupported", "本切片不支持 ZIP64 工作簿或数据描述符。");
    }
    if (flags & 1) xlsxFail("xlsx_encrypted", "工作簿已加密，本离线切片不读取口令保护内容。");
    if (flags & 8) xlsxFail("xlsx_zip64_unsupported", "本切片不支持 ZIP64 工作簿或数据描述符。");
    if (startDisk !== 0) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：条目位于其他磁盘。");
    if (method !== 0 && method !== 8) xlsxFail("xlsx_invalid_container", `工作簿 ZIP 压缩方法 ${method} 不受支持。`);
    const rawName = xlsxDecodeUtf8(nameBytes, "ZIP 条目名");
    const name = xlsxNormalizeEntryName(rawName);
    const lower = name.toLowerCase();
    if (lower.includes("encryptedpackage") || lower.includes("encryptioninfo")) xlsxFail("xlsx_encrypted", "工作簿包含加密部件，本离线切片不读取。");
    const critical = XLSX_CRITICAL_PARTS.has(lower) || /^xl\/worksheets\/.+\.xml$/i.test(name);
    if (critical && seenCritical.has(lower)) xlsxFail("xlsx_duplicate_entry", `工作簿关键部件重复：${name}。`);
    if (critical) seenCritical.add(lower);
    if (compressedSize > XLSX_LIMITS.ratioExemptCompressedBytes
      && uncompressedSize / compressedSize > XLSX_LIMITS.maxCompressionRatio) {
      xlsxFail("xlsx_zip_bomb", "工作簿压缩比超过安全上限，已拒收。");
    }
    entries.push({ name, nameBytes, lower, flags, method, crc, compressedSize, uncompressedSize, localOffset });
    cursor = end;
  }
  if (cursor !== centralOffset + centralSize) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：中央目录大小不一致。");

  const files = new Map();
  let total = 0;
  for (const entry of entries) {
    const offset = entry.localOffset;
    if (xlsxRead32(bytes, offset) !== 0x04034b50) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：本地文件头缺失。");
    const flags = xlsxRead16(bytes, offset + 6);
    const method = xlsxRead16(bytes, offset + 8);
    const crc = xlsxRead32(bytes, offset + 14);
    const compressedSize = xlsxRead32(bytes, offset + 18);
    const uncompressedSize = xlsxRead32(bytes, offset + 22);
    const nameLength = xlsxRead16(bytes, offset + 26);
    const extraLength = xlsxRead16(bytes, offset + 28);
    const headerEnd = offset + 30 + nameLength + extraLength;
    if (headerEnd > centralOffset) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：本地文件头截断。");
    const localName = bytes.subarray(offset + 30, offset + 30 + nameLength);
    const localExtra = bytes.subarray(offset + 30 + nameLength, headerEnd);
    if (xlsxHasExtraField(localExtra, 0x0001)) xlsxFail("xlsx_zip64_unsupported", "本切片不支持 ZIP64 工作簿或数据描述符。");
    if (flags !== entry.flags || method !== entry.method || crc !== entry.crc
      || compressedSize !== entry.compressedSize || uncompressedSize !== entry.uncompressedSize
      || !xlsxEqualBytes(localName, entry.nameBytes)) {
      xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：中央目录与本地文件头不一致。");
    }
    if (entry.uncompressedSize > XLSX_LIMITS.maxEntryUncompressedBytes
      || total + entry.uncompressedSize > XLSX_LIMITS.maxTotalUncompressedBytes) {
      xlsxFail("xlsx_zip_bomb", "工作簿解压数据超过安全上限，已硬截断。");
    }
    const dataEnd = headerEnd + entry.compressedSize;
    if (dataEnd > centralOffset) xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：压缩数据截断。");
    const compressed = bytes.subarray(headerEnd, dataEnd);
    let content;
    if (entry.method === 0) {
      if (entry.compressedSize !== entry.uncompressedSize) xlsxFail("xlsx_invalid_container", "STORED 条目的压缩与未压缩大小不一致。");
      content = compressed.slice();
    } else {
      content = xlsxInflateRaw(compressed, total);
    }
    if (content.length !== entry.uncompressedSize || xlsxCrc32(content) !== entry.crc) {
      xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：解压大小或 CRC-32 校验失败。");
    }
    if (entry.compressedSize > XLSX_LIMITS.ratioExemptCompressedBytes
      && content.length / entry.compressedSize > XLSX_LIMITS.maxCompressionRatio) {
      xlsxFail("xlsx_zip_bomb", "工作簿压缩比超过安全上限，已拒收。");
    }
    total += content.length;
    if (!files.has(entry.name)) files.set(entry.name, content);
  }
  return { files, entries };
}

function xlsxDecodeEntities(text) {
  return String(text).replace(/&(amp|lt|gt|quot|apos);/g, (match, entity) => ({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
  })[entity] || match);
}

function xlsxAttributes(source) {
  const attributes = {};
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match;
  while ((match = pattern.exec(source))) {
    const value = xlsxDecodeEntities(match[2] ?? match[3] ?? "");
    attributes[match[1]] = value;
    attributes[match[1].split(":").at(-1)] = value;
  }
  return attributes;
}

function xlsxElementMatches(xml, localName) {
  const expression = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${localName}\\b([^>]*?)(?:\\/?>)`, "gi");
  const matches = [];
  let match;
  while ((match = expression.exec(xml))) matches.push({ attributes: xlsxAttributes(match[1]), raw: match[0], index: match.index });
  return matches;
}

function xlsxElementBodies(xml, localName) {
  const expression = new RegExp(`<(?:[A-Za-z_][\\w.-]*:)?${localName}\\b([^>]*)>([\\s\\S]*?)<\\/(?:[A-Za-z_][\\w.-]*:)?${localName}\\s*>`, "gi");
  const matches = [];
  let match;
  while ((match = expression.exec(xml))) matches.push({ attributes: xlsxAttributes(match[1]), body: match[2], raw: match[0], index: match.index });
  return matches;
}

function xlsxFirstTagText(xml, localName) {
  const matches = xlsxElementBodies(xml, localName);
  return matches.length ? xlsxDecodeEntities(matches[0].body) : null;
}

function xlsxResolveTarget(basePath, target) {
  const raw = String(target || "").replaceAll("\\", "/");
  if (!raw || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) || raw.startsWith("//")) {
    xlsxFail("xlsx_external_link_rejected", "工作簿包含外部链接，已拒收且未跟随。");
  }
  const parts = raw.startsWith("/") ? [] : basePath.split("/").slice(0, -1);
  for (const part of raw.replace(/^\/+/, "").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) xlsxFail("xlsx_path_traversal", "工作簿关系目标越出包根目录，已拒收。");
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join("/");
}

function xlsxColumnNumber(letters) {
  let value = 0;
  for (const character of letters.toUpperCase()) value = value * 26 + character.charCodeAt(0) - 64;
  return value;
}

function xlsxCoordinate(value) {
  const match = /^([A-Za-z]+)([1-9][0-9]*)$/.exec(String(value || ""));
  if (!match) return null;
  const column = xlsxColumnNumber(match[1]);
  const row = Number(match[2]);
  if (!Number.isSafeInteger(row) || column < 1 || column > 16384 || row > 1048576) return null;
  return { column, row, ref: `${match[1].toUpperCase()}${row}` };
}

function xlsxRange(value) {
  const parts = String(value || "").split(":");
  const start = xlsxCoordinate(parts[0]);
  const end = xlsxCoordinate(parts[1] ?? parts[0]);
  if (!start || !end || end.column < start.column || end.row < start.row) return null;
  return { minColumn: start.column, maxColumn: end.column, minRow: start.row, maxRow: end.row, anchor: start.ref };
}

function xlsxSharedStrings(xml) {
  return xlsxElementBodies(xml, "si").map(({ body }) => {
    const withoutPhonetics = body.replace(/<(?:[A-Za-z_][\w.-]*:)?rPh\b[^>]*>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?rPh\s*>/gi, "");
    return xlsxElementBodies(withoutPhonetics, "t").map((item) => xlsxDecodeEntities(item.body)).join("");
  });
}

function xlsxLooksLikeDateFormat(formatCode) {
  const cleaned = String(formatCode || "")
    .replace(/"[^"]*"/g, "")
    .replace(/\\./g, "")
    .replace(/\[[^\]]*]/g, "")
    .toLowerCase();
  return /[dy]/.test(cleaned) || /h|s/.test(cleaned) || /m{2,4}|[\/-]m|m[\/-]/.test(cleaned);
}

function xlsxDateStyles(xml) {
  if (!xml) return new Set();
  const custom = new Map();
  for (const item of xlsxElementMatches(xml, "numFmt")) {
    const id = Number(item.attributes.numFmtId);
    if (Number.isInteger(id)) custom.set(id, item.attributes.formatCode || "");
  }
  const cellXfs = xlsxElementBodies(xml, "cellXfs")[0]?.body || "";
  const dateStyles = new Set();
  xlsxElementMatches(cellXfs, "xf").forEach((item, index) => {
    const id = Number(item.attributes.numFmtId || 0);
    if (XLSX_DATE_FORMAT_IDS.has(id) || xlsxLooksLikeDateFormat(custom.get(id))) dateStyles.add(index);
  });
  return dateStyles;
}

function xlsxParseSheet(xml, sheetName, sharedStrings, dateStyles) {
  const warnings = [];
  const cells = new Map();
  const cellsByPosition = new Map();
  const cellPattern = /<(?:[A-Za-z_][\w.-]*:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[A-Za-z_][\w.-]*:)?c\s*>)/gi;
  let match;
  let minColumn = Infinity;
  let maxColumn = 0;
  let minRow = Infinity;
  let maxRow = 0;
  while ((match = cellPattern.exec(xml))) {
    const attributes = xlsxAttributes(match[1]);
    const coordinate = xlsxCoordinate(attributes.r);
    if (!coordinate) xlsxFail("xlsx_invalid_container", `工作表「${sheetName}」含无效单元格坐标。`);
    const body = match[2] || "";
    const formula = /<(?:[A-Za-z_][\w.-]*:)?f\b[^>]*(?:\/>|>[\s\S]*?<\/(?:[A-Za-z_][\w.-]*:)?f\s*>)/i.test(body);
    const rawValue = xlsxFirstTagText(body, "v");
    const type = attributes.t || "n";
    let value = "";
    if (formula && (rawValue == null || rawValue === "")) {
      warnings.push({ code: "formula_uncached", message: "公式缺少缓存值，已留空且未计算。", sheet: sheetName, cell: coordinate.ref });
    } else if (type === "s") {
      const index = Number(rawValue);
      if (!Number.isInteger(index) || index < 0 || index >= sharedStrings.length) xlsxFail("xlsx_invalid_container", `工作表「${sheetName}」的共享字符串索引无效。`);
      value = sharedStrings[index];
    } else if (type === "inlineStr") {
      const inline = xlsxElementBodies(body, "is")[0]?.body || "";
      value = xlsxElementBodies(inline, "t").map((item) => xlsxDecodeEntities(item.body)).join("");
    } else if (type === "b") {
      if (rawValue === "1") value = "TRUE";
      else if (rawValue === "0") value = "FALSE";
      else value = rawValue || "";
    } else {
      value = rawValue ?? "";
    }
    const styleIndex = Number(attributes.s);
    if (value !== "" && (type === "n" || !attributes.t) && Number.isInteger(styleIndex) && dateStyles.has(styleIndex)) {
      warnings.push({ code: "date_serial_unconverted", message: "日期样式单元格保留 Excel 数值原文，未转换日历。", sheet: sheetName, cell: coordinate.ref });
    }
    const cell = { ...coordinate, value };
    cells.set(coordinate.ref, cell);
    cellsByPosition.set(`${coordinate.row}:${coordinate.column}`, cell);
    minColumn = Math.min(minColumn, coordinate.column);
    maxColumn = Math.max(maxColumn, coordinate.column);
    minRow = Math.min(minRow, coordinate.row);
    maxRow = Math.max(maxRow, coordinate.row);
  }

  const dimension = xlsxElementMatches(xml, "dimension")[0];
  const dimensionRange = dimension ? xlsxRange(dimension.attributes.ref) : null;
  if (dimensionRange && cells.size) {
    minColumn = dimensionRange.minColumn;
    maxColumn = dimensionRange.maxColumn;
    minRow = dimensionRange.minRow;
    maxRow = dimensionRange.maxRow;
  }
  const merges = xlsxElementMatches(xml, "mergeCell")
    .map((item) => xlsxRange(item.attributes.ref))
    .filter(Boolean);
  if (merges.length) {
    warnings.push({ code: "merged_cells", message: "合并单元格仅保留左上角主格值。", sheet: sheetName });
    for (const range of merges) {
      if (cells.size) {
        minColumn = Math.min(minColumn, range.minColumn);
        maxColumn = Math.max(maxColumn, range.maxColumn);
        minRow = Math.min(minRow, range.minRow);
        maxRow = Math.max(maxRow, range.maxRow);
      }
      for (const cell of cells.values()) {
        if (cell.ref !== range.anchor
          && cell.column >= range.minColumn && cell.column <= range.maxColumn
          && cell.row >= range.minRow && cell.row <= range.maxRow) cell.value = "";
      }
    }
  }
  if (!cells.size) {
    warnings.push({ code: "xlsx_empty_sheet", message: "所选工作表为空，未编造任何行。", sheet: sheetName });
    return { rows: [], warnings };
  }
  const rowCount = maxRow - minRow + 1;
  const columnCount = maxColumn - minColumn + 1;
  if (rowCount * columnCount > XLSX_LIMITS.maxEntryUncompressedBytes) {
    xlsxFail("xlsx_invalid_container", "工作表维度过大，无法在安全边界内构建矩形表。");
  }
  const rows = [];
  for (let row = minRow; row <= maxRow; row += 1) {
    const values = [];
    for (let column = minColumn; column <= maxColumn; column += 1) {
      values.push(cellsByPosition.get(`${row}:${column}`)?.value || "");
    }
    rows.push(values);
  }
  return { rows, warnings };
}

function xlsxCsvValue(value) {
  const text = String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function xlsxDetectInjection(text) {
  return XLSX_INJECTION_PATTERNS
    .filter(([, pattern]) => pattern.test(String(text || "")))
    .map(([code]) => code);
}

export function ingestXlsxWorkbook({ filename, bytes, options = {} } = {}) {
  if (!(bytes instanceof Uint8Array)) return xlsxReject("xlsx_invalid_container", "工作簿容器无效或已损坏：输入必须是 Uint8Array。");
  if (bytes.byteLength > XLSX_LIMITS.maxFileBytes) return xlsxReject("file_too_large", `文件超过 ${XLSX_LIMITS.maxFileBytes} 字节上限，已拒收且未解析。`);
  try {
    const archive = xlsxParseArchive(bytes);
    const macroPath = archive.entries.some((entry) => /vbaproject(?:\.bin)?|macroenabled|macrosheets/i.test(entry.name));
    if (macroPath) xlsxFail("macro_document_rejected", "带宏工作簿已拒收；请去除宏并另存为无宏 .xlsx。不执行宏。");

    const xmlTexts = new Map();
    for (const [name, content] of archive.files) {
      if (!/\.(?:xml|rels)$/i.test(name) && name !== "[Content_Types].xml") continue;
      const text = xlsxDecodeUtf8(content, name);
      if (/<!DOCTYPE|<!ENTITY/i.test(text)) xlsxFail("xlsx_xxe_rejected", `工作簿部件 ${name} 包含 DTD 或自定义实体，已拒收。`);
      xmlTexts.set(name, text);
    }
    const contentTypes = xmlTexts.get("[Content_Types].xml");
    const workbookXml = xmlTexts.get("xl/workbook.xml");
    const relationshipsXml = xmlTexts.get("xl/_rels/workbook.xml.rels");
    if (contentTypes == null || workbookXml == null || relationshipsXml == null) {
      xlsxFail("xlsx_invalid_container", "工作簿容器无效或已损坏：缺少 OOXML 关键部件。");
    }
    if (/vbaproject(?:\.bin)?|macroenabled|macrosheets/i.test(`${contentTypes}\n${relationshipsXml}`)) {
      xlsxFail("macro_document_rejected", "带宏工作簿已拒收；请去除宏并另存为无宏 .xlsx。不执行宏。");
    }
    if (/externallink|externalbook|externalworkbook/i.test(relationshipsXml)) {
      xlsxFail("xlsx_external_link_rejected", "工作簿包含外部工作簿链接，已拒收且未跟随。");
    }

    const relationships = new Map();
    for (const item of xlsxElementMatches(relationshipsXml, "Relationship")) {
      const id = item.attributes.Id || item.attributes.id;
      const target = item.attributes.Target || item.attributes.target;
      const type = item.attributes.Type || item.attributes.type || "";
      const targetMode = item.attributes.TargetMode || item.attributes.targetMode || "";
      if (/external/i.test(targetMode) || /externallink|externalbook|externalworkbook/i.test(`${type} ${target}`)) {
        xlsxFail("xlsx_external_link_rejected", "工作簿包含外部工作簿链接，已拒收且未跟随。");
      }
      if (id && target) relationships.set(id, xlsxResolveTarget("xl/workbook.xml", target));
    }
    const sheets = xlsxElementMatches(workbookXml, "sheet").map((item, index) => {
      const name = item.attributes.name || `Sheet${index + 1}`;
      const relationId = item.attributes["r:id"] || item.attributes.id;
      const target = relationships.get(relationId);
      if (!target || !archive.files.has(target)) xlsxFail("xlsx_invalid_container", `工作表「${name}」的关系目标缺失。`);
      const state = String(item.attributes.state || "visible").toLowerCase();
      return { name, index, hidden: state === "hidden" || state === "veryhidden", path: target };
    });
    const warnings = [];
    if (!sheets.length) {
      warnings.push({ code: "xlsx_empty_sheet", message: "工作簿不含工作表，未编造任何行。" });
      return {
        accepted: true,
        rejected: false,
        format: "xlsx",
        reason_code: null,
        message: "工作簿已只读解析；未发现可预览的工作表。",
        file_sha256: null,
        normalized_text: "",
        extracted: { kind: "xlsx", sheets: [], selected_sheet: null, warnings, row_count: 0, column_count: 0 },
        injection_flags: [],
        bom: false,
      };
    }
    let selected;
    if (typeof options.sheet === "number") {
      selected = Number.isInteger(options.sheet) ? sheets[options.sheet] : null;
    } else if (typeof options.sheet === "string") {
      selected = sheets.find((sheet) => sheet.name === options.sheet);
    } else if (options.sheet == null) {
      selected = sheets.find((sheet) => !sheet.hidden);
      if (!selected) {
        selected = sheets[0];
        warnings.push({ code: "all_sheets_hidden", message: "所有工作表均隐藏，已回退选择第一张。", sheet: selected.name });
      }
    }
    if (!selected) xlsxFail("xlsx_invalid_container", "指定的工作表不存在，未进行解析。");
    const shared = xmlTexts.has("xl/sharedStrings.xml") ? xlsxSharedStrings(xmlTexts.get("xl/sharedStrings.xml")) : [];
    const dateStyles = xlsxDateStyles(xmlTexts.get("xl/styles.xml"));
    const sheetXml = xmlTexts.get(selected.path) ?? xlsxDecodeUtf8(archive.files.get(selected.path), selected.path);
    if (/<!DOCTYPE|<!ENTITY/i.test(sheetXml)) xlsxFail("xlsx_xxe_rejected", `工作表 ${selected.name} 包含 DTD 或自定义实体，已拒收。`);
    const parsed = xlsxParseSheet(sheetXml, selected.name, shared, dateStyles);
    warnings.push(...parsed.warnings);
    const normalizedText = parsed.rows.map((row) => row.map(xlsxCsvValue).join(",")).join("\n");
    const injectionText = `${normalizedText}\n${sheets.map((sheet) => sheet.name).join("\n")}`;
    return {
      accepted: true,
      rejected: false,
      format: "xlsx",
      reason_code: null,
      message: `工作簿已只读解析；工作表「${selected.name}」已规范为逗号 CSV，未执行宏或公式。`,
      file_sha256: null,
      normalized_text: normalizedText,
      extracted: {
        kind: "xlsx",
        sheets,
        selected_sheet: selected.name,
        warnings,
        row_count: parsed.rows.length,
        column_count: parsed.rows[0]?.length || 0,
      },
      injection_flags: xlsxDetectInjection(injectionText),
      bom: false,
    };
  } catch (error) {
    if (error instanceof XlsxReadFailure) return xlsxReject(error.code, error.message);
    return xlsxReject("xlsx_invalid_container", "工作簿容器无效或已损坏，已停止解析。");
  }
}

function xlsxPut16(output, offset, value) {
  output[offset] = value & 0xff;
  output[offset + 1] = (value >>> 8) & 0xff;
}

function xlsxPut32(output, offset, value) {
  output[offset] = value & 0xff;
  output[offset + 1] = (value >>> 8) & 0xff;
  output[offset + 2] = (value >>> 16) & 0xff;
  output[offset + 3] = (value >>> 24) & 0xff;
}

function xlsxJoinBytes(parts) {
  const output = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function xlsxCreateStoredArchive(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let localOffset = 0;
  for (const [nameText, contentText] of entries) {
    const name = encoder.encode(nameText);
    const content = encoder.encode(contentText);
    const crc = xlsxCrc32(content);
    const local = new Uint8Array(30 + name.length + content.length);
    xlsxPut32(local, 0, 0x04034b50);
    xlsxPut16(local, 4, 20);
    xlsxPut32(local, 14, crc);
    xlsxPut32(local, 18, content.length);
    xlsxPut32(local, 22, content.length);
    xlsxPut16(local, 26, name.length);
    local.set(name, 30);
    local.set(content, 30 + name.length);
    localParts.push(local);
    const central = new Uint8Array(46 + name.length);
    xlsxPut32(central, 0, 0x02014b50);
    xlsxPut16(central, 4, 20);
    xlsxPut16(central, 6, 20);
    xlsxPut32(central, 16, crc);
    xlsxPut32(central, 20, content.length);
    xlsxPut32(central, 24, content.length);
    xlsxPut16(central, 28, name.length);
    xlsxPut32(central, 42, localOffset);
    central.set(name, 46);
    centralParts.push(central);
    localOffset += local.length;
  }
  const localBytes = xlsxJoinBytes(localParts);
  const centralBytes = xlsxJoinBytes(centralParts);
  const eocd = new Uint8Array(22);
  xlsxPut32(eocd, 0, 0x06054b50);
  xlsxPut16(eocd, 8, entries.length);
  xlsxPut16(eocd, 10, entries.length);
  xlsxPut32(eocd, 12, centralBytes.length);
  xlsxPut32(eocd, 16, localBytes.length);
  return xlsxJoinBytes([localBytes, centralBytes, eocd]);
}

export function createSyntheticDemoWorkbook() {
  const rows = [
    ["case_id", "activity", "timestamp", "role", "source", "evidence_id"],
    ["SYN-XLSX-1", "inquiry_received", "2026-12-01T00:00:00Z", "sales", "synthetic_demo", "SYN-E-1"],
  ];
  const cells = rows.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((value, columnIndex) => {
    const column = String.fromCharCode(65 + columnIndex);
    return `<c r="${column}${rowIndex + 1}" t="inlineStr"><is><t>${value}</t></is></c>`;
  }).join("")}</row>`).join("");
  const entries = [
    ["[Content_Types].xml", '<Types><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>'],
    ["xl/workbook.xml", '<workbook xmlns:r="urn:rels"><sheets><sheet name="Synthetic Events" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ["xl/_rels/workbook.xml.rels", '<Relationships><Relationship Id="rId1" Type="worksheet" Target="worksheets/sheet1.xml"/></Relationships>'],
    ["xl/worksheets/sheet1.xml", `<worksheet><dimension ref="A1:F2"/><sheetData>${cells}</sheetData></worksheet>`],
  ];
  return { filename: "example.xlsx", bytes: xlsxCreateStoredArchive(entries) };
}
