import zlib from 'node:zlib';

export const LFH_SIG = 0x04034b50;
export const CDH_SIG = 0x02014b50;
export const EOCD_SIG = 0x06054b50;
export const ZIP64_EOCD_SIG = 0x06064b50;
export const ZIP64_LOCATOR_SIG = 0x07064b50;
export const ZIP64_EXTRA_ID = 0x0001;

// Canonical deterministic timestamp: 2026-01-01 00:00:00 (DOS date 0x5C21, time 0x0000)
export const DETERMINISTIC_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 0x5c21
export const DETERMINISTIC_DOS_TIME = 0x0000;
export const UTF8_FLAG = 0x0800;

export const DEFAULT_MAX_ENTRY_BYTES = 50 * 1024 * 1024;
export const DEFAULT_MAX_TOTAL_BYTES = 100 * 1024 * 1024;

const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_FILE_TYPE_MASK = 0o170000;
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;
const UNSAFE_CHAR_RE = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function isUnsafeZipPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || rawPath.length > 240) return true;
  if (UNSAFE_CHAR_RE.test(rawPath)) return true;
  if (rawPath.includes('\\') || rawPath.startsWith('/') || rawPath.endsWith('/')) return true;
  if (/^[A-Za-z]:/.test(rawPath)) return true;
  const parts = rawPath.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') return true;
    if (/[ .]$/.test(seg)) return true;
    const base = seg.split('.')[0];
    if (WINDOWS_RESERVED_NAME_RE.test(base)) return true;
  }
  return false;
}

/**
 * Creates a deterministic, non-ZIP64 ZIP archive buffer with:
 * - Lexicographically sorted entry paths
 * - Fixed MS-DOS timestamp (2026-01-01 00:00:00)
 * - Zero extra fields in LFH and Central Directory
 * - Zero file comments and zero EOCD comment (EOCD = exact 22 bytes)
 * - Exact LFH / Central Directory / EOCD offsets and CRC-32
 *
 * @param {Array<{ path: string, data: Buffer | Uint8Array | string }>} entries
 * @param {{ compress?: boolean, dosDate?: number, dosTime?: number }} [options]
 * @returns {Buffer}
 */
