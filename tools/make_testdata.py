#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Sinh dữ liệu kiểm thử cho website (site/_testdata) + file vàng (site/assets).

Tạo:
  site/assets/devicesql_template.bin  - mẫu trang index DeviceSQL (copy từ tools/)
  site/assets/golden.json             - SHA-256 của các file "vàng" đã kiểm chứng
  site/_testdata/tree/...             - cây thư mục thử (tên khó: dài, có dấu, ~, ...)
  site/_testdata/manifest.json        - manifest (path -> size/mtime) + hash ảnh vàng
  site/_testdata/golden.img           - ảnh FAT32 do fat32.py dựng (để so byte-for-byte)

Dùng:  python tools\\make_testdata.py
"""
import hashlib
import json
import os
import shutil
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, HERE)
import fat32  # noqa: E402

SITE = os.path.join(ROOT, 'site')
ASSETS = os.path.join(SITE, 'assets')
TESTDATA = os.path.join(SITE, '_testdata')
TREE = os.path.join(TESTDATA, 'tree')


def find(*parts):
    """Tim tep o vi tri co the: thu muc lam viec, thu muc cha (workspace), hoac ban sao trong repo."""
    for base in (ROOT, os.path.dirname(ROOT), os.path.join(ROOT, 'site'), os.getcwd()):
        p = os.path.join(base, *parts)
        if os.path.exists(p):
            return p
    return os.path.join(ROOT, *parts)

TOTAL_BYTES = 512 * 1024 * 1024
LABEL = 'REKORDBOX'
BASE_MTIME = 1700000000          # mốc thời gian cố định

# (đường dẫn, kích thước, hệ số nội dung)
FILES = [
    ('rekordbox/export.pdb', 8192, 1),
    ('rekordbox/exportExt.pdb', 4096, 2),
    ('rekordbox/exportLibrary.db', 4096, 3),
    ('rekordbox/RBFLTR.DAT', 1024, 4),
    ('ARTWORK/00001/cover bia anh.jpg', 3001, 5),
    ('ARTWORK/00001/TAT CA NHAC - PHIEN BAN 2.jpg', 2047, 6),
    ('ARTWORK/00002/ANLZ/00002_ANLZ_0000.BIN', 1234, 7),
    ('MIXES/bai hat rat dai ten de test long file name.wav', 5000, 8),
    ('MIXES/UPPERCASE.TXT', 120, 9),
    ('MIXES/lowercase.txt', 121, 10),
    ('MIXES/EXPORT~2.DB0', 32768, 0),
    ('MIXES/a.b', 33, 11),
    ('MIXES/README', 44, 12),
    ('MIXES/.CacheData/00001/ana.tmp', 55, 13),
    ('MIXES/CDJ/empty.txt', 66, 14),
]
DIRS = ['ARTWORK/00001', 'ARTWORK/00002/ANLZ', 'MIXES', 'MIXES/.CacheData',
        'MIXES/.CacheData/00001', 'MIXES/CDJ']


def content_for(size, salt):
    """Nội dung xác định (không ngẫu nhiên) để hash lặp lại luôn giống nhau."""
    if salt == 0:
        return b'\x00' * size
    out = bytearray()
    h = hashlib.sha256(bytes([salt])).digest()
    while len(out) < size:
        h = hashlib.sha256(h).digest()
        out += h
    return bytes(out[:size])


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, 'rb') as f:
        for chunk in iter(lambda: f.read(1 << 22), b''):
            h.update(chunk)
    return h.hexdigest()


def build_tree():
    if os.path.isdir(TESTDATA):
        shutil.rmtree(TESTDATA)
    os.makedirs(TREE, exist_ok=True)
    manifest_files = {}
    for i, (rel, size, salt) in enumerate(FILES):
        full = os.path.join(TREE, *rel.split('/'))
        os.makedirs(os.path.dirname(full), exist_ok=True)
        with open(full, 'wb') as f:
            f.write(content_for(size, salt))
        mtime = BASE_MTIME + i * 37
        os.utime(full, (mtime, mtime))
        manifest_files[rel] = {'size': size, 'mtime': mtime}

    # tat ca thu muc (ke ca thu muc suy ra tu duong dan tep) deu co mtime co dinh
    all_dirs = []
    for dirpath, dirnames, filenames in os.walk(TREE):
        for d in dirnames:
            all_dirs.append(os.path.relpath(os.path.join(dirpath, d), TREE).replace('\\', '/'))
    manifest_dirs = {}
    for i, d in enumerate(sorted(set(all_dirs))):
        full = os.path.join(TREE, *d.split('/'))
        mtime = BASE_MTIME + 1000 + i * 11
        os.utime(full, (mtime, mtime))
        manifest_dirs[d] = {'mtime': mtime}

    # thu muc goc
    root_mtime = BASE_MTIME + 9999
    os.utime(TREE, (root_mtime, root_mtime))
    manifest_dirs[''] = {'mtime': root_mtime}
    return manifest_files, manifest_dirs, root_mtime


def main():
    os.makedirs(ASSETS, exist_ok=True)
    shutil.copyfile(os.path.join(HERE, 'devicesql_template.bin'),
                    os.path.join(ASSETS, 'devicesql_template.bin'))
    golden = {}
    pairs = [
        ('export_pdb', find('fixed', 'PIONEER', 'rekordbox', 'export.pdb')),
        ('exportExt_pdb', find('fixed', 'PIONEER', 'rekordbox', 'exportExt.pdb')),
        ('exportLibrary_decrypted', find('fixed', 'exportLibrary.decrypted.db')),
        ('export_pdb_ORIGINAL', find('fixed', 'export.pdb.ORIGINAL')),
        ('exportExt_pdb_ORIGINAL', find('fixed', 'rek_backup', 'exportExt.pdb')),
        ('template', os.path.join(HERE, 'devicesql_template.bin')),
    ]
    for key, path in pairs:
        golden[key] = sha256_file(path) if os.path.exists(path) else None
    with open(os.path.join(ASSETS, 'golden.json'), 'w', encoding='utf-8') as f:
        json.dump(golden, f, indent=2, ensure_ascii=False)
    print('golden.json ->')
    print(json.dumps(golden, indent=2, ensure_ascii=False))

    mfiles, mdirs, root_mtime = build_tree()

    # chep 3 tep nhi phan vao thu muc kiem thu (de trinh duyet goi lai duoc)
    bins = [
        ('export.pdb.ORIGINAL', find('fixed', 'export.pdb.ORIGINAL')),
        ('exportExt.pdb.ORIGINAL', find('fixed', 'rek_backup', 'exportExt.pdb')),
        ('exportLibrary.db', find('fixed', 'rek_backup', 'exportLibrary.db')),
    ]
    for name, src in bins:
        if os.path.exists(src):
            shutil.copyfile(src, os.path.join(TESTDATA, name))
            print('  chep %s (%d byte)' % (name, os.path.getsize(src)))
        else:
            print('  THIEU', src)

    img = os.path.join(TESTDATA, 'golden.img')
    if os.path.exists(img):
        os.remove(img)
    vol = fat32.Fat32(img, TOTAL_BYTES, cluster_bytes=4096, label=LABEL)
    vol.build(TREE, dest_name='PIONEER')
    img_hash = sha256_file(img)
    print('golden.img: %d bytes, sha256=%s' % (os.path.getsize(img), img_hash))

    manifest = {
        'total_bytes': TOTAL_BYTES,
        'label': LABEL,
        'root_mtime': root_mtime,
        'files': mfiles,
        'dirs': mdirs,
        'golden_sha256': img_hash,
        'golden_bytes': os.path.getsize(img),
    }
    with open(os.path.join(TESTDATA, 'manifest.json'), 'w', encoding='utf-8') as f:
        json.dump(manifest, f, indent=2, ensure_ascii=False)
    print('manifest.json -> %d file, %d thu muc' % (len(mfiles), len(mdirs)))


if __name__ == '__main__':
    main()
