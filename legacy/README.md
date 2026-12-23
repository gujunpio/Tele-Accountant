# Sổ Chi Hộ & Công Nợ (Telegram Bot + Mini App + Google Sheets)

Bộ mã nguồn chạy hoàn toàn miễn phí trên **Google Sheets + Google Apps Script**, gồm:
- **Telegram Bot**: nhắn câu tự nhiên (VD: `chi hộ Minh 150k tiền cơm`, `nợ Hùng 200k vé xe`) hoặc gửi ảnh bill kèm chú thích -> AI tách thành dữ liệu ghi vào Google Sheets.
- **Telegram Mini App**: mở ngay trong Telegram trên điện thoại/máy tính để nhập qua **Form**, xem **Bảng tổng hợp công nợ**, sửa/xoá từng khoản và **xuất phiếu đối soát kèm mã QR VietQR động**.

---

## Bước 1: Tạo Telegram Bot & lấy API Key AI

1. **Tạo Bot Telegram:**
   - Mở Telegram, nhắn cho `@BotFather` -> gõ `/newbot`, đặt tên và username (kết thúc bằng `bot`).
   - Lưu lại **Bot Token** (dạng `123456:ABC-...`).
2. **Lấy API Key AI (chi phí 0đ hoặc cực thấp):**
   - **Cách 1 (Miễn phí - khuyên dùng):** Vào [Google AI Studio](https://aistudio.google.com/apikey) -> bấm **Create API key** -> dùng model `gemini-2.5-flash-lite`.
   - **Cách 2 (OpenRouter):** Lấy key tại [OpenRouter](https://openrouter.ai/keys) -> dùng model `google/gemini-2.5-flash-lite`.

---

## Bước 2: Tạo Google Sheet & Dán code

1. Tạo một **Google Sheet** mới (VD: `So Chi Ho Ca Nhan`).
2. Trên thanh menu chọn **Tiện ích mở rộng (Extensions) -> Apps Script**.
3. Trong cửa sổ Apps Script:
   - Xoá hết code mặc định trong file `Code.gs`, dán toàn bộ nội dung file `Code.gs` vào và bấm Lưu (`Ctrl+S`).
   - Bấm dấu `+` bên cạnh **Tệp (Files)** -> chọn **HTML** -> đặt tên chính xác là **`Index`** (Apps Script tự thêm `.html` thành `Index.html`).
   - Dán toàn bộ nội dung file `Index.html` vào và bấm Lưu (`Ctrl+S`).

---

## Bước 3: Khởi tạo Sheet & Điền cấu hình

1. Trên thanh công cụ Apps Script, chọn hàm **`setupSheets`** rồi bấm **Chạy (Run)** (cấp quyền cho Google Sheet khi được hỏi).
   - Xong bước này bạn quay lại Google Sheet sẽ thấy 2 tab: `GiaoDich` và `TongHop`.
2. Vào **Cài đặt dự án (Project Settings - biểu tượng bánh răng bên trái)** -> cuộn xuống **Thuộc tính tập lệnh (Script Properties)** -> bấm **Thêm thuộc tính tập lệnh** cho các key sau:

| Thuộc tính | Giá trị mẫu | Ghi chú |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | `123456:ABC...` | Token lấy từ `@BotFather` |
| `AI_PROVIDER` | `gemini` | Hoặc `openrouter` |
| `AI_API_KEY` | `AIzaSy...` | Key từ Google AI Studio hoặc OpenRouter |
| `AI_MODEL` | `gemini-2.5-flash-lite` | Hoặc `google/gemini-2.5-flash-lite` nếu dùng OpenRouter |
| `BANK_ID` | `MB` | Mã ngân hàng VietQR (`VCB`, `TCB`, `MB`, `ACB`, `TPB`, `BIDV`, `ICB`, `VPB`...) |
| `BANK_ACCOUNT_NO` | `0123456789` | Số tài khoản nhận tiền của bạn |
| `BANK_ACCOUNT_NAME` | `NGUYEN VAN A` | Tên chủ TK không dấu |

---

## Bước 4: Deploy Web App & Gắn Webhook cho Bot

1. Bấm **Triển khai (Deploy) -> Tệp triển khai mới (New deployment)**.
2. Chọn loại: **Ứng dụng web (Web app)**.
   - Thực thi dưới dạng (Execute as): **Tôi (Me)**.
   - Ai có quyền truy cập (Who has access): **Bất kỳ ai (Anyone)**.
3. Bấm **Triển khai**, copy **URL ứng dụng web** (`https://script.google.com/macros/s/.../exec`).
4. Quay lại **Cài đặt dự án -> Script Properties**, thêm thuộc tính:
   - `WEB_APP_URL` = URL vừa copy.
5. Quay lại file `Code.gs`, chọn hàm **`registerTelegramWebhook`** rồi bấm **Chạy (Run)**. Thấy log trả về `"ok":true` là xong!

---

## Bước 5: Bảo mật chỉ riêng bạn dùng được Bot

1. Mở bot trên Telegram, gõ `/myid` -> bot sẽ trả về **Telegram User ID** của bạn (dạng số, VD: `987654321`).
2. Vào **Script Properties**, thêm:
   - `ALLOWED_TELEGRAM_USER_ID` = số ID vừa nhận.
3. Gõ `/start` trong Telegram -> bấm **Mở Form và Bảng (Mini App)** để trải nghiệm ngay!

*(Lưu ý: Mỗi khi bạn chỉnh sửa `Code.gs` hoặc `Index.html` về sau, nhớ bấm **Triển khai -> Quản lý các bản triển khai -> Chỉnh sửa (biểu tượng bút chì) -> Phiên bản mới -> Triển khai** để bản live cập nhật.)*
