// ===========================================================================
// usb.js - ghi thẳng vào ổ USB từ trình duyệt (WebUSB + SCSI Bulk-Only)
// Chỉ hoạt động trên Chrome/Edge, cần người dùng chọn thiết bị.
// ===========================================================================

const CBW_SIGNATURE = 0x43425553;   // 'USBC'

export function usbSupported() {
  return typeof navigator !== 'undefined' && !!navigator.usb;
}

/** mở hộp thoại chọn ổ USB của trình duyệt */
export async function pickUsbDevice() {
  if (!usbSupported()) {
    throw new Error('Trình duyệt này không hỗ trợ ghi USB trực tiếp. '
      + 'Hãy dùng Chrome hoặc Edge, hoặc tải ảnh rồi dùng Rufus/balenaEtcher.');
  }
  let device;
  try {
    device = await navigator.usb.requestDevice({ filters: [{ classCode: 8 }] });
  } catch (e) {
    // một số ổ đặt lớp khác -> thử lại không lọc
    device = await navigator.usb.requestDevice({ filters: [] });
  }
  return device;
}

/** đọc dung lượng + kích thước khối của thiết bị (SCSI READ CAPACITY) */
export class UsbMassStorage {
  constructor(device) {
    this.device = device;
    this.iface = null;
    this.epIn = null;
    this.epOut = null;
    this.blockSize = 512;
    this.blockCount = 0;
    this.tag = 0;
  }

  async open() {
    await this.device.open();
    if (this.device.configuration === null) await this.device.selectConfiguration(1);
    const cfg = this.device.configuration;
    for (const iface of cfg.interfaces) {
      for (const alt of iface.alternates) {
        const mass = alt.interfaceClass === 8;
        const hasIn = alt.endpoints.some((e) => e.direction === 'in' && e.type === 'bulk');
        const hasOut = alt.endpoints.some((e) => e.direction === 'out' && e.type === 'bulk');
        if (mass && hasIn && hasOut) {
          this.iface = iface;
          this.epIn = alt.endpoints.find((e) => e.direction === 'in' && e.type === 'bulk').endpointNumber;
          this.epOut = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk').endpointNumber;
          break;
        }
      }
      if (this.iface) break;
    }
    if (!this.iface) throw new Error('Thiết bị này không phải ổ lưu trữ USB (mass storage).');
    await this.device.claimInterface(this.iface.interfaceNumber);
    await this.testUnitReady();
    await this.readCapacity();
    return this;
  }

  async controlOut(data) {
    const res = await this.device.controlTransferOut({
      requestType: 'class', recipient: 'interface', request: 0x01,
      value: 0x0100, index: this.iface.interfaceNumber,
    }, data);
    if (res.status !== 'ok') throw new Error(`Lệnh USB thất bại (${res.status}).`);
  }

  /** gửi 1 lệnh SCSI (data phase tuỳ buộc) */
  async scsi(cdb, { write = false, dataIn = null, dataOut = null, dataLen = 0 } = {}) {
    const tag = ++this.tag;
    const cbw = new DataView(new ArrayBuffer(31));
    cbw.setUint32(0, CBW_SIGNATURE, true);
    cbw.setUint32(4, tag, true);
    cbw.setUint32(8, dataLen, true);
    cbw.setUint8(12, write ? 0x00 : 0x80);
    cbw.setUint8(13, 0x00);          // LUN 0
    cbw.setUint8(14, cdb.length);
    cbw.setUint8(15, 0x00);
    new Uint8Array(cbw.buffer).set(cdb, 15);
    await this.controlOut(new Uint8Array(cbw.buffer));

    if (dataIn) {
      const got = await this.device.transferIn(this.epIn, dataLen);
      if (got.status !== 'ok') throw new Error(`Đọc dữ liệu lỗi (${got.status}).`);
      if (got.data.byteLength !== dataLen) {
        throw new Error(`Đọc thiếu dữ liệu (${got.data.byteLength}/${dataLen} byte).`);
      }
      return got.data.getUint8Array();
    }
    if (dataOut) {
      const res = await this.device.transferOut(this.epOut, dataOut);
      if (res.status !== 'ok') throw new Error(`Ghi dữ liệu lỗi (${res.status}).`);
      if (res.data && res.data.byteLength !== dataOut.byteLength) {
        throw new Error('Ghi không truyền hết dữ liệu.');
      }
    }

    const csw = await this.device.transferIn(this.epIn, 13);
    if (csw.status !== 'ok') throw new Error('Không đọc được trạng thái SCSI.');
    const c = new DataView(csw.data.buffer);
    if (c.getUint32(0, true) !== CBW_SIGNATURE) throw new Error('Phản hồi USB sai cấu trúc.');
    const status = c.getUint8(12);
    if (status !== 0) throw new Error(`Thiết bị báo lỗi SCSI (mã ${status}).`);
    return null;
  }

