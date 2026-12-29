import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

const UTF8_FLAG = 0x0800;
const CRC_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  CRC_TABLE[i] = c >>> 0;
}

export function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const year = Math.max(1980, date.getFullYear());
  const dosTime = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
  const dosDate = ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate();
  return { dosTime, dosDate };
}

function checkEntryPath(name, paths) {
  // 同时按 Windows 和 POSIX 的路径规则拒绝绝对路径、盘符、空段和回退段。
  const parts = name.replace(/\/$/, '').split('/');
  if (/[\\:\0]/.test(name) || parts.some(part => !part || /[. ]$/.test(part))) {
    throw new Error('拒绝不安全的 ZIP 路径：' + name);
  }
  if (!paths) return;
  // 子项可先于目录条目出现，但隐式父目录也必须保持相同的大小写和类型。
  for (const [i, part] of parts.entries()) {
    const last = i === parts.length - 1;
    const directory = !last || name.endsWith('/');
    const key = part.toLowerCase();
    let entry = paths.get(key);
    if (!entry) {
      entry = { part, children: directory ? new Map() : undefined, explicit: false };
      paths.set(key, entry);
    } else if (entry.part !== part || !entry.children || !directory || last && entry.explicit) {
      throw new Error('ZIP 路径重复或冲突：' + name);
    }
    if (last) entry.explicit = true;
    paths = entry.children;
  }
}

function rejectLink(file) {
  if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error('拒绝 ZIP 文件或目录链接：' + file);
  }
}

export function createUtf8Zip(baseDir, folderName, zipPath) {
  const records = [];
  const paths = new Map();
  const chunks = [];
  let offset = 0;
  checkEntryPath(folderName);
  let folder = baseDir;
  for (const part of folderName.split('/')) {
    rejectLink(folder);
    folder = path.join(folder, part);
  }

  function addEntry(relName, isDir, data, mtime) {
    checkEntryPath(relName, paths);
    const nameBuf = Buffer.from(relName, 'utf8');
    const compressed = isDir ? Buffer.alloc(0) : deflateRawSync(data);
    const method = isDir ? 0 : 8;
    const crc = isDir ? 0 : crc32(data);
    const { dosTime, dosDate } = dosDateTime(mtime);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, nameBuf, compressed);
    records.push({ nameBuf, method, dosTime, dosDate, crc, compSize: compressed.length, size: data.length, offset, isDir });
    offset += local.length + nameBuf.length + compressed.length;
  }

  function walk(absDir, relPrefix) {
    const stat = fs.lstatSync(absDir);
    if (stat.isSymbolicLink()) throw new Error(`拒绝打包链接：${absDir}`);
    addEntry(relPrefix + '/', true, Buffer.alloc(0), stat.mtime);
    const items = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const item of items) {
      const full = path.join(absDir, item.name);
      const rel = relPrefix + '/' + item.name;
      if (item.isSymbolicLink()) throw new Error(`拒绝打包链接：${full}`);
      if (item.isDirectory()) walk(full, rel);
      else if (item.isFile()) {
        const fstat = fs.lstatSync(full);
        addEntry(rel, false, fs.readFileSync(full), fstat.mtime);
      } else throw new Error(`拒绝打包特殊文件：${full}`);
    }
  }

  walk(folder, folderName);
  if (records.length >= 0xffff) throw new Error('归档条目数超过标准 ZIP 上限。');
  const cdStart = offset;
  for (const r of records) {
    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(UTF8_FLAG, 8);
    cd.writeUInt16LE(r.method, 10);
    cd.writeUInt16LE(r.dosTime, 12);
    cd.writeUInt16LE(r.dosDate, 14);
    cd.writeUInt32LE(r.crc, 16);
    cd.writeUInt32LE(r.compSize, 20);
    cd.writeUInt32LE(r.size, 24);
    cd.writeUInt16LE(r.nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(r.isDir ? 0x10 : 0, 38);
    cd.writeUInt32LE(r.offset, 42);
    chunks.push(cd, r.nameBuf);
    offset += cd.length + r.nameBuf.length;
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(records.length, 8);
  eocd.writeUInt16LE(records.length, 10);
  eocd.writeUInt32LE(offset - cdStart, 12);
  eocd.writeUInt32LE(cdStart, 16);
  eocd.writeUInt16LE(0, 20);
  chunks.push(eocd);
  rejectLink(zipPath);
  fs.writeFileSync(zipPath, Buffer.concat(chunks));
}

export function parseZipEntries(zipPath) {
  rejectLink(zipPath);
  const buf = fs.readFileSync(zipPath);
  let eocd = -1, count, cdStart;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) !== 0x06054b50 || i + 22 + buf.readUInt16LE(i + 20) !== buf.length) continue;
    count = buf.readUInt16LE(i + 10);
    cdStart = buf.readUInt32LE(i + 16);
    // 注释内也可能有签名，只接受与单卷中心目录相符的候选。
    if (buf.readUInt32LE(i + 4) !== 0 || buf.readUInt16LE(i + 8) !== count || count === 0xffff
        || cdStart + buf.readUInt32LE(i + 12) !== i
        || count && (cdStart + 46 > i || buf.readUInt32LE(cdStart) !== 0x02014b50)) continue;
    eocd = i;
    break;
  }
  if (eocd < 0) throw new Error('ZIP EOCD 缺失、截断或中心目录无效：' + zipPath);

  const entries = [];
  const paths = new Map();
  let pos = cdStart;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > eocd || buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('ZIP 中心目录头损坏。');
    const flags = buf.readUInt16LE(pos + 8);
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const size = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const nameEnd = pos + 46 + nameLen;
    const next = nameEnd + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
    if (next > eocd || buf.readUInt16LE(pos + 34) !== 0) throw new Error('ZIP 中心目录条目越界或分卷。');
    const nameBuf = buf.subarray(pos + 46, nameEnd);
    if (!isUtf8(nameBuf)) throw new Error('ZIP 文件名必须是 UTF-8。');
    const name = nameBuf.toString('utf8');
    checkEntryPath(name, paths);
    const attributes = buf.readUInt32LE(pos + 38);
    if ((attributes >>> 28) === 0xa || (attributes & 0x400)) throw new Error('拒绝 ZIP 链接：' + name);
    if (!name.endsWith('/') && ((attributes & 0x10) !== 0 || (attributes >>> 28) === 0x4)) {
      throw new Error('ZIP 文件名与目录属性矛盾：' + name);
    }
    if (method !== 0 && method !== 8) throw new Error('不支持的 ZIP 压缩方式：' + method);
    if (flags & ~(UTF8_FLAG | 0x06 | 0x08)) throw new Error('不支持的 ZIP 标志：' + name);
    if ((method === 0 && compSize !== size) || (name.endsWith('/') && size !== 0)) {
      throw new Error('ZIP 条目长度不符：' + name);
    }

    const localOffset = buf.readUInt32LE(pos + 42);
    if (localOffset + 30 > cdStart || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error('ZIP 本地文件头损坏：' + name);
    }
    const localNameEnd = localOffset + 30 + buf.readUInt16LE(localOffset + 26);
    const dataStart = localNameEnd + buf.readUInt16LE(localOffset + 28);
    if (dataStart > cdStart) throw new Error('ZIP 本地文件头越界：' + name);
    if (!buf.subarray(localOffset + 30, localNameEnd).equals(nameBuf)) throw new Error('ZIP 本地文件名不一致：' + name);
    if (buf.readUInt16LE(localOffset + 6) !== flags || buf.readUInt16LE(localOffset + 8) !== method) {
      throw new Error('ZIP 本地压缩方式或标志不一致：' + name);
    }
    const localCrc = buf.readUInt32LE(localOffset + 14);
    const localCompSize = buf.readUInt32LE(localOffset + 18);
    const localSize = buf.readUInt32LE(localOffset + 22);
    const descriptor = (flags & 0x08) !== 0;
    if (!descriptor || localCrc || localCompSize || localSize) {
      if (localCrc !== crc) throw new Error('ZIP 本地 CRC32 不一致：' + name);
      if (localCompSize !== compSize || localSize !== size) throw new Error('ZIP 本地长度不一致：' + name);
    }
    entries.push({ name, method, crc, compSize, size, localOffset, dataStart, descriptor });
    pos = next;
  }
  if (pos !== eocd) throw new Error('ZIP 中心目录长度或条目数不符。');

  // 中心目录顺序未必等于本地头顺序，压缩数据不能跨入下一条目或中心目录。
  let limit = cdStart;
  for (const entry of [...entries].sort((a, b) => b.localOffset - a.localOffset)) {
    const end = entry.dataStart + entry.compSize;
    if (end > limit) throw new Error('ZIP 压缩数据越界：' + entry.name);
    if (entry.descriptor) {
      // 标准描述符可省略签名，且无签名时 CRC 本身也可能恰好等于签名。
      const matches = offset => offset + 12 <= limit && buf.readUInt32LE(offset) === entry.crc
        && buf.readUInt32LE(offset + 4) === entry.compSize && buf.readUInt32LE(offset + 8) === entry.size;
      if (!matches(end) && !(end + 16 <= limit && buf.readUInt32LE(end) === 0x08074b50 && matches(end + 4))) {
        throw new Error('ZIP 数据描述符越界或与中心目录不符：' + entry.name);
      }
    }
    limit = entry.localOffset;
  }
  return { buf, entries };
}

