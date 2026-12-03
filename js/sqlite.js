// ===========================================================================
// sqlite.js - kiểm tra thư viện OneLibrary (exportLibrary.db) trong trình duyệt
// Dùng sql.js (SQLite biên dịch sang WebAssembly, MIT) - nằm sẵn trong vendor/.
// ===========================================================================

let SQL = null;

export async function loadSqlJs() {
  if (SQL) return SQL;
  if (typeof initSqlJs !== 'function') {
    throw new Error('Không nạp được sql.js (vendor/sql-wasm.js).');
  }
  SQL = await initSqlJs({ locateFile: (f) => `vendor/${f}` });
  return SQL;
}

/**
 * Kiểm tra file exportLibrary.db đã giải mã.
 * Trả về { integrity, counts, tracks, playlists, images, missingArtwork, missingAnalysis }
 */
export async function checkOneLibrary(dbBytes) {
  const sql = await loadSqlJs();
  const db = new sql.Database(dbBytes instanceof Uint8Array ? dbBytes : new Uint8Array(dbBytes));
  const res = { integrity: '?', counts: {}, tracks: null, playlists: null, images: null,
    missingArtwork: [], missingAnalysis: [] };
  try {
    const ic = db.exec('PRAGMA integrity_check');
    res.integrity = (ic && ic.length && ic[0].values.length) ? ic[0].values[0][0] : '?';

    const tables = db.exec("SELECT name FROM sqlite_master WHERE type='table'");
    const names = tables && tables.length ? tables[0].values.map((v) => v[0]) : [];
    for (const t of names) {
      try {
        const c = db.exec(`SELECT COUNT(*) FROM "${t}"`);
        if (c && c.length) res.counts[t] = c[0].values[0][0];
      } catch (e) { /* bảng không đọc được - bỏ qua */ }
    }
    res.tracks = res.counts.content ?? null;
    res.playlists = res.counts.playlist ?? null;
    res.images = res.counts.image ?? null;

    try {
      const im = db.exec('SELECT path FROM image');
      if (im && im.length) {
        for (const row of im[0].values) if (row[0]) res.missingArtwork.push(row[0]);
      }
    } catch (e) { /* ignore */ }

    try {
      const an = db.exec('SELECT DISTINCT analysisDataFilePath FROM content '
        + 'WHERE analysisDataFilePath IS NOT NULL');
      if (an && an.length) {
        for (const row of an[0].values) if (row[0]) res.missingAnalysis.push(row[0]);
      }
    } catch (e) { /* ignore */ }
  } finally {
    try { db.close(); } catch (e) { /* ignore */ }
  }
  return res;
}
