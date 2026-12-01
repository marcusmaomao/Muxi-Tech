export const SESSION_GRANT_ERRORS = Object.freeze({
  missing_session_grant: "没有有效的会话文件范围许可，不能读取文件。",
  empty_grant_list: "允许名单为空，不能启用。",
  file_not_on_grant_list: "所选文件不在当前会话允许名单中。",
  session_grant_revoked: "会话文件范围许可已撤销，不能再读取。",
  active_grant_locked: "已启用的会话文件范围许可名单不可修改。",
  grant_expired: "会话许可已过期，不能再读取。",
  grant_not_yet_valid: "会话许可尚未生效，不能读取。",
  grant_purpose_mismatch: "用途缺失或与声明用途不符，不能读取。",
  file_sha256_required: "显式授权模式必须绑定文件 SHA-256，不能读取。",
  file_sha256_mismatch: "文件 SHA-256 与授权绑定值不一致，不能读取。",
  file_sha256_unavailable: "无法计算文件 SHA-256，不能读取。",
});

const GRANT_ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-](\d{2}):?(\d{2}))$/;
const GRANT_SHA256 = /^[0-9a-f]{64}$/;

function grantError(code) {
  return { ok: false, error: { code, message: SESSION_GRANT_ERRORS[code] } };
}

function grantInstant(value) {
  if (typeof value !== "string") return null;
  const match = GRANT_ISO_INSTANT.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[7] == null ? 0 : Number(match[7]);
  const offsetMinute = match[8] == null ? 0 : Number(match[8]);
  const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1
    || month > 12
    || day < 1
    || day > daysInMonth[month - 1]
    || hour > 23
    || minute > 59
    || second > 59
    || offsetHour > 23
    || offsetMinute > 59) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function grantPlainObject(value) {
  if (value == null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

function normalizeGrantHash(value) {
  if (typeof value === "string") return GRANT_SHA256.test(value) ? value : null;
  if (!grantPlainObject(value)) return null;
  const entries = Object.entries(value);
  if (!entries.length || entries.some(([, hash]) => (
    typeof hash !== "string" || !GRANT_SHA256.test(hash)
  ))) return null;
  return Object.fromEntries(entries);
}

function copyGrantHash(value) {
  return grantPlainObject(value) ? { ...value } : value;
}

function rotateGrantRight(value, count) {
  return (value >>> count) | (value << (32 - count));
}

export function sha256HexBytes(uint8Array) {
  if (!(uint8Array instanceof Uint8Array)) throw new TypeError("sha256HexBytes expects Uint8Array");
  const bitLength = uint8Array.length * 8;
  const paddedLength = Math.ceil((uint8Array.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(uint8Array);
  padded[uint8Array.length] = 0x80;
  const lengthView = new DataView(padded.buffer);
  lengthView.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false);
  lengthView.setUint32(paddedLength - 4, bitLength >>> 0, false);

  const constants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const hash = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ];
  const words = new Uint32Array(64);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index += 1) words[index] = lengthView.getUint32(offset + index * 4, false);
    for (let index = 16; index < 64; index += 1) {
      const previous15 = words[index - 15];
      const previous2 = words[index - 2];
      const sigma0 = rotateGrantRight(previous15, 7) ^ rotateGrantRight(previous15, 18) ^ (previous15 >>> 3);
      const sigma1 = rotateGrantRight(previous2, 17) ^ rotateGrantRight(previous2, 19) ^ (previous2 >>> 10);
      words[index] = (words[index - 16] + sigma0 + words[index - 7] + sigma1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = hash;
    for (let index = 0; index < 64; index += 1) {
      const upper1 = rotateGrantRight(e, 6) ^ rotateGrantRight(e, 11) ^ rotateGrantRight(e, 25);
      const choice = (e & f) ^ (~e & g);
      const temp1 = (h + upper1 + choice + constants[index] + words[index]) >>> 0;
      const upper0 = rotateGrantRight(a, 2) ^ rotateGrantRight(a, 13) ^ rotateGrantRight(a, 22);
      const majority = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (upper0 + majority) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }
  return hash.map((word) => word.toString(16).padStart(8, "0")).join("");
}

export function parseSessionGrantNames(text) {
  return [...new Set(String(text || "").split(/\r?\n/).map((name) => name.trim()).filter(Boolean))];
}

export function createSessionGrantGate(options = {}) {
  const now = typeof options.now === "function" ? options.now : () => new Date().toISOString();
  let sequence = 0;
  let grant = null;

  const copyGrant = () => (grant ? {
    ...grant,
    file_sha256: copyGrantHash(grant.file_sha256),
    allowed_names: [...grant.allowed_names],
  } : null);
  const success = () => ({ ok: true, grant: copyGrant() });
  const checkCalendar = (currentValue) => {
    if (!grant || grant.source_mode !== "explicit_file") return null;
    const current = grantInstant(currentValue === undefined ? now() : currentValue);
    const validFrom = grantInstant(grant.valid_from);
    const expiresAt = grantInstant(grant.expires_at);
    if (current != null && validFrom != null && current < validFrom) return grantError("grant_not_yet_valid");
    if (current != null && expiresAt != null && current > expiresAt) return grantError("grant_expired");
    return null;
  };
  const checkNameAt = (name, currentValue) => {
    if (!grant) return grantError("missing_session_grant");
    if (grant.status === "revoked" || grant.revoked) return grantError("session_grant_revoked");
    const candidate = String(name || "");
    const allowed = !candidate.includes("/")
      && !candidate.includes("\\")
      && grant.allowed_names.some((entry) => (
        !entry.includes("/") && !entry.includes("\\") && entry === candidate
      ));
    if (!allowed) return grantError("file_not_on_grant_list");
    return checkCalendar(currentValue) || success();
  };

  return Object.freeze({
    snapshot: copyGrant,
    enable(text, enableOptions = {}) {
      if (grant?.status === "active") return grantError("active_grant_locked");
      if (grant?.status === "revoked") return grantError("session_grant_revoked");
      const allowedNames = parseSessionGrantNames(text);
      if (!allowedNames.length) return grantError("empty_grant_list");
      const explicit = enableOptions?.source_mode === "explicit_file";
      const issuedAt = now();
      if (explicit) {
        if (typeof enableOptions.purpose !== "string" || !enableOptions.purpose.trim()) {
          return grantError("grant_purpose_mismatch");
        }
        if (grantInstant(enableOptions.valid_from) == null) return grantError("grant_not_yet_valid");
        if (grantInstant(enableOptions.expires_at) == null) return grantError("grant_expired");
        const boundHash = normalizeGrantHash(enableOptions.file_sha256);
        if (boundHash == null) return grantError("file_sha256_required");
        grant = {
          grant_id: `session-${++sequence}`,
          purpose: enableOptions.purpose.trim(),
          valid_from: enableOptions.valid_from,
          expires_at: enableOptions.expires_at,
          file_sha256: boundHash,
          allowed_names: allowedNames,
          status: "active",
          issued_at: issuedAt,
          revoked_at: null,
          source_mode: "explicit_file",
          revoked: false,
        };
      } else {
        grant = {
          grant_id: `session-${++sequence}`,
          purpose: "local_offline_synthetic_demo",
          valid_from: issuedAt,
          expires_at: null,
          file_sha256: null,
          allowed_names: allowedNames,
          status: "active",
          issued_at: issuedAt,
          revoked_at: null,
          source_mode: "synthetic_demo",
          revoked: false,
        };
      }
      return success();
    },
    updateAllowedNames() {
      if (grant?.status === "active") return grantError("active_grant_locked");
      if (grant?.status === "revoked") return grantError("session_grant_revoked");
      return grantError("missing_session_grant");
    },
    checkName(name) {
      return checkNameAt(name);
    },
    checkAccess(access = {}) {
      const named = checkNameAt(access.name, access.now);
      if (!named.ok || grant.source_mode !== "explicit_file") return named;
      if (typeof access.purpose !== "string" || access.purpose !== grant.purpose) {
        return grantError("grant_purpose_mismatch");
      }
      const boundHash = typeof grant.file_sha256 === "string"
        ? grant.file_sha256
        : grant.file_sha256?.[String(access.name || "")];
      if (!GRANT_SHA256.test(boundHash || "") || !GRANT_SHA256.test(access.file_sha256 || "")) {
        return grantError("file_sha256_required");
      }
      return access.file_sha256 === boundHash ? success() : grantError("file_sha256_mismatch");
    },
    revoke() {
      if (!grant) return grantError("missing_session_grant");
      if (grant.status === "revoked") return grantError("session_grant_revoked");
      grant = { ...grant, status: "revoked", revoked_at: now(), revoked: true };
      return success();
    },
    clear() {
      grant = null;
      return { ok: true, grant: null };
    },
  });
}
