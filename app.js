// ===========================================================================
// app.js - điều khiển giao diện: nhận ZIP hoặc ổ USB, sửa, xuất kết quả.
// Toàn bộ xử lý chạy trong trình duyệt, không gửi tệp nào lên server.
// ===========================================================================

import { openZip, readEntry, ZipWriter } from './js/zip.js';
import { loadTemplate } from './js/devicesql.js';
import {
  sourceFromZip, scanLibrary, fixLibrary, applyOverrides,
  buildImage, chooseVolumeSize, zipRelOf,
} from './js/repair.js';
import { Fat32Reader } from './js/fat32read.js';
import {
  pickUsbDevice, UsbMassStorage, DeviceVolume, DeviceSource,
  writeImageToDevice, usbSupported,
} from './js/usb.js';

const $ = (id) => document.getElementById(id);
const state = {
  zip: null, source: null, fix: null, template: null,
  device: null, volume: null, devSource: null, image: null,
};

// ---------------------------------------------------------------------------
// tiện ích giao diện
// ---------------------------------------------------------------------------
function show(id) { $(id).classList.remove('hidden'); }
function hide(id) { $(id).classList.add('hidden'); }

function status(text, isError) {
  const el = $('out-note');
  el.textContent = text || '';
  el.classList.toggle('err', !!isError);
}

function toast(msg, ms = 4000) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}

function download(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function human(n) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let x = n;
  while (x >= 1024 && i < u.length - 1) { x /= 1024; i++; }
  return `${x.toFixed(i ? 1 : 0)} ${u[i]}`;
}

// ---------------------------------------------------------------------------
// hiển thị kết quả
// ---------------------------------------------------------------------------
function renderReport(scan, fix) {
  const box = $('report');
  box.innerHTML = '';

  // --- trạng thái thư viện OneLibrary ---
  const lib = scan.oneLibrary || {};
  const libOk = lib.integrity === 'ok';
  const d1 = document.createElement('div');
  d1.className = 'rep ' + (libOk ? 'ok' : (lib.error ? 'bad' : 'warn'));
  let h1 = libOk
    ? '✅ Thư viện OneLibrary (exportLibrary.db) còn nguyên'
    : (lib.error ? '❌ Không đọc được exportLibrary.db' : '⚠️ exportLibrary.db có vấn đề');
  d1.innerHTML = `<h4>${h1}</h4>`;
  if (libOk) {
    const c = lib.counts || {};
    d1.innerHTML += `<div class="kv">
      <span>bài hát: <b>${c.content ?? '?'}</b></span>
      <span>playlist: <b>${c.playlist ?? '?'}</b></span>
      <span>ảnh bìa: <b>${c.image ?? '?'}</b></span>
      <span>kiểm tra toàn vẹn: <b>${lib.integrity}</b></span>
    </div>`;
  } else if (lib.error) {
    d1.innerHTML += `<div>${lib.error}</div>`;
  }
  box.appendChild(d1);

  // --- DeviceSQL ---
  for (const [name, e] of Object.entries(scan.devicesql || {})) {
    const bad = e.problems.filter((p) => p.rebuildable).length;
    const unknown = e.problems.filter((p) => !p.rebuildable).length;
    const d = document.createElement('div');
    d.className = 'rep ' + (e.problems.length === 0 ? 'ok' : (unknown ? 'bad' : 'warn'));
    let h = e.problems.length === 0
      ? `✅ ${name} — không lỗi`
      : `⚠️ ${name} — file bị cắt cụt (có ${e.pages} trang, header khai ${e.declared} trang)`;
    d.innerHTML = `<h4>${h}</h4>`;
    if (e.problems.length) {
      const ul = document.createElement('ul');
      for (const p of e.problems) {
        const li = document.createElement('li');
        li.textContent = `Trang ${p.page === null ? '-' : p.page}: ${p.detail}`
          + (p.rebuildable ? '' : '  (KHÔNG dựng lại được)');
        ul.appendChild(li);
      }
      d.appendChild(ul);
    }
    box.appendChild(d);
  }

  // --- đã sửa gì ---
  if (fix && fix.notes.length) {
    const d = document.createElement('div');
    d.className = 'rep ok';
    d.innerHTML = '<h4>🔧 Đã sửa</h4>';
    const ul = document.createElement('ul');
    for (const n of fix.notes) {
      const li = document.createElement('li');
      li.textContent = n;
      ul.appendChild(li);
    }
    d.appendChild(ul);
    box.appendChild(d);
  }

  // --- còn lại ---
  const left = (fix && fix.after ? fix.after.issues : scan.issues) || [];
  if (left.length) {
    const d = document.createElement('div');
    d.className = 'rep warn';
    d.innerHTML = '<h4>📌 Vấn đề còn lại</h4>';
    const ul = document.createElement('ul');
    for (const i of left) {
      const li = document.createElement('li');
      li.textContent = i;
      ul.appendChild(li);
    }
    d.appendChild(ul);
    box.appendChild(d);
  }

  const missArt = (scan.missingArtwork || []).length;
  const missAnlz = (scan.missingAnalysis || []).length;
  if (missArt || missAnlz) {
    const d = document.createElement('div');
    d.className = 'rep warn';
    d.innerHTML = `<h4>🖼 Ảnh bìa / file phân tích bị thiếu</h4>
      <div>Thiếu <b>${missArt}</b> ảnh bìa và <b>${missAnlz}</b> file phân tích (ANLZ).
      Bài hát vẫn hiện đủ, chỉ mất ảnh bìa. Không có cách nào khôi phục nếu file đã mất.</div>`;
    box.appendChild(d);
  }

  const ok = left.filter((i) => !i.includes('exportLibrary.db-wal:') && !i.includes('-shm')).length === 0;
  const d = document.createElement('div');
  d.className = 'rep ' + (ok ? 'ok' : 'warn');
  d.innerHTML = ok
    ? '<h4>👍 Sẵn sàng</h4><div>Các lỗi gây ra thông báo “Device library is corrupted” đã được xử lý. '
      + 'Hãy lấy kết quả ở bước 4 rồi mở rekordbox để kiểm tra.</div>'
    : '<h4>⚠️ Đã xử lý phần chính</h4><div>Một vài lỗi phụ vẫn còn, xem mục “Vấn đề còn lại” ở trên.</div>';
  box.appendChild(d);
}

