import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { SetupError } from './errors';

export interface ExtractLimits {
  maxEntries: number;
  maxTotalBytes: number;
  maxEntryBytes: number;
}

export const DEFAULT_LIMITS: ExtractLimits = { maxEntries: 2000, maxTotalBytes: 500 * 1024 * 1024, maxEntryBytes: 200 * 1024 * 1024 };

const SIG_EOCD = 0x06054b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

let crcTable: Uint32Array | undefined;
export function crc32(buf: Buffer): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crcTable[n] = c >>> 0;
    }
  }
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function bad(msg: string): never {
  throw new SetupError('extract-failed', `The downloaded archive could not be unpacked safely: ${msg}`);
}

/** Validate an entry name. Returns the cleaned relative path segments. Exported for tests. */
export function safeEntryName(name: string): string[] {
  if (!name || name.includes('\0')) {
    bad('an entry has an invalid name');
  }
  if (name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    bad(`entry "${name.slice(0, 60)}" has an absolute or non-portable path`);
  }
  const parts = name.split('/').filter((p) => p !== '');
  if (!parts.length || parts.some((p) => p === '..' || p === '.')) {
    bad(`entry "${name.slice(0, 60)}" tries to leave the destination folder`);
  }
  if (parts.some((p) => /[<>:"|?*\u0000-\u001f]/.test(p) || /[. ]$/.test(p))) {
    bad(`entry "${name.slice(0, 60)}" has a name that is not valid on all platforms`);
  }
  return parts;
}

/**
 * Extract a ZIP produced by SecretShield's release build into `dest` (which must not exist yet).
 * Deliberately small and strict: only stored/deflate entries, no encryption, no ZIP64, no symlinks, no entry
 * escaping `dest`, no duplicate names, size/count limits, and every entry's CRC-32 and size are checked.
 */
export function extractZip(zipFile: string, dest: string, limits: ExtractLimits = DEFAULT_LIMITS): string[] {
  const fd = fs.openSync(zipFile, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size < 22) {
      bad('the file is too small to be a zip archive');
    }
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === SIG_EOCD) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) {
      bad('no end-of-archive record found');
    }
    const total = tail.readUInt16LE(eocd + 10);
    const cenSize = tail.readUInt32LE(eocd + 12);
    const cenOffset = tail.readUInt32LE(eocd + 16);
    if (total === 0xffff || cenSize === 0xffffffff || cenOffset === 0xffffffff) {
      bad('ZIP64 archives are not supported');
    }
    if (total > limits.maxEntries) {
      bad('the archive has too many entries');
    }
    if (cenOffset + cenSize > size) {
      bad('the central directory is out of range');
    }
    const cen = Buffer.alloc(cenSize);
    fs.readSync(fd, cen, 0, cenSize, cenOffset);

    interface Entry { parts: string[]; isDir: boolean; method: number; crc: number; csize: number; usize: number; offset: number }
    const entries: Entry[] = [];
    const seen = new Set<string>();
    let p = 0;
    let totalBytes = 0;
    for (let n = 0; n < total; n++) {
      if (p + 46 > cen.length || cen.readUInt32LE(p) !== SIG_CEN) {
        bad('the central directory is corrupt');
      }
      const flags = cen.readUInt16LE(p + 8);
      const method = cen.readUInt16LE(p + 10);
      const crc = cen.readUInt32LE(p + 16);
      const csize = cen.readUInt32LE(p + 20);
      const usize = cen.readUInt32LE(p + 24);
      const nameLen = cen.readUInt16LE(p + 28);
      const extraLen = cen.readUInt16LE(p + 30);
      const commentLen = cen.readUInt16LE(p + 32);
      const externalAttr = cen.readUInt32LE(p + 38);
      const offset = cen.readUInt32LE(p + 42);
      const rawName = cen.subarray(p + 46, p + 46 + nameLen).toString((flags & 0x800) !== 0 ? 'utf8' : 'latin1');
      p += 46 + nameLen + extraLen + commentLen;
      if (flags & 0x1 || flags & 0x40) {
        bad('encrypted entries are not supported');
      }
      if (csize === 0xffffffff || usize === 0xffffffff || offset === 0xffffffff) {
        bad('ZIP64 entries are not supported');
      }
      const mode = (externalAttr >>> 16) & 0xf000;
      if (mode === 0xa000) {
        bad(`entry "${rawName.slice(0, 60)}" is a symbolic link`);
      }
      const isDir = rawName.endsWith('/');
      const parts = safeEntryName(rawName);
      const key = parts.join('/').toLowerCase();
      if (seen.has(key)) {
        bad(`duplicate entry "${rawName.slice(0, 60)}"`);
      }
      seen.add(key);
      if (!isDir) {
        if (method !== 0 && method !== 8) {
          bad(`entry "${rawName.slice(0, 60)}" uses an unsupported compression method`);
        }
        if (usize > limits.maxEntryBytes) {
          bad('an entry is larger than allowed');
        }
        totalBytes += usize;
        if (totalBytes > limits.maxTotalBytes) {
          bad('the archive would expand to more than the allowed size');
        }
      }
      entries.push({ parts, isDir, method, crc, csize, usize, offset });
    }

    fs.mkdirSync(dest, { recursive: false, mode: 0o700 });
    const root = path.resolve(dest);
    const written: string[] = [];
    for (const e of entries) {
      const target = path.resolve(root, ...e.parts);
      const rel = path.relative(root, target);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        bad('an entry would be written outside the destination folder');
      }
      if (e.isDir) {
        fs.mkdirSync(target, { recursive: true });
        continue;
      }
      const lh = Buffer.alloc(30);
      fs.readSync(fd, lh, 0, 30, e.offset);
      if (lh.readUInt32LE(0) !== SIG_LOC) {
        bad('a local file header is corrupt');
      }
      const dataStart = e.offset + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      if (dataStart + e.csize > size) {
        bad('an entry extends past the end of the archive');
      }
      const comp = Buffer.alloc(e.csize);
      fs.readSync(fd, comp, 0, e.csize, dataStart);
      let data: Buffer;
      if (e.method === 0) {
        data = comp;
      } else {
        try {
          data = zlib.inflateRawSync(comp, { maxOutputLength: e.usize + 1 });
        } catch {
          bad('an entry could not be decompressed');
        }
      }
      if (data.length !== e.usize) {
        bad('an entry has the wrong size');
      }
      if (crc32(data) !== e.crc) {
        bad('an entry failed its CRC-32 check');
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data, { flag: 'wx', mode: 0o644 });
      written.push(target);
    }
    return written;
  } finally {
    fs.closeSync(fd);
  }
}
