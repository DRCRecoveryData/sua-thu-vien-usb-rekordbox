// ===========================================================================
// fat32write.js - ghi lai TEP truc tiep tren o USB (khong dung anh .img).
//
// Cach lam:
//   1. Tim muc thu muc (32 byte) cua tep can ghi trong thu muc cha.
//   2. Cap phat chuoi cluster moi trong FAT.
//   3. Ghi du lieu vao cac cluster moi.
//   4. Cap nhat muc thu muc (cluster moi + kich thuoc moi).
//   5. Giai phong chuoi cluster cu.
//   6. Ghi lai bang FAT (tat ca ban sao).
//
// Thu tu nay an toan: neu loi xay ra o buoc 1-3 thi tep cu van con nguyen.
// ===========================================================================

const SECTOR = 512;

export class Fat32Writer {
  /**
   * dev: { readBlocks(lba,count), writeBlocks(lba,count,data) }  (de do lon tuyet doi)
   * vol: DeviceVolume (cung cap fat, fatDv, spc, fatStart, fatsz, nfats, dataStart, rootCluster)
   */
  constructor(dev, vol) {
    this.dev = dev;
    this.base = vol.baseLba || 0;
    this.spc = vol.spc;
    this.fatStart = vol.fatStart;
    this.fatsz = vol.fatsz;
    this.nfats = vol.nfats || 1;
    this.fat = vol.fat;
    this.fatDv = vol.fatDv;
    this.dataStart = vol.dataStart;
    this.rootCluster = vol.rootCluster;
    this.clusterBytes = this.spc * SECTOR;
    this.dirty = new Set();          // sector FAT da thay doi
  }

  // ------------------------------------------------------------------ I/O
  async readSectors(lba, count) {
    return await this.dev.readBlocks(this.base + lba, count);
  }

  async writeSectors(lba, count, data) {
    await this.dev.writeBlocks(this.base + lba, count, data);
  }

  clusterSector(cluster) {
    return this.dataStart + (cluster - 2) * this.spc;
  }

  // ------------------------------------------------------------------ FAT
  fatGet(cluster) {
    const off = cluster * 4;
    if (off + 4 > this.fat.length) return 0;
    return this.fatDv.getUint32(off, true) & 0x0fffffff;
  }

  fatSet(cluster, val) {
    const off = cluster * 4;
    if (off + 4 > this.fat.length) return;
    this.fatDv.setUint32(off, val & 0x0fffffff, true);
    this.dirty.add(Math.floor(off / SECTOR));
  }

  chain(cluster) {
    const out = [];
    const seen = new Set();
    while (cluster >= 2 && cluster < 0x0ffffff8 && !seen.has(cluster)) {
      seen.add(cluster);
      out.push(cluster);
      cluster = this.fatGet(cluster);
    }
    return out;
  }

  /** ghi lai cac sector FAT da doi, vao tat ca ban sao cua FAT */
  async flushFat() {
    for (const k of Array.from(this.dirty).sort((a, b) => a - b)) {
      const data = this.fat.subarray(k * SECTOR, (k + 1) * SECTOR);
      for (let f = 0; f < this.nfats; f++) {
        await this.writeSectors(this.fatStart + f * this.fatsz + k, 1, data);
      }
    }
    this.dirty.clear();
  }

  /** tim n cluster trong, gan nhau neu duoc */
  findFree(n) {
    const out = [];
    const total = Math.floor(this.fat.length / 4);
    for (let c = 2; c < total && out.length < n; c++) {
      if (this.fatGet(c) === 0) out.push(c);
    }
    if (out.length < n) {
      throw new Error('Ổ USB không đủ chỗ trống để ghi lại thư viện.');
    }
    return out;
  }

  // ------------------------------------------------------------ thư mục
  /**
   * Liệt kê các mục trong một thư mục, kèm vị trí byte để sửa được.
   * Trả về [{name, isDir, cluster, size, sector, offset}]
   */
  async listDirEntries(cluster) {
    const out = [];
    for (const c of this.chain(cluster)) {
      const sec = this.clusterSector(c);
      const data = await this.readSectors(sec, this.spc);
      let lfnParts = [];
      for (let off = 0; off + 32 <= data.length; off += 32) {
        const e = data.subarray(off, off + 32);
        if (e[0] === 0x00) break;
        if (e[0] === 0xe5) { lfnParts = []; continue; }      // đã xoá
        const attr = e[11];
        if (attr === 0x0f) {                                // long file name
          const seq = e[0] & 0x3f;
          let part = '';
          for (const seg of [e.subarray(1, 11), e.subarray(14, 26), e.subarray(28, 32)]) {
            for (let i = 0; i + 1 < seg.length; i += 2) {
              part += String.fromCharCode(seg[i] | (seg[i + 1] << 8));
            }
          }
          lfnParts.push([seq, part]);
          continue;
        }
        if (attr & 0x08) { lfnParts = []; continue; }        // nhãn volume
        let name = null;
        if (lfnParts.length) {
          name = lfnParts.slice().sort((a, b) => a[0] - b[0]).map((x) => x[1]).join('');
          name = name.split('\u0000')[0];
        }
        lfnParts = [];
        const cl = ((((e[20] | (e[21] << 8)) << 16) | (e[26] | (e[27] << 8))) >>> 0);
        const size = (e[28] | (e[29] << 8) | (e[30] << 16) | (e[31] << 24)) >>> 0;
        out.push({
          name: name || this.shortName(e),
          isDir: !!(attr & 0x10),
          cluster: cl,
          size,
          sector: sec,
          offset: off,
        });
      }
    }
    return out;
  }

