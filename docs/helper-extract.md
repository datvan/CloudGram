# Giải nén bằng CloudGram Helper

## Chức năng và cách dùng

CloudGram dùng helper chạy trên máy để giải nén `.rar` và `.7z`. Trình duyệt
bị giới hạn bởi sandbox; máy chủ chỉ thấy dữ liệu đã mã hoá, không thể tự
đọc nội dung file nén. Trình duyệt tải file về, gửi cho helper và nhận các
file đã giải nén để xử lý tiếp. Archive nhiều volume chưa được hỗ trợ.

Helper tìm 7-Zip, WinRAR/UnRAR và bsdtar, nhưng chỉ chọn 7-Zip có hỗ trợ định
dạng tương ứng: việc kiểm tra dựa trên danh sách `7z l -slt`, không phải định
dạng danh sách của các công cụ còn lại. Tar tích hợp sẵn của Windows không
đọc được 7z. Mật khẩu được gửi qua stdin của 7-Zip, không đưa vào đối số;
CR, LF và NUL bị từ chối.

Trên Windows, cài Node.js 20 trở lên và 7-Zip trước; bộ cài helper không cài
Node.js hay 7-Zip. Mở PowerShell và chạy lệnh từ origin của trang CloudGram:

```powershell
irm https://cloudgram.example.com/helper/install-windows.ps1 | iex
```

Bộ cài đặt `cloudgram-helper.mjs` vào `%LOCALAPPDATA%\CloudGram\helper`, tạo
shortcut Startup chạy ẩn mỗi lần đăng nhập Windows, khởi động helper ngay và
báo có tìm thấy 7-Zip hay không. Chạy lại cùng lệnh để cập nhật. Để gỡ cài đặt,
chạy `$env:CLOUDGRAM_UNINSTALL=1` trước rồi chạy lại cùng lệnh trên.

Khi kiểm thử bộ cài, có thể đặt `CLOUDGRAM_INSTALL_DIR`,
`CLOUDGRAM_STARTUP_DIR`, `CLOUDGRAM_SOURCE_FILE` và `CLOUDGRAM_NO_START` để
chọn thư mục cài, thư mục Startup, file nguồn và không khởi động helper.

Cách cũ: tải `cloudgram-helper.mjs` từ trang CloudGram, chạy
`node cloudgram-helper.mjs` trong cửa sổ dòng lệnh và giữ cửa sổ mở khi giải
nén; dùng Ctrl+C để dừng helper.

Hộp thoại hiển thị các lỗi sau:

| Mã                | Thông báo                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------- |
| `helper_missing`  | Chưa thấy CloudGram Helper chạy trên máy này. Cài một lần theo hướng dẫn bên dưới rồi thử lại. |
| `helper_outdated` | CloudGram Helper trên máy đã cũ. Chạy lại lệnh cài bên dưới để cập nhật, rồi thử lại.          |
| `no_extractor`    | Máy này chưa có 7-Zip. Cài 7-Zip rồi thử lại (WinRAR riêng chưa đủ).                           |
| `helper_busy`     | CloudGram Helper đang giải nén file khác. Thử lại sau ít phút.                                 |
| `archive_unsafe`  | File nén chứa đường dẫn hoặc liên kết không an toàn nên không giải nén.                        |
| `corrupt`         | Không đọc được file nén này (hỏng hoặc không đúng định dạng).                                  |
| `unsupported`     | Định dạng hoặc kiểu nén này chưa được hỗ trợ.                                                  |
| `too_large`       | File nén quá lớn hoặc cần quá nhiều dung lượng trống trên máy.                                 |
| `timeout`         | Giải nén quá lâu nên đã dừng.                                                                  |
| `zip_password`    | Sai mật khẩu hoặc file nén cần mật khẩu.                                                       |

## Giao thức v1

Địa chỉ mặc định là `http://127.0.0.1:47633`. Mọi request trừ OPTIONS cần
`X-CloudGram: 1`; các route theo job còn cần `X-Job-Token: <token>`. Host và
Origin phải hợp lệ như mô tả bên dưới. JSON request dùng `Content-Type:
application/json`; PUT gửi byte thô. Lỗi JSON có dạng
`{"error":{"code":"...","message":"..."}}`.

