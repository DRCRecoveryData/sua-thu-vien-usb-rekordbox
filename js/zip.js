// ===========================================================================
// zip.js - đọc và ghi file ZIP ngay trong trình duyệt (không cần thư viện)
// Dùng DecompressionStream/CompressionStream của trình duyệt cho zlib.
// ===========================================================================

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_LOC64 = 0x07064b50;
const SIG_CEN = 0x02014b50;
const SIG_LOC = 0x04034b50;

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: false });

// ---- CRC32 ---------------------------------------------------------------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---- đọc ------------------------------------------------------------------
/**
 * Mở file ZIP. Trả về Map tên -> thông tin entry.
 * Tên trong ZIP luôn dùng dấu "/" làm dấu phân cách thư mục.
 */
export function openZip(arrayBuffer) {
  const u8 = new Uint8Array(arrayBuffer);
  const dv = new DataView(arrayBuffer);
  const len = u8.length;

  // tìm End Of Central Directory
  let eocd = -1;
  const scanFrom = Math.max(0, len - 65557);
  for (let i = len - 22; i >= scanFrom; i--) {
    if (dv.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Không đọc được: file không phải ZIP hợp lệ (thiếu EOCD).');

  let count = dv.getUint16(eocd + 10, true);
  let cdSize = dv.getUint32(eocd + 12, true);
  let cdOffset = dv.getUint32(eocd + 16, true);

  // ZIP64?
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
    const loc = eocd - 20;
    if (loc >= 0 && dv.getUint32(loc, true) === SIG_LOC64) {
      const z64 = Number(dv.getBigUint64(loc + 8, true));
      if (dv.getUint32(z64, true) === SIG_EOCD64) {
        count = Number(dv.getBigUint64(z64 + 32, true));
        cdSize = Number(dv.getBigUint64(z64 + 40, true));
        cdOffset = Number(dv.getBigUint64(z64 + 48, true));
      }
    }
  }

  const entries = new Map();
  const order = [];
  let p = cdOffset;
  for (let i = 0; i < count && p + 46 <= len; i++) {
    if (dv.getUint32(p, true) !== SIG_CEN) break;
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const dosTime = dv.getUint16(p + 12, true);
    const dosDate = dv.getUint16(p + 14, true);
    const crc = dv.getUint32(p + 16, true);
    let compSize = dv.getUint32(p + 20, true);
    let uncompSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    let localOffset = dv.getUint32(p + 42, true);
    const nameBytes = u8.subarray(p + 46, p + 46 + nameLen);
    const name = dec.decode(nameBytes);

    // trường ZIP64 trong extra field
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      let e = p + 46 + nameLen;
      const end = e + extraLen;
      while (e + 4 <= end) {
        const id = dv.getUint16(e, true);
        const sz = dv.getUint16(e + 2, true);
        let q = e + 4;
        if (id === 0x0001) {
          if (uncompSize === 0xffffffff) { uncompSize = Number(dv.getBigUint64(q, true)); q += 8; }
          if (compSize === 0xffffffff) { compSize = Number(dv.getBigUint64(q, true)); q += 8; }
          if (localOffset === 0xffffffff) { localOffset = Number(dv.getBigUint64(q, true)); q += 8; }
        }
        e += 4 + sz;
      }
    }

    const isDir = name.endsWith('/');
    // vị trí dữ liệu: sau local header
    let dataOffset = localOffset;
    if (dataOffset + 30 <= len && dv.getUint32(dataOffset, true) === SIG_LOC) {
      const ln = dv.getUint16(dataOffset + 26, true);
      const ex = dv.getUint16(dataOffset + 28, true);
      dataOffset += 30 + ln + ex;
    }

    entries.set(name, {
      name, isDir, method, flags, dosTime, dosDate, crc,
      compSize, size: uncompSize, localOffset, dataOffset,
      encrypted: (flags & 1) !== 0,
    });
    order.push(name);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return { u8, dv, entries, order };
}

/** giải nén một entry -> Uint8Array */
export async function readEntry(zip, entry) {
  if (entry.encrypted) throw new Error(`Tệp "${entry.name}" trong ZIP có mật khẩu, không mở được.`);
  const raw = zip.u8.subarray(entry.dataOffset, entry.dataOffset + entry.compSize);
  if (entry.method === 0) return raw.slice();
  if (entry.method === 8) {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([raw]).stream().pipeThrough(ds);
    const buf = await new Response(stream).arrayBuffer();
    return new Uint8Array(buf);
  }
  throw new Error(`Tệp "${entry.name}" dùng phương pháp nén không được hỗ trợ (${entry.method}).`);
}

/** đọc entry theo luồng (tiết kiệm bộ nhớ cho file lớn) */
export function entryStream(zip, entry) {
  const raw = zip.u8.subarray(entry.dataOffset, entry.dataOffset + entry.compSize);
  if (entry.method === 0) return new Blob([raw]).stream();
  if (entry.method === 8) {
    return new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  }
  throw new Error(`Phương pháp nén không hỗ trợ: ${entry.method}`);
}

/** chuyển ngày giờ DOS của ZIP (giờ địa phương) sang mốc thời gian unix */
export function dosToUnix(dosDate, dosTime) {
  const y = ((dosDate >> 9) & 0x7f) + 1980;
  const mo = (dosDate >> 5) & 0x0f;
  const d = dosDate & 0x1f;
  const h = (dosTime >> 11) & 0x1f;
  const mi = (dosTime >> 5) & 0x3f;
  const s = (dosTime & 0x1f) * 2;
  return Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000);
}