  shortName(e) {
    let s = '';
    for (let i = 0; i < 11; i++) s += String.fromCharCode(e[i] & 0x7f);
    const base = s.slice(0, 8).replace(/\s+$/, '');
    const ext = s.slice(8, 11).replace(/\s+$/, '');
    return base + (ext ? '.' + ext : '');
  }

  /** tìm 1 mục theo tên trong thư mục */
  async findInDir(cluster, name) {
    const want = name.toUpperCase();
    for (const e of await this.listDirEntries(cluster)) {
      if (e.name.toUpperCase() === want) return e;
    }
    return null;
  }

  /**
   * Tìm một tệp theo đường dẫn trên ổ (vd 'PIONEER/rekordbox/export.pdb').
   * Trả về mục thư mục kèm vị trí byte.
   */
  async findEntry(path) {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop();
    let dirCluster = this.rootCluster;
    for (const p of parts) {
      const e = await this.findInDir(dirCluster, p);
      if (!e) throw new Error(`Không tìm thấy thư mục "${p}" trên ổ.`);
      if (!e.isDir) throw new Error(`"${p}" không phải thư mục.`);
      dirCluster = e.cluster;
    }
    const e = await this.findInDir(dirCluster, name);
    if (!e) throw new Error(`Không tìm thấy tệp "${name}" trên ổ.`);
    return e;
  }

  // ------------------------------------------------------------ ghi/xoá
  /** ghi đè một tệp đã có (dữ liệu mới) */
  async writeFile(path, data) {
    const e = await this.findEntry(path);
    if (e.isDir) throw new Error(`"${path}" là thư mục, không ghi đè được.`);

    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);

    // 1. cap phat chuoi moi
    const nClusters = Math.max(1, Math.ceil(bytes.length / this.clusterBytes));
    const chain = this.findFree(nClusters);
    for (let i = 0; i < chain.length; i++) {
      this.fatSet(chain[i], i === chain.length - 1 ? 0x0fffffff : chain[i + 1]);
    }

    // 2. ghi du lieu vao cluster moi
    for (let i = 0; i < chain.length; i++) {
      const start = i * this.clusterBytes;
      const buf = new Uint8Array(this.clusterBytes);
      buf.set(bytes.subarray(start, Math.min(start + this.clusterBytes, bytes.length)), 0);
      await this.writeSectors(this.clusterSector(chain[i]), this.spc, buf);
    }

    // 3. cap nhat muc thu muc (cluster moi + kich thuoc moi)
    //    FAT32: FstClusHI (16 bit cao) o offset 20, FstClusLO (16 bit thap) o offset 26
    const sector = await this.readSectors(e.sector, 1);
    const dv = new DataView(sector.buffer, sector.byteOffset, sector.byteLength);
    dv.setUint16(e.offset + 20, (chain[0] >>> 16) & 0xffff, true);
    dv.setUint16(e.offset + 26, chain[0] & 0xffff, true);
    dv.setUint32(e.offset + 28, bytes.length, true);
    await this.writeSectors(e.sector, 1, sector);

    // 4. giai phong chuoi cu (sau khi tep da tro sang noi dung moi)
    if (e.cluster >= 2) await this.freeChain(e.cluster);

    // 5. ghi FAT
    await this.flushFat();
    return { path, size: bytes.length, clusters: chain.length };
  }

  /** xoá mot tep tren o (đánh dấu muc + giai phong cluster) */
  async deleteFile(path) {
    const e = await this.findEntry(path);
    if (e.isDir) throw new Error(`"${path}" là thư mục, không xoá được.`);

    const sector = await this.readSectors(e.sector, 1);
    sector[e.offset] = 0xe5;
    await this.writeSectors(e.sector, 1, sector);

    if (e.cluster >= 2) await this.freeChain(e.cluster);
    await this.flushFat();
    return { path };
  }

  /** giai phong chuoi cluster (dat FAT = 0) */
  async freeChain(cluster) {
    for (const c of this.chain(cluster)) this.fatSet(c, 0);
  }
}
