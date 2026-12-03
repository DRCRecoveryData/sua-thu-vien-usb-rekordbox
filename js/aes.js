// ===========================================================================
// aes.js - AES-256 giải mã CBC thuần JavaScript (không phụ thuộc WebCrypto)
//
// Lý do không dùng crypto.subtle.decrypt: Chromium kiểm tra padding PKCS#7
// khi giải mã AES-CBC, còn SQLCipher mã hoá KHÔNG dùng padding -> OperationError.
// Bản này giải mã thô, giống hệt tools/aes.py đã dùng để đối chiếu.
// ===========================================================================

const SBLOCK = 16;

// --- bảng nhân GF(2^8) -----------------------------------------------------
const MUL = (() => {
  const t = new Uint8Array(256 * 256);
  for (let a = 0; a < 256; a++) {
    for (let b = 0; b < 256; b++) {
      let r = 0, x = a, y = b;
      for (let i = 0; i < 8; i++) {
        if (y & 1) r ^= x;
        const hi = x & 0x80;
        x = (x << 1) & 0xff;
        if (hi) x ^= 0x1b;
        y >>= 1;
      }
      t[a * 256 + b] = r;
    }
  }
  return t;
})();

const mul = (a, b) => MUL[a * 256 + b];

// --- SBOX & INV_SBOX (dựng giống hệt tools/aes.py) -------------------------
const SBOX = (() => {
  const inv = new Uint8Array(256);
  for (let i = 1; i < 256; i++) {
    for (let j = 1; j < 256; j++) {
      if (mul(i, j) === 1) { inv[i] = j; break; }
    }
  }
  const sbox = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const x = inv[i];
    let s = x, r = x;
    for (let k = 0; k < 4; k++) {
      r = ((r << 1) | (r >> 7)) & 0xff;
      s ^= r;
    }
    sbox[i] = s ^ 0x63;
  }
  return sbox;
})();

const INV_SBOX = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) t[SBOX[i]] = i;
  return t;
})();

/** xuất SBOX để đối chiếu (dùng cho debug) */
export const SBOX_DUMP = Array.from(SBOX).map((x) => x.toString(16).padStart(2, '0')).join('');

/** mở rộng khoá: trả về { w: Uint8Array (4*(nr+1)*4 byte), nr }
 *  Mỗi "từ" (word) dài 4 byte nằm liên tiếp: từ i ở byte i*4. */
export function expandKey(key) {
  const nk = key.length >> 2;
  const nr = nk + 6;
  const w = new Uint8Array(4 * (nr + 1) * 4);
  for (let i = 0; i < nk; i++) {
    for (let r = 0; r < 4; r++) w[i * 4 + r] = key[4 * i + r];
  }
  let rcon = 1;
  for (let i = nk; i < 4 * (nr + 1); i++) {
    const t0 = w[(i - 1) * 4], t1 = w[(i - 1) * 4 + 1];
    const t2 = w[(i - 1) * 4 + 2], t3 = w[(i - 1) * 4 + 3];
    let a0, a1, a2, a3;
    if (i % nk === 0) {
      a0 = SBOX[t1] ^ rcon; a1 = SBOX[t2]; a2 = SBOX[t3]; a3 = SBOX[t0];
      rcon = mul(rcon, 2);
    } else if (nk > 6 && i % nk === 4) {
      a0 = SBOX[t0]; a1 = SBOX[t1]; a2 = SBOX[t2]; a3 = SBOX[t3];
    } else {
      a0 = t0; a1 = t1; a2 = t2; a3 = t3;
    }
    const p = (i - nk) * 4;
    const q = i * 4;
    w[q] = w[p] ^ a0; w[q + 1] = w[p + 1] ^ a1;
    w[q + 2] = w[p + 2] ^ a2; w[q + 3] = w[p + 3] ^ a3;
  }
  return { w, nr };
}

const S = new Uint8Array(16);

function addRoundKey(w, rnd) {
  const base = rnd * 16;
  for (let i = 0; i < 16; i++) S[i] ^= w[base + i];
}

function invSubBytes() {
  for (let i = 0; i < 16; i++) S[i] = INV_SBOX[S[i]];
}

