// ===========================================================================
// crypto.js - SHA-256 + giải mã SQLCipher-4 (exportLibrary.db)
// Mọi thứ chạy bằng WebCrypto của trình duyệt: nhanh và không cần thư viện.
// ===========================================================================

export const PASSPHRASE = 'r8gddnr4k847830ar6cqzbkk0el6qytmb3trbbx805jm74vez64i5o8fnrqryqls';
export const PAGE_SIZE = 4096;
export const RESERVED = 80;          // byte dự phòng cuối trang của SQLCipher-4
const USABLE = PAGE_SIZE - RESERVED; // 4016

import { cbcDecrypt } from './aes.js';

export function toHex(buf) {
  const b = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

export async function sha256Hex(data) {
  const view = data instanceof Uint8Array ? data : new Uint8Array(data);
  // digest cần view đúng kích thước -> dùng bản sao nếu byteOffset lệch
  const clean = (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength)
    ? view : new Uint8Array(view);
  return toHex(await crypto.subtle.digest('SHA-256', clean));
}

/** PBKDF2-HMAC-SHA512 256.000 vòng -> khoá AES-256 (32 byte đầu) */
export async function deriveSqlCipherKey(salt) {
  const pass = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(PASSPHRASE), 'PBKDF2', false, ['deriveBits']);
  let bits;
  try {
    bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: 256000, hash: 'SHA-512' }, pass, 512);
  } catch (e) {
    throw new Error('Trình duyệt này không hỗ trợ PBKDF2-SHA512. '
      + 'Hãy dùng Chrome hoặc Edge (bản mới nhất).');
  }
  return new Uint8Array(bits).slice(0, 32);
}

/**
 * Giải mã exportLibrary.db (SQLCipher-4) -> DB SQLite thuần.
 * Bố cục (giống hệt bản C# đã dùng thật):
 *   salt  = file[0:16]
 *   key   = PBKDF2-HMAC-SHA512(mật khẩu, salt, 256000, 64)[0:32]
 *   IV    = page[usable:usable+16]
 *   ct    = page[16:usable]  (trang 1)   /  page[0:usable]  (trang khác)
 *   80 byte cuối mỗi trang là vùng dự phòng (giữ 0)
 *   Trang 1: 16 byte đầu là header "SQLite format 3\0" (nằm ngoài vùng mã hoá),
 *            phần mã hoá giải ra phần còn lại của header + dữ liệu trang.
 *
 * Dùng AES-CBC thuần (js/aes.js) vì Chromium kiểm tra padding PKCS#7 khi
 * giải mã bằng WebCrypto, còn SQLCipher không dùng padding.
 *
 * Kích thước trang được dò tự động: sau khi giải mã 16 byte đầu vùng mã hoá
 * ta đọc được trường "page size" của header SQLite (offset 16-17) để xác nhận.
 */
export const PAGE_CANDIDATES = [4096, 1024, 8192, 65536, 512, 2048, 16384, 32768];

export const SQLITE_MAGIC = new Uint8Array([
  0x53, 0x51, 0x4c, 0x69, 0x74, 0x65, 0x20, 0x66,
  0x6f, 0x72, 0x6d, 0x61, 0x74, 0x20, 0x33, 0x00,
]);

export function isSqliteHeader(bytes) {
  if (!bytes || bytes.length < 16) return false;
  for (let i = 0; i < SQLITE_MAGIC.length; i++) if (bytes[i] !== SQLITE_MAGIC[i]) return false;
  return true;
}

export async function decryptSqlCipher(raw) {
  const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (data.length < 64) throw new Error('File quá nhỏ, không phải exportLibrary.db.');
  const salt = data.subarray(0, 16);
  const key = await deriveSqlCipherKey(salt);

  // ---- dò kích thước trang ----
  let pageSize = 0;
  let first = null;
  for (const ps of PAGE_CANDIDATES) {
    const usable = ps - RESERVED;
    if (usable <= 16 || usable + 16 > data.length) continue;
    const iv = data.subarray(usable, usable + 16);
    const ct = data.subarray(16, usable);
    let p;
    try {
      p = cbcDecrypt(key, iv, ct, new Uint8Array(ct.length));
    } catch (e) { continue; }
    if (!plausiblePage(p, ps)) continue;
    pageSize = ps;
    first = p;
    break;
  }
  if (!pageSize) {
    throw new Error('Không đọc được exportLibrary.db (sai khóa, sai định dạng, hoặc file hỏng).');
  }

  const usable = pageSize - RESERVED;
  const nPages = Math.floor(data.length / pageSize);
  const out = new Uint8Array(nPages * pageSize);
  const buf = new Uint8Array(usable);
  out.set(SQLITE_MAGIC, 0);
  out.set(first, 16);
  for (let p = 1; p < nPages; p++) {
    const off = p * pageSize;
    const iv = data.subarray(off + usable, off + usable + 16);
    const ct = data.subarray(off, off + usable);
    let body;
    try {
      body = cbcDecrypt(key, iv, ct, buf);
    } catch (err) {
      throw new Error(`Giải mã thất bại ở trang ${p}: ${err.message || err}`);
    }
    out.set(body, off);
  }
  return out;
}

/** kiểm tra phần giải ra có đúng header SQLite với kích thước trang ps không */
function plausiblePage(p, ps) {
  if (!p || p.length < 8) return false;
  // byte 16-17 của header SQLite = kích thước trang (big-endian), 1 nghĩa là 65536
  const want = ps === 65536 ? 1 : ps;
  const got = (p[0] << 8) | p[1];
  if (got !== want) return false;
  // byte 20 của header = số byte dự phòng mỗi trang (SQLCipher dùng 80)
  if (p[4] !== RESERVED) return false;
  return true;
}
