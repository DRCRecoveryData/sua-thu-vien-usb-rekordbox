// ===========================================================================
// fat32read.js - đọc lại ảnh FAT32 để tự kiểm tra (port từ tools/fat32_read.py)
// ===========================================================================

import { SECTOR } from './fat32.js';

export class Fat32Reader {
  constructor(data) {
    const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.u8 = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.boot = u8.subarray(0, SECTOR);
    if (this.boot[510] !== 0x55 || this.boot[511] !== 0xaa) {
      throw new Error('Ảnh không có chữ ký boot 0x55AA.');
    }
    this.spc = this.boot[13];
    this.reserved = this.dv.getUint16(14, true);
    this.nfats = this.boot[16];
    this.fatsz16 = this.dv.getUint16(22, true);
    this.fatsz = this.dv.getUint32(36, true);
    this.totalSectors = this.dv.getUint32(32, true);
    this.rootCluster = this.dv.getUint32(44, true);
    this.clusterBytes = this.spc * SECTOR;
    this.fatStart = this.reserved;
    this.dataStart = this.reserved + this.nfats * this.fatsz;
    this.fat = u8.subarray(this.fatStart * SECTOR, (this.fatStart + this.fatsz) * SECTOR);
    this.label = this.decodeAscii(this.boot.subarray(71, 82)).trim();
  }

  decode(b) {
    let s = '';
    for (let i = 0; i + 1 < b.length; i += 2) s += String.fromCharCode(b[i] | (b[i + 1] << 8));
    return s;
  }

