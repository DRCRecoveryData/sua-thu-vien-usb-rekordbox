// ===========================================================================
// devicesql.js - đọc & sửa container DeviceSQL cũ của Pioneer (export.pdb)
//
// Bố cục 1 trang (4096 byte):
//   [0:4]    luôn = 0
//   [4:8]    f1   - số hiệu trang (0 = trang rỗng/kết thúc)
//   [8:12]   rows - số bản ghi index trên trang
//   [12:16]  next - trang kế tiếp trong chuỗi (0 = hết chuỗi)
// Bảng thư mục 20 mục nằm ở offset 24, mỗi mục 8 byte (first_page, id):
//   bảng lẻ  (1,3,...,19) -> trang gốc là trang RỖNG (toàn số 0)
//   bảng chẵn (2,4,...,18) -> trang gốc là trang index sống, chuỗi kết ở
//                             trang rỗng của bảng lẻ đứng trước.
// Trang index mà rekordbox tự sinh giống nhau y hệt, chỉ khác 4 byte số trang
// ở offset 24 của phần thân -> lấy mẫu làm khung dựng lại.
// ===========================================================================

export const PS = 4096;

export class DeviceSQL {
  constructor(data) {
    this.data = data instanceof Uint8Array ? data : new Uint8Array(data);
    this.pages = Math.floor(this.data.length / PS);
    const dv = new DataView(this.data.buffer, this.data.byteOffset, this.data.byteLength);
    this.dv = dv;
    this.declared = dv.getUint32(12, true);
    this.ntables = dv.getUint32(8, true);
    this.tables = [];
    let off = 24;
    for (let t = 0; t < this.ntables; t++) {
      if (off + 8 > this.data.length) break;
      this.tables.push({ fp: dv.getUint32(off, true), id: dv.getUint32(off + 4, true) });
      off += 8;
    }
  }

  header(n) {
    const o = n * PS;
    if (o + 16 > this.data.length) return null;
    const d = this.dv;
    return {
      zero: d.getUint32(o, true),
      f1: d.getUint32(o + 4, true),
      rows: d.getUint32(o + 8, true),
      next: d.getUint32(o + 12, true),
    };
  }

  bodyIsZero(n) {
    const o = n * PS;
    if (o + PS > this.data.length) return null;
    for (let i = o + 16; i < o + PS; i++) if (this.data[i] !== 0) return false;
    return true;
  }

  /** chuỗi trang của từng bảng (dừng ở chỗ hở) */
  chains() {
    const res = {};
    for (let t = 0; t < this.tables.length; t++) {
      const chain = [];
      const seen = new Set();
      let cur = this.tables[t].fp;
      while (cur && !seen.has(cur) && cur * PS + 16 <= this.data.length) {
        seen.add(cur);
        chain.push(cur);
        const h = this.header(cur);
        if (!h) break;
        cur = h.next;
      }
      res[t] = chain;
    }
    return res;
  }