export function createDeterministicZip(entries, options = {}) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error('E_ZIP_EMPTY: ZIP archive requires at least one entry.');
  }
  if (entries.length >= 0xffff) {
    throw new Error('E_ZIP64_FORBIDDEN: Entry count exceeds non-ZIP64 limit (65534).');
  }

  const compress = options.compress !== false;
  const dosDate = options.dosDate ?? DETERMINISTIC_DOS_DATE;
  const dosTime = options.dosTime ?? DETERMINISTIC_DOS_TIME;

  const normalized = entries.map((item) => {
    if (!item || typeof item.path !== 'string') {
      throw new Error('E_ZIP_PATH: Entry path must be a non-empty string.');
    }
    const cleanPath = item.path.replace(/^\.\//, '');
    if (isUnsafeZipPath(cleanPath)) {
      throw new Error(`E_ZIP_UNSAFE_PATH: Unsafe entry path "${item.path}".`);
    }
    const rawBuf = Buffer.isBuffer(item.data)
      ? item.data
      : typeof item.data === 'string'
        ? Buffer.from(item.data, 'utf8')
        : Buffer.from(item.data);
    if (rawBuf.length >= 0xffffffff) {
      throw new Error(`E_ZIP64_FORBIDDEN: File "${cleanPath}" exceeds non-ZIP64 size limit.`);
    }
    return { path: cleanPath, data: rawBuf };
  });

  normalized.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (let i = 1; i < normalized.length; i += 1) {
    if (normalized[i - 1].path === normalized[i].path) {
      throw new Error(`E_ZIP_DUPLICATE_PATH: Duplicate entry "${normalized[i].path}".`);
    }
  }

  const localChunks = [];
  const cdChunks = [];
  let offset = 0;

  for (const entry of normalized) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    const uncompressedSize = entry.data.length;
    const entryCrc = crc32(entry.data);

    let method = 0;
    let payload = entry.data;
    if (compress && uncompressedSize > 0) {
      const deflated = zlib.deflateRawSync(entry.data, { level: zlib.constants.Z_BEST_COMPRESSION });
      if (deflated.length < uncompressedSize) {
        method = 8;
        payload = deflated;
      }
    }
    const compressedSize = payload.length;
    const versionNeeded = method === 8 ? 20 : 10;

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(LFH_SIG, 0);
    lfh.writeUInt16LE(versionNeeded, 4);
    lfh.writeUInt16LE(UTF8_FLAG, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(dosTime, 10);
    lfh.writeUInt16LE(dosDate, 12);
    lfh.writeUInt32LE(entryCrc, 14);
    lfh.writeUInt32LE(compressedSize, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28); // extra length = 0
    nameBuf.copy(lfh, 30);

    const lfhOffset = offset;
    localChunks.push(lfh, payload);
    offset += lfh.length + payload.length;

    if (offset >= 0xffffffff) {
      throw new Error('E_ZIP64_FORBIDDEN: Archive offset exceeds non-ZIP64 4 GiB limit.');
    }

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(CDH_SIG, 0);
    cdh.writeUInt16LE(20, 4); // version made by 2.0 (FAT/standard)
    cdh.writeUInt16LE(versionNeeded, 6);
    cdh.writeUInt16LE(UTF8_FLAG, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(dosTime, 12);
    cdh.writeUInt16LE(dosDate, 14);
    cdh.writeUInt32LE(entryCrc, 16);
    cdh.writeUInt32LE(compressedSize, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30); // extra length = 0
    cdh.writeUInt16LE(0, 32); // file comment length = 0
    cdh.writeUInt16LE(0, 34); // disk number start = 0
    cdh.writeUInt16LE(0, 36); // internal file attrs = 0
    cdh.writeUInt32LE(0, 38); // external file attrs = 0
    cdh.writeUInt32LE(lfhOffset, 42);
    nameBuf.copy(cdh, 46);
    cdChunks.push(cdh);
  }

  const cdOffset = offset;
  const cdSize = cdChunks.reduce((acc, c) => acc + c.length, 0);
  if (cdSize >= 0xffffffff || cdOffset + cdSize >= 0xffffffff) {
    throw new Error('E_ZIP64_FORBIDDEN: Central Directory exceeds non-ZIP64 bounds.');
  }

  // End of Central Directory Record (exact 22 bytes, comment length = 0)
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4); // number of this disk
  eocd.writeUInt16LE(0, 6); // disk where CD starts
  eocd.writeUInt16LE(normalized.length, 8);
  eocd.writeUInt16LE(normalized.length, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length = 0

  return Buffer.concat([...localChunks, ...cdChunks, eocd]);
}

function hasZip64ExtraField(extraBuf) {
  let pos = 0;
  while (pos + 4 <= extraBuf.length) {
    const headerId = extraBuf.readUInt16LE(pos);
    const dataSize = extraBuf.readUInt16LE(pos + 2);
    if (headerId === ZIP64_EXTRA_ID) return true;
    pos += 4 + dataSize;
  }
  return false;
}

/**
 * Strict ZIP preflight validator & extractor:
 * - Rejects ZIP64 EOCD / Locator / 0xFFFF / 0xFFFFFFFF sentinels / 0x0001 extra tag
 * - Requires EOCD comment length === 0 and exact EOCD at buffer tail (`len - 22`)
 * - Rejects Unix symlink entries (`S_IFLNK` in external file attributes)
 * - Enforces entry & total uncompressed size caps (ZIP bomb defense)
 * - Verifies Central Directory <-> Local File Header exact parity
 * - Decompresses and verifies CRC-32 and uncompressed sizes
 * - Optional deterministic timestamp check
 */
export function preflightZip(rawBuffer, options = {}) {
  const errors = [];
  const buf = Buffer.isBuffer(rawBuffer)
    ? rawBuffer
    : rawBuffer instanceof Uint8Array
      ? Buffer.from(rawBuffer)
      : null;

  if (!buf || buf.length < 22) {
    return {
      ok: false,
      code: 'E_ZIP_TOO_SMALL',
      errors: ['ZIP 버퍼가 비어 있거나 최소 EOCD 크기(22B)보다 작습니다.'],
      entries: [],
    };
  }

  const maxEntryBytes =
    typeof options.maxEntryBytes === 'number' && options.maxEntryBytes > 0
      ? options.maxEntryBytes
      : DEFAULT_MAX_ENTRY_BYTES;
  const maxTotalBytes =
    typeof options.maxTotalBytes === 'number' && options.maxTotalBytes > 0
      ? options.maxTotalBytes
      : DEFAULT_MAX_TOTAL_BYTES;

  // Scan tail for any EOCD with non-zero comment or ZIP64 structures
  const scanStart = Math.max(0, buf.length - 65557);
  for (let pos = buf.length - 20; pos >= scanStart; pos -= 1) {
    const sig = buf.readUInt32LE(pos);
    if (sig === ZIP64_EOCD_SIG || sig === ZIP64_LOCATOR_SIG) {
      errors.push('ZIP64 아카이브는 허용되지 않습니다 (비-ZIP64 필수).');
      break;
    }
  }

  const eocdOffset = buf.length - 22;
  if (buf.readUInt32LE(eocdOffset) !== EOCD_SIG) {
    // Check if there is an EOCD earlier with a non-zero comment
    let foundCommentedEocd = false;
    for (let pos = buf.length - 23; pos >= scanStart; pos -= 1) {
      if (buf.readUInt32LE(pos) === EOCD_SIG) {
        const commentLen = buf.readUInt16LE(pos + 20);
        if (pos + 22 + commentLen === buf.length && commentLen > 0) {
          foundCommentedEocd = true;
          errors.push(`EOCD 코멘트 길이는 반드시 0이어야 합니다 (감지됨: ${commentLen}B).`);
          break;
        }
      }
    }
    if (!foundCommentedEocd) {
      errors.push('정확한 파일 끝(len - 22)에서 유효한 EOCD 시그니처를 찾을 수 없습니다.');
    }
    return { ok: false, code: 'E_ZIP_BAD_EOCD', errors, entries: [] };
  }

  const diskNum = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const commentLen = buf.readUInt16LE(eocdOffset + 20);

  if (commentLen !== 0) {
    errors.push(`EOCD 코멘트 길이가 0이 아닙니다 (${commentLen}).`);
  }
  if (diskNum !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    errors.push('멀티 디스크 ZIP 아카이브는 허용되지 않습니다.');
  }
  if (
    diskNum === 0xffff ||
    cdStartDisk === 0xffff ||
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    errors.push('ZIP64 센티넬 값(0xFFFF/0xFFFFFFFF)이 감지되었습니다.');
  }
  if (totalEntries === 0) {
    errors.push('ZIP 아카이브에 엔트리가 없습니다.');
  }
  if (cdOffset + cdSize !== eocdOffset) {
    errors.push(
      `EOCD 오프셋 불일치: cdOffset(${cdOffset}) + cdSize(${cdSize}) !== eocdOffset(${eocdOffset}).`
    );
  }

  if (errors.length > 0) {
    return { ok: false, code: 'E_ZIP_HEADER_INVALID', errors, entries: [] };
  }

  const parsedEntries = [];
  const seenPaths = new Set();
  let cdCursor = cdOffset;
  let totalUncompressedBytes = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (cdCursor + 46 > eocdOffset) {
      errors.push(`Central Directory 엔트리 #${i}가 범위를 벗어났습니다.`);
      break;
    }
    if (buf.readUInt32LE(cdCursor) !== CDH_SIG) {
      errors.push(`Central Directory 엔트리 #${i} 시그니처가 손상되었습니다.`);
      break;
    }

    const versionNeeded = buf.readUInt16LE(cdCursor + 6);
    const flags = buf.readUInt16LE(cdCursor + 8);
    const method = buf.readUInt16LE(cdCursor + 10);
    const dosTime = buf.readUInt16LE(cdCursor + 12);
    const dosDate = buf.readUInt16LE(cdCursor + 14);
    const expectedCrc = buf.readUInt32LE(cdCursor + 16);
    const compSize = buf.readUInt32LE(cdCursor + 20);
    const uncompSize = buf.readUInt32LE(cdCursor + 24);
    const nameLen = buf.readUInt16LE(cdCursor + 28);
    const extraLen = buf.readUInt16LE(cdCursor + 30);
    const fileCommentLen = buf.readUInt16LE(cdCursor + 32);
    const entryDisk = buf.readUInt16LE(cdCursor + 34);
    const externalFileAttrs = buf.readUInt32LE(cdCursor + 38);
    const lfhOffset = buf.readUInt32LE(cdCursor + 42);

    if (
      compSize === 0xffffffff ||
      uncompSize === 0xffffffff ||
      lfhOffset === 0xffffffff ||
      entryDisk === 0xffff
    ) {
      errors.push(`엔트리 #${i}에서 ZIP64 필드가 감지되었습니다.`);
    }
    if ((flags & 0x0008) !== 0) {
      errors.push(`엔트리 #${i}: Data descriptor(bit 3) 스트리밍 플래그는 허용되지 않습니다.`);
    }
    if ((flags & 0x0001) !== 0) {
      errors.push(`엔트리 #${i}: 암호화된 ZIP 엔트리는 허용되지 않습니다.`);
    }

    const headerEnd = cdCursor + 46 + nameLen + extraLen + fileCommentLen;
    if (headerEnd > eocdOffset) {
      errors.push(`Central Directory 엔트리 #${i} 가변 필드가 CD 끝을 초과합니다.`);
      break;
    }

    const cdNameBuf = buf.subarray(cdCursor + 46, cdCursor + 46 + nameLen);
    const entryPath = cdNameBuf.toString('utf8');
    const cdExtraBuf = buf.subarray(cdCursor + 46 + nameLen, cdCursor + 46 + nameLen + extraLen);
    if (hasZip64ExtraField(cdExtraBuf)) {
      errors.push(`엔트리 "${entryPath}": Central Directory에 ZIP64 extra field(0x0001)가 있습니다.`);
    }
    const unixMode = (externalFileAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE) {
      errors.push(`엔트리 "${entryPath}": 심볼릭 링크(symlink) ZIP 엔트리는 허용되지 않습니다.`);
    }
    if (options.requireZeroComment !== false && fileCommentLen !== 0) {
      errors.push(`엔트리 "${entryPath}": 파일 코멘트 길이는 0이어야 합니다.`);
    }
    if (isUnsafeZipPath(entryPath)) {
      errors.push(`안전하지 않은 ZIP 엔트리 경로: "${entryPath}".`);
    }
    if (seenPaths.has(entryPath)) {
      errors.push(`중복된 ZIP 엔트리 경로: "${entryPath}".`);
    }
    seenPaths.add(entryPath);

    if (options.requireDeterministicTimestamp) {
      const wantDate = options.dosDate ?? DETERMINISTIC_DOS_DATE;
      const wantTime = options.dosTime ?? DETERMINISTIC_DOS_TIME;
      if (dosDate !== wantDate || dosTime !== wantTime) {
        errors.push(
          `엔트리 "${entryPath}": 결정적 타임스탬프 불일치 (got date=0x${dosDate.toString(16)}, time=0x${dosTime.toString(16)}).`
        );
      }
    }

    // Verify matching Local File Header
    if (lfhOffset + 30 > cdOffset) {
      errors.push(`엔트리 "${entryPath}": LFH 오프셋(${lfhOffset})이 유효 범위를 벗어났습니다.`);
      cdCursor = headerEnd;
      continue;
    }
    if (buf.readUInt32LE(lfhOffset) !== LFH_SIG) {
      errors.push(`엔트리 "${entryPath}": LFH 시그니처가 일치하지 않습니다.`);
      cdCursor = headerEnd;
      continue;
    }

    const lfhVersion = buf.readUInt16LE(lfhOffset + 4);
    const lfhFlags = buf.readUInt16LE(lfhOffset + 6);
    const lfhMethod = buf.readUInt16LE(lfhOffset + 8);
    const lfhTime = buf.readUInt16LE(lfhOffset + 10);
    const lfhDate = buf.readUInt16LE(lfhOffset + 12);
    const lfhCrc = buf.readUInt32LE(lfhOffset + 14);
    const lfhCompSize = buf.readUInt32LE(lfhOffset + 18);
    const lfhUncompSize = buf.readUInt32LE(lfhOffset + 22);
    const lfhNameLen = buf.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = buf.readUInt16LE(lfhOffset + 28);

    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + lfhCompSize;
    if (dataEnd > cdOffset) {
      errors.push(`엔트리 "${entryPath}": LFH 데이터가 Central Directory 영역을 침범합니다.`);
      cdCursor = headerEnd;
      continue;
    }

    const lfhNameBuf = buf.subarray(lfhOffset + 30, lfhOffset + 30 + lfhNameLen);
    const lfhExtraBuf = buf.subarray(lfhOffset + 30 + lfhNameLen, dataStart);
    if (hasZip64ExtraField(lfhExtraBuf)) {
      errors.push(`엔트리 "${entryPath}": LFH에 ZIP64 extra field(0x0001)가 있습니다.`);
    }

    if (
      lfhVersion !== versionNeeded ||
      lfhFlags !== flags ||
      lfhMethod !== method ||
      lfhTime !== dosTime ||
      lfhDate !== dosDate ||
      lfhCrc !== expectedCrc ||
      lfhCompSize !== compSize ||
      lfhUncompSize !== uncompSize ||
      !lfhNameBuf.equals(cdNameBuf)
    ) {
      errors.push(`엔트리 "${entryPath}": LFH와 Central Directory 메타데이터가 일치하지 않습니다.`);
    }

    if (uncompSize > maxEntryBytes) {
      errors.push(
        `엔트리 "${entryPath}": 압축 해제 크기(${uncompSize}B)가 단일 엔트리 상한(${maxEntryBytes}B)을 초과합니다.`
      );
      cdCursor = headerEnd;
      continue;
    }

    const compData = buf.subarray(dataStart, dataEnd);
    let data = null;
    try {
      if (method === 0) {
        data = Buffer.from(compData);
      } else if (method === 8) {
        data = zlib.inflateRawSync(compData, { maxOutputLength: maxEntryBytes + 1 });
        if (data.length > maxEntryBytes) {
          errors.push(
            `엔트리 "${entryPath}": 실제 압축 해제 크기가 단일 엔트리 상한(${maxEntryBytes}B)을 초과합니다.`
          );
          data = null;
        }
      } else {
        errors.push(`엔트리 "${entryPath}": 지원하지 않는 압축 방식(method=${method})입니다.`);
      }
    } catch (err) {
      errors.push(`엔트리 "${entryPath}": 압축 해제 실패 (${err.message}).`);
    }

    if (data) {
      totalUncompressedBytes += data.length;
      if (totalUncompressedBytes > maxTotalBytes) {
        errors.push(
          `엔트리 "${entryPath}": 아카이브 전체 압축 해제 크기(${totalUncompressedBytes}B)가 상한(${maxTotalBytes}B)을 초과합니다.`
        );
      }
      if (data.length !== uncompSize) {
        errors.push(
          `엔트리 "${entryPath}": 압축 해제 크기 불일치 (expected ${uncompSize}, actual ${data.length}).`
        );
      }
      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) {
        errors.push(
          `엔트리 "${entryPath}": CRC-32 불일치 (expected 0x${expectedCrc.toString(16)}, actual 0x${actualCrc.toString(16)}).`
        );
      }
    }

    parsedEntries.push({
      path: entryPath,
      method,
      dosDate,
      dosTime,
      crc32: expectedCrc,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      lfhOffset,
      dataEnd,
      data: data ?? Buffer.alloc(0),
    });

    cdCursor = headerEnd;
  }

  if (cdCursor !== eocdOffset) {
    errors.push(`Central Directory 끝(${cdCursor})이 EOCD 시작(${eocdOffset})과 일치하지 않습니다.`);
  }

  // Verify contiguous local entries from offset 0 to cdOffset
  if (errors.length === 0 && parsedEntries.length > 0) {
    const byOffset = [...parsedEntries].sort((a, b) => a.lfhOffset - b.lfhOffset);
    let expectedOffset = 0;
    for (const item of byOffset) {
      if (item.lfhOffset !== expectedOffset) {
        errors.push(
          `LFH 연속성 위반 ("${item.path}"): expected offset ${expectedOffset}, got ${item.lfhOffset}.`
        );
        break;
      }
      expectedOffset = item.dataEnd;
    }
    if (expectedOffset !== cdOffset) {
      errors.push(`마지막 LFH 데이터 끝(${expectedOffset})이 cdOffset(${cdOffset})과 일치하지 않습니다.`);
    }
  }

  return {
    ok: errors.length === 0,
    code: errors.length === 0 ? 'OK' : 'E_ZIP_PREFLIGHT_FAILED',
    errors,
    eocdOffset,
    cdOffset,
    cdSize,
    entryCount: parsedEntries.length,
    entries: parsedEntries,
  };
}

export function readZipEntries(rawBuffer, options = {}) {
  const res = preflightZip(rawBuffer, options);
  if (!res.ok) {
    throw new Error(`${res.code}: ${res.errors.join(' | ')}`);
  }
  return res.entries;
}
