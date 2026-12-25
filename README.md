# 🤖 AI Recruitment Multi-Agent System (Hệ Thống Tuyển Dụng Thông Minh Đa Tác Tử)

## 📌 Giới Thiệu Dự Án
Hệ thống **AI Recruitment Multi-Agent System** là giải pháp tự động hóa toàn bộ quy trình tuyển dụng nhân sự end-to-end kết hợp giữa **Giao diện Web, Backend Node.js/REST API, Docker MySQL, n8n Automation Workflows và AI Google Gemini**.

## 👥 Tác Giả & Phân Công Nhiệm Vụ

- **Nguyễn Thị Mỹ Hoa**:
  - **Luồng 1 (Job Posting Agent)**: Đăng tin & Tự động tạo bài đăng tuyển dụng bằng AI Gemini.
  - **Luồng 2 (CV Screening Agent)**: Tự động đọc CV, chấm điểm đối chiếu với JD & phân loại Đạt/Loại.
  - **Luồng 3 (Recruitment Report Agent)**: Dashboard phân tích chỉ số, nhận định AI & **Xuất Báo Cáo Excel (.xlsx)**.

- **Lê Thị Yến Nhi**:
  - **Luồng 4 (Interview Scheduling Agent)**: Tự động xếp lịch phỏng vấn giãn cách thông minh (+45 phút) & Tạo Link Google Meet.
  - **Luồng 5 (Rejection Notification Agent)**: Tự động gửi Email từ chối & thư cảm ơn lịch sự cho nhóm Loại.
  - **Luồng 6 (Candidate Management Agent)**: Quản lý trạng thái phễu tuyển dụng, đổi giờ phỏng vấn linh hoạt & gửi mail cập nhật.

---

## 🛠️ Công Nghệ Sử Dụng
- **Frontend**: HTML5, CSS3 (Bootstrap 5, FontAwesome), JavaScript (ES6+), SheetJS (Excel .xlsx export).
- **Backend**: Node.js, Express.js, MySQL2, CORS.
- **Database**: Docker MySQL (`mysql-recruitment`, Port 3306).
- **Workflow Automation**: Docker n8n (`http://localhost:5678`), Webhook API.
- **AI Integration**: Google Gemini 1.5/2.0 API.
- **Version Control**: Git & GitHub.

---

## 📁 Cấu Trúc Thư Mục Dự Án Clean & Chuẩn

```text
ai-recruitment-agent/
├── backend/                        # Backend Node.js Express API
│   ├── node_modules/               # Thư viện npm
│   ├── package.json                # Cấu hình phụ thuộc backend
│   ├── package-lock.json
│   └── server.js                   # REST API máy chủ (Port 3306 & 3000)
│
├── frontend/                       # Giao diện Web Client (Port 5500)
│   ├── index.html                  # 1. Đăng tin tuyển dụng
│   ├── cv-screening.html           # 2. Sàng lọc CV AI
│   ├── recruitment-report.html     # 3. Báo cáo tuyển dụng & Xuất Excel (.xlsx)
│   ├── interview-management.html   # 4. Quản lý ứng viên & Đổi giờ phỏng vấn
│   ├── script.js                   # Logic xử lý chung
│   └── style.css                   # Custom CSS styling
│
├── workflows/                      # Quy trình tự động hóa n8n JSON
│   ├── workflow-1-job-posting.json
│   ├── workflow-2-cv-screening.json
│   ├── workflow-3-recruitment-report.json
│   ├── workflow-4-interview-scheduling.json
│   ├── workflow-5-candidate-notification.json
│   └── workflow-6-candidate-management.json
│
├── .env                            # Biến môi trường
├── .gitignore                      # File cấu hình Git ignore
└── README.md                       # Tài liệu hướng dẫn dự án
```

---

## 🚀 Hướng Dẫn Khởi Chạy Dự Án

### 1. Khởi chạy Docker Container (MySQL & n8n)
```bash
docker start mysql-recruitment n8n
```

### 2. Khởi chạy Backend Node.js API (Port 3000)
```bash
cd /home/my-hoa-it/ai-recruitment-agent/backend
node server.js
```

### 3. Khởi chạy Frontend Web App (Port 5500)
```bash
cd /home/my-hoa-it/ai-recruitment-agent/frontend
python3 -m http.server 5500
```
Mở trình duyệt truy cập: `http://localhost:5500`

---

## Mã HR khi chạy local