function invShiftRows() {
  // trạng thái lưu theo chỉ số r + 4*c; dịch hàng sang phải (theo chuẩn AES)
  let t;
  t = S[1];  S[1]  = S[13]; S[13] = S[9];  S[9]  = S[5];  S[5]  = t;    // r=1
  t = S[2];  S[2]  = S[10]; S[10] = t;                                  // r=2
  t = S[6];  S[6]  = S[14]; S[14] = t;                                  // r=2
  t = S[3];  S[3]  = S[7];  S[7]  = S[11]; S[11] = S[15]; S[15] = t;     // r=3
}

function invMixColumns() {
  for (let c = 0; c < 4; c++) {
    const i = c * 4;
    const a0 = S[i], a1 = S[i + 1], a2 = S[i + 2], a3 = S[i + 3];
    S[i]     = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
    S[i + 1] = mul(a0, 9)  ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
    S[i + 2] = mul(a0, 13) ^ mul(a1, 9)  ^ mul(a2, 14) ^ mul(a3, 11);
    S[i + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9)  ^ mul(a3, 14);
  }
}

/** giải mã 1 khối 16 byte */
export function decryptBlock(block, w, nr, out) {
  for (let i = 0; i < 16; i++) S[i] = block[i];
  addRoundKey(w, nr);
  for (let rnd = nr - 1; rnd >= 1; rnd--) {
    invShiftRows();
    invSubBytes();
    addRoundKey(w, rnd);
    invMixColumns();
  }
  invShiftRows();
  invSubBytes();
  addRoundKey(w, 0);
  for (let i = 0; i < 16; i++) out[i] = S[i];
  return out;
}

/** giải mã CBC thô (không kiểm tra padding) */
export function cbcDecrypt(key, iv, data, out) {
  const { w, nr } = expandKey(key);
  const res = out || new Uint8Array(Math.floor(data.length / 16) * 16);
  let cur = new Uint8Array(16);
  let prev = new Uint8Array(16);
  prev.set(iv);
  const dec = new Uint8Array(16);
  let o = 0;
  for (let i = 0; i + 16 <= data.length; i += 16) {
    for (let k = 0; k < 16; k++) cur[k] = data[i + k];
    decryptBlock(cur, w, nr, dec);
    for (let k = 0; k < 16; k++) res[o + k] = dec[k] ^ prev[k];
    o += 16;
    const tmp = prev;
    prev = cur;
    cur = tmp;          // dùng lại bộ đệm cũ làm "cur" cho vòng sau
  }
  return res;
}

/** tự kiểm tra bằng vector chuẩn NIST FIPS-197 (giải mã) */
export function selfTest() {
  const pt = new Uint8Array([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77,
    0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff]);
  const out = new Uint8Array(16);

  // AES-256: key 000102..1f, ciphertext 8ea2b7ca516745bfeafc49904b496089
  const k256 = new Uint8Array(32);
  for (let i = 0; i < 32; i++) k256[i] = i;
  const e256 = expandKey(k256);
  const c256 = new Uint8Array([0x8e, 0xa2, 0xb7, 0xca, 0x51, 0x67, 0x45, 0xbf,
    0xea, 0xfc, 0x49, 0x90, 0x4b, 0x49, 0x60, 0x89]);
  decryptBlock(c256, e256.w, e256.nr, out);
  for (let i = 0; i < 16; i++) if (out[i] !== pt[i]) return false;

  // AES-128: key 000102..0f, ciphertext 69c4e0d86a7b0430d8cdb78070b4c55a
  const k128 = new Uint8Array(16);
  for (let i = 0; i < 16; i++) k128[i] = i;
  const e128 = expandKey(k128);
  const c128 = new Uint8Array([0x69, 0xc4, 0xe0, 0xd8, 0x6a, 0x7b, 0x04, 0x30,
    0xd8, 0xcd, 0xb7, 0x80, 0x70, 0xb4, 0xc5, 0x5a]);
  decryptBlock(c128, e128.w, e128.nr, out);
  for (let i = 0; i < 16; i++) if (out[i] !== pt[i]) return false;

  return true;
}

