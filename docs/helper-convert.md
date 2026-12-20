# Chuyển đổi video bằng CloudGram Helper

Helper chuyển video trên máy thành MP4 để trang có thể phát và tua. Cần
ffmpeg và ffprobe trên PATH; helper chỉ nghe trên `127.0.0.1:47633`.

| Method và route                                 | Request và kết quả                                               |
| ----------------------------------------------- | ---------------------------------------------------------------- |
| POST `/convert/jobs`                            | JSON `name`, `size`, `ext`; trả `jobId`, `token`, `chunkSize`    |
| PUT `/convert/jobs/{id}/source?offset={n}`      | Gửi tối đa một chunk byte; trả `received`                        |
| POST `/convert/jobs/{id}/run`                   | Bắt đầu chuyển đổi sau khi gửi đủ byte                           |
| GET `/convert/jobs/{id}`                        | Trả trạng thái, tiến độ và `playUrl` khi ready                   |
| DELETE `/convert/jobs/{id}`                     | Huỷ job, stream và xoá file tạm                                  |
| GET, HEAD `/convert/play/{playToken}/video.mp4` | MP4; hỗ trợ một Range, trả 200, 206 hoặc 416; HEAD không có body |

Nguồn tối đa 8 GiB, chunk 8 MiB, chỉ một job uploading hoặc converting.
Cần dung lượng trống ít nhất hai lần nguồn cộng 1 GiB. Mặc định timeout là
2 giờ và job hết hạn sau 6 giờ. Các biến `CLOUDGRAM_CONVERT_MAX_SOURCE_BYTES`
(không vượt 8 GiB), `CLOUDGRAM_CONVERT_MIN_FREE_BYTES` và
`CLOUDGRAM_CONVERT_TIMEOUT_MS` thay các giới hạn tương ứng. `FFMPEG` và
`FFPROBE` chọn chương trình; `CLOUDGRAM_HELPER_PORT` chọn cổng.

Video H.264 được sao chép không mã hoá lại. Với video khác, helper tự thử
NVENC, AMF rồi QSV và dùng libx264 nếu GPU không dùng được; nếu mã hoá GPU
thất bại, job thử lại một lần bằng libx264. `CLOUDGRAM_CONVERT_ENCODER=auto`
(mặc định) tự chọn; `cpu` hoặc `libx264` ép CPU, còn `h264_nvenc`,
`h264_amf`, `h264_qsv` chỉ thử encoder GPU đó. GET trạng thái trả `encoder`
khi đã biết: `copy`, `libx264` hoặc tên encoder GPU đang dùng.

Job đang tải lên hoặc chuyển đổi giữ helper hoạt động; job ready giữ helper
thêm 30 phút kể từ lần truy cập cuối. Job không được truy cập trong 6 giờ
sẽ hết hạn và URL phát bị thu hồi.

Host phải là loopback đúng cổng; Origin nếu có phải thuộc allowlist. Các
route điều khiển cần `X-CloudGram: 1`, Origin hợp lệ và, với job đã tạo,
`X-Job-Token`. Play token ngẫu nhiên riêng là thông tin truy cập tới MP4;
không chia sẻ URL. Route phát không yêu cầu header vì phần tử `<video>`
không thể gửi header tuỳ ý. Nó không cho phép điều khiển job, truy cập file
khác, nhiều range, hoặc phát job chưa ready. DELETE, hết hạn và đóng helper
thu hồi URL. Bất kỳ ai có URL đều có thể đọc video cho tới khi bị thu hồi.

CSP của trang cần `media-src http://127.0.0.1:47633`; thay đổi CSP sẽ thực
hiện ở slice sau. Kiểm thử tự động không thay thế kiểm tra phát trong trình
duyệt thật.
