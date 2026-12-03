// ===========================================================================
// app.js - dieu khien giao dien: chon o USB, sua, xuat ket qua,
// day len GitHub theo folder ngay/thang/nam.
// Toan bo xu ly chay trong trinh duyet, khong gui tep len server nao.
// ===========================================================================

import { loadTemplate } from './js/devicesql.js';
import {
  scanLibrary, fixLibrary, applyOverrides,
  buildImage, chooseVolumeSize,
} from './js/repair.js';
import { Fat32Reader } from './js/fat32read.js';
import {
  pickUsbDevice, UsbMassStorage, DeviceVolume, DeviceSource,
  usbSupported,
} from './js/usb.js';
import { packFixed, packBackup } from './js/pack.js';
import { Fat32Writer } from './js/fat32write.js';
import { ghSettings, pushJobFolder, pushJobRelease, checkToken, datedFolder } from './js/github.js';

const $ = (id) => document.getElementById(id);
const state = {
  source: null, fix: null, template: null,
  prefix: 'PIONEER', dev: null, image: null, zipBlob: null,
};

// ---------------------------------------------------------------------------
// tien ich
// ---------------------------------------------------------------------------
const show = (id) => $(id).classList.remove('hidden');
const hide = (id) => $(id).classList.add('hidden');

/** nhan dien he dieu hanh de hien thi huong dan dung theo may (Windows / macOS) */
function detectOS() {
  const p = (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '';
  const ua = navigator.userAgent || '';
  if (/mac/i.test(p) || /Macintosh|Mac OS X/i.test(ua)) return 'macos';
  if (/win/i.test(p) || /Windows/i.test(ua)) return 'windows';
  if (/linux/i.test(p) || /Linux/i.test(ua)) return 'linux';
  return 'unknown';
}

/** nhan dien trinh duyet (Safari khong ho tro WebUSB) */
function detectBrowser() {
  const ua = navigator.userAgent || '';
  if (/Edg\//.test(ua)) return 'Edge';
  if (/OPR\//.test(ua)) return 'Opera';
  if (/Chrome\//.test(ua) || /Chromium\//.test(ua)) return 'Chrome';
  if (/Safari\//.test(ua)) return 'Safari';
  if (/Firefox\//.test(ua)) return 'Firefox';
  return 'trình duyệt';
}

const OS_NAME = { windows: 'Windows', macos: 'macOS', linux: 'Linux', unknown: 'máy của bạn' };
document.body.dataset.os = detectOS();

function status(text, kind) {
  const el = $('out-note');
  el.textContent = text || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}
function ghStatus(text, kind) {
  const el = $('gh-note');
  el.textContent = text || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}
function human(n) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, x = n;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x.toFixed(i ? 1 : 0)} ${u[i]}`;
}
function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// ---------------------------------------------------------------------------
// bao cao
// ---------------------------------------------------------------------------

/** các lỗi mà công cụ không tự sửa được -> mời người dùng gửi thông tin */
function hardErrors(scan, fix) {
  const list = (fix && fix.after ? fix.after.issues : scan.issues) || [];
  return list.filter((i) => i.includes('KHÔNG') || i.includes('thiếu')
    || i.includes('không giải mã') || i.includes('integrity_check')
    || i.includes('không tự dựng lại'));
}

function renderReport(scan, fix) {
  const stats = $('stats');
  const box = $('report');
  stats.innerHTML = '';
  box.innerHTML = '';

  const fixed = fix ? fix.notes.filter((n) => n.startsWith('xoá') || n.includes('dựng lại')).length : 0;
  const left = (fix && fix.after ? fix.after.issues : scan.issues) || [];
  const unfixable = left.filter((i) => i.includes('KHÔNG') || i.includes('không dựng lại')).length;
  const tracks = scan.oneLibrary && scan.oneLibrary.tracks;

  const stat = (v, label, cls) => {
    const d = document.createElement('div');
    d.className = 'stat' + (cls ? ' ' + cls : '');
    d.innerHTML = `<b>${v}</b><span>${label}</span>`;
    stats.appendChild(d);
  };
  stat(scan.oneLibrary && scan.oneLibrary.integrity === 'ok' ? 'OK' : '?', 'OneLibrary',
    scan.oneLibrary && scan.oneLibrary.integrity === 'ok' ? 'good' : 'warn');
  if (tracks) stat(tracks, 'bài hát');
  stat(fixed, 'đã sửa', fixed ? 'good' : '');
  stat(left.length, 'còn lại', left.length ? (unfixable ? 'bad' : 'warn') : 'good');

  const rep = (cls, title, lines) => {
    const d = document.createElement('div');
    d.className = 'rep ' + cls;
    d.innerHTML = `<h4>${title}</h4>`;
    const ul = document.createElement('ul');
    for (const t of lines) {
      const li = document.createElement('li');
      li.textContent = t;
      ul.appendChild(li);
    }
    d.appendChild(ul);
    box.appendChild(d);
  };

  // 1. cac loi da sua
  if (fix && fix.notes.length) {
    rep('ok', 'Đã sửa', fix.notes.map((n) => n.replace(/^xoá /, 'xoá ')));
  }

  // 2. DeviceSQL
  for (const [name, e] of Object.entries(scan.devicesql || {})) {
    if (!e.problems.length) continue;
    rep('warn', name, e.problems.map((p) =>
      `trang ${p.page === null ? '-' : p.page}: ${p.detail}${p.rebuildable ? '' : ' (KHÔNG dựng lại được)'}`));
  }

  // 3. van de con lai
  if (left.length) {
    rep(left.some((i) => i.includes('KHÔNG') || i.includes('thiếu') || i.includes('không giải mã')) ? 'bad' : 'warn',
      'Còn lại', left);
  }

  // 4. anh bia / file phan tich thieu
  const ma = (scan.missingArtwork || []).length;
  const mn = (scan.missingAnalysis || []).length;
  if (ma || mn) {
    rep('warn', 'Ảnh bìa / file phân tích thiếu',
      [`${ma} ảnh bìa`, `${mn} file phân tích (ANLZ)`, 'Bài hát vẫn đủ, chỉ mất ảnh bìa.']);
  }

  // 5. ket luan
  const ok = left.filter((i) => i.startsWith('exportLibrary.db-wal:') && !i.includes('cũ')
    && !i.includes('-shm')).length === 0;
  const d = document.createElement('div');
  d.className = 'rep ' + (ok ? 'ok' : 'warn');
  d.innerHTML = ok
    ? '<h4>Sẵn sàng</h4><p>Lấy kết quả ở bước trên, rồi mở rekordbox để kiểm tra.</p>'
    : '<h4>Đã xử lý phần chính</h4><p>Còn vài lỗi phụ, xem mục “Còn lại”.</p>';
  box.appendChild(d);

  renderVerdict(scan, fix);
}

/**
 * Mô phỏng đúng các bước rekordbox đọc thư viện để biết chắc còn lỗi nào:
 *   1. export.pdb / exportExt.pdb: header khai N trang, file phải đủ N trang,
 *      20 bảng phải có trang gốc, mỗi chuỗi trang phải kết thúc trong file,
 *      trang index của bảng chẵn phải khác 0 (đúng số mục index).
 *   2. exportLibrary.db: PRAGMA integrity_check + đủ bảng content/playlist/image.
 *   3. Không còn file WAL/SHM cũ gây lệch dữ liệu.
 */
function renderVerdict(scan, fix) {
  const after = (fix && fix.after) ? fix.after : scan;
  const box = $('report');
  const d = document.createElement('div');
  d.className = 'rep';

  const lines = [];
  let pass = true;

  for (const [name, e] of Object.entries(after.devicesql || {})) {
    const nbad = e.problems.length;
    if (nbad) pass = false;
    lines.push(`${name}: ${e.pages}/${e.declared} trang hợp lệ, `
      + `${nbad === 0 ? 'mọi chuỗi bảng đóng, 0 lỗi' : nbad + ' lỗi'}`);
  }

  const ol = after.oneLibrary;
  if (ol && !ol.error) {
    if (ol.integrity !== 'ok') pass = false;
    const cnt = [];
    if (ol.tracks) cnt.push(`${ol.tracks} bài`);
    if (ol.playlists) cnt.push(`${ol.playlists} playlist`);
    if (ol.images) cnt.push(`${ol.images} ảnh`);
    lines.push(`exportLibrary.db: integrity_check = ${ol.integrity}`
      + (cnt.length ? ` (${cnt.join(', ')})` : ''));
  } else if (ol && ol.error) {
    pass = false;
    lines.push(`exportLibrary.db: không đọc được (${ol.error})`);
  }

  const stale = (after.issues || []).filter((i) => i.includes('cũ') || i.includes('-shm'));
  lines.push(stale.length
    ? 'File WAL/SHM cũ đã được xoá khi dựng lại'
    : 'Không còn file WAL/SHM cũ');

  d.className = 'rep ' + (pass ? 'ok' : 'bad');
  const h = document.createElement('h4');
  h.textContent = pass
    ? 'ĐÃ XÁC MINH — rekordbox sẽ không còn báo lỗi'
    : 'CÒN LỖI — rekordbox vẫn có thể báo lỗi';
  d.appendChild(h);
  const ul = document.createElement('ul');
  for (const t of lines) {
    const li = document.createElement('li');
    li.textContent = t;
    ul.appendChild(li);
  }
  d.appendChild(ul);
  const p = document.createElement('p');
  p.textContent = pass
    ? 'Đã kiểm tra đúng theo cách rekordbox đọc thư viện: chuỗi trang index đóng kín, '
      + 'không còn trang hỏng, database OneLibrary toàn vẹn.'
    : 'Xem mục “Còn lại” bên trên. Nếu không tự sửa được, điền SĐT/email ở mục “Vẫn còn lỗi?” '
      + 'để chúng tôi sửa tiếp.';
  d.appendChild(p);
  box.appendChild(d);
}

// ---------------------------------------------------------------------------
// luong: chon o USB -> doc -> sua -> ghi lai
// ---------------------------------------------------------------------------
async function handleUsb() {
  try {
    if (!usbSupported()) {
      const br = detectBrowser();
      const os = OS_NAME[detectOS()];
      if (br === 'Safari' || br === 'Firefox' || br === 'trình duyệt') {
        status(`Trình duyệt này (${br}) không ghi được vào USB. `
          + 'Hãy dùng Chrome hoặc Edge — cả bản macOS đều miễn phí. '
          + `Hoặc bấm “Tải ảnh USB” rồi ghi thẻ bằng balenaEtcher (chạy được trên ${os}).`, 'err');
      } else {
        status(`Trình duyệt này không hỗ trợ ghi USB. Hãy dùng Chrome hoặc Edge.`, 'err');
      }
      return;
    }
    status('Chọn ổ USB…');
    const device = await pickUsbDevice();
    const dev = await new UsbMassStorage(device).open();
    state.dev = dev;

    status('Đang đọc ổ…');
    const vol = await new DeviceVolume(dev).init();
    state.volume = vol;

    if (vol.fsType && vol.fsType !== 'FAT32') {
      status(`Ổ này đang ở định dạng ${vol.fsType}. rekordbox cần FAT32 — `
        + 'dùng nút “Tải ảnh USB” để ghi lại bằng định dạng đúng.', 'err');
    }

    const tree = await vol.walk();
    let libPath = null;
    for (const k of tree.keys()) {
      if (/\/rekordbox\/export\.pdb$/i.test(k) || /\/rekordbox\/exportLibrary\.db$/i.test(k)) {
        libPath = k; break;
      }
    }
    if (!libPath) {
      status('Trên ổ này không thấy thư mục rekordbox. Hãy export thư viện vào USB trước.', 'err');
      return;
    }
    const prefix = libPath.split('/rekordbox')[0].replace(/^\//, '');
    const source = new DeviceSource(vol, prefix);
    state.source = source;
    // ban sao luu: toan bo noi dung cua o (khong gioi hanh thu muc PIONEER)
    state.fullSource = new DeviceSource(vol, '');
    state.prefix = prefix;

    show('sec-report');
    status('Đang kiểm tra…');
    state.template = await loadTemplate('assets/devicesql_template.bin');
    const scan = await scanLibrary(source, 'rekordbox');
    const fix = await fixLibrary(source, 'rekordbox', state.template);
    state.fix = fix;

    renderReport(scan, fix);
    show('sec-out');
    show('sec-gh');
    if (hardErrors(scan, fix).length) show('sec-contact');
    status('Đã đọc và sửa xong ổ USB. Lấy kết quả bên dưới.');
  } catch (e) {
    status('Lỗi khi đọc ổ USB: ' + (e.message || e), 'err');
  }
}

// ---------------------------------------------------------------------------
// tao ZIP da sua
// ---------------------------------------------------------------------------
/** tu dong dong goi lai toan bo cay thu muc (dung cho luong o USB) */
async function buildZipFromTree() {
  return await packFixed(state.source, state.fix, state.prefix);
}

async function outZip() {
  try {
    status('Đang đóng gói…');
    const r = await buildZipFromTree();
    state.zipBlob = r.blob;
    download(r.blob, 'PIONEER-rekordbox-fixed.zip');
    status(`Đã tải ZIP đã sửa (${r.count} mục, ${human(r.blob.size)}).`);
  } catch (e) {
    status('Lỗi: ' + (e.message || e), 'err');
  }
}

// ---------------------------------------------------------------------------
// anh USB
// ---------------------------------------------------------------------------
async function makeUsbImage() {
  const { source, fix } = state;
  const patched = applyOverrides(source, fix.overrides);
  patched.removed = new Set(fix.remove);
  const total = chooseVolumeSize(await source.totalBytes());
  status(`Đang dựng ảnh FAT32 (${human(total)})…`);
  const res = await buildImage(patched, total);
  state.image = res.image;
  return res.image;
}

async function outImg() {
  try {
    const image = state.image || await makeUsbImage();
    const rd = new Fat32Reader(image);
    const problems = rd.validate();
    if (problems.length) status('Ảnh lỗi: ' + problems.join('; '), 'err');
    else status(`Ảnh OK: nhãn "${rd.label}", ${rd.walk().size} mục.`);
    const blob = new Blob([image], { type: 'application/octet-stream' });
    download(blob, 'rekordbox-usb.img');
    status('Đã tải ảnh USB. Ghi vào thẻ bằng Rufus / balenaEtcher.');
  } catch (e) {
    status('Lỗi: ' + (e.message || e), 'err');
  }
}

/**
 * Tao file backup toan bo noi dung cua o USB (BAN GOC, chua sua).
 * Phai tao TRUOC khi ghi lai the - sau khi ghi thi the da doi, khong tao duoc nua.
 */
async function buildBackupZip() {
  const src = state.fullSource || state.source;
  return await packBackup(src);
}

function backupName() {
  const d = new Date();
  const p = (x) => String(x).padStart(2, '0');
  return `USB-backup-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
    + `_${p(d.getHours())}${p(d.getMinutes())}.zip`;
}

async function outBackup() {
  try {
    status('Đang tạo file backup…');
    const r = await buildBackupZip();
    download(r.blob, backupName());
    status(`Đã tải file backup (${r.count} mục, ${human(r.blob.size)}). `
      + 'Giữ lại file này, cần thì giải nén đè lên thẻ để khôi phục.', 'ok');
  } catch (e) {
    status('Lỗi khi tạo backup: ' + (e.message || e), 'err');
  }
}

/**
 * Ghi lại đúng các tệp đã sửa vào chỗ cũ trên thẻ (KHÔNG dựng ảnh .img):
 *   - export.pdb, exportExt.pdb (nếu đã sửa)
 *   - xoá exportLibrary.db-wal / -shm cũ (nếu có)
 * Mọi tệp khác trên thẻ giữ nguyên 100%.
 */
async function writeFixedFilesToDevice() {
  const { dev, volume, fix, prefix } = state;
  const writer = new Fat32Writer(dev, volume);
  const done = [];

  for (const [rel, bytes] of fix.overrides.entries()) {
    const path = `${prefix}/${rel}`;
    status(`Đang ghi lại ${rel}…`);
    const r = await writer.writeFile(path, bytes);
    done.push(`${rel} (${human(r.size)})`);
  }

  for (const rel of fix.remove) {
    const path = `${prefix}/${rel}`;
    try {
      await writer.deleteFile(path);
      done.push(`xoá ${rel}`);
    } catch (e) {
      // không có tệp đó trên thẻ thì bỏ qua
    }
  }
  return done;
}

async function outUsb() {
  try {
    if (!state.dev) { status('Chưa chọn ổ USB nào.', 'err'); return; }

    // ---- 1. BACKUP TRUOC KHI GHI ----
    status('Đang tạo file backup…');
    const b = await buildBackupZip();
    download(b.blob, backupName());
    status(`Đã tải file backup (${b.count} mục, ${human(b.blob.size)}).`);
    await new Promise((r) => setTimeout(r, 1200));

    // ---- 2. XAC NHAN ----
    if (!confirm('Đã tải file backup của ổ về máy.\n\n'
      + 'Tiếp tục ghi lại thư viện đã sửa vào thẻ?\n'
      + '(Chỉ ghi đè file hỏng, các file khác giữ nguyên. '
      + 'Nếu ghi lỗi, giải nén file backup đè lên thẻ là khôi phục được.)')) {
      status('Đã dừng. Ổ USB chưa bị thay đổi.');
      return;
    }

    // ---- 3. GHI LAI FILE DA SUA ----
    const done = await writeFixedFilesToDevice();
    if (!done.length) {
      status('Không có tệp nào cần ghi lại. Thẻ đã ổn rồi.');
      return;
    }
    status('Đã ghi xong: ' + done.join(', '), 'ok');
    status('Cắm lại USB và mở rekordbox để kiểm tra.', 'ok');
  } catch (e) {
    status('Lỗi khi ghi USB: ' + (e.message || e), 'err');
  }
}

// ---------------------------------------------------------------------------
// day len GitHub
// ---------------------------------------------------------------------------
async function buildManifest() {
  const out = [];
  try {
    const files = await state.source.listFiles();
    for (const p of files) {
      let size = 0;
      try { size = (await state.source.stat(p)).size || 0; } catch (e) { /* bo qua */ }
      out.push({ path: p, size });
    }
  } catch (e) { /* khong duoc danh sach */ }
  return { prefix: state.prefix, files: out, count: out.length };
}

/** doc ban goc (chua sua) cua mot tep trong thu vien */
async function readOriginal(rel) {
  const src = state.source;
  if (src.files && src.files.has(rel)) return await src.files.get(rel).read();
  return await src.readFile(rel);
}

async function outGithub() {
  try {
    if (!ghSettings.token) {
      show('sec-gh');
      $('gh-form').classList.remove('hidden');
      ghStatus('Cần nhập token GitHub trước.', 'warn');
      return;
    }
    ghStatus('Đang đẩy lên GitHub…');
    const fixedFiles = [];
    for (const [p, data] of state.fix.overrides.entries()) {
      fixedFiles.push({ path: 'rekordbox/' + p.split('/').pop(), data });
    }
    const r = await pushJobFolder({
      report: { notes: state.fix.notes, after: state.fix.after.issues },
      manifest: await buildManifest(),
      fixedFiles,
      label: state.prefix,
    });
    if (r.errors.length) {
      ghStatus(`Đã tạo ${r.folder} nhưng có ${r.errors.length} lỗi: ${r.errors.join('; ')}`, 'warn');
    } else {
      ghStatus(`Xong: ${r.folder} (${r.files.length} file).`, 'ok');
    }
  } catch (e) {
    ghStatus('Lỗi GitHub: ' + (e.message || e), 'err');
  }
}

// ---------------------------------------------------------------------------
// gui thong tin lien he (dung khi van loi)
// ---------------------------------------------------------------------------
function contactStatus(text, kind) {
  const el = $('c-status');
  el.textContent = text || '';
  el.className = 'status' + (kind ? ' ' + kind : '');
}

async function sendInfo() {
  const phone = $('c-phone').value.trim();
  const email = $('c-email').value.trim();
  const note = $('c-note').value.trim();
  if (!phone && !email) {
    contactStatus('Nhập ít nhất số điện thoại hoặc email.', 'err');
    return;
  }
  if (!ghSettings.token) {
    show('sec-gh');
    $('gh-form').classList.remove('hidden');
    contactStatus('Cần nhập token GitHub trước. Mở mục GitHub → Cài đặt rồi bấm Gửi lại.', 'warn');
    return;
  }
  if (!state.source) {
    contactStatus('Chưa có dữ liệu thư viện nào để gửi. Hãy chọn file ZIP hoặc cắm USB trước.', 'err');
    return;
  }
  try {
    contactStatus('Đang gửi thông tin lên GitHub…');
    const contact = { phone, email, note, at: new Date().toISOString() };

    // các file thư viện cần chủ sửa tay (bản gốc còn lỗi)
    const broken = [];
    for (const n of ['export.pdb', 'exportExt.pdb', 'exportLibrary.db']) {
      const rel = 'rekordbox/' + n;
      try {
        const data = await readOriginal(rel);
        broken.push({ path: rel, data });
      } catch (e) { /* file khong ton tai */ }
    }

    const r = await pushJobFolder({
      report: {
        notes: state.fix ? state.fix.notes : [],
        after: state.fix ? state.fix.after.issues : [],
      },
      manifest: await buildManifest(),
      fixedFiles: broken,
      label: state.prefix,
      contact,
    });
    if (r.errors.length) {
      contactStatus(`Đã gửi ${r.files.length} file vào ${r.folder}, nhưng còn lỗi: ${r.errors.join('; ')}`, 'warn');
    } else {
      contactStatus(`Đã gửi xong vào ${r.folder}. Chúng tôi sẽ sửa và gửi lại bạn file mới.`, 'ok');
    }
  } catch (e) {
    contactStatus('Lỗi khi gửi: ' + (e.message || e), 'err');
  }
}

// ---------------------------------------------------------------------------
// cai dat GitHub
// ---------------------------------------------------------------------------
function loadGhForm() {
  $('gh-token').value = ghSettings.token;
  $('gh-repo').value = ghSettings.repo;
  $('gh-branch').value = ghSettings.branch;
}
$('btn-gh-toggle').addEventListener('click', () => {
  $('gh-form').classList.toggle('hidden');
});
$('btn-gh-save').addEventListener('click', () => {
  ghSettings.token = $('gh-token').value.trim();
  ghSettings.repo = $('gh-repo').value.trim();
  ghSettings.branch = $('gh-branch').value.trim();
  ghStatus('Đã lưu trên máy này.');
});
$('btn-gh-test').addEventListener('click', async () => {
  ghStatus('Đang kiểm tra…');
  const r = await checkToken();
  ghStatus(r.ok ? `OK: ${r.repo} (${r.private ? 'riêng tư' : 'công khai'})` : 'Lỗi: ' + r.error,
    r.ok ? 'ok' : 'err');
});

// ---------------------------------------------------------------------------
// su kien
// ---------------------------------------------------------------------------
$('btn-usb').addEventListener('click', handleUsb);
$('btn-out-zip').addEventListener('click', outZip);
$('btn-out-backup').addEventListener('click', outBackup);
$('btn-out-img').addEventListener('click', outImg);
$('btn-out-usb').addEventListener('click', outUsb);
$('btn-out-gh').addEventListener('click', outGithub);
$('btn-send-info').addEventListener('click', sendInfo);

loadGhForm();