| Method và route                                                 | Request                                                               | Thành công                                                                                                                                                                       | Lỗi chính                                                                                  |
| --------------------------------------------------------------- | --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| OPTIONS `/extract/*`                                            | CORS preflight                                                        | 204, không body                                                                                                                                                                  | 403 Host hoặc Origin                                                                       |
| GET `/extract/capabilities`                                     | Không body                                                            | 200: `protocol`, `formats` (`7z`, `rar`), `extractors` (`id`, `version`, `formats`, `canList`), `limits` (`maxEntries`, `maxTotalBytes`, `maxArchiveBytes`, `chunkSize`), `busy` | 403                                                                                        |
| POST `/extract/jobs`                                            | `{"name":"a.7z","size":123,"format":"7z"}`; format là `7z` hoặc `rar` | 201: `jobId`, `token`, `chunkSize`, `expiresAt` (mốc mili giây)                                                                                                                  | 400 input, 413 kích thước hoặc đĩa, 422 không có extractor, 429 hết slot                   |
| PUT `/extract/jobs/{id}/source?offset={n}`                      | Tối đa một chunk byte thô                                             | 200: `{"received":n}`; gửi lại đoạn đã nhận được chấp nhận                                                                                                                       | 400 offset, 408 timeout, 409 offset kèm `received` hoặc đã chạy, 413 quá lớn               |
| POST `/extract/jobs/{id}/run`                                   | `{}` hoặc `{"password":"..."}`                                        | 202: `{"state":"listing"}`                                                                                                                                                       | 400 input hoặc `password_chars`, 409 chưa đủ dữ liệu hoặc đã chạy, 429 đang bận            |
| GET `/extract/jobs/{id}`                                        | Không body                                                            | 200: `state`, `received`, `size`; khi extracting có `progress` (`extractedBytes`, `totalBytes`), khi failed có `error`, khi ready có `entries` (`id`, `path`, `size`, `isDir`)   | 403, 404                                                                                   |
| GET, HEAD `/extract/jobs/{id}/files/{entryId}`                  | `Range: bytes=start-end` tuỳ chọn, chỉ một range                      | 200 toàn bộ hoặc 206 một phần; HEAD không body; `Content-Length`, `Accept-Ranges`, `Content-Range` khi 206                                                                       | 404 file, 409 chưa ready hoặc file đã đổi, 416 range sai kèm `Content-Range: bytes */size` |
| DELETE `/extract/jobs/{id}` hoặc POST `/extract/jobs/{id}/done` | Không body                                                            | 204, huỷ và dọn job                                                                                                                                                              | 403, 404, 409 nếu đang PUT                                                                 |

Các route job cũng có thể trả 403 token hoặc 404 job; lỗi nội bộ trả 500.
File trả `application/octet-stream`, `Cache-Control: no-store`,
`X-Content-Type-Options: nosniff` và `Content-Disposition: attachment`.
CORS cho phép `Content-Type`, `X-CloudGram`, `X-Job-Token`, `Range` và cho
phép đọc `Content-Length`, `Content-Range`, `Accept-Ranges`.

```text
uploading --PUT đủ byte, POST run--> listing --> extracting --> verifying --> ready
                                        \---------- lỗi -----------> failed
mọi trạng thái --DELETE / done / hết hạn--> xoá job và thư mục tạm
```

**Giới hạn:** chunk 8 MiB, archive tối đa 8 GiB, 5.000 mục, tổng đầu ra 4 GiB,
độ sâu 32 thành phần. Tỷ lệ đầu ra/archive tối đa 200 chỉ áp dụng khi đầu ra
vượt 64 MiB. Tối đa ba job tồn tại và chỉ một job đang listing, extracting
hoặc verifying. TTL nhàn rỗi 30 phút, tối đa tuyệt đối 6 giờ; sweep mỗi phút.
PUT có timeout nhàn rỗi 60 giây và tổng 10 phút mỗi chunk; sweep còn thu hồi
PUT bị kẹt sau 15 phút. Listing timeout 60 giây, extraction timeout 2 giờ.
Khi khởi động, thư mục tạm không thuộc job hiện tại và cũ hơn 10 phút bị xoá.

## Mô hình bảo mật

Helper chỉ nghe trên `127.0.0.1` và do người dùng tự khởi động. Host phải là
`127.0.0.1` hoặc `localhost` với đúng cổng, chống DNS rebinding. Origin phải
nằm trong allowlist: `__CLOUDGRAM_ORIGIN__` được thay lúc build bằng
`https://` cộng `VITE_SITE_HOST`, cùng các origin phát triển localhost cổng
5173 và các origin bổ sung trong `CLOUDGRAM_ORIGINS`. Ngoài preflight, request
phải có `X-CloudGram: 1`; mỗi job có token ngẫu nhiên riêng để truy cập.