export function listZipEntries(zipPath) {
  return new Set(parseZipEntries(zipPath).entries.map(e => e.name));
}

function entryContent(buf, { name, dataStart, compSize, size, method, crc }) {
  const raw = buf.subarray(dataStart, dataStart + compSize);
  let content = raw;
  if (method === 8) {
    let result;
    try {
      result = inflateRawSync(raw, { info: true, maxOutputLength: Math.max(1, size) });
    } catch (cause) {
      throw new Error('ZIP deflate 数据截断、损坏或超出声明长度：' + name, { cause });
    }
    if (result.engine.bytesWritten !== compSize) throw new Error('ZIP 压缩长度不符：' + name);
    content = result.buffer;
  }
  if (content.length !== size) throw new Error('ZIP 解压长度不符：' + name);
  if (crc32(content) !== crc) throw new Error('ZIP 内容 CRC32 校验失败：' + name);
  return content;
}

export function extractUtf8Zip(zipPath, targetDir) {
  const { buf, entries } = parseZipEntries(zipPath);
  const root = path.resolve(targetDir);
  fs.mkdirSync(root, { recursive: true });
  if (!fs.lstatSync(root).isDirectory()) throw new Error('拒绝解压到链接：' + root);
  for (const entry of entries) {
    const content = entryContent(buf, entry);
    const parts = entry.name.split('/');
    const file = parts.pop();
    let dir = root;
    for (const part of parts) {
      dir = path.join(dir, part);
      const stat = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (!stat) fs.mkdirSync(dir);
      else if (!stat.isDirectory()) throw new Error('拒绝经由链接或非目录解压：' + dir);
    }
    if (file) fs.writeFileSync(path.join(dir, file), content, { flag: 'wx' });
  }
}