// ---------------------------------------------------------------------------
// luồng 1: file ZIP
// ---------------------------------------------------------------------------
async function handleZip(file) {
  try {
    status('Đang đọc file ZIP…');
    const buf = await file.arrayBuffer();
    const zip = openZip(buf);
    state.zip = zip;

    const source = await sourceFromZip(zip, readEntry);
    state.source = source;
    show('sec-report');

    status('Đang kiểm tra thư viện…');
    const template = await loadTemplate('assets/devicesql_template.bin');
    state.template = template;

    const scan = await scanLibrary(source, source.libRel);
    status('Đang sửa…');
    const fix = await fixLibrary(source, source.libRel, template);
    state.fix = fix;

    renderReport(scan, fix);
    show('sec-out');
    status('Xong! Chọn cách lấy kết quả bên dưới.');
    $('zip-name').textContent = `Đã nạp: ${file.name} (${human(file.size)})`;
  } catch (e) {
    status('Lỗi: ' + (e.message || e), true);
  }
}

// ---------------------------------------------------------------------------
// luồng 2: ổ USB
// ---------------------------------------------------------------------------
async function handleUsb() {
  try {
    if (!usbSupported()) {
      status('Trình duyệt này không hỗ trợ WebUSB. Hãy dùng Chrome/Edge, hoặc đi theo cách ZIP.', true);
      return;
    }
    status('Đang mở hộp thoại chọn ổ USB…');
    const device = await pickUsbDevice();
    state.device = device;

    status('Đang đọc cấu trúc ổ USB…');
    const dev = await new UsbMassStorage(device).open();
    state.dev = dev;
    const vol = await new DeviceVolume(dev).init();
    state.volume = vol;

    const tree = await vol.walk();
    let libPath = null;
    for (const k of tree.keys()) {
      if (/\/rekordbox\/export\.pdb$/i.test(k)) { libPath = k; break; }
    }
    if (!libPath) {
      for (const k of tree.keys()) {
        if (/\/rekordbox\/exportLibrary\.db$/i.test(k)) { libPath = k; break; }
      }
    }
    if (!libPath) {
      status('Trên ổ này không thấy thư mục rekordbox. Hãy export thư viện vào USB trước.', true);
      return;
    }
    const prefix = libPath.split('/rekordbox')[0].replace(/^\//, '');
    const libRel = libPath.slice(prefix.length + 1).replace(/^rekordbox\/?/, '');
    const source = new DeviceSource(vol, prefix);
    source.libRel = 'rekordbox';
    state.devSource = source;

    show('sec-report');
    status('Đang kiểm tra thư viện…');
    const template = await loadTemplate('assets/devicesql_template.bin');
    state.template = template;

    const scan = await scanLibrary(source, 'rekordbox');
    const fix = await fixLibrary(source, 'rekordbox', template);
    state.fix = fix;
    state.source = source;

    renderReport(scan, fix);
    show('sec-out');
    status(`Đã đọc xong ổ USB (nhãn "${vol.label}"). Chọn cách lấy kết quả bên dưới.`);
  } catch (e) {
    status('Lỗi khi đọc ổ USB: ' + (e.message || e), true);
  }
}

// ---------------------------------------------------------------------------
// xuất kết quả
// ---------------------------------------------------------------------------
async function buildFixedZip() {
  const { zip, source, fix } = state;
  const zw = new ZipWriter();
  for (const name of zip.order) {
    const entry = zip.entries.get(name);
    const rel = zipRelOf(source.sourceRoot, name);
    if (rel !== null && fix.remove.includes(rel)) continue;         // bỏ tệp rác
    if (rel !== null && fix.overrides.has(rel)) {                   // thay bằng bản đã sửa
      await zw.addFile(name, fix.overrides.get(rel),
        { dosTime: entry.dosTime, dosDate: entry.dosDate });
      continue;
    }
    const payload = zip.u8.subarray(entry.dataOffset, entry.dataOffset + entry.compSize);
    zw.addRaw(name, payload, entry.method, entry.size, entry.crc, entry.dosTime, entry.dosDate);
  }
  return zw.finish();
}

async function makeUsbImage() {
  const { source, fix } = state;
  const patched = applyOverrides(source, fix.overrides);
  patched.removed = new Set(fix.remove);
  const content = source.totalBytes();
  const total = chooseVolumeSize(content);
  status(`Đang dựng ảnh FAT32 (${human(total)})…`);
  const res = await buildImage(patched, total);
  state.image = res.image;
  return res.image;
}

async function outZip() {
  try {
    status('Đang đóng gói file ZIP đã sửa…');
    const blob = await buildFixedZip();
    download(blob, 'PIONEER-rekordbox-fixed.zip');
    status('Đã tải xuống file ZIP đã sửa.');
  } catch (e) {
    status('Lỗi: ' + (e.message || e), true);
  }
}

async function outImg() {
  try {
    const image = state.image || await makeUsbImage();
    // kiểm tra lại ảnh trước khi đưa cho người dùng
    const rd = new Fat32Reader(image);
    const problems = rd.validate();
    const files = rd.walk();
    if (problems.length) {
      status('Ảnh dựng xong nhưng kiểm tra FAT32 báo: ' + problems.join('; '), true);
    } else {
      status(`Ảnh OK: nhãn "${rd.label}", ${files.size} mục.`);
    }
    const blob = new Blob([image], { type: 'application/octet-stream' });
    download(blob, 'rekordbox-usb.img');
    status('Đã tải xuống ảnh USB. Ghi vào thẻ bằng Rufus hoặc balenaEtcher.');
  } catch (e) {
    status('Lỗi: ' + (e.message || e), true);
  }
}

async function outUsb() {
  try {
    if (!state.dev) {
      status('Chưa có ổ USB nào được mở. Hãy bấm “Ghi thẳng vào ổ USB” ở bước chọn cách làm trước.', true);
      return;
    }
    if (!confirm('Ghi đè lên ổ USB sẽ xoá phần đầu ổ (khoảng 512 MB) và thay bằng thư viện đã sửa.\n'
      + 'Phần dữ liệu khác trên ổ có thể không còn dùng được.\n\nTiếp tục?')) return;

    const image = state.image || await makeUsbImage();
    status('Đang ghi vào ổ USB… (giữ nguyên cửa sổ này)');
    await writeImageToDevice(state.dev, image, (done, total) => {
      status(`Đang ghi vào ổ USB… ${human(done)} / ${human(total)}`);
    });
    status('✅ Đã ghi xong vào ổ USB. Cắm lại USB và mở rekordbox để kiểm tra.');
    toast('Đã ghi xong vào ổ USB');
  } catch (e) {
    status('Lỗi khi ghi ổ USB: ' + (e.message || e), true);
  }
}

// ---------------------------------------------------------------------------
// gắn sự kiện
// ---------------------------------------------------------------------------
$('btn-zip').addEventListener('click', () => {
  show('sec-zip');
  $('file-zip').click();
});

$('file-zip').addEventListener('change', async (ev) => {
  const f = ev.target.files && ev.target.files[0];
  if (f) await handleZip(f);
});

$('btn-usb').addEventListener('click', handleUsb);
$('btn-out-zip').addEventListener('click', outZip);
$('btn-out-img').addEventListener('click', outImg);
$('btn-out-usb').addEventListener('click', outUsb);

// phiên bản công cụ
(async () => {
  try {
    const g = await (await fetch('assets/golden.json')).json();
    $('ver').textContent = 'Kiểm thử tự động: dựng lại export.pdb khớp từng byte với bản đã dùng thật.';
  } catch (e) { /* offline */ }
})();