  /** tìm các lỗi */
  diagnose() {
    const problems = [];
    const chains = this.chains();
    const owners = new Map();
    for (let t = 0; t < this.tables.length; t++) {
      const fp = this.tables[t].fp;
      if (!owners.has(fp)) owners.set(fp, []);
      owners.get(fp).push(t);
    }

    const missing = new Set();
    for (let t = 0; t < this.tables.length; t++) {
      const fp = this.tables[t].fp;
      if (fp && fp >= this.pages) missing.add(fp);
    }
    for (const t of Object.keys(chains)) {
      const chain = chains[t];
      if (chain.length) {
        const h = this.header(chain[chain.length - 1]);
        if (h && h.next && h.next >= this.pages) missing.add(h.next);
      }
    }

    for (const p of Array.from(missing).sort((a, b) => a - b)) {
      const ts = owners.get(p) || [];
      const even = ts.filter((t) => t >= 2 && t % 2 === 0);
      if (even.length) {
        const t = even[0];
        problems.push({
          page: p, role: 'index-root', tables: ts, rebuildable: true,
          detail: `trang gốc của bảng ${t} (dự kiến ${Math.floor(t / 2) - 1} mục index)`,
        });
      } else if (ts.length) {
        problems.push({
          page: p, role: 'terminal', tables: ts, rebuildable: true,
          detail: `trang rỗng kết thúc của bảng ${ts.join(', ')}`,
        });
      } else {
        problems.push({
          page: p, role: 'unknown', tables: [], rebuildable: false,
          detail: 'trang được chuỗi trỏ tới nhưng không có trong bảng thư mục',
        });
      }
    }

    if (this.declared > this.pages) {
      problems.push({
        page: null, role: 'truncated', tables: [], rebuildable: true,
        detail: `header khai ${this.declared} trang nhưng file chỉ còn ${this.pages} trang`,
      });
    }

    for (let t = 0; t < this.tables.length; t++) {
      const fp = this.tables[t].fp;
      if (t >= 2 && t % 2 === 0 && fp && fp < this.pages && this.bodyIsZero(fp)) {
        problems.push({
          page: fp, role: 'index-root-erased', tables: [t], rebuildable: true,
          detail: `trang index của bảng ${t} bị xoá trắng`,
        });
      }
    }
    return problems;
  }

  /**
   * Dựng lại các trang bị mất.
   * template: 4080 byte = phần thân của một trang index do rekordbox sinh ra.
   */
  repair(template, strict = false) {
    const target = Math.max(this.declared, this.pages);
    const out = new Uint8Array(Math.max(this.data.length, target * PS));
    out.set(this.data.subarray(0, Math.min(this.data.length, out.length)));

    const owners = new Map();
    for (let t = 0; t < this.tables.length; t++) {
      const fp = this.tables[t].fp;
      if (!owners.has(fp)) owners.set(fp, []);
      owners.get(fp).push(t);
    }

    const notes = [];
    for (const pr of this.diagnose()) {
      const p = pr.page;
      if (p === null || p >= target) continue;
      if (strict && !pr.rebuildable) {
        notes.push(`trang ${p} giữ nguyên (chế độ chặt): ${pr.detail}`);
        continue;
      }
      const ts = owners.get(p) || [];
      const even = ts.filter((t) => t >= 2 && t % 2 === 0);
      const o = p * PS;
      if (even.length) {
        const t = even[0];
        const body = template.slice();
        const bdv = new DataView(body.buffer, body.byteOffset, body.byteLength);
        bdv.setUint32(24, p, true);
        let nxt = 0;
        if (t - 1 < this.tables.length) {
          const oddRoot = this.tables[t - 1].fp;
          if (oddRoot && oddRoot !== p && oddRoot < target) nxt = oddRoot;
        }
        const odv = new DataView(out.buffer);
        odv.setUint32(o, 0, true);
        odv.setUint32(o + 4, p, true);
        odv.setUint32(o + 8, Math.floor(t / 2) - 1, true);
        odv.setUint32(o + 12, nxt, true);
        out.set(body, o + 16);
        notes.push(`trang ${p} dựng lại làm trang gốc index của bảng ${t} `
          + `(rows=${Math.floor(t / 2) - 1}, next=${nxt}) - ${pr.detail}`);
      } else {
        out.fill(0, o, o + PS);
        notes.push(`trang ${p} dựng lại thành trang rỗng kết thúc chuỗi`);
      }
    }
    return { bytes: out.subarray(0, target * PS).slice(), notes };
  }
}

/** nạp mẫu trang index (tải từ assets/devicesql_template.bin) */
export async function loadTemplate(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error('Không nạp được mẫu trang index.');
  const buf = await res.arrayBuffer();
  if (buf.byteLength !== 4080) {
    throw new Error(`Mẫu trang index sai kích thước (${buf.byteLength} byte, cần 4080).`);
  }
  return new Uint8Array(buf);
}
