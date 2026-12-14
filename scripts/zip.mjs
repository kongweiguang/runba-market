// @author kongweiguang

import { inflateRawSync } from 'node:zlib';
import { checkRelativePath, validateManifest } from '../../runba/sdk/src/index.ts';
import { MarketError } from './errors.mjs';

/** ZIP 自身体积上限与目录 schema 的下载大小上限一致，避免先读入超限包。 */
export const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024;
/** 解压后的单文件上限；入口 Bundle、图标和本地化资源都不应接近该值。 */
export const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
/** 解压后总大小上限，防压缩炸弹与无界内存占用。 */
export const MAX_UNCOMPRESSED_TOTAL = 128 * 1024 * 1024;
/** 包内条目数量上限，防止用大量空条目拖垮预检。 */
export const MAX_ZIP_ENTRIES = 2048;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const ALLOWED_FLAGS = 0x0006 | 0x0008 | 0x0800;
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

/** 计算标准 ZIP CRC-32；解压后必须与目录记录一致，防止损坏条目被当作有效资产。 */
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  }
  return (value ^ 0xffffffff) >>> 0;
}

/**
 * 解析 .runba 包并校验清单与文件边界。
 * 为什么自己解析 ZIP 而不是调用外部工具：预检必须在无第三方依赖、无子进程的
 * Node 24 中失败关闭，同时拒绝路径穿越、加密、ZIP64、符号链接、重复条目、
 * 本地/中央目录不一致和超限解压；只接受根部 plugin.json 与契约允许的目录。
 */
