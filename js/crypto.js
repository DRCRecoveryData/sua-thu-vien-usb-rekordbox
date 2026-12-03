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
 * Bố cục: salt ở 16 byte đầu file, IV nằm cuối phần dữ liệu mỗi trang,
 * phần mã hoá là 4016 byte đầu trang (trang 1 chừa 16 byte đầu cho header).
 *
 * Dùng AES-CBC thuần (js/aes.js) vì Chromium kiểm tra padding PKCS#7 khi
 * giải mã bằng WebCrypto, còn SQLCipher không dùng padding.
 */
export async function decryptSqlCipher(raw) {
  const data = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  const nPages = Math.floor(data.length / PAGE_SIZE);
  if (nPages === 0) throw new Error('File quá nhỏ, không phải exportLibrary.db.');
  const salt = data.subarray(0, 16);
  const key = await deriveSqlCipherKey(salt);

  const out = new Uint8Array(nPages * PAGE_SIZE);
  const plain = new Uint8Array(USABLE);
  for (let p = 0; p < nPages; p++) {
    const off = p * PAGE_SIZE;
    const iv = data.subarray(off + USABLE, off + USABLE + 16);
    const ct = p === 0
      ? data.subarray(off + 16, off + USABLE)
      : data.subarray(off, off + USABLE);
    let body;
    try {
      body = cbcDecrypt(key, iv, ct, plain.subarray(0, ct.length));
    } catch (err) {
      throw new Error(`Giải mã thất bại ở trang ${p}: ${err.message || err}`);
    }
    if (p === 0) {
      out.set(new TextEncoder().encode('SQLite format 3\0'), 0);
      out.set(body, 16);
    } else {
      out.set(body, off);
    }
  }
  return out;
}

