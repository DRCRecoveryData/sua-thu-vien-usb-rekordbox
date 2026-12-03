// ===========================================================================
// fat32.js - dựng ảnh đĩa FAT32 ngay trong trình duyệt
// Port nguyên xi từ tools/fat32.py (đã kiểm chứng: ổ ảo do tool này tạo
// được rekordbox 7.2.20 đọc thành công).
// ===========================================================================

export const SECTOR = 512;
const ATTR_VOLUME_ID = 0x08;
const ATTR_DIRECTORY = 0x10;
const ATTR_ARCHIVE = 0x20;

const INVALID_83_SRC = '[^A-Za-z0-9$%\'`#&()\\-_@~}{!^+,;\\[\\]= ]';
const INVALID_83 = new RegExp(INVALID_83_SRC, 'g');
const INVALID_83_TEST = new RegExp(INVALID_83_SRC);

// ---- bộ nhớ đệm lớn, tự mở rộng -------------------------------------------
/** gộp nhiều mảng byte thành một mảng liên tục */
export function concat(parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export class ByteStore {
  constructor(cap = 1 << 22) {
    this.buf = new Uint8Array(cap);
    this.len = 0;
  }

  ensure(n) {
    if (n <= this.buf.length) return;
    let cap = this.buf.length;
    while (cap < n) cap *= 2;
    const nb = new Uint8Array(cap);
    nb.set(this.buf.subarray(0, this.len));
    this.buf = nb;
  }

  write(offset, data) {
    this.ensure(offset + data.length);
    this.buf.set(data, offset);
    if (offset + data.length > this.len) this.len = offset + data.length;
  }

  zero(offset, length) {
    this.ensure(offset + length);
    this.buf.fill(0, offset, offset + length);
    if (offset + length > this.len) this.len = offset + length;
  }

  bytes() { return this.buf.subarray(0, this.len); }
}

// ---- hàm phụ ---------------------------------------------------------------
function dosTime(ts) {
  const d = new Date(ts * 1000);
  const year = Math.max(1980, d.getFullYear());
  const t = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xffff;
  const dd = (((year - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xffff;
  return { t, d: dd };
}

/** mã hoá chuỗi thành byte UTF-16LE (TextEncoder không làm được) */
export function utf16le(str) {
  const out = new Uint8Array(str.length * 2);
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    out[i * 2] = c & 0xff;
    out[i * 2 + 1] = c >> 8;
  }
  return out;
}

function lfnChecksum(short11) {
  let s = 0;
  for (let i = 0; i < 11; i++) s = (((s & 1) << 7) + (s >> 1) + short11.charCodeAt(i)) & 0xff;
  return s;
}

/** sinh tên 8.3 hợp lệ & duy nhất; trả về dạng thô 11 byte (8 tên + 3 đuôi) */
export function makeShortName(name, used) {
  let base, ext;
  if (name.includes('.') && !name.startsWith('.')) {
    const i = name.lastIndexOf('.');
    base = name.slice(0, i);
    ext = name.slice(i + 1);
  } else {
    base = name; ext = '';
  }
  ext = ext.toUpperCase().replace(INVALID_83, '_').slice(0, 3);
  const baseUp = base.toUpperCase();
  if (base && !INVALID_83_TEST.test(baseUp) && baseUp.length <= 8
      && !baseUp.endsWith(' ') && !baseUp.endsWith('.')) {
    const cand = baseUp;
    if (!used.has(cand)) { used.add(cand); return (cand + ext).padEnd(11, ' '); }
  }
  let stem = baseUp.replace(INVALID_83, '_').replace(/ /g, '_').slice(0, 6).replace(/_+$/, '');
  if (!stem) stem = 'FILE';
  let n = 1;
  for (;;) {
    const cand = (stem + '~' + n).slice(0, 8);
    const key = cand + ext;
    if (!used.has(key)) { used.add(key); return key.padEnd(11, ' '); }
    n++;
  }
}

export function shortDisplay(s11) {
  const base = s11.slice(0, 8).replace(/\s+$/, '');
  const ext = s11.slice(8, 11).replace(/\s+$/, '');
  return base + (ext ? '.' + ext : '');
}

/** chuỗi entry LFN (theo thứ tự ngược) cho tên dài */
export function lfnEntries(longName, short11) {
  const raw = short11.padEnd(11, ' ').slice(0, 11);
  const chk = lfnChecksum(raw);
  const chunks = [];
  for (let i = 0; i < longName.length; i += 13) chunks.push(longName.slice(i, i + 13));
  const out = [];
  for (let i = chunks.length - 1; i >= 0; i--) {
    let chunk = chunks[i];
    const pad = 13 - chunk.length;
    if (pad > 0) chunk = chunk + '\u0000' + '\uffff'.repeat(pad - 1);
    const e = new Uint8Array(32);
    e[0] = (i + 1) | (i === chunks.length - 1 ? 0x40 : 0);
    e.set(utf16le(chunk.slice(0, 5)), 1);
    e[11] = 0x0f;
    e[12] = 0;
    e[13] = chk;
    e.set(utf16le(chunk.slice(5, 11)), 14);
    e[26] = 0; e[27] = 0;
    e.set(utf16le(chunk.slice(11, 13)), 28);
    out.push(e);
  }
  return out;
}

function volumeLabelEntry(label, mtime) {
  const e = new Uint8Array(32);
  const dv = new DataView(e.buffer);
  const lbl = label.toUpperCase().slice(0, 11).padEnd(11, ' ');
  for (let i = 0; i < 11; i++) e[i] = lbl.charCodeAt(i);
  e[11] = ATTR_VOLUME_ID;
  const { t, d } = dosTime(mtime);
  dv.setUint16(14, t, true);
  dv.setUint16(16, d, true);
  dv.setUint16(22, t, true);
  dv.setUint16(24, d, true);
  return e;
}

function shortEntry(name11, attr, cluster, size, mtime) {
  const e = new Uint8Array(32);
  const dv = new DataView(e.buffer);
  const n = name11.padEnd(11, ' ').slice(0, 11);
  for (let i = 0; i < 11; i++) e[i] = n.charCodeAt(i);
  e[11] = attr;
  const { t, d } = dosTime(mtime);
  dv.setUint16(14, t, true);
  dv.setUint16(16, d, true);
  dv.setUint16(20, (cluster >> 16) & 0xffff, true);
  dv.setUint16(22, t, true);
  dv.setUint16(24, d, true);
  dv.setUint16(26, cluster & 0xffff, true);
  dv.setUint32(28, size, true);
  return e;
}

// ---- bộ dựng --------------------------------------------------------------
export class Fat32Builder {
  constructor({ totalBytes, clusterBytes = 4096, label = 'REKORDBOX' }) {
    this.totalBytes = totalBytes;
    this.label = label;
    this.spc = clusterBytes / SECTOR;
    this.reserved = 32;
    this.nfats = 2;
    let fatsz = 1;
    for (;;) {
      const dataSectors = this.totalBytes / SECTOR - this.reserved - 2 * fatsz;
      const clusters = Math.floor(dataSectors / this.spc);
      // số sector cần cho FAT = floor((byte + 511) / 512)  (giống hệt tools/fat32.py)
      const need = Math.floor(((clusters + 2) * 4 + SECTOR - 1) / SECTOR);
      if (need === fatsz) break;
      fatsz = need;
    }
    this.fatsz = fatsz;
    this.dataSectors = this.totalBytes / SECTOR - this.reserved - 2 * fatsz;
    this.clusters = Math.floor(this.dataSectors / this.spc);
    if (this.clusters < 65525) {
      throw new Error(`Cần tối thiểu 65525 cụm cho FAT32 (hiện có ${this.clusters}).`);
    }
    this.fatStart = this.reserved;
    this.dataStart = this.reserved + 2 * fatsz;
    this.fat = new Uint8Array((this.clusters + 2) * 4);
    const fv = new DataView(this.fat.buffer);
    fv.setUint32(0, 0x0ffffff8, true);
    fv.setUint32(4, 0x0fffffff, true);
    fv.setUint32(8, 0x0fffffff, true);
    this.nextFree = 3;
    this.store = new ByteStore();
    this.filesWritten = 0;
    this.bytesWritten = 0;
    this.dirCount = 0;
  }

  clusterSector(cluster) { return this.dataStart + (cluster - 2) * this.spc; }
  clusterOffset(cluster) { return this.clusterSector(cluster) * SECTOR; }

  allocChain(n) {
    if (n === 0) return 0;
    const start = this.nextFree;
    this.nextFree += n;
    if (this.nextFree - 2 > this.clusters) throw new Error('Ổ đĩa đầy.');
    const dv = new DataView(this.fat.buffer);
    for (let i = 0; i < n; i++) {
      dv.setUint32((start + i) * 4, i === n - 1 ? 0x0fffffff : start + i + 1, true);
    }
    return start;
  }

  bootSector() {
    const b = new Uint8Array(SECTOR);
    const dv = new DataView(b.buffer);
    b[0] = 0xeb; b[1] = 0x58; b[2] = 0x90;
    b.set([0x4d, 0x53, 0x44, 0x4f, 0x53, 0x35, 0x2e, 0x30], 3);  // MSDOS5.0
    dv.setUint16(11, SECTOR, true);
    b[13] = this.spc;
    dv.setUint16(14, this.reserved, true);
    b[16] = this.nfats;
    b[21] = 0xf8;
    dv.setUint16(22, 0, true);
    dv.setUint16(24, 63, true);
    dv.setUint16(26, 255, true);
    dv.setUint32(32, this.totalBytes / SECTOR, true);
    dv.setUint32(36, this.fatsz, true);
    dv.setUint32(44, 2, true);
    dv.setUint16(48, 1, true);
    dv.setUint16(50, 6, true);
    b[64] = 0x80;
    b[66] = 0x29;
    b.set([0x52, 0x4b, 0x42, 0x58], 67);          // RKBX
    const lbl = this.label.padEnd(11, ' ').slice(0, 11);
    for (let i = 0; i < 11; i++) b[71 + i] = lbl.charCodeAt(i);
    b.set([0x46, 0x41, 0x54, 0x33, 0x32, 0x20, 0x20, 0x20], 82);  // FAT32
    dv.setUint16(510, 0xaa55, true);
    return b;
  }

  fsInfo() {
    const b = new Uint8Array(SECTOR);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, 0x41615252, true);
    dv.setUint32(484, 0x61417272, true);
    dv.setUint32(488, this.clusters - (this.nextFree - 2), true);
    dv.setUint32(492, this.nextFree, true);
    dv.setUint32(508, 0xaa550000, true);
    return b;
  }

  /**
   * source: { listDir(path) -> [{name,isDir}], stat(path) -> {size,mtime},
   *            readFile(path) -> Promise<Uint8Array> }
   */
  async build(source, destName) {
    const clusterBytes = this.spc * SECTOR;
    let blob;
    if (destName) {
      const res = await this._dirBlob(source, '', clusterBytes);
      const used = new Set();
      const s11 = makeShortName(destName, used);
      const rootStat = await source.stat('');
      blob = [];
      blob.push(volumeLabelEntry(this.label, rootStat.mtime));
      if (destName !== shortDisplay(s11)) blob.push(...lfnEntries(destName, s11));
      blob.push(shortEntry(s11, ATTR_DIRECTORY, res.cluster, 0, rootStat.mtime));
    } else {
      const res = await this._dirBlob(source, '', clusterBytes);
      blob = Array.from(res.blob);
    }
    let flat = concat(blob);
    if (flat.length % clusterBytes) {
      const pad = new Uint8Array(clusterBytes - (flat.length % clusterBytes));
      const merged = new Uint8Array(flat.length + pad.length);
      merged.set(flat, 0);
      flat = merged;
    }
    this.store.write(this.clusterOffset(2), flat);
    this.finalize();
    return flat.length;
  }

  async _dirBlob(source, path, clusterBytes) {
    const entries = (await source.listDir(path)).slice()
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const parts = [];
    const used = new Set();
    for (const ent of entries) {
      const full = path ? path + '/' + ent.name : ent.name;
      let cl, size, mtime;
      if (ent.isDir) {
        const res = await this._dirBlob(source, full, clusterBytes);
        cl = res.cluster;
        size = 0;
        mtime = (await source.stat(full)).mtime;
      } else {
        const st = await source.stat(full);
        size = st.size;
        const ncl = Math.ceil(size / clusterBytes);
        cl = this.allocChain(ncl);
        const data = await source.readFile(full);
        if (data.length) this.store.write(this.clusterOffset(cl), data);
        mtime = st.mtime;
        this.filesWritten++;
        this.bytesWritten += size;
      }
      const s11 = makeShortName(ent.name, used);
      if (ent.name !== shortDisplay(s11)) parts.push(...lfnEntries(ent.name, s11));
      parts.push(shortEntry(s11, ent.isDir ? ATTR_DIRECTORY : ATTR_ARCHIVE, cl, size, mtime));
      this.dirCount++;
    }
    let len = 0;
    for (const p of parts) len += p.length;
    let flat = concat(parts);
    let off = 0;
    for (const p of parts) { flat.set(p, off); off += p.length; }
    if (flat.length % clusterBytes) {
      const merged = new Uint8Array(flat.length + (clusterBytes - (flat.length % clusterBytes)));
      merged.set(flat, 0);
      flat = merged;
    }
    const cl = this.allocChain(Math.max(1, Math.floor(flat.length / clusterBytes)));
    this.store.write(this.clusterOffset(cl), flat);
    return { blob: parts, cluster: cl };
  }

  finalize() {
    const boot = this.bootSector();
    const fs = this.fsInfo();
    this.store.write(0, boot);
    this.store.write(SECTOR, fs);
    this.store.write(6 * SECTOR, boot);
    this.store.write(7 * SECTOR, fs);
    for (let i = 0; i < this.nfats; i++) {
      this.store.write((this.fatStart + i * this.fatsz) * SECTOR, this.fat);
    }
  }

  /** ảnh hoàn chỉnh (kèm phần 0 ở đuôi) */
  image() {
    const out = new Uint8Array(this.totalBytes);
    out.set(this.store.bytes().subarray(0, Math.min(this.store.len, this.totalBytes)), 0);
    return out;
  }
}