Tại thư mục gốc dự án, chạy `npm run hr:key` trong terminal riêng để xem mã. Khi chưa đặt biến môi trường, mã demo tự tạo một lần trong `backend/data/.hr-demo-key` và dùng lại sau mỗi lần khởi động. Mã đã đặt qua `PROCTORING_DEMO_KEY` được ưu tiên. Nếu dùng biến này, hãy chạy lệnh trong cùng môi trường với backend. Khi chạy production hoặc trên Render, quản trị viên phải cấu hình mã riêng. HR giữ mã, ứng viên dùng liên kết mời riêng.

## Demo giám sát phỏng vấn hai camera

1. Khởi động backend với mã HR riêng có ít nhất 16 ký tự. Ví dụ chạy từ thư mục gốc sau khi đã cài các gói bằng `npm ci --prefix backend`:

   ```bash
   npm run hr:key
   npm start
   ```

2. Mở `http://localhost:3000/interview-management.html`, bấm biểu tượng camera ở hàng ứng viên mẫu, nhập mã HR và chọn **Mở phòng**. Dùng địa chỉ do backend phục vụ cho các trang demo thay cho máy chủ tĩnh cổng `5500`.
3. Mở liên kết ứng viên trên laptop và bấm **Bật camera**. Quét QR từ điện thoại, bấm **Bật camera** trên điện thoại rồi đặt máy chéo phía sau. Để thử hai thiết bị, mở cả trang HR và liên kết ứng viên từ cùng một địa chỉ **HTTPS** mà điện thoại truy cập được, trỏ về backend đang chạy trên cổng `3000`. `localhost` chỉ dùng để thử trên laptop.
4. Quay lại màn hình HR để xem ảnh cập nhật khoảng hai giây một lần. Chuyển tab trên laptop ứng viên trong khi đang bật camera để kiểm tra cảnh báo. **Kết thúc phiên** sẽ khóa hai link camera. HR có thể dùng **Xem phiên gần nhất** để đọc lại các sự kiện.

Demo dùng ảnh JPEG định kỳ, giữ ảnh gần nhất trong bộ nhớ và ghi thời điểm chuyển tab. Chức năng này không ghi âm, không lưu ảnh demo xuống đĩa và không chấm điểm ứng viên. Liên kết dùng được tối đa bốn giờ hoặc đến khi ứng viên kết thúc phiên. Demo nên chạy với hồ sơ mẫu trong môi trường riêng.

---

## Thử phỏng vấn AI trên máy

Chạy từ thư mục gốc với Node 18 trở lên. Mở bằng Chrome trên localhost hoặc HTTPS. Demo local mặc định dùng bộ câu hỏi và đối chiếu từ khóa, HR sao chép link mời thủ công.

```bash
npm ci --prefix backend
npm run hr:key
npm start
```