// ---- ghi -------------------------------------------------------------------
/** Tạo file ZIP mới. Dùng parts để không phải gộp hết vào RAM. */
export class ZipWriter {
  constructor() {
    this.parts = [];
    this.entries = [];
    this.offset = 0;
  }

  _push(bytes) {
    this.parts.push(bytes);
    this.offset += bytes.length;
  }

  /** thêm file dạng nén deflate */
  async addFile(name, data, { store = false, dosTime = null, dosDate = null } = {}) {
    const nameBytes = enc.encode(name);
    const raw = data instanceof Uint8Array ? data : new Uint8Array(data);
    let method = 0;
    let payload = raw;
    if (!store && raw.length > 0) {
      const cs = new CompressionStream('deflate-raw');
      const buf = await new Response(new Blob([raw]).stream().pipeThrough(cs)).arrayBuffer();
      if (buf.byteLength < raw.length) { method = 8; payload = new Uint8Array(buf); }
    }
    this.addRaw(name, payload, method, raw.length, crc32(raw), dosTime, dosDate);
  }

  /** thêm file dạng nén deflate, lấy nội dung từ luồng (file lớn) */
  async addFileFromStream(name, stream, size, crc, { store = false, dosTime = null, dosDate = null } = {}) {
    let method = 0;
    let payload = null;
    if (!store) {
      const cs = new CompressionStream('deflate-raw');
      const buf = await new Response(stream.pipeThrough(cs)).arrayBuffer();
      payload = new Uint8Array(buf);
      method = 8;
    } else {
      const buf = await new Response(stream).arrayBuffer();
      payload = new Uint8Array(buf);
    }
    this.addRaw(name, payload, method, size, crc, dosTime, dosDate);
  }

  /** chép nguyên dữ liệu nén sẵn có của một entry (không cần nén lại) */
  addRaw(name, payload, method, size, crc, dosTime = null, dosDate = null) {
    const nameBytes = enc.encode(name);
    const t = dosTime === null ? 0 : dosTime;
    const d = dosDate === null ? 0x21 : dosDate;   // 1980-01-01
    const local = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, SIG_LOC, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, t, true);
    lv.setUint16(12, d, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    local.set(nameBytes, 30);

    const localOffset = this.offset;
    this._push(local);
    this._push(payload);
    this.entries.push({ name, method, t, d, crc, compSize: payload.length, size, localOffset, nameBytes });
  }

  /** kết thúc -> Blob hoàn chỉnh */
  finish() {
    const cdStart = this.offset;
    const cd = [];
    let cdLen = 0;
    for (const e of this.entries) {
      const rec = new Uint8Array(46 + e.nameBytes.length);
      const rv = new DataView(rec.buffer);
      rv.setUint32(0, SIG_CEN, true);
      rv.setUint16(4, 20, true);
      rv.setUint16(6, 20, true);
      rv.setUint16(8, 0, true);
      rv.setUint16(10, e.method, true);
      rv.setUint16(12, e.t, true);
      rv.setUint16(14, e.d, true);
      rv.setUint32(16, e.crc, true);
      rv.setUint32(20, e.compSize, true);
      rv.setUint32(24, e.size, true);
      rv.setUint16(28, e.nameBytes.length, true);
      rv.setUint32(42, e.localOffset, true);
      rec.set(e.nameBytes, 46);
      cd.push(rec);
      cdLen += rec.length;
    }
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, SIG_EOCD, true);
    ev.setUint16(8, this.entries.length, true);
    ev.setUint16(10, this.entries.length, true);
    ev.setUint32(12, cdLen, true);
    ev.setUint32(16, cdStart, true);
    return new Blob([...this.parts, ...cd, eocd], { type: 'application/zip' });
  }
}
