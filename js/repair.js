// ===========================================================================
// repair.js - chẩn đoán & sửa thư viện thiết bị rekordbox, chạy trong trình duyệt
// ===========================================================================

import { DeviceSQL } from './devicesql.js';
import { decryptSqlCipher } from './crypto.js';
import { checkOneLibrary } from './sqlite.js';
import { Fat32Builder } from './fat32.js';

export const SIDECAR = ['exportLibrary.db-wal', 'exportLibrary.db-shm'];
const KEEP_FILES = ['export.pdb', 'exportExt.pdb', 'exportLibrary.db', 'RBFLTR.DAT'];

// ---------------------------------------------------------------------------
// Cây thư mục ảo
// ---------------------------------------------------------------------------
export class TreeSource {
  /** files: Map<đường dẫn tương đối, {size, mtime, read()}>; dirs: Map<đường dẫn, {mtime}> */
  constructor(files, dirs, prefix = '') {
    this.files = files;
    this.dirs = dirs;
    this.prefix = prefix;
    this.overrides = new Map();
    this.removed = new Set();     // đường dẫn cần xoá khỏi cây
  }

  async listDir(path) {
    const base = path ? path + '/' : '';
    const out = new Map();
    for (const p of this.dirs.keys()) {
      if (p === path) continue;
      if (!p.startsWith(base)) continue;
      const rest = p.slice(base.length);
      if (!rest || rest.includes('/')) continue;
      if (this.removed.has(p)) continue;
      out.set(rest, { name: rest, isDir: true });
    }
    for (const p of this.files.keys()) {
      if (!p.startsWith(base)) continue;
      const rest = p.slice(base.length);
      if (!rest || rest.includes('/')) continue;
      if (this.removed.has(p)) continue;
      if (!out.has(rest)) out.set(rest, { name: rest, isDir: false });
    }
    return Array.from(out.values());
  }

  async stat(path) {
    if (this.dirs.has(path)) return { size: 0, mtime: this.dirs.get(path).mtime };
    if (this.files.has(path)) return { size: this.files.get(path).size, mtime: this.files.get(path).mtime };
    let mtime = 0;
    for (const k of await this.listDir(path)) {
      const st = await this.stat(path ? path + '/' + k.name : k.name);
      if (st.mtime > mtime) mtime = st.mtime;
    }
    return { size: 0, mtime };
  }

  async readFile(path) {
    if (this.overrides.has(path)) return this.overrides.get(path);
    const f = this.files.get(path);
    if (!f) throw new Error('Thiếu tệp: ' + path);
    return await f.read();
  }

  /** tổng số byte của toàn bộ cây */
  totalBytes() {
    let n = 0;
    for (const f of this.files.values()) n += f.size;
    return n;
  }

  /** danh sách đường dẫn mọi tệp trong cây */
  async listFiles() {
    return Array.from(this.files.keys());
  }
}

// ---------------------------------------------------------------------------
// Dựng cây từ ZIP
// ---------------------------------------------------------------------------
function dosToUnix(entry) {
  const y = ((entry.dosDate >> 9) & 0x7f) + 1980;
  const mo = (entry.dosDate >> 5) & 0x0f;
  const d = entry.dosDate & 0x1f;
  const h = (entry.dosTime >> 11) & 0x1f;
  const mi = (entry.dosTime >> 5) & 0x3f;
  const s = (entry.dosTime & 0x1f) * 2;
  return Math.floor(new Date(y, mo - 1, d, h, mi, s).getTime() / 1000);
}

/**
 * Tìm vị trí thư mục thư viện trong ZIP.
 * Trả về { libDir, sourceRoot }:
 *   libDir     - thư mục chứa export.pdb, tính từ gốc ZIP
 *   sourceRoot - thư mục sẽ được đặt vào ổ (thường là chính thư mục PIONEER)
 */