export function readRunbaArchive(input, { source = '<archive>' } = {}) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (bytes.length === 0) throw invalidZip(source, '包为空');
  if (bytes.length > MAX_ARCHIVE_BYTES) throw invalidZip(source, `包超过 ${MAX_ARCHIVE_BYTES} 字节上限`);
  if (bytes.length < 22) throw invalidZip(source, '缺少 ZIP 结束记录');

  const eocd = findEocd(bytes, source);
  const diskNumber = bytes.readUInt16LE(eocd + 4);
  const centralDisk = bytes.readUInt16LE(eocd + 6);
  const entriesOnDisk = bytes.readUInt16LE(eocd + 8);
  const totalEntries = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== totalEntries) {
    throw invalidZip(source, '不支持分卷 ZIP');
  }
  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw invalidZip(source, '不支持 ZIP64');
  }
  if (totalEntries === 0 || totalEntries > MAX_ZIP_ENTRIES) {
    throw invalidZip(source, `条目数量超出范围 1..${MAX_ZIP_ENTRIES}`);
  }
  if (centralOffset + centralSize !== eocd) throw invalidZip(source, '中央目录与结束记录边界不一致');

  const byName = new Map();
  const ranges = [];
  let totalUncompressed = 0;
  let offset = centralOffset;
  for (let index = 0; index < totalEntries; index += 1) {
    requireRange(bytes, offset, 46, eocd, source, '中央目录头越界');
    if (bytes.readUInt32LE(offset) !== CENTRAL_SIGNATURE) throw invalidZip(source, `第 ${index + 1} 个中央目录头签名错误`);
    const flags = bytes.readUInt16LE(offset + 8);
    const method = bytes.readUInt16LE(offset + 10);
    const crc = bytes.readUInt32LE(offset + 16);
    const compressedSize = bytes.readUInt32LE(offset + 20);
    const uncompressedSize = bytes.readUInt32LE(offset + 24);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const extraLength = bytes.readUInt16LE(offset + 30);
    const commentLength = bytes.readUInt16LE(offset + 32);
    const diskStart = bytes.readUInt16LE(offset + 34);
    const externalAttributes = bytes.readUInt32LE(offset + 38);
    const localOffset = bytes.readUInt32LE(offset + 42);
    const next = offset + 46 + nameLength + extraLength + commentLength;
    requireRange(bytes, offset, next - offset, eocd + 22 + bytes.readUInt16LE(eocd + 20), source, '中央目录条目越界');
    if ((flags & ~ALLOWED_FLAGS) !== 0) throw invalidZip(source, '使用了加密或其他不受支持的 ZIP 标志');
    if (method !== 0 && method !== 8) throw invalidZip(source, `不支持的压缩方法 ${method}`);
    if (diskStart !== 0) throw invalidZip(source, '条目引用了其他分卷');
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localOffset === 0xffffffff) {
      throw invalidZip(source, '不支持 ZIP64 条目');
    }
    if (compressedSize > MAX_ARCHIVE_BYTES || uncompressedSize > MAX_ENTRY_BYTES) {
      throw invalidZip(source, '条目大小超过上限');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_UNCOMPRESSED_TOTAL) throw invalidZip(source, '解压后总大小超过上限');
    if (method === 0 && compressedSize !== uncompressedSize) {
      throw invalidZip(source, '存储方式条目压缩前后大小不一致');
    }
    const nameBytes = bytes.subarray(offset + 46, offset + 46 + nameLength);
    const extraBytes = bytes.subarray(offset + 46 + nameLength, offset + 46 + nameLength + extraLength);
    assertNoZip64Extra(extraBytes, source);
    let name;
    try {
      name = utf8Strict.decode(nameBytes);
    } catch {
      throw invalidZip(source, '条目名不是合法 UTF-8');
    }
    validateEntryName(name, source);
    if (byName.has(name)) throw invalidZip(source, `重复条目 ${name}`);
    const isDir = name.endsWith('/');
    const base = isDir ? name.slice(0, -1) : name;
    if (!isAllowedEntry(base, isDir)) throw invalidZip(source, `包内路径不在允许范围：${name}`);
    if (isDir && (compressedSize !== 0 || uncompressedSize !== 0 || crc !== 0)) {
      throw invalidZip(source, `目录条目不应携带数据：${name}`);
    }
    assertExternalType(externalAttributes, isDir, name, source);

    requireRange(bytes, localOffset, 30, centralOffset, source, `本地文件头越界：${name}`);
    if (bytes.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) throw invalidZip(source, `本地文件头签名错误：${name}`);
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localCrc = bytes.readUInt32LE(localOffset + 14);
    const localCompressed = bytes.readUInt32LE(localOffset + 18);
    const localUncompressed = bytes.readUInt32LE(localOffset + 22);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    requireRange(bytes, localOffset + 30, localNameLength + localExtraLength, centralOffset, source, `本地文件头扩展区越界：${name}`);
    const localNameBytes = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (!localNameBytes.equals(nameBytes)) throw invalidZip(source, `本地与中央目录文件名不一致：${name}`);
    const localExtra = bytes.subarray(localOffset + 30 + localNameLength, dataStart);
    assertNoZip64Extra(localExtra, source);
    if (localFlags !== flags || localMethod !== method) throw invalidZip(source, `本地与中央目录标志或压缩方法不一致：${name}`);
    const hasDescriptor = (flags & 0x0008) !== 0;
    if (!hasDescriptor) {
      if (localCrc !== crc || localCompressed !== compressedSize || localUncompressed !== uncompressedSize) {
        throw invalidZip(source, `本地与中央目录大小或 CRC 不一致：${name}`);
      }
    } else {
      for (const [localValue, centralValue, field] of [
        [localCrc, crc, 'CRC'],
        [localCompressed, compressedSize, '压缩大小'],
        [localUncompressed, uncompressedSize, '解压大小'],
      ]) {
        if (localValue !== 0 && localValue !== centralValue) {
          throw invalidZip(source, `本地与中央目录${field}不一致：${name}`);
        }
      }
    }
    const dataEnd = dataStart + compressedSize;
    requireRange(bytes, dataStart, compressedSize, centralOffset, source, `条目数据越界：${name}`);
    ranges.push({ start: localOffset, end: dataEnd, name });
    byName.set(name, {
      name,
      base,
      isDir,
      flags,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      dataStart,
      dataEnd,
      nameBytes,
    });
    offset = next;
  }
  if (offset !== centralOffset + centralSize) throw invalidZip(source, '中央目录条目长度与记录不一致');

  ranges.sort((left, right) => left.start - right.start);
  let previousEnd = 0;
  for (const range of ranges) {
    if (range.start < previousEnd) throw invalidZip(source, `条目数据区域重叠：${range.name}`);
    previousEnd = range.end;
  }
  assertPathTree(byName, source);

  let pluginJsonBytes = null;
  for (const entry of byName.values()) {
    if (entry.isDir) continue;
    const content = extractEntry(bytes, entry, source);
    if (entry.base === 'plugin.json') pluginJsonBytes = content;
  }
  if (pluginJsonBytes === null) throw invalidZip(source, '根部缺少 plugin.json');

  const manifest = parseManifest(pluginJsonBytes, source);
  for (const field of ['entry', 'instantEntry', 'icon']) {
    const referenced = manifest[field];
    if (referenced === undefined) continue;
    const target = byName.get(referenced);
    if (!target || target.isDir) {
      throw new MarketError('MANIFEST_INVALID', `${source}: manifest.${field} 指向的 ${referenced} 不在包内`);
    }
  }
  if (manifest.icon !== undefined) assertIconMagic(extractEntry(bytes, byName.get(manifest.icon), source), manifest.icon, source);
  return Object.freeze({
    manifest,
    entries: byName,
    fileCount: [...byName.values()].filter((entry) => !entry.isDir).length,
    archiveSize: bytes.length,
  });
}