  /** giải mã ASCII (nhãn ổ, tên 8.3) */
  decodeAscii(b) {
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i] & 0x7f);
    return s;
  }

  /** kiểm tra boot sector theo đúng cách Windows chấp nhận */
  validate() {
    const b = this.boot;
    const p = [];
    const d = this.dv;
    if (this.dv.getUint16(510, true) !== 0xaa55) p.push('thiếu chữ ký boot 0x55AA');
    if (d.getUint16(11, true) !== 512) p.push('sector phải có 512 byte');
    if (!this.spc || (this.spc & (this.spc - 1)) || this.spc > 128) p.push('sector mỗi cụm phải là lũy thừa 2 <= 128');
    if (this.reserved < 1) p.push('sector dành phải >= 1');
    if (this.nfats < 1) p.push('số bảng FAT phải >= 1');
    if (d.getUint16(19, true) !== 0) p.push('tổng sector 16-bit phải bằng 0 trên FAT32');
    if (!this.totalSectors) p.push('tổng sector 32-bit không được bằng 0');
    if (b[21] !== 0xf8) p.push('media descriptor phải là 0xF8');
    if (this.fatsz16 !== 0) p.push('sector mỗi FAT 16-bit phải bằng 0 trên FAT32');
    if (!this.fatsz) p.push('sector mỗi FAT 32-bit không được bằng 0');
    if (this.rootCluster < 2) p.push('cụm gốc phải >= 2');
    const fsinfo = d.getUint16(48, true);
    const backup = d.getUint16(50, true);
    if (fsinfo < 1) p.push('sector FSInfo phải >= 1');
    if (backup < 1) p.push('sector boot dự phòng phải >= 1');
    if (b[66] !== 0x29) p.push('chữ ký boot mở rộng phải là 0x29');
    if (this.decodeAscii(this.boot.subarray(82, 90)) !== 'FAT32   ') p.push('chuỗi hệ thống tệp phải là "FAT32   "');
    const clusters = Math.floor((this.totalSectors - this.dataStart) / this.spc);
    if (clusters < 65525) p.push(`FAT32 cần >= 65525 cụm (hiện có ${clusters})`);
    if (this.fatEntry(0) !== 0x0ffffff8) p.push('FAT[0] phải là 0x0FFFFFF8');
    if (this.fatEntry(1) !== 0x0fffffff) p.push('FAT[1] phải là 0x0FFFFFFF');
    if (this.fatEntry(this.rootCluster) === 0) p.push('cụm gốc chưa được đánh dấu dùng trong FAT');
    const fi = this.u8.subarray(fsinfo * SECTOR, fsinfo * SECTOR + SECTOR);
    if (fi.length >= 4 && this.dv.getUint32(fsinfo * SECTOR, true) !== 0x41615252) {
      p.push('thiếu chữ ký FSInfo');
    }
    if (fi.length >= 512 && this.dv.getUint32(fsinfo * SECTOR + 508, true) !== 0xaa550000) {
      p.push('thiếu chữ ký cuối FSInfo');
    }
    return p;
  }

  fatEntry(cluster) {
    const off = cluster * 4;
    if (off + 4 > this.fat.length) return 0;
    return this.dv.getUint32(this.fatStart * SECTOR + off, true) & 0x0fffffff;
  }

  chain(cluster) {
    const out = [];
    const seen = new Set();
    while (cluster >= 2 && cluster < 0x0ffffff8 && !seen.has(cluster)) {
      seen.add(cluster);
      out.push(cluster);
      cluster = this.fatEntry(cluster);
    }
    return out;
  }

  clusterOffset(cluster) { return (this.dataStart + (cluster - 2) * this.spc) * SECTOR; }

  readChain(cluster, size = null) {
    const parts = [];
    let total = 0;
    for (const c of this.chain(cluster)) {
      const o = this.clusterOffset(c);
      const chunk = this.u8.subarray(o, o + this.clusterBytes);
      parts.push(chunk);
      total += chunk.length;
    }
    const all = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { all.set(p, off); off += p.length; }
    return size === null ? all : all.subarray(0, size);
  }

  /** trả về [{name, isDir, cluster, size, short}] */
  listDir(cluster) {
    const blob = this.readChain(cluster);
    const entries = [];
    let lfnParts = [];
    for (let off = 0; off + 32 <= blob.length; off += 32) {
      const e = blob.subarray(off, off + 32);
      if (e[0] === 0x00) break;
      if (e[0] === 0xe5) { lfnParts = []; continue; }   // muc da xoa
      const attr = e[11];
      if (attr === 0x0f) {
        const seq = e[0] & 0x3f;
        const part = this.decode(e.subarray(1, 11)) + this.decode(e.subarray(14, 26))
          + this.decode(e.subarray(28, 32));
        lfnParts.push([seq, part]);
        continue;
      }
      if (attr & 0x08) continue;
      const raw = this.decodeAscii(e.subarray(0, 11));
      const base = raw.slice(0, 8).replace(/\s+$/, '');
      const ext = raw.slice(8, 11).replace(/\s+$/, '');
      const short = base + (ext ? '.' + ext : '');
      let longName = null;
      if (lfnParts.length) {
        longName = lfnParts.slice().sort((a, b) => a[0] - b[0]).map((x) => x[1]).join('');
        longName = longName.split('\u0000')[0];
      }
      lfnParts = [];
      const cl = ((((e[20] | (e[21] << 8)) << 16) | (e[26] | (e[27] << 8))) >>> 0);
      const size = (e[28] | (e[29] << 8) | (e[30] << 16) | (e[31] << 24)) >>> 0;
      entries.push({ name: longName || short, isDir: !!(attr & 0x10), cluster: cl, size, short });
    }
    return entries;
  }

  /** duyệt cây thư mục -> Map đường dẫn -> {isDir,size} */
  walk(cluster = 2, prefix = '') {
    const out = new Map();
    for (const e of this.listDir(cluster)) {
      const path = prefix + '/' + e.name;
      out.set(path, { isDir: e.isDir, size: e.size });
      if (e.isDir) {
        for (const [k, v] of this.walk(e.cluster, path)) out.set(k, v);
      }
    }
    return out;
  }
}