export function detectLibraryDir(zip) {
  let libDir = null;
  for (const name of zip.order) {
    if (/(^|\/)rekordbox\/export\.pdb$/i.test(name)) {
      libDir = name.slice(0, name.length - 'export.pdb'.length).replace(/\/+$/, '');
      break;
    }
  }
  if (!libDir) {
    for (const name of zip.order) {
      if (/(^|\/)rekordbox\/exportLibrary\.db$/i.test(name)) {
        libDir = name.slice(0, name.length - 'exportLibrary.db'.length).replace(/\/+$/, '');
        break;
      }
    }
  }
  if (!libDir) return null;

  const segs = libDir.split('/');
  let idx = -1;
  for (let i = 0; i < segs.length; i++) {
    if (segs[i].toUpperCase() === 'PIONEER') idx = i;
  }
  let sourceRoot;
  if (idx >= 0) sourceRoot = segs.slice(0, idx + 1).join('/');
  else sourceRoot = segs.length > 1 ? segs.slice(0, segs.length - 1).join('/') : '';

  const libRel = libDir.startsWith(sourceRoot + '/')
    ? libDir.slice(sourceRoot.length + 1)
    : libDir;
  return { libDir, sourceRoot, libRel };
}

/** suy ra các thư mục cha từ danh sách tệp */
export function inferDirs(files, dirs) {
  for (const p of Array.from(files.keys())) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const d = parts.slice(0, i).join('/');
      if (!dirs.has(d)) dirs.set(d, { mtime: 0 });
    }
  }
  return dirs;
}

/** đường dẫn tương đối của một mục ZIP so với thư mục gốc (null = ngoài thư viện) */
export function zipRelOf(sourceRoot, name) {
  const n = String(name).replace(/^\/+|\/+$/g, '');
  if (!sourceRoot) return n;
  if (n === sourceRoot) return '';
  if (n.startsWith(sourceRoot + '/')) return n.slice(sourceRoot.length + 1);
  return null;
}

/** dựng TreeSource từ ZIP */
export async function sourceFromZip(zip, readEntry) {
  const found = detectLibraryDir(zip);
  if (!found) {
    throw new Error('Trong file ZIP không tìm thấy thư mục "rekordbox" của rekordbox.');
  }
  const { sourceRoot, libRel } = found;

  const files = new Map();
  const dirs = new Map();
  const norm = (p) => p.replace(/^\/+|\/+$/g, '');
  const relOf = (p) => {
    const n = norm(p);
    if (!sourceRoot) return n;
    if (n === sourceRoot) return '';
    if (n.startsWith(sourceRoot + '/')) return n.slice(sourceRoot.length + 1);
    return null;
  };

  for (const name of zip.order) {
    const entry = zip.entries.get(name);
    const r = relOf(name);
    if (r === null) continue;
    if (entry.isDir) {
      dirs.set(r, { mtime: dosToUnix(entry) });
      continue;
    }
    files.set(r, {
      size: entry.size,
      mtime: dosToUnix(entry),
      read: async () => await readEntry(zip, entry),
    });
  }
  // thư mục suy ra từ đường dẫn
  inferDirs(files, dirs);
  if (!dirs.has('')) dirs.set('', { mtime: 0 });

  const src = new TreeSource(files, dirs, sourceRoot);
  src.libDir = found.libDir;
  src.sourceRoot = sourceRoot;
  src.libRel = libRel;
  return src;
}

// ---------------------------------------------------------------------------
// Kiểm tra WAL nhiều thế hệ salt
// ---------------------------------------------------------------------------
export function inspectWal(data) {
  const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (u8.length < 32) return { frames: 0, generations: 0, stale: false };
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const psz = dv.getUint32(8, false);
  if (psz <= 0 || psz > 65536) return { frames: 0, generations: 0, stale: false };
  const nframes = Math.floor((u8.length - 32) / (psz + 24));
  const gens = new Set();
  for (let i = 0; i < nframes; i++) {
    const off = 32 + i * (psz + 24);
    gens.add(dv.getUint32(off + 8, false) + ':' + dv.getUint32(off + 12, false));
  }
  return { frames: nframes, generations: gens.size, stale: gens.size > 1 };
}