  async testUnitReady() {
    await this.scsi(new Uint8Array([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
  }

  async readCapacity() {
    let buf = await this.scsi(new Uint8Array([0x25, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]),
      { dataIn: true, dataLen: 8 });
    let dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let lastLba = dv.getUint32(0, false);
    let blockSize = dv.getUint32(4, false);
    if (lastLba === 0xffffffff || blockSize === 0) {
      buf = await this.scsi(new Uint8Array([0x9e, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
        { dataIn: true, dataLen: 8 });
      dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      const hi = dv.getUint32(0, false), lo = dv.getUint32(4, false);
      lastLba = hi * 4294967296 + lo - 1;
    }
    this.blockSize = blockSize || 512;
    this.blockCount = lastLba + 1;
    return { blockSize: this.blockSize, blockCount: this.blockCount, capacity: this.blockCount * this.blockSize };
  }

  /** đọc nhiều khối (tối đa 65535 khối/lệnh) */
  async readBlocks(lba, count) {
    const parts = [];
    let done = 0;
    while (done < count) {
      const n = Math.min(60000, count - done);
      const cdb = new Uint8Array(10);
      cdb[0] = 0x28;                     // READ(10)
      const dv = new DataView(cdb.buffer);
      dv.setUint32(2, lba + done, false);
      dv.setUint16(6, n, false);
      const data = await this.scsi(cdb, { dataIn: true, dataLen: n * this.blockSize });
      parts.push(data);
      done += n;
    }
    if (parts.length === 1) return parts[0];
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  async writeBlocks(lba, count, data) {
    const cdb = new Uint8Array(10);
    cdb[0] = 0x2a;                     // WRITE(10)
    const dv = new DataView(cdb.buffer);
    dv.setUint32(2, lba, false);
    dv.setUint16(6, count, false);
    return await this.scsi(cdb, { write: true, dataOut: data, dataLen: data.byteLength });
  }

  async flush() {
    try {
      await this.scsi(new Uint8Array([0x35, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]));
    } catch (e) { /* một số ổ không hỗ trợ */ }
  }
}

/**
 * Ghi một ảnh (Uint8Array) vào thiết bị, theo từng lô.
 * onProgress(done, total)
 */
export async function writeImageToDevice(dev, image, onProgress) {
  const blockSize = dev.blockSize;
  const blocks = Math.floor(image.length / blockSize);
  const chunkBlocks = Math.max(1, Math.floor((4 * 1024 * 1024) / blockSize));
  let written = 0;
  while (written < blocks) {
    const n = Math.min(chunkBlocks, blocks - written);
    const slice = image.subarray(written * blockSize, (written + n) * blockSize);
    await dev.writeBlocks(written, n, slice);
    written += n;
    if (onProgress) onProgress(written * blockSize, image.length);
    await new Promise((r) => setTimeout(r, 0));
  }
  await dev.flush();
}

// ===========================================================================
// DeviceVolume - đọc hệ thống tệp FAT32 ngay trên ổ USB (không cần mount)
// ===========================================================================

export class DeviceVolume {
  constructor(dev) {
    this.dev = dev;
    this.cache = new Map();     // cluster -> Uint8Array
  }

  async init() {
    // đọc FAT32 ở đầu ổ; nếu không thì tìm phân vùng FAT32 trong bảng MBR
    let base = 0;
    let boot = await this.dev.readBlocks(0, 1);
    let dv = new DataView(boot.buffer, boot.byteOffset, boot.byteLength);
    if (dv.getUint16(510, true) !== 0xaa55 || !this.looksLikeFat(boot)) {
      let found = false;
      if (dv.getUint16(510, true) === 0xaa55) {
        for (let i = 0; i < 4; i++) {
          const o = 446 + i * 16;
          const type = boot[o + 4];
          const startLba = dv.getUint32(o + 8, true);
          const size = dv.getUint32(o + 12, true);
          if (size > 0 && (type === 0x0b || type === 0x0c || type === 0x0e || type === 0x01)) {
            base = startLba;
            found = true;
            break;
          }
        }
      }
      if (!found) {
        this.fsType = 'không phải FAT32';
        throw new Error('Ổ này không có phân vùng FAT32. '
          + 'Hãy dùng nút "Tải ảnh USB" để ghi lại đúng định dạng.');
      }
      boot = await this.dev.readBlocks(base, 1);
      dv = new DataView(boot.buffer, boot.byteOffset, boot.byteLength);
      if (!this.looksLikeFat(boot)) {
        this.fsType = 'không phải FAT32';
        throw new Error('Ổ này có phân vùng nhưng không phải FAT32.');
      }
    }
    this.baseLba = base;
    this.fsType = 'FAT32';
    this.spc = boot[13];
    this.reserved = dv.getUint16(14, true);
    this.nfats = boot[16];
    this.fatsz = dv.getUint32(36, true);
    this.totalSectors = dv.getUint32(32, true);
    this.rootCluster = dv.getUint32(44, true);
    this.clusterBytes = this.spc * 512;
    this.fatStart = this.reserved;
    this.dataStart = this.reserved + this.nfats * this.fatsz;
    this.fat = await this.dev.readBlocks(this.baseLba + this.fatStart, this.fatsz);
    this.fatDv = new DataView(this.fat.buffer, this.fat.byteOffset, this.fat.byteLength);
    this.label = this.ascii(boot.subarray(71, 82)).trim();
    return this;
  }

  ascii(b) {
    let s = '';
    for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i] & 0x7f);
    return s;
  }

  /** kiểm tra sector đầu có phải khối FAT hay không */
  looksLikeFat(boot) {
    if (!boot || boot.length < 512) return false;
    const bps = boot[11] | (boot[12] << 8);
    const spc = boot[13];
    if (bps !== 512 && bps !== 1024 && bps !== 2048 && bps !== 4096) return false;
    if (!spc || (spc & (spc - 1)) || spc > 128) return false;
    const nfats = boot[16];
    if (nfats < 1 || nfats > 4) return false;
    if ((boot[510] | (boot[511] << 8)) !== 0xaa55) return false;
    return this.ascii(boot.subarray(82, 90)).indexOf('FAT') >= 0;
  }

  fatEntry(cluster) {
    const off = cluster * 4;
    if (off + 4 > this.fat.length) return 0;
    return this.fatDv.getUint32(off, true) & 0x0fffffff;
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

  async readCluster(cluster) {
    if (this.cache.has(cluster)) return this.cache.get(cluster);
    const lba = this.baseLba + this.dataStart + (cluster - 2) * this.spc;
    const data = await this.dev.readBlocks(lba, this.spc);
    this.cache.set(cluster, data);
    return data;
  }

  async readChain(cluster) {
    const parts = [];
    for (const c of this.chain(cluster)) parts.push(await this.readCluster(c));
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  /** trả về [{name, isDir, cluster, size}] */
  async listDir(cluster) {
    const blob = await this.readChain(cluster);
    const entries = [];
    let lfnParts = [];
    for (let off = 0; off + 32 <= blob.length; off += 32) {
      const e = blob.subarray(off, off + 32);
      if (e[0] === 0x00) break;
      if (e[0] === 0xe5) { lfnParts = []; continue; }   // muc da xoa
      const attr = e[11];
      if (attr === 0x0f) {
        const seq = e[0] & 0x3f;
        let part = '';
        for (const seg of [e.subarray(1, 11), e.subarray(14, 26), e.subarray(28, 32)]) {
          for (let i = 0; i + 1 < seg.length; i += 2) {
            part += String.fromCharCode(seg[i] | (seg[i + 1] << 8));
          }
        }
        lfnParts.push([seq, part]);
        continue;
      }
      if (attr & 0x08) continue;
      const raw = this.ascii(e.subarray(0, 11));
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
      entries.push({ name: longName || short, isDir: !!(attr & 0x10), cluster: cl, size });
    }
    return entries;
  }

  /** duyệt cây thư mục -> Map đường dẫn -> {isDir,size,cluster} */
  async walk(cluster = 2, prefix = '') {
    const out = new Map();
    for (const e of await this.listDir(cluster)) {
      const path = prefix + '/' + e.name;
      out.set(path, e);
      if (e.isDir) {
        for (const [k, v] of await this.walk(e.cluster, path)) out.set(k, v);
      }
    }
    return out;
  }
}

/**
 * Cây thư mục ảo đọc trực tiếp từ ổ USB (cùng giao diện với TreeSource).
 * prefix = đường dẫn thư mục gốc trên ổ, ví dụ 'PIONEER'
 */
export class DeviceSource {
  constructor(volume, prefix) {
    this.vol = volume;
    this.prefix = prefix;
    this.overrides = new Map();
  }

  async listDir(path) {
    const entries = await this.vol.listDir(await this.clusterOf(path));
    return entries.filter((e) => e.name).map((e) => ({ name: e.name, isDir: e.isDir }));
  }

  /** phân giải đường dẫn (tương đối so với prefix) thành số cụm */
  async clusterOf(path) {
    const parts = [];
    if (this.prefix) parts.push(...this.prefix.split('/'));
    if (path) parts.push(...path.split('/'));
    let cl = this.vol.rootCluster;
    for (const p of parts) {
      const list = await this.vol.listDir(cl);
      const hit = list.find((e) => e.name === p);
      if (!hit) throw new Error('Không tìm thấy thư mục: ' + p);
      cl = hit.cluster;
    }
    return cl;
  }

  async stat(path) {
    if (!path) return { size: 0, mtime: 0 };
    const parent = path.slice(0, path.lastIndexOf('/'));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const list = await this.vol.listDir(await this.clusterOf(parent));
    const hit = list.find((e) => e.name === name);
    if (!hit) throw new Error('Không tìm thấy: ' + path);
    return { size: hit.size, mtime: 0 };
  }

  /** danh sách đường dẫn mọi tệp (tương đối so với prefix) */
  async listFiles() {
    const out = [];
    const walk = async (path, cluster) => {
      for (const e of await this.vol.listDir(cluster)) {
        const full = path ? path + '/' + e.name : e.name;
        if (e.isDir) await walk(full, e.cluster);
        else out.push(full);
      }
    };
    await walk('', await this.clusterOf(''));
    return out;
  }

  async readFile(path) {
    if (this.overrides.has(path)) return this.overrides.get(path);
    const parent = path.slice(0, path.lastIndexOf('/'));
    const name = path.slice(path.lastIndexOf('/') + 1);
    const list = await this.vol.listDir(await this.clusterOf(parent));
    const hit = list.find((e) => e.name === name);
    if (!hit) throw new Error('Không tìm thấy: ' + path);
    const data = await this.vol.readChain(hit.cluster);
    return data.subarray(0, hit.size);
  }
}