/** 统一包装 ZIP 结构错误并携带资产来源，便于定位登记版本。 */
function invalidZip(source, message) {
  return new MarketError('ZIP_INVALID', `${source}: ${message}`);
}

/** 从文件尾部反向定位 EOCD，要求其注释长度正好结束在文件末尾，拒绝尾随垃圾。 */
function findEocd(bytes, source) {
  const minimum = Math.max(0, bytes.length - 22 - 0xffff);
  for (let position = bytes.length - 22; position >= minimum; position -= 1) {
    if (bytes.readUInt32LE(position) !== EOCD_SIGNATURE) continue;
    const commentLength = bytes.readUInt16LE(position + 20);
    if (position + 22 + commentLength === bytes.length) return position;
  }
  throw invalidZip(source, '未找到合法的 ZIP 结束记录');
}

/** 边界读取前的统一检查，避免越界偏移被 Buffer 静默截断后误判为合法。 */
function requireRange(bytes, offset, length, limit, source, message) {
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > limit || limit > bytes.length) {
    throw invalidZip(source, message);
  }
}

/** 拒绝 ZIP64 扩展字段，防止同一逻辑大小出现 32 位与 64 位两种解释。 */
function assertNoZip64Extra(extra, source) {
  let position = 0;
  while (position < extra.length) {
    if (position + 4 > extra.length) throw invalidZip(source, '扩展字段头不完整');
    const id = extra.readUInt16LE(position);
    const size = extra.readUInt16LE(position + 2);
    position += 4;
    if (position + size > extra.length) throw invalidZip(source, '扩展字段长度越界');
    if (id === 0x0001) throw invalidZip(source, '不支持 ZIP64 扩展字段');
    position += size;
  }
}

/** 条目名沿用 SDK 的包内相对路径规则，再拒绝反斜杠、BOM 和 NUL。 */
function validateEntryName(name, source) {
  if (name.length === 0 || name.includes('\\') || name.includes('\uFEFF') || name.includes('\0')) {
    throw invalidZip(source, `条目名非法：${JSON.stringify(name)}`);
  }
  const base = name.endsWith('/') ? name.slice(0, -1) : name;
  const reason = checkRelativePath(base, 'asset');
  if (reason !== undefined) throw invalidZip(source, `条目名非法：${name}（${reason}）`);
}