Trước khi tạo job, helper kiểm tra kích thước, định dạng, số slot và dung lượng
trống ít nhất hai lần kích thước archive cộng 1 GiB. Sau listing, helper từ chối
đường dẫn tuyệt đối hoặc traversal, tên Windows đặc biệt, ký tự điều khiển,
đường dẫn trùng không phân biệt hoa thường, link, alternate stream và các
trường hợp vượt giới hạn. Mật khẩu cần thiết cũng được kiểm tra. Dung lượng
trống phải đủ tổng kích thước khai báo nhân 1,05 cộng 1 GiB.

Trong khi giải nén, helper kiểm tra đầu ra mỗi giây và huỷ nếu vượt ngưỡng byte
nhỏ hơn giữa 4 GiB và 105% kích thước khai báo cộng 1 MiB, hoặc số mục vượt
5.000 hay số mục khai báo cộng 16; traversal bị chặn sau 20.000 mục. Sau đó
helper kiểm tra file thực tế nằm trong thư mục đầu ra, đúng danh sách, loại và
kích thước, không có symlink hoặc hardlink; trước khi gửi file còn kiểm tra lại
file và descriptor. Tiến trình được chạy không qua shell. Thành công hoặc thất
bại đều xoá archive tạm; DELETE, done, hết hạn và đóng helper dọn job, kể cả
huỷ tiến trình và stream đang chạy.

## Rủi ro còn lại (**Residual risks**)

7-Zip **không chạy trong sandbox của hệ điều hành**. Các phòng vệ là cơ chế
làm sạch đường dẫn của chính 7-Zip, kiểm tra listing trước và kiểm tra đầu ra
sau khi giải nén. Trên Windows, quyền riêng tư của thư mục tạm dựa vào ACL của
user profile; một tiến trình cùng người dùng thay thế thư mục tổ tiên bằng
junction không bị ngăn chặn. Reload trang có thể để lại job đến lần sweep TTL.
Helper chỉ nghe trên `127.0.0.1`. Shortcut Startup làm helper chạy với quyền
của người dùng tại mỗi lần đăng nhập.

## Trình duyệt và CSP

Trang HTTPS gọi `http://127.0.0.1:47633` dựa vào loopback được coi là nguồn
có thể tin cậy. Chrome có thể hỏi quyền truy cập mạng cục bộ; điều này **chưa
được kiểm chứng bằng phiên Chrome thật trong repo**, chỉ có kiểm thử tự động.
CSP hiện có đã cho phép `http://127.0.0.1:47633` trong `connect-src`, không
cần đổi CSP; xem [CSP](csp.md).

## Deploy và rollback

Helper là file tĩnh trong `public/helper`, được Vite đưa vào `dist/helper`.
Đặt `VITE_SITE_HOST=cloudgram.example.com` khi build để thay placeholder bằng
origin HTTPS. Kiểm tra `dist/helper/cloudgram-helper.mjs` và
`dist/helper/install-windows.ps1` sau build, rồi kiểm tra các file đang phục vụ
sau deploy không còn placeholder:

```bash
curl -fsSL https://cloudgram.example.com/helper/cloudgram-helper.mjs | grep '__CLOUDGRAM_ORIGIN__'
curl -fsSL https://cloudgram.example.com/helper/install-windows.ps1 | grep '__CLOUDGRAM_ORIGIN__'
```

Không có dòng kết quả là đạt; `grep` khi đó trả mã 1. Rollback theo cách chụp
và phục hồi thông thường của `/var/www/cloudgram`, xem [deploy](deploy.md).
Helper cũ trả 404 cho `/extract/capabilities`, nên trang báo `helper_outdated`.

## Kiểm thử

```bash
node --test server/test/extractor-core.test.js server/test/extractor-http.test.js server/test/extract-helper-client.test.js server/test/extract-archive-helper.test.js
```

`server/test/fixtures/extractor` chứa archive 7z, rar, solid, file mã hoá,
header mã hoá và listing thật của 7-Zip 26.06. Mỗi archive có `a.txt` (7 byte)
và `sub/b.txt` (10 byte); rar giữ tiền tố `src/`. Mật khẩu của `enc.7z` và
`enchdr.7z` là `1234`. Test dùng 7-Zip thật bỏ qua khi không tìm thấy 7-Zip;
test thay thế symlink bỏ qua khi không tạo được symlink, có thể xảy ra trên
Windows. `CLOUDGRAM_HELPER_NO_START=1` cho phép import helper trong test mà
không tự mở server.