1. Vào [Lịch phỏng vấn](http://localhost:3000/interview-management.html), lọc **Chờ xếp lịch**, bấm **Phỏng vấn AI** tại hồ sơ mẫu. Nhập mã HR và chọn **Xếp lịch và tạo liên kết**. Ứng viên dùng link riêng từ HR hoặc thư mời. Cổng tra cứu chỉ hiển thị lối vào để dán link.
2. Mở liên kết trên laptop, đồng ý ghi hình và cấp quyền camera, micro. Phỏng vấn AI dùng camera và micro trên laptop. HR chọn **Xem camera trực tiếp → Xem phiên gần nhất** sau khi ứng viên bắt đầu.
3. Mỗi vị trí có 20 lựa chọn. Phiên gồm 4 câu chính và 4 câu hỏi tiếp theo theo ngữ cảnh. Ứng viên nghe hoặc đọc câu hỏi, nói vào micro rồi chọn **Trả lời xong**. Trình duyệt tự chép lời khi hỗ trợ. Nếu chưa nhận được chữ, HR nghe lại bản ghi và câu đó không được chấm tự động. HR xem video WebM có âm thanh theo từng câu (2 phút, tối đa 32 MB/câu). Mốc chuyển tab là dữ liệu cho HR xem lại. Trang tự đọc câu hỏi nếu trình duyệt có giọng tiếng Việt.
4. Sau câu 8, chọn **Nộp bài và kết thúc**. Tại trang HR chọn **Xem báo cáo**. HR tự quyết định trạng thái tuyển dụng. Bản ghi và bài trả lời lưu tại `backend/data/interviews/`, cần ổ đĩa bền vững khi triển khai. Liên kết hết hiệu lực sau khi nộp bài hoặc quá hạn 7 ngày sau lịch hẹn. Xoay mã HR sẽ vô hiệu các link cũ.

### Giọng đọc và chép lời tiếng Việt trên máy

`npm run start:speech` chạy dịch vụ riêng trên `127.0.0.1:35145`. Backend lấy giọng VieNeu cho câu hỏi và dùng Sherpa-ONNX chép lời từ video khi trình duyệt chưa có bản chép. Bản ghi chỉ được chuyển tới dịch vụ trên cùng máy. HR có thể bấm **Chép lời từ video** ở câu cũ còn thiếu chữ sau khi ứng viên nộp bài.

Dịch vụ cần Python 3.10 trở lên, các gói `vieneu==3.9.0`, `sherpa-onnx`, `av` trong `backend/.speech-runtime/venv` và mô hình [Zipformer tiếng Việt 30M](https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-zipformer-vi-30M-int8-2026-02-09.tar.bz2) giải nén trong `backend/.speech-runtime/`. VieNeu mặc định dùng `v3nano` và tải trọng số ở lần chạy đầu. Có thể đặt `VIENEU_MODE` theo máy chạy. Nếu dịch vụ chưa sẵn sàng, trang dùng giọng Việt của trình duyệt hoặc hiện câu hỏi để ứng viên đọc.

### Cấu hình tích hợp tùy chọn

- Đặt `GEMINI_API_KEY` và tùy chọn `GEMINI_INTERVIEW_MODEL` trong môi trường backend để đối chiếu nội dung với đáp án tham chiếu, lịch sử hỏi đáp và chọn câu hỏi tiếp theo. Khi thiếu key hoặc API lỗi, báo cáo ghi rõ đối chiếu từ khóa và để trống điểm.
- Đặt `PUBLIC_APP_URL` là địa chỉ HTTPS mà ứng viên truy cập được trước khi tạo lịch. Mặc định dùng localhost trên cổng backend để thử trên cùng máy. Khi triển khai, hệ thống gửi link HTTPS. Gửi link localhost chỉ được bật riêng cho bài thi trên máy này. Khi chưa có xác nhận gửi tự động, HR có thể chọn **Soạn email mời** rồi gửi bằng ứng dụng email.
- Khi cần gửi thư thật, nhập lại 3 tệp workflow 4, 5, 6 vào n8n, cấu hình Gmail cho node gửi thư AI của luồng 5, kiểm tra URL từ n8n về backend ở luồng 5 và 6, kích hoạt webhook rồi đặt `N8N_URL` và `AI_INTERVIEW_N8N=true` trên backend. Dùng hộp thư thử nghiệm khi kiểm tra. Mã riêng nằm trong dữ liệu thực thi luồng 5, cần giới hạn quyền xem lịch sử n8n.
- Để gửi thư thật cho bài thi trên đúng máy đang chạy hệ thống, sau khi cập nhật các workflow và xác thực Gmail, dừng backend cũ rồi chạy `npm run start:mail-local`. Thư ở chế độ này ghi rõ liên kết chỉ mở được trên máy chạy dự án. Với host, bật `AI_INTERVIEW_N8N=true` và đặt `PUBLIC_APP_URL` HTTPS của host, giữ chế độ gửi link localhost tắt. CV mới đạt sẽ được backend xếp lịch AI và yêu cầu n8n gửi thư mời. CV không đạt tiếp tục đi qua luồng 5 gửi kết quả. Để gửi lịch AI cũ chưa có xác nhận, HR mở hồ sơ đó và bấm **Xếp lịch và gửi thư mời**.
- Nhánh AI của luồng 4 nhận lịch và phiên đã được backend tạo, chuyển yêu cầu sang luồng 5. Luồng 5 lấy liên kết và email ứng viên từ backend, gửi thư mời và bỏ qua bước tạo Meet. Khi nộp bài, backend lưu báo cáo và gọi nhánh `AI_INTERVIEW_COMPLETED` ở luồng 6 để ghi nhật ký. Nếu webhook chưa xác nhận, trang HR hiển thị trạng thái tương ứng. Thay đổi tệp JSON local cần được import vào n8n trước khi có hiệu lực.

---

## 📜 Bản Quyền
© 2026 **AI Recruitment Multi-Agent System** • Nghiên cứu & Phát triển bởi: **Nguyễn Thị Mỹ Hoa - Lê Thị Yến Nhi**
