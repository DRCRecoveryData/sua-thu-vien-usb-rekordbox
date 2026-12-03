# 🎧 Sửa thư viện USB rekordbox

Công cụ web sửa lỗi **“Device library is corrupted. Do you want to delete the device library?”**
xuất hiện trong rekordbox khi USB/SD bị gián đoạn lúc export thư viện.

**Toàn bộ xử lý chạy ngay trong trình duyệt.** Không cài gì, không cần server,
không có tệp nào của bạn được gửi đi.

**Trang live:** https://drcrecoverydata.github.io/  ·  mã nguồn: https://github.com/DRCRecoveryData/sua-thu-vien-usb-rekordbox

---

## Dùng thế nào

Trang có **một nút duy nhất: “Chọn USB để sửa”**.

1. Cắm USB vào máy (nên dùng **cổng USB 3.0 màu xanh**, tránh cổng 2.0 màu đen),
   rồi **tháo ổ ra khỏi Windows** (Eject) cho an toàn.
2. Mở trang này bằng **Chrome hoặc Edge** → bấm **“Chọn USB để sửa”** → chọn đúng ổ.
   Trang đọc thẻ, tự sửa và hiện thẻ **“ĐÃ XÁC MINH — rekordbox sẽ không còn báo lỗi”**.
3. Lấy kết quả theo một trong ba cách:
   - **Ghi lại file vào thẻ**: bấm “Ghi lại file vào thẻ” → công cụ chỉ ghi đè đúng các tệp bị hỏng
     (`export.pdb`, `exportExt.pdb`) và xoá tệp rác; nhạc, ảnh bìa, playlist trên thẻ giữ nguyên 100%
     → chờ xong → cắm lại USB → mở rekordbox → vào **Device Library** để kiểm tra.
   - **Tải ZIP đã sửa**: giải nén đè lên thư mục `PIONEER` trên USB.
   - **Tải ảnh USB (.img)**: ghi vào thẻ bằng **balenaEtcher**
     (chạy được cả Windows và macOS) hoặc **Rufus** trên Windows.

### Bản sao lưu (backup)

Ngay trước khi ghi, công cụ tự đóng gói **toàn bộ nội dung ổ USB** thành `USB-backup-…zip`
và tải về máy, rồi mới hỏi xác nhận ghi. Nếu ghi lỗi giữa chừng, giải nén file backup đè lên thẻ là khôi phục lại.
Có thể bấm **“Tải file backup”** bất cứ lúc nào để tự sao lưu trước khi ghi.

### Hỗ trợ Windows và macOS

| | Windows | macOS |
|---|---|---|
| Trình duyệt | Chrome / Edge | Chrome / Edge — **Safari không hỗ trợ ghi USB** |
| Tháo ổ trước khi ghi | Biểu tượng “Safely Remove Hardware” → Eject | Nhấp phải ổ USB trên Desktop → Eject (Cmd+E) |
| Ghi ảnh `.img` | Rufus hoặc balenaEtcher | balenaEtcher |

Trang tự nhận diện hệ điều hành và hiển thị đúng hướng dẫn tương ứng.

---

## Trong rekordbox cần bấm gì?

- Hộp thoại **“Sync with My Tag”** → chọn **“Do not sync with My Tag”**.
- Vào **Device Library → All Tracks**: thấy danh sách bài + ảnh bìa là thành công.

---

## Nguyên nhân & cách sửa

Rekordbox dùng 2 lớp dữ liệu:

| Lớp | Tệp | Vai trò |
|---|---|---|
| OneLibrary | `exportLibrary.db` | thư viện mới (SQLite mã hoá SQLCipher-4) |
| DeviceSQL (legacy) | `export.pdb`, `exportExt.pdb` | thư viện cũ, ghi theo kiểu “đặt chỗ trước, ghi sau” |

Khi export bị gián đoạn, `export.pdb` bị **cắt cụt**: header khai 416 trang nhưng file
chỉ còn 412 → chuỗi trang của 4 bảng trỏ tới trang không tồn tại → rekordbox báo thư viện hỏng.

Công cụ này:

1. **Dựng lại 4 trang bị mất** theo đúng cấu trúc mà rekordbox 7.2.20 tự sinh ra
   (mẫu trang index + số hiệu trang, chuỗi kết thúc ở trang rỗng của bảng lẻ đứng trước).
2. **Bù 3 trang** của `exportExt.pdb` bằng trang rỗng.
3. **Xoá** `exportLibrary.db-wal` / `-shm` còn sót, và tệp rác 8.3 kiểu `EXPORT~2.DB0`.
4. **Kiểm tra** thư viện OneLibrary: giải mã SQLCipher-4 rồi chạy `integrity_check`,
   đếm số bài/playlist/ảnh, và báo các ảnh bìa bị thiếu.

Ngoài ra công cụ dựng được **ảnh đĩa FAT32** ngay trong trình duyệt (port nguyên xi từ
`tools/fat32.py` — bản đã được rekordbox đọc thành công).

---

## Kiểm thử tự động

Trang `selftest.html` so **từng byte** kết quả của JavaScript với các file vàng đã
được kiểm chứng bằng công cụ Python/C# trên máy tính:

| Hạng mục | File vàng | SHA-256 |
|---|---|---|
| Dựng `export.pdb` (DeviceSQL) | `fixed/PIONEER/rekordbox/export.pdb` | `fe5e5c28…09aa5b` |
| Dựng `exportExt.pdb` | `fixed/PIONEER/rekordbox/exportExt.pdb` | `61ce34e1…e0d0a` |
| Giải mã `exportLibrary.db` | `fixed/exportLibrary.decrypted.db` | `b6321d76…db518256` |
| Dựng ảnh FAT32 | ảnh do `tools/fat32.py` dựng | so trực tiếp byte-for-byte |

Chạy thử:

```bash
python tools/make_testdata.py      # sinh dữ liệu kiểm thử + file vàng
python tools/serve_test.py 8765    # phục vụ thư mục site
# mở http://127.0.0.1:8765/selftest.html
```

---

## Triển khai

Trang là **tĩnh thuần** (HTML + CSS + JavaScript module) — không cần build, không cần Node.

### GitHub Pages

```bash
git init
git add .
git commit -m "Sua thu vien USB rekordbox"
git branch -M main
git remote add origin https://github.com/<tai-khoan>/<ten-repo>.git
git push -u origin main
```

Vào **Settings → Pages → Source: main / (root)** → xong, web ở
`https://<tai-khoan>.github.io/<ten-repo>/`.

### Vercel

```bash
npm i -g vercel
vercel            # trong thư mục site/
vercel --prod
```

Hoặc kéo thả thư mục `site/` vào [vercel.com/new](https://vercel.com/new) — không cần cấu hình gì.

> **Lưu ý đường dẫn:** mọi đường dẫn trong mã đều **tương đối** (`js/…`, `assets/…`,
> `vendor/…`) nên chạy được cả ở thư mục gốc lẫn trong thư mục con của repo.

---

## Cấu trúc

```
site/
├── index.html          giao diện (tiếng Việt)
├── styles.css
├── app.js              điều khiển luồng: ZIP / ổ USB / xuất kết quả
├── selftest.html       kiểm thử tự động
├── js/
│   ├── aes.js          AES-256 CBC giải mã thuần (SQLCipher không dùng padding)
│   ├── crypto.js       SHA-256 + PBKDF2-SHA512 + giải mã SQLCipher-4
│   ├── devicesql.js    đọc & dựng lại container DeviceSQL
│   ├── fat32.js        dựng ảnh đĩa FAT32
│   ├── fat32read.js    đọc lại ảnh FAT32 để tự kiểm tra
│   ├── repair.js       chẩn đoán & sửa thư viện
│   ├── sqlite.js       kiểm tra OneLibrary (sql.js / WASM)
│   ├── usb.js          WebUSB + SCSI: đọc & ghi ổ USB trực tiếp
│   └── zip.js          đọc & ghi file ZIP (DecompressionStream)
├── assets/
│   ├── devicesql_template.bin   mẫu trang index do rekordbox sinh ra
│   └── golden.json              SHA-256 các file vàng
└── vendor/
    └── sql-wasm.js/.wasm        SQLite biên dịch sang WebAssembly (MIT)
```

---

## Vì sao không dùng WebCrypto để giải mã AES-CBC?

Chromium **kiểm tra padding PKCS#7** khi giải mã bằng `crypto.subtle.decrypt`, còn SQLCipher
mã hoá **không dùng padding** → `OperationError`. Vì vậy `js/aes.js` giải mã CBC thô,
đã đối chiếu với vector chuẩn NIST FIPS-197 và với kết quả của bản Python/C#.

---

## Giấy quảng cáo (poster) cho Facebook

Ảnh nằm ở `posters/`:

- `poster-1080x1350.png` — dùng đăng bài Facebook (dọc 4:5).
- `poster-1200x630.png` — dùng cho ảnh xem trước khi dán link (ngang).

Muốn sửa chữ / đổi màu / đổi số điện thoại: sửa `posters/poster.html` rồi xuất lại bằng Edge headless:

```powershell
python tools\serve_test.py 8765      # server phục vụ thư mục site/
$msedge='C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
& $msedge --headless=new --disable-gpu --no-sandbox --hide-scrollbars `
  --window-size=1080,1350 --screenshot=site\posters\poster-1080x1350.png `
  --virtual-time-budget=12000 http://127.0.0.1:8765/posters/poster.html
& $msedge --headless=new --disable-gpu --no-sandbox --hide-scrollbars `
  --window-size=1200,630 --screenshot=site\posters\poster-1200x630.png `
  --virtual-time-budget=12000 "http://127.0.0.1:8765/posters/poster.html?w=1200&h=630"
```

> Poster dựng bằng HTML/CSS rồi xuất PNG, **không phải ảnh AI** → chữ tiếng Việt và địa chỉ
> website luôn sắc nét, đúng từng ký tự.

---

## Giấy phép

- `sql.js` — MIT (khung SQLite chạy trong WebAssembly)
- Phần còn lại: mã tự viết cho công việc sửa thư viện của Pioneer DJ.