function isAllZero(u8) {
  for (let i = 0; i < u8.length; i++) if (u8[i] !== 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// Chẩn đoán
// ---------------------------------------------------------------------------
export async function scanLibrary(source, libRel) {
  const rep = {
    issues: [], devicesql: {}, oneLibrary: null, wal: null, garbage: [],
    missingArtwork: [], missingAnalysis: [],
  };
  const names = (await source.listDir(libRel)).map((f) => f.name);

  // các tệp bắt buộc của thư viện
  for (const req of ['export.pdb', 'exportExt.pdb', 'exportLibrary.db']) {
    if (!names.includes(req)) {
      rep.issues.push(`${req}: thiếu trong thư viện (không tự dựng lại được)`);
    }
  }

  for (const name of ['export.pdb', 'exportExt.pdb']) {
    if (!names.includes(name)) continue;
    const st = await source.stat(libRel + '/' + name);
    if (st.size < 64) {
      rep.issues.push(`${name}: tệp quá nhỏ (${st.size} byte)`);
      continue;
    }
    const data = await source.readFile(libRel + '/' + name);
    const dsql = new DeviceSQL(data);
    const probs = dsql.diagnose();
    if (dsql.ntables === 0 || dsql.declared === 0) {
      probs.push({
        page: null, role: 'header', tables: [], rebuildable: false,
        detail: `header hỏng (${dsql.ntables} bảng, khai ${dsql.declared} trang) - không dựng lại được`,
      });
    }
    rep.devicesql[name] = { size: st.size, pages: dsql.pages, declared: dsql.declared, problems: probs };
    for (const pr of probs) {
      rep.issues.push(`${name}: ${pr.detail} (trang ${pr.page === null ? '-' : pr.page})`);
    }
  }

  if (names.includes('exportLibrary.db')) {
    try {
      const enc = await source.readFile(libRel + '/exportLibrary.db');
      const dec = await decryptSqlCipher(enc);
      const check = await checkOneLibrary(dec);
      rep.oneLibrary = { ...check, size: enc.length };
      if (check.integrity !== 'ok') {
        rep.issues.push(`exportLibrary.db: integrity_check = ${check.integrity}`);
      }
      for (const p of check.missingArtwork) {
        if (!(await hasPath(source, stripPioneer(p)))) rep.missingArtwork.push(p);
      }
      for (const p of check.missingAnalysis) {
        if (!(await hasPath(source, stripPioneer(p)))) rep.missingAnalysis.push(p);
      }
    } catch (e) {
      rep.oneLibrary = { error: String((e && e.message) || e) };
      rep.issues.push(`exportLibrary.db: ${(e && e.message) || e}`);
    }
  } else {
    rep.issues.push('exportLibrary.db: không có trong thư viện');
  }

  for (const s of SIDECAR) {
    if (!names.includes(s)) continue;
    if (s.endsWith('-wal')) {
      const data = await source.readFile(libRel + '/' + s);
      const w = inspectWal(data);
      rep.wal = w;
      if (w.stale) rep.issues.push(`exportLibrary.db-wal: ${w.generations} thế hệ salt (WAL cũ) → sẽ xoá`);
      else rep.issues.push(`exportLibrary.db-wal: ${w.frames} khung, ${w.generations} thế hệ salt (còn sống)`);
    } else {
      rep.issues.push('exportLibrary.db-shm: tệp dùng chung còn sót → sẽ xoá');
    }
  }

  for (const name of names) {
    if (KEEP_FILES.includes(name)) continue;
    if (!name.includes('~')) continue;
    const data = await source.readFile(libRel + '/' + name);
    if (isAllZero(data)) rep.garbage.push(name);
  }
  if (rep.garbage.length) rep.issues.push(`Tệp rác 8.3 còn sót: ${rep.garbage.join(', ')}`);

  return rep;
}

function stripPioneer(p) {
  let s = String(p).replace(/^\/+/, '');
  if (s.toUpperCase().startsWith('PIONEER/')) s = s.slice(8);
  return s;
}

// ---------------------------------------------------------------------------
// Sửa
// ---------------------------------------------------------------------------
export async function fixLibrary(source, libRel, template) {
  const report = await scanLibrary(source, libRel);
  const overrides = new Map();
  const remove = [];
  const notes = [];

  for (const name of ['export.pdb', 'exportExt.pdb']) {
    const entry = report.devicesql[name];
    if (!entry || !entry.problems.length) continue;
    const data = await source.readFile(libRel + '/' + name);
    const dsql = new DeviceSQL(data);
    const res = dsql.repair(template, false);
    overrides.set(libRel + '/' + name, res.bytes);
    for (const n of res.notes) notes.push(`${name}: ${n}`);
  }

  for (const s of SIDECAR) {
    const exists = await hasPath(source, libRel + '/' + s);
    if (!exists) continue;
    if (s.endsWith('-wal') && report.wal && !report.wal.stale) {
      notes.push(`giữ lại ${s} (WAL còn sống)`);
      continue;
    }
    remove.push(libRel + '/' + s);
    notes.push(`xoá ${s}`);
  }

  for (const g of report.garbage) {
    remove.push(libRel + '/' + g);
    notes.push(`xoá tệp rác ${g}`);
  }

  const after = await scanLibrary(applyOverrides(source, overrides), libRel);
  return { overrides, remove, notes, report, after };
}

export function applyOverrides(source, overrides) {
  // nguồn đọc từ ZIP
  if (source instanceof TreeSource) {
    const s = new TreeSource(source.files, source.dirs, source.prefix);
    s.libDir = source.libDir;
    s.sourceRoot = source.sourceRoot;
    s.libRel = source.libRel;
    s.overrides = overrides;
    if (source.removed) s.removed = source.removed;
    return s;
  }
  // nguồn đọc trực tiếp từ ổ USB: bọc lại để áp dụng file đã sửa
  return {
    vol: source.vol,
    prefix: source.prefix,
    libDir: source.libDir,
    sourceRoot: source.sourceRoot,
    libRel: source.libRel,
    overrides,
    removed: source.removed,
    listDir: (p) => source.listDir(p),
    stat: (p) => source.stat(p),
    listFiles: () => source.listFiles(),
    readFile: async (p) => {
      if (overrides.has(p)) return overrides.get(p);
      return source.readFile(p);
    },
    totalBytes: async () => {
      let n = 0;
      const files = await source.listFiles();
      for (const f of files) {
        try {
          const st = await source.stat(f);
          n += (st && st.size) || 0;
        } catch (e) { /* bỏ qua */ }
      }
      return n;
    },
  };
}

async function hasPath(source, path) {
  const i = path.lastIndexOf('/');
  const parent = path.slice(0, i);
  const name = path.slice(i + 1);
  const list = await source.listDir(parent);
  return list.some((e) => e.name === name);
}

// ---------------------------------------------------------------------------
// Dựng ảnh FAT32
// ---------------------------------------------------------------------------
export async function buildImage(source, totalBytes, label = 'REKORDBOX') {
  const vol = new Fat32Builder({ totalBytes, clusterBytes: 4096, label });
  await vol.build(source, 'PIONEER');
  return { image: vol.image(), files: vol.filesWritten, bytes: vol.bytesWritten, clusters: vol.clusters };
}

export function chooseVolumeSize(contentBytes, minBytes = 512 * 1024 * 1024) {
  const need = Math.ceil((contentBytes * 1.12) / (512 * 1024 * 1024)) * 512 * 1024 * 1024;
  return Math.max(minBytes, need);
}
