// ===========================================================================
// github.js - day ket qua len GitHub de chu sua tiep.
// Token do nguoi dung tu nhap (PAT, quyen Contents: write), luu trong localStorage.
// Khong co gi duoc gui di ngoai github.com.
// ===========================================================================

const STORE_KEY = 'rbx.gh.settings';

export const ghSettings = {
  token: '',
  repo: 'DRCRecoveryData/sua-thu-vien-usb-rekordbox',
  branch: 'main',

  load() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (raw) {
        const s = JSON.parse(raw);
        if (s.token) this.token = s.token;
        if (s.repo) this.repo = s.repo;
        if (s.branch) this.branch = s.branch;
      }
    } catch (e) { /* localStorage bi chan -> bo qua */ }
    return this;
  },

  save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        token: this.token, repo: this.repo, branch: this.branch,
      }));
      return true;
    } catch (e) { return false; }
  },
};
ghSettings.load();

/** thư mục theo ngày/tháng/năm: jobs/2026-12-03_16-30 */
export function datedFolder(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  const y = d.getFullYear();
  const mo = p(d.getMonth() + 1);
  const da = p(d.getDate());
  const hh = p(d.getHours());
  const mm = p(d.getMinutes());
  return `jobs/${y}-${mo}-${da}_${hh}-${mm}`;
}

/** số byte -> Base64 */
function b64(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(s);
}

/** chuỗi -> byte (utf-8) */
function utf8(text) {
  return new TextEncoder().encode(text);
}

async function ghApi(path, { method = 'GET', body = null, raw = false } = {}) {
  const url = `https://api.github.com${path}`;
  const headers = {
    Authorization: `Bearer ${ghSettings.token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body !== null) headers['Content-Type'] = 'application/json';
  const res = await fetch(url, {
    method, headers, body: body === null ? undefined : JSON.stringify(body),
  });
  if (raw) return res;
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
  if (!res.ok) {
    const msg = (data && data.message) ? data.message : `HTTP ${res.status}`;
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** kiểm tra token + repo */
export async function checkToken() {
  try {
    const repo = await ghApi(`/repos/${ghSettings.repo}`);
    return { ok: true, repo: repo.full_name, private: !!repo.private, defaultBranch: repo.default_branch };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
}

/** lấy sha hiện tại của 1 file (null nếu chưa có) */
async function getFileSha(path) {
  const r = await ghApi(`/repos/${ghSettings.repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ghSettings.branch)}`);
  if (r && r.sha) return r.sha;
  return null;
}

function encodePath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** tạo/cập nhật 1 file qua Contents API (bytes thô) */
export async function putFile(path, bytes, { message } = {}) {
  const content = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sha = await getFileSha(path).catch(() => null);
  const body = {
    message: message || `Thêm ${path}`,
    content: b64(content),
    branch: ghSettings.branch,
  };
  if (sha) body.sha = sha;
  const r = await ghApi(`/repos/${ghSettings.repo}/contents/${encodePath(path)}`, {
    method: 'PUT', body,
  });
  return r && r.content ? r.content.path : path;
}

/** tạo/cập nhật 1 file chữ (mã hoá utf-8) */
export async function putText(path, text, { message } = {}) {
  return putFile(path, utf8(text), { message });
}

/**
 * Đẩy 1 ca xử lý lên thư mục jobs/<ngày giờ>/
 * - report.md  : báo cáo lỗi
 * - manifest.json : danh sách file trong thư viện
 * - rekordbox/* : các file đã sửa
 */
export async function pushJobFolder({ report, manifest, fixedFiles, label, contact }) {
  if (!ghSettings.token) throw new Error('Chưa có token GitHub.');
  const folder = datedFolder();
  const errors = [];
  const files = [];

  const reportText = buildReportText(report, label, contact);
  try {
    await putText(`${folder}/report.md`, reportText, { message: `Báo cáo ${folder}` });
    files.push(`${folder}/report.md`);
  } catch (e) { errors.push(`report.md: ${e.message}`); }

  try {
    const man = Object.assign({}, manifest || {}, {
      label: label || '', createdAt: new Date().toISOString(),
      contact: contact || null,
    });
    await putText(`${folder}/manifest.json`, JSON.stringify(man, null, 2),
      { message: `Manifest ${folder}` });
    files.push(`${folder}/manifest.json`);
  } catch (e) { errors.push(`manifest.json: ${e.message}`); }

  for (const f of fixedFiles || []) {
    try {
      const p = `${folder}/${f.path}`;
      await putFile(p, f.data, { message: `Sửa ${f.path}` });
      files.push(p);
    } catch (e) { errors.push(`${f.path}: ${e.message}`); }
  }

  return { folder, files, errors };
}

/** đẩy 1 file lớn (>100 MB) qua Releases API */
export async function pushJobRelease({ name, bytes, label, notes }) {
  if (!ghSettings.token) throw new Error('Chưa có token GitHub.');
  const tag = `job-${Date.now()}`;
  const rel = await ghApi(`/repos/${ghSettings.repo}/releases`, {
    method: 'POST',
    body: { tag_name: tag, name: name || tag, body: notes || '', draft: false, prerelease: false },
  });
  const uploadUrl = rel.upload_url.split('{')[0];
  const res = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${ghSettings.token}`,
      'Content-Type': 'application/octet-stream',
    },
    body: bytes,
  });
  if (!res.ok) throw new Error(`Tải file lên Release thất bại (HTTP ${res.status}).`);
  return { tag, url: rel.html_url };
}

/** dựng nội dung báo cáo markdown */
export function buildReportText(report, label, contact) {
  const lines = [];
  lines.push('# Báo cáo sửa thư viện rekordbox');
  lines.push('');
  lines.push(`- Thời điểm: ${new Date().toLocaleString('vi-VN')}`);
  if (label) lines.push(`- Thư mục: ${label}`);
  if (contact && (contact.phone || contact.email)) {
    lines.push(`- Liên hệ: ${contact.phone || ''} ${contact.email || ''}`.trim());
  }
  if (contact && contact.note) lines.push(`- Ghi chú: ${contact.note}`);
  lines.push('');

  const notes = (report && report.notes) || [];
  lines.push('## Đã sửa');
  lines.push(notes.length ? '' : '- (không có)');
  for (const n of notes) lines.push(`- ${n}`);
  lines.push('');

  const left = (report && report.after && report.after.issues) || [];
  lines.push('## Còn lại');
  lines.push(left.length ? '' : '- (không có)');
  for (const i of left) lines.push(`- ${i}`);
  lines.push('');
  return lines.join('\n');
}