/** 只允许契约列出的根文件与三个资源目录，避免插件包夹带未声明可执行内容。 */
function isAllowedEntry(base, isDir) {
  if (!isDir && (base === 'plugin.json' || base === 'README.md' || base === 'icon.png' || base === 'icon.webp')) return true;
  return base.startsWith('dist/') || base.startsWith('assets/') || base.startsWith('locales/')
    || (isDir && (base === 'dist' || base === 'assets' || base === 'locales'));
}

/** 拒绝符号链接与设备文件；Windows 创建的条目没有 Unix 模式高位时保持放行。 */
function assertExternalType(externalAttributes, isDir, name, source) {
  const mode = (externalAttributes >>> 16) & 0xffff;
  const type = mode & 0o170000;
  // Unix 模式高位无论主机标记为何都先拒绝符号链接与特殊文件，防止伪造 host 绕过。
  if (type === 0o120000) throw invalidZip(source, `不允许符号链接条目：${name}`);
  if (type !== 0 && type !== 0o100000 && type !== 0o040000) throw invalidZip(source, `不允许特殊文件条目：${name}`);
  if (isDir && type === 0o100000) throw invalidZip(source, `目录条目类型不一致：${name}`);
  if (!isDir && type === 0o040000) throw invalidZip(source, `文件条目类型不一致：${name}`);
}

/** 检查条目树冲突：同一路径不能同时是文件与目录，文件也不能作为其他条目的父目录。 */
function assertPathTree(byName, source) {
  const fileBases = new Set();
  const dirBases = new Set();
  for (const entry of byName.values()) {
    if (entry.isDir) dirBases.add(entry.base);
    else fileBases.add(entry.base);
  }
  for (const base of fileBases) {
    if (dirBases.has(base)) throw invalidZip(source, `路径同时为文件和目录：${base}`);
    let slash = base.indexOf('/');
    while (slash !== -1) {
      const prefix = base.slice(0, slash);
      if (fileBases.has(prefix)) throw invalidZip(source, `文件路径与父路径冲突：${base}`);
      slash = base.indexOf('/', slash + 1);
    }
  }
  for (const base of dirBases) {
    if (fileBases.has(base)) throw invalidZip(source, `目录与文件路径冲突：${base}`);
  }
}

/** 按目录记录的声明大小解压并校验 CRC，声明大小同时充当解压上限。 */
function extractEntry(bytes, entry, source) {
  if (entry.isDir) return Buffer.alloc(0);
  const raw = bytes.subarray(entry.dataStart, entry.dataEnd);
  let content;
  if (entry.method === 0) {
    content = raw;
  } else {
    try {
      content = inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
    } catch (error) {
      throw invalidZip(source, `条目解压失败 ${entry.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (content.length !== entry.uncompressedSize) throw invalidZip(source, `条目解压大小不符：${entry.name}`);
  if (crc32(content) !== entry.crc) throw invalidZip(source, `条目 CRC 不符：${entry.name}`);
  return content;
}

/** 严格解析根部 plugin.json，并复用 SDK 完整清单校验，不复制任何清单规则。 */
function parseManifest(bytes, source) {
  let text;
  try {
    text = utf8Strict.decode(bytes);
  } catch {
    throw new MarketError('MANIFEST_INVALID', `${source}: plugin.json 不是合法 UTF-8`);
  }
  if (text.charCodeAt(0) === 0xfeff) throw new MarketError('MANIFEST_INVALID', `${source}: plugin.json 不得包含 BOM`);
  let value;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new MarketError('MANIFEST_INVALID', `${source}: plugin.json 不是合法 JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const result = validateManifest(value);
  if (!result.ok) {
    const issues = result.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`).join('; ');
    throw new MarketError('MANIFEST_INVALID', `${source}: 清单校验失败：${issues}`);
  }
  return result.value;
}

/** 校验图标的真实文件头，防止扩展名为 png/webp 却夹带其他内容。 */
function assertIconMagic(bytes, path, source) {
  const png = bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const webp = bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  if (!png && !webp) throw new MarketError('MANIFEST_INVALID', `${source}: 图标 ${path} 不是 PNG 或 WebP`);
}
