// ===========================================================================
// pack.js - dong goi ZIP: ban da sua (dua vao the) va ban backup (ban goc)
// Dung chung cho ca luong USB, de test duoc dung code dang chay that.
// ===========================================================================

import { ZipWriter } from './zip.js';

/**
 * ZIP cua cay thu vien DA SUA (dung cho nut "Tai ZIP da sua").
 * source: TreeSource (tu ZIP) hoac DeviceSource (tu o USB)
 * fix:    ket qua fixLibrary { overrides, remove }
 * prefix: thu muc goc tren o, vi du 'PIONEER'
 */
export async function packFixed(source, fix, prefix) {
  const zw = new ZipWriter();
  const files = await source.listFiles();
  let n = 0;
  for (const rel of files) {
    if (fix.remove.includes(rel)) continue;
    const data = fix.overrides.has(rel) ? fix.overrides.get(rel) : await source.readFile(rel);
    await zw.addFile(`${prefix}/${rel}`, data);
    n++;
  }
  return { blob: zw.finish(), count: n };
}

/**
 * ZIP BACKUP: toan bo noi dung cua o USB, BAN GOC chua sua.
 * Phai tao TRUOC khi ghi lai the - sau khi ghi thi the da doi, khong tao duoc nua.
 * source: DeviceSource voi prefix rong (de lay het cay tu goc o)
 */
export async function packBackup(source) {
  const zw = new ZipWriter();
  const files = await source.listFiles();
  let n = 0;
  for (const rel of files) {
    const data = await source.readFile(rel);
    await zw.addFile(rel, data);
    n++;
  }
  return { blob: zw.finish(), count: n };
}
