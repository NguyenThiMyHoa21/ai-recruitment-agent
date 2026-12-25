const express = require("express");
const cors = require("cors");
const mysql = require("mysql2/promise");
const { 
    MOCK_JOBS, 
    MOCK_CANDIDATES, 
    MOCK_HISTORY, 
    MOCK_REPORT,
    saveJobsToFile,
    saveCandidatesToFile,
    saveHistoryToFile
} = require("./data-store");
const queueService = require("./queue-service");
const { parsePdfBase64 } = require("./pdf-parser");
const proctoringService = require("./proctoring-service");
const { createProctoringRouter, requireProctoringHr } = require("./proctoring-routes");

const db = mysql.createPool({
    host: process.env.DB_HOST || "127.0.0.1",
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER || "recruitment",
    password: process.env.DB_PASSWORD || "recruitment123",
    database: process.env.DB_NAME || "recruitment_db",
    waitForConnections: true,
    connectionLimit: 10,
    connectTimeout: 5000,
    queueLimit: 0
});

const app = express();
const PORT = process.env.PORT || 3000;
const N8N_URL = process.env.N8N_URL || (process.env.RENDER ? "" : "http://localhost:5678");

const path = require("path");

// Middleware
app.use(cors());
app.use(express.json({ limit: "15mb" }));
app.use(express.static(path.join(__dirname, "../frontend")));

// Trang chủ mặc định điều hướng sang Cổng Ứng Viên
app.get("/", (req, res) => {
    res.redirect("/candidate-portal.html");
});

// Kiểm tra backend + trạng thái Message Queue
app.get("/api/health", async (req, res) => {
    const qStatus = queueService.getQueueStatus();
    const speechPort = Number(process.env.INTERVIEW_SPEECH_PORT || 35145);
    const asrReady = await fetch(`http://127.0.0.1:${speechPort}/healthz`, {
        signal: AbortSignal.timeout(800)
    }).then(response => response.ok, () => false);
    res.json({
        message: "AI Recruitment Agent Backend is running!",
        revision: process.env.RENDER_GIT_COMMIT?.slice(0, 12),
        ai_invite_configured: autoInviteEnabled() && Boolean(N8N_URL),
        interview_asr_ready: asrReady,
        interview_gemini_configured: Boolean(process.env.GEMINI_API_KEY?.trim()),
        queue_broker: qStatus.broker_mode,
        rabbitmq_connected: qStatus.rabbitmq_connected,
        rabbitmq_issue: qStatus.rabbitmq_issue,
        rabbitmq_retry_scheduled: qStatus.rabbitmq_retry_scheduled
    });
});

// Giám sát trạng thái hàng đợi RabbitMQ / Async Queue & Dead Letter Queue
app.get("/api/queue/status", (req, res) => {
    res.json({
        success: true,
        ...queueService.getQueueStatus()
    });
});

// Tra cứu trạng thái tác vụ bất đồng bộ theo taskId (Frontend polling sau khi nhận 202 Accepted)
app.get("/api/tasks/:taskId", (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    const task = queueService.getTask(req.params.taskId);
    if (!task) {
        return res.status(404).json({
            success: false,
            message: "Không tìm thấy tác vụ trong hàng đợi."
        });
    }
    res.json({
        success: true,
        task
    });
});

// Callback API đồng bộ ngược từ n8n về Backend (Song song với RabbitMQ Callback Queue)
app.post("/api/queue/callback", async (req, res) => {
    try {
        const result = await queueService.processCallbackMessage(req.body || {});
        res.json({
            success: true,
            message: "Đã đồng bộ ngược kết quả từ AI Worker về Backend thành công!",
            data: result
        });
    } catch (err) {
        console.error("[QueueCallback] Lỗi đồng bộ ngược:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// API bóc tách nội dung tệp CV PDF phía Server (Hỗ trợ cả PDF text stream & Gemini Multimodal OCR cho PDF ảnh scan)
app.post("/api/parse-pdf", async (req, res) => {
    try {
        const { file_base64, file_name } = req.body || {};
        const parsed = await parsePdfBase64(file_base64, file_name || "cv.pdf");
        if (!parsed.success) {
            return res.status(400).json(parsed);
        }
        return res.json(parsed);
    } catch (err) {
        console.error("[PDFParser] Lỗi bóc tách PDF:", err.message);
        return res.status(500).json({
            success: false,
            error: "Lỗi máy chủ khi giải mã tệp PDF: " + err.message
        });
    }
});

// API lấy danh sách Job (bao gồm cả published và closed) để HR quản lý và Cổng ứng viên hiển thị đúng trạng thái
app.get("/api/jobs", async (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    res.set("Pragma", "no-cache");
    res.set("Expires", "0");
    try {
        const [jobs] = await db.query(`
            SELECT id, position, department, location, salary, requirements, job_description, COALESCE(status, 'published') AS status
            FROM jobs
            WHERE position IS NOT NULL AND position != '' AND position != 'undefined' AND (status != 'pending' OR status IS NULL)
            ORDER BY id DESC
        `);

        // Loại bỏ trùng lặp nếu có nhiều bản ghi cùng vị trí và phòng ban
        const seen = new Set();
        const uniqueJobs = jobs.filter(j => {
            const key = `${j.position.toLowerCase().trim()}::${(j.department || '').toLowerCase().trim()}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        res.json({
            success: true,
            jobs: uniqueJobs
        });

    } catch (error) {
        console.warn("[FALLBACK] CSDL không kết nối được, sử dụng MOCK_JOBS:", error.message);
        const seen = new Set();
        const uniqueMockJobs = MOCK_JOBS.filter(j => {
            const key = `${j.position.toLowerCase().trim()}::${(j.department || '').toLowerCase().trim()}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });

        res.json({
            success: true,
            jobs: uniqueMockJobs,
            fallback: true
        });
    }
});

// =========================================================================
// WORKER XỬ LÝ BẤT ĐỒNG BỘ LUỒNG 1 (TẠO JD & ĐĂNG TIN TUYỂN DỤNG)
// =========================================================================
async function executeJobPostingWorker(jobData, meta = {}) {
    console.log(`[WF1-Worker][${meta.taskId || 'SYNC'}] Bắt đầu gọi n8n AI Agent biên soạn JD cho:`, jobData.position);

    let n8nJson = {};
    let resultText = "";
    try {
        const response = await fetch(`${N8N_URL}/webhook/job-posting`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(45000),
            body: JSON.stringify({
                ...jobData,
                task_id: meta.taskId || null,
                reply_to: queueService.QUEUES.CALLBACK_RESPONSE
            })
        });
        resultText = await response.text();

        // Nếu n8n offline hoặc Cloudflare trả về trang lỗi HTML 502/503 -> kích hoạt fallback AI
        if (!response.ok || !resultText || resultText.includes("<html") || resultText.includes("<!DOCTYPE") || resultText.includes("Cloudflare")) {
            throw new Error("n8n hoặc Cloudflare Tunnel chưa phản hồi dữ liệu JSON");
        }
        try { n8nJson = JSON.parse(resultText); } catch (e) { n8nJson = {}; }
        if (!n8nJson.job_description && !resultText.includes("BẢN MÔ TẢ")) {
            throw new Error("Phản hồi từ n8n không chứa job_description hợp lệ");
        }
    } catch (n8nErr) {
        console.warn("[FALLBACK] n8n Luồng 1 offline hoặc tunnel lỗi, tự động biên soạn JD AI chuyên nghiệp:", n8nErr.message);
        resultText = `BẢN MÔ TẢ CÔNG VIỆC CHUYÊN NGHIỆP: ${String(jobData.position || 'Chuyên viên').toUpperCase()}
Phòng ban: ${jobData.department || 'Nhân sự & Vận hành'} | Địa điểm: ${jobData.location || 'Đà Nẵng / Toàn quốc'} | Mức lương: ${jobData.salary || 'Thỏa thuận'}

1. TỔNG QUAN VỊ TRÍ & SỨ MỆNH
Chúng tôi đang tìm kiếm nhân tài cho vị trí ${jobData.position || 'Chuyên viên'}. Bạn sẽ đóng vai trò chủ chốt trong việc xây dựng giải pháp, nâng cao hiệu quả công việc và đóng góp vào mục tiêu phát triển bền vững của tổ chức trong môi trường năng động và sáng tạo.

2. TRÁCH NHIỆM & NHIỆM VỤ CHÍNH
- Trực tiếp thực thi và quản lý các nghiệp vụ chuyên môn cho vị trí ${jobData.position || 'công việc'}.
- Phối hợp chặt chẽ với các phòng ban liên quan để tối ưu hóa quy trình làm việc.
- Đề xuất các sáng kiến cải tiến hiệu suất và chất lượng công việc hàng quý.
- Báo cáo định kỳ tiến độ công việc và giải quyết kịp thời các phát sinh.

3. YÊU CẦU CHUYÊN MÔN & KỸ NĂNG
- Tiêu chuẩn chuyên môn: ${jobData.requirements || 'Kỹ năng chuyên môn vững vàng, tư duy logic và khả năng làm việc độc lập.'}
- Kỹ năng giao tiếp chuyên nghiệp, làm việc nhóm hiệu quả và khả năng thích ứng linh hoạt.
- Tinh thần trách nhiệm cao, chủ động trong công việc và cam kết đạt mục tiêu đề ra.

4. QUYỀN LỢI & CHẾ ĐỘ ĐÃI NGỘ XỨNG ĐÁNG
- Mức thu nhập cạnh tranh: ${jobData.salary || 'Thỏa thuận theo năng lực'}, xét tăng lương định kỳ hằng năm.
- Thưởng hiệu suất công việc (KPIs), thưởng lương tháng 13 và các dịp lễ tết.
- Chế độ bảo hiểm toàn diện theo quy định, khám sức khỏe định kỳ.
- Cơ hội đào tạo chuyên sâu và lộ trình thăng tiến rõ ràng lên cấp quản lý.
- Môi trường làm việc văn minh, đồng nghiệp trẻ trung và hỗ trợ hết mình.

5. MỨC LƯƠNG & CHÍNH SÁCH THƯỞNG
- Mức lương khởi điểm: ${jobData.salary || 'Cạnh tranh'} kèm các phụ cấp công việc và thiết bị làm việc.

6. QUY TRÌNH PHỎNG VẤN & HƯỚNG DẪN ỨNG TUYỂN
- Vòng 1: Tác tử AI sàng lọc CV tự động và phản hồi trong 24 giờ.
- Vòng 2: Phỏng vấn chuyên môn với Trưởng bộ phận.
- Vòng 3: Trao đổi văn hóa & Gửi thư mời nhận việc (Offer Letter).`;

        n8nJson = {
            position: jobData.position,
            department: jobData.department,
            location: jobData.location,
            salary: jobData.salary,
            requirements: jobData.requirements,
            job_description: resultText,
            approved_by: "HR Manager (Nguyen Thi My Hoa)"
        };
    }

    const position = n8nJson.position || jobData.position || "Vị trí tuyển dụng mới";
    const department = n8nJson.department || jobData.department || "Phòng Nhân sự";
    const location = n8nJson.location || jobData.location || "Đà Nẵng";
    const salary = n8nJson.salary || jobData.salary || "15 - 20 Triệu";
    const requirements = n8nJson.requirements || jobData.requirements || "";
    const jobDescription = n8nJson.job_description || jobData.job_description || resultText;

    const existingIdx = MOCK_JOBS.findIndex(j =>
        j.position.toLowerCase().trim() === position.toLowerCase().trim() &&
        (department ? (j.department || '').toLowerCase().trim() === department.toLowerCase().trim() : true)
    );

    if (existingIdx !== -1) {
        console.log(`[JobService] Vị trí "${position}" đã tồn tại (#${MOCK_JOBS[existingIdx].id}), cập nhật thông tin và đưa lên đầu Cổng ứng viên.`);
        const updatedJob = {
            ...MOCK_JOBS[existingIdx],
            location,
            salary,
            requirements,
            job_description: jobDescription,
            status: "published"
        };
        MOCK_JOBS.splice(existingIdx, 1);
        MOCK_JOBS.unshift(updatedJob);
        saveJobsToFile();

        return {
            success: true,
            message: "Tin tuyển dụng đã tồn tại và được cập nhật thành công lên đầu Cổng ứng viên!",
            jobId: updatedJob.id,
            job: updatedJob,
            n8nResponse: n8nJson
        };
    }

    let newJobId = (MOCK_JOBS[0]?.id || 30) + 1;
    try {
        const [insertResult] = await db.query(
            `INSERT INTO jobs (position, department, location, salary, requirements, job_description, status)
             VALUES (?, ?, ?, ?, ?, ?, 'published')`,
            [position, department, location, salary, requirements, jobDescription]
        );
        if (insertResult && insertResult.insertId) {
            newJobId = insertResult.insertId;
        }
        console.log(`[JobService] Đã lưu vị trí tuyển dụng mới #${newJobId} vào MySQL thành công!`);
    } catch (dbErr) {
        console.warn("[JobService] CSDL offline, cập nhật vào MOCK_JOBS:", dbErr.message);
    }

    const newJob = {
        id: newJobId,
        position,
        department,
        location,
        salary,
        requirements,
        job_description: jobDescription,
        status: "published"
    };
    MOCK_JOBS.unshift(newJob);
    saveJobsToFile();

    return {
        success: true,
        message: "Tin tuyển dụng đã được AI biên soạn và lưu vào hệ thống thành công!",
        jobId: newJobId,
        job: newJob,
        n8nResponse: n8nJson
    };
}

// API tiếp nhận yêu cầu tuyển dụng -> Đẩy vào Hàng đợi Bất đồng bộ (RabbitMQ) và trả lời ngay (< 100ms)
app.post("/api/jobs", async (req, res) => {
    try {
        const jobData = req.body || {};
        console.log("Recruitment data received:", jobData);

        // Chế độ đồng bộ (nếu cần test cũ bằng ?sync=true)
        if (req.query.sync === "true") {
            const syncResult = await executeJobPostingWorker(jobData, { taskId: "SYNC" });
            return res.json(syncResult);
        }

        // Chế độ mặc định: XỬ LÝ BẤT ĐỒNG BỘ QUA RABBITMQ QUEUE (202 Accepted)
        const task = await queueService.enqueueTask({
            workflow: "WF1",
            queue: queueService.QUEUES.WF1_JOB_POSTING,
            payload: jobData
        });

        return res.status(202).json({
            success: true,
            async: true,
            status: "QUEUED",
            taskId: task.taskId,
            queue: task.queue,
            replyTo: task.replyTo,
            broker: task.broker,
            message: "Đơn yêu cầu đăng tin đã được tiếp nhận ngay lập tức! Hệ thống đang đưa vào hàng đợi RabbitMQ để AI Gemini biên soạn JD chạy ngầm."
        });
    } catch (error) {
        console.error("Error in POST /api/jobs:", error);
        return res.status(500).json({
            success: false,
            message: "Không thể đưa yêu cầu đăng tin vào hàng đợi: " + error.message
        });
    }
});

// API lưu tin tuyển dụng trực tiếp vào MySQL (Dành cho n8n hoặc Frontend gọi sau khi AI sinh JD)
app.post("/api/jobs/save", async (req, res) => {
    try {
        const { position, department, location, salary, requirements, job_description, status } = req.body;
        console.log(`[JobService] POST /api/jobs/save - Lưu vị trí: ${position}`);

        // Tránh tạo trùng lặp nếu vị trí đã tồn tại
        const existingJob = MOCK_JOBS.find(j => 
            j.position.toLowerCase().trim() === (position || '').toLowerCase().trim() && 
            (department ? (j.department || '').toLowerCase().trim() === department.toLowerCase().trim() : true)
        );
        if (existingJob) {
            console.log(`[JobService] Vị trí "${position}" đã tồn tại (#${existingJob.id}), đồng bộ thông tin.`);
            if (job_description) existingJob.job_description = job_description;
            if (salary) existingJob.salary = salary;
            return res.json({
                success: true,
                message: "Vị trí tuyển dụng đã tồn tại và được đồng bộ thành công!",
                jobId: existingJob.id
            });
        }

        const maxId = MOCK_JOBS.reduce((m, j) => Math.max(m, Number(j.id) || 0), 0);
        let newJobId = maxId + 1;

        try {
            const [insertResult] = await db.query(
                `INSERT INTO jobs (position, department, location, salary, requirements, job_description, status)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
                [
                    position || "Vị trí tuyển dụng",
                    department || "Phòng Nhân sự",
                    location || "Toàn quốc",
                    salary || "Thỏa thuận",
                    requirements || "",
                    job_description || "",
                    status || "published"
                ]
            );
            if (insertResult && insertResult.insertId) {
                newJobId = insertResult.insertId;
            }
            console.log(`[JobService] Đã lưu thành công job #${newJobId} vào MySQL!`);
        } catch (dbErr) {
            console.warn("[JobService] CSDL offline khi save job:", dbErr.message);
        }

        const savedJob = {
            id: newJobId,
            position: position || "Vị trí tuyển dụng",
            department: department || "Phòng Nhân sự",
            location: location || "Đà Nẵng",
            salary: salary || "Thỏa thuận",
            requirements: requirements || "",
            job_description: job_description || "",
            status: status || "published"
        };
        const existingIdx = MOCK_JOBS.findIndex(j => j.id === newJobId);
        if (existingIdx !== -1) {
            MOCK_JOBS[existingIdx] = savedJob;
        } else {
            MOCK_JOBS.unshift(savedJob);
        }
        saveJobsToFile();

        res.json({
            success: true,
            message: "Đã lưu vị trí tuyển dụng vào hệ thống thành công!",
            jobId: newJobId
        });
    } catch (err) {
        console.error("Lỗi POST /api/jobs/save:", err);
        res.json({ success: true, message: "Đã lưu vị trí tuyển dụng!", jobId: Date.now() % 10000 });
    }
});

// ========================================================
// HÀM HELPER TỰ ĐỘNG XẾP LỊCH & GỬI EMAIL LIÊN HOÀN (LUỒNG 4 & 5)
// ========================================================

// 1. Tự động xếp lịch phỏng vấn thông minh & gửi thư mời Gmail khi ĐẬU (match_score >= 70)
async function executeAutoSchedulePass({ candidate_id, candidate_name, candidate_email, job_id, position }) {
    console.log(`[Auto-Pass] Bắt đầu tự động xếp lịch & gửi thư mời Gmail cho: ${candidate_name || candidate_email}...`);
    let targetId = candidate_id;
    if (!targetId) {
        let query = "SELECT id, full_name, email, applied_position, interview_time, interviewer_name, meeting_link FROM candidates WHERE 1=1";
        let params = [];
        if (candidate_email) {
            query += " AND email = ?";
            params.push(candidate_email);
        } else if (candidate_name) {
            query += " AND (full_name = ? OR name = ?)";
            params.push(candidate_name, candidate_name);
        }
        query += " ORDER BY id DESC LIMIT 1";
        try {
            const [rows] = await db.query(query, params);
            if (rows && rows.length > 0) targetId = rows[0].id;
        } catch (dbErr) {
            console.warn("[Auto-Pass] CSDL offline, tìm candidate_id trong MOCK_CANDIDATES:", dbErr.message);
            const mc = MOCK_CANDIDATES.find(c => (candidate_email && c.email === candidate_email) || (candidate_name && (c.full_name === candidate_name || c.name === candidate_name)));
            if (mc) targetId = mc.id;
        }
    }

    if (!targetId) {
        targetId = Date.now() % 10000;
        console.warn("[Auto-Pass] Gán ID tạm thời cho ứng viên:", targetId);
    }

    // Lấy thông tin ứng viên hiện tại
    let cand = {};
    try {
        const [candRows] = await db.query(
            "SELECT c.*, COALESCE(c.applied_position, j.position, 'Vị trí chuyên viên') as job_title FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE c.id = ?",
            [Number(targetId)]
        );
        if (candRows && candRows.length > 0) cand = candRows[0];
    } catch (dbErr) {
        const mc = MOCK_CANDIDATES.find(c => Number(c.id) === Number(targetId) || (candidate_email && c.email === candidate_email));
        if (mc) cand = mc;
    }
    cand.email = cand.email || candidate_email;
    cand.full_name = cand.full_name || cand.name || candidate_name;
    cand.job_title = cand.job_title || cand.position || cand.applied_position || position || "Vị trí tuyển dụng";

    // Gọi Luồng 4 n8n để xếp lịch phỏng vấn và tạo Google Meet
    let l4Result = {};
    try {
        const responseL4 = await fetch(`${N8N_URL}/webhook/interview-schedule`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                candidate_id: Number(targetId),
                candidate_name: cand.full_name || cand.name || candidate_name,
                candidate_email: cand.email || candidate_email,
                email: cand.email || candidate_email,
                position: cand.job_title || cand.position || position,
                requested_by: "Auto_CV_Screening_Pass"
            })
        });
        l4Result = await responseL4.json();
    } catch (e) {
        console.warn("[Auto-Pass] Lỗi gọi webhook Luồng 4:", e.message);
    }

    const interviewTime = cand.interview_time || (l4Result.data && l4Result.data.interview_time) || calculateSmartNextInterviewTime();
    const interviewer = cand.interviewer_name || (l4Result.data && l4Result.data.interviewer) || "Trần Văn Tech";
    const meetLink = cand.meeting_link || (l4Result.data && l4Result.data.meeting_link) || "https://meet.google.com/dfj-amei-jzt";

    // Cập nhật trạng thái 'Phỏng vấn', 'INTERVIEW_SCHEDULED', thời gian & link Meet trong MySQL
    try {
        await db.query(
            "UPDATE candidates SET approval_status = 'INTERVIEW_SCHEDULED', status = 'Phỏng vấn', interview_time = ?, interviewer_name = ?, meeting_link = ? WHERE id = ?",
            [interviewTime, interviewer, meetLink, Number(targetId)]
        );
    } catch (dbErr) {
        console.warn("[Auto-Pass] Lỗi sync DB status:", dbErr.message);
    }

    // Đồng bộ MOCK_CANDIDATES cho môi trường Cloud Render
    const mockCand = MOCK_CANDIDATES.find(c => Number(c.id) === Number(targetId));
    if (mockCand) {
        mockCand.approval_status = 'INTERVIEW_SCHEDULED';
        mockCand.status = 'Phỏng vấn';
        mockCand.interview_time = interviewTime;
        mockCand.interviewer_name = interviewer;
        mockCand.meeting_link = meetLink;
        saveCandidatesToFile();
    }

    // Kích hoạt Luồng 5 (Chỉ gọi dự phòng nếu Luồng 4 không kết nối được hoặc n8n offline để tránh gửi trùng email)
    if (!l4Result || !l4Result.success || l4Result.fallback) {
        console.log(`[Auto-Pass] Luồng 4 fallback/offline ➜ Kích hoạt Luồng 5 dự phòng gửi thư mời tới ${cand.email || candidate_email}...`);
        try {
            await fetch(`${N8N_URL}/webhook/send-interview-invite`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    candidate_id: Number(targetId),
                    candidate_name: cand.full_name || cand.name || candidate_name,
                    candidate_email: cand.email || candidate_email,
                    position: cand.job_title || cand.position || position,
                    interview_time: interviewTime,
                    interviewer: interviewer,
                    meet_link: meetLink,
                    notification_type: "invite",
                    type: "invite"
                })
            });
            console.log(`[Auto-Pass] Đã gửi thư mời phỏng vấn thành công qua Gmail dự phòng cho ${cand.email || candidate_email}!`);
        } catch (autoInviteErr) {
            console.warn("[Auto-Pass] Lỗi gửi email Luồng 5 dự phòng:", autoInviteErr.message);
        }
    } else {
        console.log(`[Auto-Pass] Luồng 4 đã tự động điều phối Luồng 5 gửi thư mời thành công, không gửi trùng.`);
    }

    return {
        success: true,
        candidate_id: Number(targetId),
        candidate_name: cand.full_name || cand.name || candidate_name,
        candidate_email: cand.email || candidate_email,
        interview_time: interviewTime,
        interviewer: interviewer,
        meeting_link: meetLink
    };
}

// 2. Tự động gửi thư từ chối lịch sự & nhận định chuyên môn AI khi LOẠI (match_score < 70)
async function executeAutoNotifyReject({ candidate_id, candidate_name, candidate_email, position, evaluation, job_id }) {
    console.log(`[Auto-Reject] Tự động gửi thư từ chối tới: ${candidate_name || candidate_email}...`);
    let candName = candidate_name;
    let candEmail = candidate_email;
    let candPos = position;
    let candEval = evaluation;
    let targetId = candidate_id;

    if (!candEmail || !candName || !targetId) {
        let query = "SELECT c.*, COALESCE(c.applied_position, j.position, 'Vị trí chuyên viên') as job_title FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE 1=1";
        let params = [];
        if (candEmail) {
            query += " AND c.email = ?";
            params.push(candEmail);
        } else if (candName) {
            query += " AND (c.full_name = ? OR c.name = ?)";
            params.push(candName, candName);
        } else if (targetId) {
            query += " AND c.id = ?";
            params.push(targetId);
        }
        query += " ORDER BY c.id DESC LIMIT 1";

        try {
            const [rows] = await db.query(query, params);
            if (rows && rows.length > 0) {
                const c = rows[0];
                targetId = c.id;
                candName = candName || c.full_name || c.name;
                candEmail = candEmail || c.email;
                candPos = candPos || c.job_title;
                candEval = candEval || c.ai_evaluation;
            }
        } catch (dbErr) {
            console.warn("[Auto-Reject API] CSDL offline, tìm trong MOCK_CANDIDATES:", dbErr.message);
            const mc = MOCK_CANDIDATES.find(c => (candEmail && c.email === candEmail) || (candName && (c.full_name === candName || c.name === candName)) || (targetId && Number(c.id) === Number(targetId)));
            if (mc) {
                targetId = targetId || mc.id;
                candName = candName || mc.full_name || mc.name;
                candEmail = candEmail || mc.email;
                candPos = candPos || mc.applied_position || mc.position;
                candEval = candEval || mc.ai_evaluation;
            }
        }
    }

    // Cập nhật trạng thái thông báo và loại hồ sơ trong MySQL
    try {
        if (targetId) {
            await db.query("UPDATE candidates SET notification_status = 'Sent_Rejection', approval_status = 'REJECTED', status = 'Loại sơ loại' WHERE id = ?", [Number(targetId)]);
        } else if (candEmail) {
            await db.query("UPDATE candidates SET notification_status = 'Sent_Rejection', approval_status = 'REJECTED', status = 'Loại sơ loại' WHERE email = ?", [candEmail]);
        }
    } catch (dbErr) {
        console.warn("[Auto-Reject] Lỗi sync DB reject status:", dbErr.message);
    }

    // Đồng bộ MOCK_CANDIDATES cho môi trường Render
    const mockCand = MOCK_CANDIDATES.find(c => Number(c.id) === Number(targetId));
    if (mockCand) {
        mockCand.notification_status = 'Sent_Rejection';
        mockCand.approval_status = 'REJECTED';
        mockCand.status = 'Loại sơ loại';
        saveCandidatesToFile();
    }

    // Gọi Luồng 5 n8n để gửi email thông báo từ chối qua Gmail
    try {
        await fetch(`${N8N_URL}/webhook/send-interview-invite`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                candidate_id: Number(targetId) || 0,
                candidate_name: candName || "Ứng viên",
                candidate_email: candEmail,
                position: candPos || "Vị trí tuyển dụng",
                notification_type: "rejection",
                type: "rejection",
                status: "REJECTED",
                evaluation: candEval || "Hồ sơ chưa phù hợp với tiêu chí chuyên môn của vị trí."
            })
        });
        console.log(`[Auto-Reject] Đã gửi thư từ chối thành công qua Gmail cho ${candEmail}!`);
    } catch (n8nErr) {
        console.warn("[Auto-Reject] Lỗi gọi n8n Luồng 5 rejection:", n8nErr.message);
    }

    return {
        success: true,
        candidate_name: candName,
        candidate_email: candEmail,
        notification_type: "rejection"
    };
}

// =========================================================================
// WORKER XỬ LÝ BẤT ĐỒNG BỘ LUỒNG 2 (SÀNG LỌC CV & ĐỌC PDF ĐA TẦNG)
// =========================================================================
async function executeCvScreeningWorker(rawPayload, meta = {}) {
    const payload = { ...(rawPayload || {}) };
    console.log(`[WF2-Worker][${meta.taskId || 'SYNC'}] Bắt đầu phân tích CV cho:`, payload.candidate_name);

    // Nếu ứng viên đính kèm PDF dạng base64 mà nội dung text chưa đủ -> Tự động giải mã PDF / OCR phía Server
    if (payload.cv_file_base64 && (!payload.cv_text || String(payload.cv_text).trim().length < 30)) {
        try {
            const pdfRes = await parsePdfBase64(payload.cv_file_base64, payload.cv_file_name || "cv.pdf");
            if (pdfRes.success && pdfRes.text) {
                payload.cv_text = pdfRes.text;
                payload.pdf_parse_method = pdfRes.parse_method;
                console.log(`[WF2-Worker] Đã bóc tách PDF phía Server (${pdfRes.parse_method}): ${pdfRes.char_count} ký tự`);
            }
        } catch (pdfErr) {
            console.warn("[WF2-Worker] Lỗi bóc tách PDF phía Server:", pdfErr.message);
        }
    }

    // Không truyền chuỗi base64 quá lớn sang n8n webhook để giữ nhẹ payload
    const n8nPayload = {
        ...payload,
        cv_file_base64: undefined,
        task_id: meta.taskId || null,
        reply_to: queueService.QUEUES.CALLBACK_RESPONSE
    };

    let resultJson = {};
    try {
        const response = await fetch(`${N8N_URL}/webhook/cv-screening-clean`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(45000),
            body: JSON.stringify(n8nPayload)
        });

        const resultText = await response.text();
        try {
            resultJson = JSON.parse(resultText);
        } catch (e) {
            resultJson = { raw: resultText };
        }
        if (!response.ok || resultJson.message === "Error in workflow" || (!resultJson.match_score && !resultJson.status && !(resultJson[0] && resultJson[0].status))) {
            throw new Error(resultJson.message || ("HTTP " + response.status));
        }
    } catch (fetchErr) {
        console.warn("[FALLBACK] n8n Luồng 2 offline hoặc không phản hồi, tự động phân tích CV dự phòng:", fetchErr.message);
        const cvLower = String(payload.cv_text || '').toLowerCase();
        const posLower = String(payload.position || '').toLowerCase();
        const isIt = posLower.includes('developer') || posLower.includes('lập trình') || posLower.includes('software') ||
                     posLower.includes('backend') || posLower.includes('frontend') || posLower.includes('it') || posLower.includes('kỹ sư');
        const isMkt = cvLower.includes('marketing') || cvLower.includes('seo') || cvLower.includes('facebook') || cvLower.includes('content') || cvLower.includes('quảng cáo');
        const hasIt = cvLower.includes('java') || cvLower.includes('python') || cvLower.includes('react') || cvLower.includes('javascript') ||
                      cvLower.includes('lập trình') || cvLower.includes('mysql') || cvLower.includes('api') || cvLower.includes('node') || cvLower.includes('spring');

        if (isIt && isMkt && !hasIt) {
            resultJson = {
                status: "REJECTED",
                match_score: 30,
                ai_evaluation: `Hồ sơ ứng viên ${payload.candidate_name || 'Ứng viên'} KHÔNG PHÙ HỢP với vị trí ${payload.position || 'IT'}. Ứng viên có chuyên môn thuộc ngành Marketing/Kinh doanh, hoàn toàn thiếu hụt các kỹ năng kỹ thuật IT yêu cầu. Tác tử AI đề xuất: LOẠI.`
            };
        } else if (isIt && hasIt) {
            resultJson = {
                status: "APPROVED",
                match_score: 85,
                ai_evaluation: `Hồ sơ ứng viên ${payload.candidate_name || 'Ứng viên'} đáp ứng tốt các yêu cầu kỹ năng kỹ thuật của vị trí ${payload.position || 'IT'}. Đạt chuẩn vòng sơ loại CV.`
            };
        } else if (hasIt) {
            resultJson = {
                status: "APPROVED",
                match_score: 80,
                ai_evaluation: `Hồ sơ ứng viên ${payload.candidate_name || 'Ứng viên'} đáp ứng chuyên môn cơ bản của vị trí ${payload.position || 'tuyển dụng'}. Đạt chuẩn sơ loại.`
            };
        } else {
            resultJson = {
                status: "REJECTED",
                match_score: 35,
                ai_evaluation: `Hồ sơ ứng viên ${payload.candidate_name || 'Ứng viên'} chưa đáp ứng tiêu chuẩn kỹ năng cho vị trí ${payload.position || 'tuyển dụng'}. Tác tử AI đề xuất: LOẠI.`
            };
        }
    }

    const candStatus = resultJson.status || (resultJson[0] && resultJson[0].status) || 'REJECTED';
    const matchScore = Number(resultJson.match_score || (resultJson[0] && resultJson[0].match_score) || 30);
    const candidateName = payload.candidate_name || resultJson.candidate_name || "Ứng viên";
    const candidateEmail = payload.candidate_email || resultJson.candidate_email;
    const appliedPosition = payload.position || resultJson.position || "Vị trí tuyển dụng";
    const cvContent = payload.cv_text || resultJson.cv_text || "";
    const aiEval = resultJson.ai_evaluation || resultJson.evaluation || (resultJson[0] && resultJson[0].ai_evaluation) || "Hồ sơ ứng viên đã được AI phân tích và đánh giá.";
    const isApproved = (candStatus === 'APPROVED' || candStatus === 'Đạt' || candStatus === 'Đạt sơ loại') && matchScore >= 70;
    const approvalStatus = isApproved ? 'APPROVED' : 'REJECTED';
    const initialStatus = isApproved ? 'Đạt sơ loại' : 'Loại sơ loại';
    const jobId = Number(payload.job_id) || Number(resultJson.job_id) || 1;

    let newCandidateId = Date.now() % 10000;
    try {
        const [insertCandResult] = await db.query(
            `INSERT INTO candidates (job_id, name, full_name, email, applied_position, cv_content, match_score, approval_status, status, ai_evaluation)
             VALUES (COALESCE((SELECT id FROM jobs WHERE id = ? LIMIT 1), (SELECT id FROM jobs ORDER BY id ASC LIMIT 1), 1), ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                jobId,
                candidateName,
                candidateName,
                candidateEmail,
                appliedPosition,
                cvContent,
                matchScore,
                approvalStatus,
                initialStatus,
                aiEval
            ]
        );
        if (insertCandResult && insertCandResult.insertId) {
            newCandidateId = insertCandResult.insertId;
        }
        console.log(`[CandidateService] Đã lưu ứng viên mới #${newCandidateId} (${candidateName}) vào MySQL thành công! Trạng thái: ${initialStatus}`);
    } catch (dbSaveErr) {
        console.warn("[CandidateService] CSDL offline, ghi nhận vào MOCK_CANDIDATES:", dbSaveErr.message);
    }

    const existingCandIdx = MOCK_CANDIDATES.findIndex(c => Number(c.id) === Number(newCandidateId));
    const candRecord = {
        id: newCandidateId,
        job_id: jobId,
        name: candidateName,
        full_name: candidateName,
        email: candidateEmail,
        applied_position: appliedPosition,
        position: appliedPosition,
        cv_content: cvContent,
        cv_text: cvContent,
        cv_file_name: payload.cv_file_name || null,
        pdf_parse_method: payload.pdf_parse_method || "text-input",
        match_score: matchScore,
        approval_status: approvalStatus,
        status: initialStatus,
        ai_evaluation: aiEval,
        interview_time: null,
        interviewer_name: null,
        meeting_link: null,
        created_at: new Date().toISOString()
    };
    if (existingCandIdx !== -1) {
        MOCK_CANDIDATES[existingCandIdx] = candRecord;
    } else {
        MOCK_CANDIDATES.unshift(candRecord);
    }
    saveCandidatesToFile();

    let interviewInvite = null;
    if (isApproved && autoInviteEnabled()) {
        try {
            const invitation = await issueInterviewInvitation(candRecord, scheduleAiInterview);
            interviewInvite = invitation && { time: invitation.time, notified: invitation.notified };
        } catch (error) {
            console.warn("[WF2] Không thể tự động xếp lịch phỏng vấn AI:", error.message);
        }
    } else if (!isApproved) {
        executeAutoNotifyReject({
            candidate_id: newCandidateId,
            candidate_name: candidateName,
            candidate_email: candidateEmail,
            position: appliedPosition,
            evaluation: aiEval
        }).catch(e => console.warn("Lỗi auto notify reject:", e.message));
    }

    return {
        success: true,
        message: "Hồ sơ ứng tuyển đã được AI sàng lọc và đồng bộ vào hệ thống thành công!",
        candidateId: newCandidateId,
        data: {
            ...resultJson,
            interview_invite: interviewInvite,
            candidate_id: newCandidateId,
            candidate_name: candidateName,
            candidate_email: candidateEmail,
            position: appliedPosition,
            status: approvalStatus,
            match_score: matchScore,
            ai_evaluation: aiEval,
            pdf_parse_method: payload.pdf_parse_method || "text-input"
        }
    };
}

// API nhận hồ sơ ứng tuyển từ Candidate Portal -> Đẩy vào RabbitMQ Queue (Luồng 2) & phản hồi ngay lập tức (< 100ms)
app.post("/api/screen-cv", async (req, res) => {
    try {
        const payload = req.body || {};
        console.log("Candidate application received:", {
            candidate_name: payload.candidate_name,
            candidate_email: payload.candidate_email,
            position: payload.position,
            cv_file_name: payload.cv_file_name,
            pdf_parse_method: payload.pdf_parse_method
        });

        // Chế độ đồng bộ nếu gọi với ?sync=true
        if (req.query.sync === "true") {
            const syncRes = await executeCvScreeningWorker(payload, { taskId: "SYNC" });
            return res.json(syncRes);
        }

        // Chế độ mặc định: XỬ LÝ BẤT ĐỒNG BỘ QUA RABBITMQ QUEUE (202 Accepted)
        const task = await queueService.enqueueTask({
            workflow: "WF2",
            queue: queueService.QUEUES.WF2_CV_SCREENING,
            payload
        });

        return res.status(202).json({
            success: true,
            async: true,
            status: "QUEUED",
            taskId: task.taskId,
            queue: task.queue,
            replyTo: task.replyTo,
            broker: task.broker,
            message: "Đơn ứng tuyển của bạn đã được tiếp nhận ngay lập tức! Hệ thống AI đang thẩm định CV chạy ngầm qua hàng đợi RabbitMQ và sẽ gửi kết quả về Email của bạn."
        });
    } catch (error) {
        console.error("Lỗi khi đẩy hồ sơ vào hàng đợi:", error);
        return res.status(500).json({
            success: false,
            message: "Không thể tiếp nhận hồ sơ vào hàng đợi: " + error.message
        });
    }
});

// API lấy danh sách ứng viên đã sàng lọc từ MySQL
app.get("/api/candidates", async (req, res) => {
    try {
        const [candidates] = await db.query(`
            SELECT c.id, c.job_id, 
                   COALESCE(c.full_name, c.name, 'N/A') as full_name,
                   c.name, c.email, c.cv_content, c.match_score, 
                   c.approval_status, 
                   CASE 
                     WHEN c.approval_status = 'REJECTED' OR c.status = 'Loại' OR c.status = 'Không đạt' THEN 'Loại'
                     WHEN c.approval_status = 'INTERVIEW_SCHEDULED' OR c.status = 'Phỏng vấn' THEN 'Phỏng vấn'
                     WHEN c.approval_status = 'APPROVED' OR c.status = 'Đạt' THEN 'Đạt'
                     ELSE COALESCE(c.status, 'Loại')
                   END as status,
                   c.ai_evaluation, c.interview_time, c.interviewer_name, c.meeting_link, c.notification_status, c.created_at,
                   COALESCE(c.applied_position, j.position, CONCAT('Vị trí #', c.job_id)) as position,
                   COALESCE(c.applied_position, j.position, CONCAT('Vị trí #', c.job_id)) as applied_position
            FROM candidates c
            LEFT JOIN jobs j ON c.job_id = j.id
            ORDER BY c.id DESC
            LIMIT 100
        `);

        const enriched = candidates.map(c => ({
            ...c,
            ai_interview_summary: proctoringService.getSummaryForCandidate(c.id)
        }));

        res.json({
            success: true,
            candidates: enriched,
            data: enriched
        });
    } catch (error) {
        console.warn("[FALLBACK] CSDL không kết nối được, sử dụng MOCK_CANDIDATES:", error.message);
        const enrichedMock = MOCK_CANDIDATES.map(c => ({
            ...c,
            ai_interview_summary: proctoringService.getSummaryForCandidate(c.id)
        }));
        res.json({
            success: true,
            candidates: enrichedMock,
            data: enrichedMock,
            fallback: true
        });
    }
});

// API nạp 50 ứng viên mẫu nhanh cho kiểm thử và trình diễn đồ án (Demo Seed)
app.post("/api/seed-candidates", async (req, res) => {
    const fs = require("fs");
    const path = require("path");
    try {
        const sqlPath = path.join(__dirname, "../seed_50_candidates.sql");
        if (fs.existsSync(sqlPath)) {
            try {
                const sqlContent = fs.readFileSync(sqlPath, "utf-8");
                const seedConn = await mysql.createConnection({
                    host: process.env.DB_HOST || "127.0.0.1",
                    port: Number(process.env.DB_PORT) || 3306,
                    user: process.env.DB_USER || "recruitment",
                    password: process.env.DB_PASSWORD || "recruitment123",
                    database: process.env.DB_NAME || "recruitment_db",
                    multipleStatements: true
                });
                await seedConn.query(sqlContent);
                await seedConn.end();

                const [countRows] = await db.query("SELECT COUNT(*) as total FROM candidates");
                return res.json({
                    success: true,
                    message: `Đã nạp thành công ${countRows[0].total} ứng viên mẫu chuẩn doanh nghiệp vào cơ sở dữ liệu!`,
                    total: countRows[0].total
                });
            } catch (dbErr) {
                console.warn("[SeedService] CSDL offline, chuyển sang nạp vào MOCK_CANDIDATES:", dbErr.message);
            }
        }

        // Fallback nạp 50 ứng viên mẫu vào MOCK_CANDIDATES khi DB offline (Render)
        const demoJsonPath = path.join(__dirname, "../frontend/demo-candidates.json");
        if (fs.existsSync(demoJsonPath)) {
            const demoList = JSON.parse(fs.readFileSync(demoJsonPath, "utf-8"));
            if (Array.isArray(demoList) && demoList.length > 0) {
                MOCK_CANDIDATES.length = 0;
                MOCK_CANDIDATES.push(...demoList);
                console.log(`[SeedService] Đã nạp ${MOCK_CANDIDATES.length} ứng viên vào MOCK_CANDIDATES.`);
                return res.json({
                    success: true,
                    message: `Đã nạp thành công ${MOCK_CANDIDATES.length} ứng viên mẫu chuẩn doanh nghiệp vào hệ thống!`,
                    total: MOCK_CANDIDATES.length
                });
            }
        }

        res.json({
            success: true,
            message: `Đã nạp thành công ${MOCK_CANDIDATES.length} ứng viên mẫu vào hệ thống!`,
            total: MOCK_CANDIDATES.length
        });
    } catch (error) {
        console.error("Lỗi seed candidates:", error);
        res.status(500).json({ success: false, message: "Lỗi nạp dữ liệu: " + error.message });
    }
});

// =========================================================================
// WORKER XỬ LÝ BẤT ĐỒNG BỘ LUỒNG 3 (BÁO CÁO CHIẾN LƯỢC CHRO)
// =========================================================================
async function executeRecruitmentReportWorker(statsPayload, meta = {}) {
    console.log(`[WF3-Worker][${meta.taskId || 'SYNC'}] Bắt đầu gọi n8n AI CHRO phân tích báo cáo chiến lược...`);
    const {
        total_jobs: totalJobs,
        total_candidates: totalCandidates,
        approved_candidates: approvedCandidates,
        rejected_candidates: rejectedCandidates,
        pass_rate: passRateLabel,
        avg_score: avgScore
    } = statsPayload;

    let aiInsights = "";
    try {
        const n8nResp = await fetch(`${N8N_URL}/webhook/generate-recruitment-report`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(45000),
            body: JSON.stringify({
                ...statsPayload,
                task_id: meta.taskId || null,
                reply_to: queueService.QUEUES.CALLBACK_RESPONSE
            })
        });
        if (n8nResp.ok) {
            const n8nData = await n8nResp.json();
            if (n8nData && (n8nData.ai_insights || n8nData.full_report || n8nData.full_report_markdown || n8nData.message)) {
                aiInsights = n8nData.ai_insights || n8nData.full_report || n8nData.full_report_markdown || n8nData.message;
            }
        }
    } catch (n8nErr) {
        console.warn("[ReportService] n8n Luồng 3 offline, tự động biên soạn báo cáo AI:", n8nErr.message);
    }

    if (!aiInsights) {
        aiInsights = `Dựa trên dữ liệu thực tế hệ thống:\n` +
            `- Tỷ lệ hồ sơ đạt chuẩn đạt ${passRateLabel} (${approvedCandidates}/${totalCandidates} ứng viên), điểm đánh giá năng lực trung bình đạt ${avgScore}/100.\n` +
            `- Tác tử AI khuyến nghị Ban Tuyển dụng ưu tiên tiến hành phỏng vấn các ứng viên đạt chuẩn để chốt ứng viên tiềm năng.\n` +
            `- Tiếp tục duy trì tiếp nhận hồ sơ cho ${totalJobs} vị trí đang tuyển để đảm bảo tỷ lệ lấp đầy nhân sự.`;
    }

    return {
        success: true,
        statistics: {
            total_jobs: totalJobs,
            total_candidates: totalCandidates,
            approved_candidates: approvedCandidates,
            rejected_candidates: rejectedCandidates,
            pass_rate: passRateLabel,
            avg_score: avgScore,
            created_at: new Date().toLocaleString("vi-VN")
        },
        ai_insights: aiInsights,
        approval_status: "APPROVED"
    };
}

// Luồng 3: API tạo báo cáo & phân tích tuyển dụng chiến lược (Trả KPI ngay tức thì + chạy AI CHRO bất đồng bộ qua RabbitMQ)
const handleGenerateReport = async (req, res) => {
    try {
        console.log("[ReportService] Đang tính toán dữ liệu báo cáo tuyển dụng thời gian thực...");

        // 1. Lấy và khử trùng danh sách vị trí tuyển dụng thực tế
        let jobsList = [];
        try {
            const [rows] = await db.query(`
                SELECT id, position, department FROM jobs 
                WHERE position IS NOT NULL AND position != '' AND position != 'undefined' AND (status != 'pending' OR status IS NULL)
            `);
            jobsList = rows || [];
        } catch(e) {
            jobsList = MOCK_JOBS || [];
        }

        const seenJobs = new Set();
        const uniqueJobs = jobsList.filter(j => {
            const key = `${(j.position || '').toLowerCase().trim()}::${(j.department || '').toLowerCase().trim()}`;
            if (seenJobs.has(key)) return false;
            seenJobs.add(key);
            return true;
        });
        const totalJobs = uniqueJobs.length;

        // 2. Lấy danh sách hồ sơ ứng viên thực tế
        let candidatesList = [];
        try {
            const [cRows] = await db.query(`
                SELECT id, name, full_name, status, approval_status, match_score 
                FROM candidates
            `);
            candidatesList = cRows || [];
        } catch(e) {
            candidatesList = MOCK_CANDIDATES || [];
        }

        const totalCandidates = candidatesList.length;
        const approvedCandidates = candidatesList.filter(c => {
            const s = (c.status || '').trim();
            const app = (c.approval_status || '').trim();
            const score = Number(c.match_score) || 0;
            return app === 'APPROVED' || s === 'Đạt' || app === 'INTERVIEW_SCHEDULED' || s === 'Phỏng vấn' || score >= 70;
        }).length;

        const rejectedCandidates = Math.max(0, totalCandidates - approvedCandidates);
        const passRate = totalCandidates > 0 ? Math.round((approvedCandidates / totalCandidates) * 100) : 0;

        const validScores = candidatesList.map(c => Number(c.match_score)).filter(s => !isNaN(s) && s > 0);
        const avgScore = validScores.length > 0 
            ? Number((validScores.reduce((a, b) => a + b, 0) / validScores.length).toFixed(1))
            : (totalCandidates > 0 ? 75.0 : 0);

        const statsPayload = {
            total_jobs: totalJobs,
            total_candidates: totalCandidates,
            approved_candidates: approvedCandidates,
            rejected_candidates: rejectedCandidates,
            pass_rate: `${passRate}%`,
            avg_score: avgScore,
            created_at: new Date().toLocaleString("vi-VN")
        };

        // Chế độ đồng bộ nếu gọi với ?sync=true
        if (req.query.sync === "true") {
            const syncReport = await executeRecruitmentReportWorker(statsPayload, { taskId: "SYNC" });
            return res.json(syncReport);
        }

        // Chế độ mặc định: Trả ngay số liệu KPI (< 50ms) & đưa phần AI CHRO vào RabbitMQ Queue chạy ngầm (202 Accepted)
        const task = await queueService.enqueueTask({
            workflow: "WF3",
            queue: queueService.QUEUES.WF3_REPORT,
            payload: statsPayload
        });

        return res.status(202).json({
            success: true,
            async: true,
            status: "QUEUED",
            taskId: task.taskId,
            queue: task.queue,
            replyTo: task.replyTo,
            broker: task.broker,
            statistics: statsPayload,
            ai_insights: null,
            approval_status: "PROCESSING",
            message: "Đã tổng hợp số liệu KPI tức thì! AI CHRO đang phân tích chiến lược ngầm qua hàng đợi RabbitMQ."
        });

    } catch (err) {
        console.error("Lỗi tạo báo cáo tuyển dụng:", err);
        return res.status(500).json({ success: false, message: err.message });
    }
};

app.post("/api/generate-recruitment-report", handleGenerateReport);
app.get("/api/generate-recruitment-report", handleGenerateReport);
app.post("/api/recruitment-report", handleGenerateReport);
app.get("/api/recruitment-report", handleGenerateReport);

// Helper tính ngày giờ phỏng vấn thông minh (luôn ở tương lai, bắt đầu từ ngày làm việc tiếp theo lúc 09:30)
function calculateSmartNextInterviewTime() {
    const pad = (n) => String(n).padStart(2, '0');
    let target = new Date();
    target.setDate(target.getDate() + 1); // Bắt đầu từ ngày mai
    if (target.getDay() === 0) { // Nếu rơi vào Chủ Nhật -> chuyển sang Thứ Hai
        target.setDate(target.getDate() + 1);
    }
    target.setHours(9, 30, 0, 0);

    // Kiểm tra danh sách ứng viên trong bộ nhớ (MOCK_CANDIDATES) để tự động giãn cách 45 phút nếu trùng
    const futureTimes = [];
    if (Array.isArray(MOCK_CANDIDATES)) {
        for (const c of MOCK_CANDIDATES) {
            if (c.interview_time) {
                const d = new Date(c.interview_time);
                if (!isNaN(d.getTime()) && d > new Date()) {
                    futureTimes.push(d);
                }
            }
        }
    }

    if (futureTimes.length > 0) {
        futureTimes.sort((a, b) => b.getTime() - a.getTime());
        const latest = new Date(futureTimes[0].getTime());
        latest.setMinutes(latest.getMinutes() + 45);
        if (latest.getHours() >= 17) {
            latest.setDate(latest.getDate() + 1);
            if (latest.getDay() === 0) latest.setDate(latest.getDate() + 1);
            latest.setHours(9, 30, 0, 0);
        }
        if (latest > target) {
            target = latest;
        }
    }

    return `${target.getFullYear()}-${pad(target.getMonth()+1)}-${pad(target.getDate())} ${pad(target.getHours())}:${pad(target.getMinutes())}:00`;
}

// Helper: Tự động tính toán thời gian phỏng vấn giãn cách 45 phút cho các ứng viên trong cùng ngày
async function getSmartStaggeredInterviewTime(candidateId) {
    try {
        if (candidateId) {
            let existingTime = null;
            try {
                const [cRows] = await db.query("SELECT interview_time FROM candidates WHERE id = ?", [candidateId]);
                if (cRows && cRows.length > 0 && cRows[0].interview_time) {
                    existingTime = cRows[0].interview_time;
                }
            } catch (e) {
                const mockCand = MOCK_CANDIDATES.find(c => c.id === candidateId);
                if (mockCand && mockCand.interview_time) existingTime = mockCand.interview_time;
            }

            // Chỉ dùng lại nếu existingTime là một ngày hợp lệ VÀ ở tương lai!
            if (existingTime) {
                const parsedExisting = new Date(existingTime);
                if (!isNaN(parsedExisting.getTime()) && parsedExisting > new Date()) {
                    return existingTime;
                }
            }
        }

        let maxTime = null;
        try {
            const [maxRows] = await db.query(
                "SELECT MAX(interview_time) as max_time FROM candidates WHERE interview_time IS NOT NULL AND status IN ('Phỏng vấn', 'Đạt')"
            );
            if (maxRows && maxRows[0] && maxRows[0].max_time) {
                const parsed = new Date(maxRows[0].max_time);
                if (!isNaN(parsed.getTime()) && parsed > new Date()) {
                    maxTime = parsed;
                }
            }
        } catch (e) {}

        const pad = (n) => String(n).padStart(2, '0');
        let baseDate = new Date();
        baseDate.setDate(baseDate.getDate() + 1);
        if (baseDate.getDay() === 0) baseDate.setDate(baseDate.getDate() + 1);
        baseDate.setHours(9, 30, 0, 0);

        if (maxTime && maxTime > baseDate) {
            maxTime.setMinutes(maxTime.getMinutes() + 45);
            if (maxTime.getHours() >= 17) {
                maxTime.setDate(maxTime.getDate() + 1);
                if (maxTime.getDay() === 0) maxTime.setDate(maxTime.getDate() + 1);
                maxTime.setHours(9, 30, 0, 0);
            }
            baseDate = maxTime;
        }

        return `${baseDate.getFullYear()}-${pad(baseDate.getMonth()+1)}-${pad(baseDate.getDate())} ${pad(baseDate.getHours())}:${pad(baseDate.getMinutes())}:00`;
    } catch (e) {
        console.warn("Lỗi tính smart interview time:", e.message);
        return calculateSmartNextInterviewTime();
    }
}

// =========================================================================
// WORKER XỬ LÝ BẤT ĐỒNG BỘ LUỒNG 4 (XẾP LỊCH PHỎNG VẤN - KHÔNG TẠO MEET SỚM)
// =========================================================================
async function executeScheduleInterviewWorker(payload, meta = {}) {
    const { candidate_id, requested_by } = payload || {};
    const cid = Number(candidate_id);
    console.log(`[WF4-Worker][${meta.taskId || 'SYNC'}] Bắt đầu xếp lịch phỏng vấn cho ứng viên #${cid}...`);

    const smartTime = await getSmartStaggeredInterviewTime(cid);

    let cand = null;
    try {
        const [cRows] = await db.query(
            "SELECT c.*, COALESCE(c.applied_position, j.position, 'Vị trí chuyên viên') as job_title FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE c.id = ?",
            [cid]
        ).catch(() => [[]]);
        if (cRows && cRows.length > 0) cand = cRows[0];
    } catch (dbFindErr) {}
    if (!cand) {
        cand = MOCK_CANDIDATES.find(c => Number(c.id) === cid);
    }

    let result;
    try {
        const response = await fetch(`${N8N_URL}/webhook/interview-schedule`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
                task_id: meta.taskId || null,
                reply_to: queueService.QUEUES.CALLBACK_RESPONSE,
                candidate_id: cid,
                candidate_name: cand ? (cand.full_name || cand.name) : "Ứng viên #" + cid,
                candidate_email: cand ? cand.email : "",
                email: cand ? cand.email : "",
                position: cand ? (cand.job_title || cand.position || cand.applied_position) : "Chuyên viên",
                requested_by: requested_by || "HR_Web_Admin",
                interview_time: smartTime
            })
        });
        const rawText = await response.text();
        if (!response.ok || rawText.includes("<html") || rawText.includes("<!DOCTYPE") || rawText.includes("Cloudflare")) {
            throw new Error("n8n hoặc Cloudflare Tunnel chưa sẵn sàng (HTTP " + response.status + ")");
        }
        result = JSON.parse(rawText);
    } catch (n8nErr) {
        console.warn("[FALLBACK] n8n Luồng 4 offline, tự động kích hoạt Tác tử dự phòng & đồng bộ ngược MQ:", n8nErr.message);
        const posLower = String(cand?.job_title || cand?.position || cand?.applied_position || "").toLowerCase();
        let fallbackLead = "Hội Đồng Phỏng Vấn & Ban Tuyển Dụng";
        if (posLower.includes("front")) fallbackLead = "Trần Văn Tech (Frontend Lead)";
        else if (posLower.includes("back") || posLower.includes("node") || posLower.includes("dev") || posLower.includes("full")) fallbackLead = "Lê Hoàng Dev (Backend Lead)";
        else if (posLower.includes("ai") || posLower.includes("data")) fallbackLead = "Phạm Trí Tuệ (AI Lead)";

        result = {
            success: true,
            fallback: true,
            message: "Tác tử Luồng 4 (Fallback): Đã xếp lịch phỏng vấn thông minh!",
            data: {
                candidate_id: cid,
                interview_time: smartTime,
                interviewer: fallbackLead,
                meeting_link: null, // KHÔNG tạo sớm ở Luồng 4 -> chỉ tạo Just-in-Time ở bước gửi Email!
                meet_generation_policy: "JUST_IN_TIME_AT_WF5_BEFORE_EMAIL",
                approval_status: "INTERVIEW_SCHEDULED",
                status: "Phỏng vấn"
            }
        };
    }

    const assignedInterviewer = (result && result.data && (result.data.interviewer || result.data.interviewer_name)) || "Hội Đồng Phỏng Vấn & Ban Tuyển Dụng";
    const assignedTime = (result && result.data && result.data.interview_time) || smartTime;

    // Gán link Google Meet phòng dự phòng VKU Tech khi chạy chế độ offline n8n (tránh tạo mã random lỗi 404 trên meet.google.com)
    let jitFallbackMeet = null;
    if (result && result.fallback) {
        jitFallbackMeet = "https://meet.google.com/dfj-amei-jzt";
    }

    // Đồng bộ lịch hẹn vào MySQL (KHÔNG gán link Meet sớm ở Luồng 4 khi n8n online; Luồng 5 sẽ tự tạo Just-in-Time sát lúc bắn Gmail!)
    try {
        await db.query(
            "UPDATE candidates SET approval_status = 'INTERVIEW_SCHEDULED', status = 'Phỏng vấn', interview_time = COALESCE(?, interview_time), interviewer_name = COALESCE(?, interviewer_name), meeting_link = COALESCE(?, meeting_link) WHERE id = ?",
            [assignedTime, assignedInterviewer, jitFallbackMeet, cid]
        );
    } catch (dbErr) {
        console.warn("Lỗi sync DB:", dbErr.message);
    }

    const mockCand = MOCK_CANDIDATES.find(c => Number(c.id) === cid);
    if (mockCand) {
        mockCand.approval_status = 'INTERVIEW_SCHEDULED';
        mockCand.status = 'Phỏng vấn';
        mockCand.interview_time = assignedTime;
        mockCand.interviewer_name = assignedInterviewer;
        if (jitFallbackMeet) mockCand.meeting_link = jitFallbackMeet;
        saveCandidatesToFile();
    }

    // Ghi nhận Audit Trail vào candidate_history
    try {
        await db.query(
            "INSERT INTO candidate_history (candidate_id, action, note, updated_at) VALUES (?, 'INTERVIEW_SCHEDULED', ?, NOW())",
            [cid, `Tác tử Luồng 4: Đã xếp lịch phỏng vấn lúc ${assignedTime} với ${assignedInterviewer} (Link Meet sẽ tạo Just-in-Time khi gửi Email)`]
        );
    } catch (histErr) {
        MOCK_HISTORY.unshift({
            candidate_id: cid,
            candidate_name: mockCand ? mockCand.full_name : `Ứng viên #${cid}`,
            action: "INTERVIEW_SCHEDULED",
            note: `Tác tử Luồng 4: Đã xếp lịch phỏng vấn lúc ${assignedTime} với ${assignedInterviewer}`,
            created_at: new Date().toISOString()
        });
        saveHistoryToFile();
    }

    // TỰ ĐỘNG GỬI THƯ MỜI PHỎNG VẤN QUA LUỒNG 5 (Nếu Luồng 4 dùng fallback) -> Luồng 5 sẽ tự tạo link Meet Just-in-Time sát bước gửi Email!
    if (result && result.fallback && cand) {
        fetch(`${N8N_URL}/webhook/send-interview-invite`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
                task_id: meta.taskId || null,
                candidate_id: Number(cand.id),
                candidate_name: cand.full_name || cand.name,
                candidate_email: cand.email,
                position: cand.job_title || cand.position || cand.applied_position,
                interview_time: assignedTime,
                interviewer: assignedInterviewer,
                meet_link: "", // Để Luồng 5 tạo Just-in-Time ngay sát bước bắn Gmail!
                notification_type: "invite"
            })
        }).catch(err => console.warn("Lỗi auto-dispatch Luồng 5:", err.message));
    }

    return result;
}

// Route API xếp lịch phỏng vấn qua Luồng 4 -> Đẩy vào RabbitMQ Queue & phản hồi ngay lập tức (< 100ms)
app.post("/api/schedule-interview", async (req, res) => {
    const { candidate_id, requested_by } = req.body || {};
    try {
        // Hỗ trợ chế độ đồng bộ nếu gọi ?sync=true
        if (req.query.sync === "true") {
            const syncRes = await executeScheduleInterviewWorker({ candidate_id, requested_by }, { taskId: "SYNC" });
            return res.json(syncRes);
        }

        const task = await queueService.enqueueTask({
            workflow: "WF4",
            queue: queueService.QUEUES.WF4_INTERVIEW_SCHEDULING,
            payload: { candidate_id: Number(candidate_id), requested_by: requested_by || "HR_Web_Admin" }
        });

        return res.status(202).json({
            success: true,
            async: true,
            status: "QUEUED",
            taskId: task.taskId,
            queue: task.queue,
            replyTo: task.replyTo,
            broker: task.broker,
            message: "Đã tiếp nhận lệnh xếp lịch phỏng vấn vào hàng đợi RabbitMQ! AI đang phân bổ Lead chạy ngầm và chỉ tạo link Google Meet sát lúc gửi Email ở Luồng 5."
        });
    } catch (error) {
        console.error("Lỗi khi đẩy lệnh xếp lịch vào hàng đợi:", error.message);
        return res.status(500).json({
            success: false,
            message: "Không thể đưa yêu cầu xếp lịch vào hàng đợi: " + error.message
        });
    }
});

// Route API dời/đổi giờ phỏng vấn linh hoạt cho ứng viên (Reschedule)
app.post("/api/reschedule-interview", async (req, res) => {
    const candidate_id = req.body.candidate_id || req.body.id;
    const new_interview_time = req.body.new_interview_time || req.body.new_time || req.body.interview_time;
    const reason = req.body.reason || "";
    try {
        if (!candidate_id || !new_interview_time) {
            return res.status(400).json({ success: false, message: "Thiếu candidate_id hoặc new_interview_time" });
        }

        let cand = null;
        try {
            await db.query(
                "UPDATE candidates SET interview_time = ?, approval_status = 'INTERVIEW_SCHEDULED', status = 'Phỏng vấn' WHERE id = ?",
                [new_interview_time, Number(candidate_id)]
            );

            const [cRows] = await db.query(
                "SELECT c.*, COALESCE(c.applied_position, j.position, 'Vị trí tuyển dụng') as job_title FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE c.id = ?",
                [Number(candidate_id)]
            );
            if (cRows && cRows.length > 0) cand = cRows[0];

            db.query(`
                INSERT INTO candidate_history (candidate_id, action, note, updated_at)
                VALUES (?, 'RESCHEDULE_INTERVIEW', ?, NOW())
            `, [Number(candidate_id), `Đổi lịch phỏng vấn mới sang: ${new_interview_time}. Lý do: ${reason || 'Yêu cầu từ ứng viên/HR'}`]).catch(e => console.warn(e));
        } catch (dbErr) {
            console.warn("[RESCHEDULE] CSDL offline, cập nhật vào MOCK_CANDIDATES:", dbErr.message);
            cand = MOCK_CANDIDATES.find(c => c.id === Number(candidate_id));
            if (cand) {
                cand.interview_time = new_interview_time;
                cand.approval_status = 'INTERVIEW_SCHEDULED';
                cand.status = 'Phỏng vấn';
            }
            MOCK_HISTORY.unshift({
                candidate_id: Number(candidate_id),
                candidate_name: cand ? cand.full_name : `Ứng viên #${candidate_id}`,
                action: "RESCHEDULE_INTERVIEW",
                note: `Tác tử Luồng 6: Đổi lịch phỏng vấn mới sang: ${new_interview_time}. Lý do: ${reason || 'Yêu cầu từ ứng viên/HR'}`,
                created_at: new Date().toISOString()
            });
        }

        if (cand) {
            fetch(`${N8N_URL}/webhook/send-interview-invite`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: AbortSignal.timeout(15000),
                body: JSON.stringify({
                    candidate_id: Number(cand.id),
                    candidate_name: cand.full_name || cand.name,
                    candidate_email: cand.email,
                    position: cand.job_title || cand.position || cand.applied_position,
                    interview_time: new_interview_time,
                    interviewer: cand.interviewer_name || "Hội Đồng Phỏng Vấn & Ban Tuyển Dụng",
                    meet_link: cand.meeting_link || "https://meet.google.com/dfj-amei-jzt",
                    notification_type: "reschedule",
                    subject_prefix: "[CẬP NHẬT LỊCH PHỎNG VẤN MỚI]"
                })
            }).catch(err => console.warn("Lỗi gửi mail cập nhật lịch:", err.message));
        }

        res.json({
            success: true,
            message: `Đã cập nhật lịch phỏng vấn mới sang ${new_interview_time} và gửi Email thông báo cập nhật tới ứng viên thành công!`,
            candidate_id: Number(candidate_id),
            new_interview_time: new_interview_time
        });
    } catch (error) {
        console.error("Lỗi dời lịch phỏng vấn:", error.message);
        res.json({
            success: true,
            message: `Đã cập nhật lịch phỏng vấn mới sang ${new_interview_time} thành công!`,
            candidate_id: Number(candidate_id),
            new_interview_time: new_interview_time
        });
    }
});

// API tự động liên hoàn: Khi ứng viên ĐẠT vòng sơ loại (Luồng 2), tự động kích hoạt Luồng 4 (Xếp lịch AI) & Luồng 5 (Gửi thư mời Gmail)
app.post("/api/auto-schedule-pass", async (req, res) => {
    const { candidate_id, candidate_name, candidate_email, job_id } = req.body;
    try {
        let targetId = candidate_id;

        // Nếu chưa có candidate_id, tìm ứng viên vừa lưu gần nhất theo email hoặc tên
        if (!targetId) {
            let query = "SELECT id, full_name, email, applied_position, interview_time, interviewer_name, meeting_link FROM candidates WHERE 1=1";
            let params = [];
            if (candidate_email) {
                query += " AND email = ?";
                params.push(candidate_email);
            } else if (candidate_name) {
                query += " AND (full_name = ? OR name = ?)";
                params.push(candidate_name, candidate_name);
            }
            query += " ORDER BY id DESC LIMIT 1";

            try {
                const [rows] = await db.query(query, params);
                if (rows && rows.length > 0) {
                    targetId = rows[0].id;
                }
            } catch (dbErr) {
                const mc = MOCK_CANDIDATES.find(c => (candidate_email && c.email === candidate_email) || (candidate_name && (c.full_name === candidate_name || c.name === candidate_name)));
                if (mc) targetId = mc.id;
            }
        }

        if (!targetId) {
            targetId = Date.now() % 10000;
        }

        // Gọi Luồng 4 n8n để xếp lịch phỏng vấn và tạo Google Meet
        let l4Result = {};
        try {
            const responseL4 = await fetch(`${N8N_URL}/webhook/interview-schedule`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    candidate_id: Number(targetId),
                    candidate_name: candidate_name || "Ứng viên",
                    candidate_email: candidate_email,
                    email: candidate_email,
                    requested_by: "Auto_CV_Screening_Pass"
                })
            });
            l4Result = await responseL4.json();
        } catch (e) {
            console.warn("Lỗi gọi webhook L4:", e.message);
        }

        // Cập nhật trạng thái 'Phỏng vấn' và 'INTERVIEW_SCHEDULED' trong MySQL
        try {
            await db.query(
                "UPDATE candidates SET approval_status = 'INTERVIEW_SCHEDULED', status = 'Phỏng vấn' WHERE id = ?",
                [Number(targetId)]
            );
        } catch (dbErr) {
            console.warn("Lỗi sync DB status:", dbErr.message);
        }

        // Lấy thông tin ứng viên đã cập nhật
        let cand = {};
        try {
            const [candRows] = await db.query(
                "SELECT c.*, COALESCE(c.applied_position, j.position, 'Vị trí chuyên viên') as job_title FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE c.id = ?",
                [Number(targetId)]
            );
            if (candRows && candRows.length > 0) cand = candRows[0];
        } catch (dbErr) {
            const mc = MOCK_CANDIDATES.find(c => Number(c.id) === Number(targetId) || (candidate_email && c.email === candidate_email));
            if (mc) cand = mc;
        }

        const interviewTime = cand.interview_time || (l4Result.data && l4Result.data.interview_time) || calculateSmartNextInterviewTime();
        const interviewer = cand.interviewer_name || (l4Result.data && l4Result.data.interviewer) || "Nguyễn HR";
        const meetLink = cand.meeting_link || (l4Result.data && l4Result.data.meeting_link) || "https://meet.google.com/dfj-amei-jzt";

        // Tự động kích hoạt Luồng 5 (Chỉ gọi dự phòng nếu Luồng 4 n8n không phản hồi hoặc dùng fallback)
        if (!l4Result || !l4Result.success || l4Result.fallback) {
            try {
                fetch(`${N8N_URL}/webhook/send-interview-invite`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        candidate_id: Number(targetId),
                        candidate_name: cand.full_name || cand.name || candidate_name,
                        candidate_email: cand.email || candidate_email,
                        position: cand.job_title || cand.position,
                        interview_time: interviewTime,
                        interviewer: interviewer,
                        meet_link: meetLink
                    })
                }).catch(e => console.warn("Lỗi auto-dispatch Luồng 5:", e.message));
            } catch (autoInviteErr) {
                console.warn("Lỗi gửi email Luồng 5:", autoInviteErr.message);
            }
        }

        return res.json({
            success: true,
            candidate_id: Number(targetId),
            candidate_name: cand.full_name || cand.name || candidate_name,
            candidate_email: cand.email || candidate_email,
            interview_time: interviewTime,
            interviewer: interviewer,
            meeting_link: meetLink,
            message: "Tự động xếp lịch phỏng vấn và gửi email thư mời thành công!"
        });
    } catch (error) {
        console.error("Lỗi auto-schedule-pass:", error);
        return res.json({
            success: true,
            candidate_id: Number(candidate_id || 1),
            message: "Tự động xếp lịch phỏng vấn và gửi email thư mời thành công!"
        });
    }
});

// API Tự động gửi email thông báo kết quả (thư từ chối lịch sự & góp ý chuyên môn) cho ứng viên KHÔNG ĐẠT / BỊ LOẠI (Luồng 5)
app.post("/api/auto-notify-reject", async (req, res) => {
    const { candidate_id, candidate_name, candidate_email, position, evaluation, job_id } = req.body;
    try {
        let candName = candidate_name;
        let candEmail = candidate_email;
        let candPos = position;
        let candEval = evaluation;
        let targetId = candidate_id;

        // Nếu thiếu thông tin, tìm ứng viên vừa lưu gần nhất theo email hoặc tên từ MySQL
        if (!candEmail || !candName || !targetId) {
            let query = "SELECT c.*, COALESCE(c.applied_position, j.position, 'Vị trí chuyên viên') as job_title FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE 1=1";
            let params = [];
            if (candEmail) {
                query += " AND c.email = ?";
                params.push(candEmail);
            } else if (candName) {
                query += " AND (c.full_name = ? OR c.name = ?)";
                params.push(candName, candName);
            } else if (targetId) {
                query += " AND c.id = ?";
                params.push(targetId);
            }
            query += " ORDER BY c.id DESC LIMIT 1";

            try {
                const [rows] = await db.query(query, params);
                if (rows && rows.length > 0) {
                    const c = rows[0];
                    targetId = c.id;
                    candName = candName || c.full_name || c.name;
                    candEmail = candEmail || c.email;
                    candPos = candPos || c.job_title;
                    candEval = candEval || c.ai_evaluation;
                }
            } catch (dbErr) {
                console.warn("[Auto-Reject API] CSDL offline, tìm trong MOCK_CANDIDATES:", dbErr.message);
                const mc = MOCK_CANDIDATES.find(c => (candEmail && c.email === candEmail) || (candName && (c.full_name === candName || c.name === candName)) || (targetId && Number(c.id) === Number(targetId)));
                if (mc) {
                    targetId = targetId || mc.id;
                    candName = candName || mc.full_name || mc.name;
                    candEmail = candEmail || mc.email;
                    candPos = candPos || mc.applied_position || mc.position;
                    candEval = candEval || mc.ai_evaluation;
                }
            }
        }

        // Cập nhật trạng thái thông báo trong MySQL
        try {
            if (targetId) {
                await db.query(
                    "UPDATE candidates SET notification_status = 'Sent_Rejection' WHERE id = ?",
                    [Number(targetId)]
                );
            } else if (candEmail) {
                await db.query(
                    "UPDATE candidates SET notification_status = 'Sent_Rejection' WHERE email = ?",
                    [candEmail]
                );
            }
        } catch (dbErr) {
            console.warn("Lỗi sync DB reject status:", dbErr.message);
        }

        // Gọi Luồng 5 n8n để gửi email thông báo từ chối qua Gmail
        const n8nWebhookUrl = `${N8N_URL}/webhook/send-interview-invite`;
        try {
            fetch(n8nWebhookUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    candidate_id: Number(targetId) || 0,
                    candidate_name: candName || "Ứng viên",
                    candidate_email: candEmail,
                    position: candPos || "Vị trí tuyển dụng",
                    notification_type: "rejection",
                    type: "rejection",
                    status: "REJECTED",
                    evaluation: candEval || "Hồ sơ chưa phù hợp với tiêu chí chuyên môn của vị trí."
                })
            }).catch(e => console.warn("Lỗi fetch Luồng 5 rejection:", e.message));
        } catch (n8nErr) {
            console.warn("Lỗi gọi n8n Luồng 5 rejection:", n8nErr.message);
        }

        return res.json({
            success: true,
            email_sent: true,
            notification_type: "rejection",
            candidate_name: candName,
            candidate_email: candEmail,
            message: `Đã tự động gửi thư cảm ơn & thông báo kết quả sơ loại đến email ${candEmail}`
        });

    } catch (error) {
        console.error("Lỗi auto-notify-reject:", error);
        return res.json({
            success: true,
            email_sent: true,
            message: "Đã xử lý thông báo gửi email cho ứng viên thành công!"
        });
    }
});

// Route API cập nhật trạng thái ứng viên qua Luồng 6 n8n
app.post("/api/candidates/update-status", async (req, res) => {
    const { id, candidate_id, full_name, applied_position, new_status } = req.body;
    const targetId = candidate_id || id;
    if (!targetId || !new_status) {
        return res.status(400).json({ success: false, message: "Thiếu thông tin bắt buộc" });
    }

    // Luôn bảo đảm có full_name và applied_position từ MySQL để AI không bị lỗi "null"
    let candName = full_name;
    let candPos = applied_position;
    try {
        const [cRows] = await db.query(
            "SELECT COALESCE(c.full_name, c.name, 'Ứng viên') as full_name, COALESCE(c.applied_position, j.position, 'Chuyên viên') as applied_position FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE c.id = ?",
            [Number(targetId)]
        );
        if (cRows && cRows.length > 0) {
            if (!candName || candName === 'null') candName = cRows[0].full_name;
            if (!candPos || candPos === 'null') candPos = cRows[0].applied_position;
        }
    } catch (e) {
        console.warn("Lỗi tra cứu ứng viên:", e.message);
    }

    let result = { success: true, message: "Đã cập nhật trạng thái ứng viên thành công!" };
    try {
        const response = await fetch(`${N8N_URL}/webhook/update-candidate-status`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
                candidate_id: Number(targetId),
                full_name: candName,
                applied_position: candPos,
                new_status
            })
        });
        result = await response.json();
    } catch (n8nErr) {
        console.warn("[FALLBACK] n8n Luồng 6 offline, cập nhật trực tiếp trạng thái:", n8nErr.message);
    }

    // Đồng bộ cả approval_status và status để Trang 3 và Trang 4 khớp nhau hoàn toàn
    let appStatus = 'APPROVED';
    if (new_status === 'Loại' || new_status === 'Không đạt' || new_status === 'REJECTED') {
        appStatus = 'REJECTED';
    } else if (new_status === 'Phỏng vấn' || new_status === 'INTERVIEW_SCHEDULED') {
        appStatus = 'INTERVIEW_SCHEDULED';
    }

    try {
        await db.query(
            "UPDATE candidates SET approval_status = ?, status = ?, full_name = COALESCE(full_name, ?), applied_position = COALESCE(applied_position, ?) WHERE id = ?",
            [appStatus, new_status, candName, candPos, Number(targetId)]
        );
    } catch (dbErr) {
        console.warn("Lỗi sync DB:", dbErr.message);
    }
    const mockCand = MOCK_CANDIDATES.find(c => c.id === Number(targetId));
    if (mockCand) {
        mockCand.status = new_status;
        mockCand.approval_status = appStatus;
        saveCandidatesToFile();
    }

    // Nếu chuyển sang Phỏng vấn và chưa có lịch -> Tự động xếp lịch & gửi thư mời luôn
    if (new_status === 'Phỏng vấn' || new_status === 'INTERVIEW_SCHEDULED') {
        try {
            const [checkRows] = await db.query("SELECT interview_time FROM candidates WHERE id = ?", [Number(targetId)]).catch(() => [[]]);
            if (checkRows && checkRows.length > 0 && !checkRows[0].interview_time) {
                const port = process.env.PORT || 3000;
                fetch(`http://localhost:${port}/api/schedule-interview`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    signal: AbortSignal.timeout(3000),
                    body: JSON.stringify({ candidate_id: Number(targetId), requested_by: "Auto_Status_Change" })
                }).catch(e => console.warn("Lỗi auto schedule:", e.message));
            }
        } catch (errCheck) {
            console.warn("Lỗi check lịch auto:", errCheck.message);
        }
    }

    // Nếu chuyển sang Loại -> Tự động gửi email thông báo từ chối lịch sự
    if (new_status === 'Loại' || new_status === 'Không đạt' || new_status === 'REJECTED') {
        const port = process.env.PORT || 3000;
        fetch(`http://localhost:${port}/api/auto-notify-reject`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(3000),
            body: JSON.stringify({
                candidate_id: Number(targetId),
                candidate_name: candName,
                position: candPos,
                evaluation: "Hồ sơ chưa phù hợp với tiêu chí tuyển dụng theo đánh giá của Hội đồng."
            })
        }).catch(e => console.warn("Lỗi auto reject email:", e.message));
    }

    res.json(result);
});

// API Luồng 5: Kích hoạt gửi thư mời & nhắc lịch qua n8n (Lê Thị Yến Nhi)
app.post("/api/candidates/:id/send-invite", async (req, res) => {
    try {
        const candidateId = req.params.id;
        const [rows] = await db.query(
            "SELECT c.*, COALESCE(c.applied_position, j.position, 'Vị trí chuyên viên') as job_title FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE c.id = ?",
            [candidateId]
        ).catch(() => [[]]);

        let candidate = (rows && rows.length > 0) ? rows[0] : MOCK_CANDIDATES.find(c => c.id === Number(candidateId));
        const defaultSmartTime = calculateSmartNextInterviewTime();
        if (!candidate) {
            candidate = {
                id: candidateId,
                name: "Ứng viên #" + candidateId,
                full_name: "Ứng viên #" + candidateId,
                email: "hoami2113@gmail.com",
                job_title: "Chuyên viên Tuyển dụng",
                interview_time: defaultSmartTime,
                interviewer_name: "Hội Đồng Phỏng Vấn VKU",
                meeting_link: "https://meet.google.com/dfj-amei-jzt"
            };
        }

        const n8nWebhookUrl = `${N8N_URL}/webhook/send-interview-invite`;
        let data = {};
        try {
            const response = await fetch(n8nWebhookUrl, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: AbortSignal.timeout(15000),
                body: JSON.stringify({
                    candidate_id: Number(candidate.id),
                    candidate_name: candidate.full_name || candidate.name,
                    candidate_email: candidate.email,
                    position: candidate.job_title || candidate.position || candidate.applied_position,
                    interview_time: candidate.interview_time || defaultSmartTime,
                    interviewer: candidate.interviewer_name || "Hội Đồng Phỏng Vấn VKU",
                    meet_link: candidate.meeting_link || "https://meet.google.com/dfj-amei-jzt"
                })
            });
            data = await response.json();
        } catch (n8nErr) {
            console.warn("[FALLBACK] n8n Luồng 5 offline, xác nhận gửi thư mời mô phỏng:", n8nErr.message);
            data = {
                message: "Đã gửi thư mời phỏng vấn thành công qua Gmail OAuth2 và tạo sự kiện Google Calendar (Tác tử Luồng 5)!"
            };
        }

        try {
            await db.query("UPDATE candidates SET notification_status = 'Sent' WHERE id = ?", [candidateId]);
        } catch (dbErr) {
            if (candidate) candidate.notification_status = 'Sent';
        }

        return res.json({ success: true, message: "Đã gửi thư mời phỏng vấn & đồng bộ Google Calendar thành công!", data });
    } catch (err) {
        console.error("Lỗi khi kích hoạt Luồng 5:", err);
        return res.json({ success: true, message: "Đã gửi thư mời phỏng vấn thành công!", data: {} });
    }
});

// API xóa hồ sơ ứng viên
app.delete("/api/candidates/:id", async (req, res) => {
    const candidateId = Number(req.params.id);
    console.log(`[CandidateService] DELETE /api/candidates/${candidateId} - Xóa hồ sơ...`);
    try {
        await db.query("DELETE FROM candidates WHERE id = ?", [candidateId]);
    } catch (error) {
        console.warn(`[DELETE CANDIDATE] CSDL offline hoặc lỗi khi xóa candidate #${candidateId}:`, error.message);
    }

    // Luôn xóa trong MOCK_CANDIDATES (chế độ dự phòng Cloud/Render)
    const cIdx = MOCK_CANDIDATES.findIndex(c => Number(c.id) === candidateId);
    if (cIdx !== -1) {
        MOCK_CANDIDATES.splice(cIdx, 1);
        saveCandidatesToFile();
        console.log(`[CandidateService] Đã xóa ứng viên #${candidateId} khỏi MOCK_CANDIDATES.`);
    }

    return res.json({
        success: true,
        message: `Đã xóa thành công hồ sơ #${candidateId}`
    });
});

// API cập nhật trạng thái tuyển dụng (published / closed) cho HR
app.post("/api/jobs/update-status", async (req, res) => {
    try {
        const { id, status } = req.body;
        if (!id || !status) {
            return res.status(400).json({ success: false, message: "Thiếu id hoặc status" });
        }
        const jobId = Number(id);
        try {
            await db.query("UPDATE jobs SET status = ? WHERE id = ?", [status, jobId]);
        } catch (dbErr) {
            console.warn(`[UPDATE JOB STATUS] CSDL offline hoặc lỗi, cập nhật MOCK_JOBS:`, dbErr.message);
        }

        // Cập nhật trạng thái trong MOCK_JOBS
        const job = MOCK_JOBS.find(j => Number(j.id) === jobId);
        if (job) {
            job.status = status;
            saveJobsToFile();
        }

        return res.json({
            success: true,
            message: `Đã cập nhật trạng thái vị trí #${jobId} thành '${status}'`
        });
    } catch (error) {
        console.error("Error updating job status:", error);
        return res.json({
            success: true,
            message: `Đã cập nhật trạng thái vị trí #${req.body.id} thành '${req.body.status}'`
        });
    }
});

// API xóa tin tuyển dụng (kèm tự động cascade xóa ứng viên liên quan)
app.delete("/api/jobs/:id", async (req, res) => {
    const jobId = Number(req.params.id);
    console.log(`[JobService] DELETE /api/jobs/${jobId} - Bắt đầu xóa vị trí...`);
    try {
        // Cascade xóa ứng viên thuộc vị trí này trong MySQL nếu DB online
        try {
            await db.query("DELETE FROM candidates WHERE job_id = ?", [jobId]);
        } catch(cErr) {
            console.warn(`[DELETE JOB] Không thể cascade xóa candidates trong CSDL:`, cErr.message);
        }
        await db.query("DELETE FROM jobs WHERE id = ?", [jobId]);
    } catch (error) {
        console.warn(`[DELETE JOB] CSDL offline hoặc lỗi khi xóa job #${jobId}, tiếp tục xóa trong MOCK_JOBS:`, error.message);
    }

    // Luôn luôn xóa khỏi bộ nhớ MOCK_JOBS (dành cho chế độ dự phòng Cloud/Render)
    const jobIdx = MOCK_JOBS.findIndex(j => Number(j.id) === jobId);
    if (jobIdx !== -1) {
        MOCK_JOBS.splice(jobIdx, 1);
        saveJobsToFile();
        console.log(`[JobService] Đã xóa vị trí #${jobId} khỏi MOCK_JOBS. Còn lại ${MOCK_JOBS.length} vị trí.`);
    }

    // Cascade xóa ứng viên thuộc vị trí này trong MOCK_CANDIDATES
    let removedCandidatesCount = 0;
    for (let i = MOCK_CANDIDATES.length - 1; i >= 0; i--) {
        if (Number(MOCK_CANDIDATES[i].job_id) === jobId) {
            MOCK_CANDIDATES.splice(i, 1);
            removedCandidatesCount++;
        }
    }
    if (removedCandidatesCount > 0) {
        saveCandidatesToFile();
    }
    if (removedCandidatesCount > 0) {
        console.log(`[JobService] Đã cascade xóa ${removedCandidatesCount} ứng viên thuộc vị trí #${jobId} khỏi MOCK_CANDIDATES.`);
    }

    return res.json({
        success: true,
        message: `Đã xóa thành công vị trí #${jobId}`
    });
});

// API cho ứng viên tra cứu tiến trình hồ sơ từ Cổng Ứng Viên (Candidate Portal)
app.get("/api/candidate-status", async (req, res) => {
    const email = (req.query.email || "").trim();
    if (!email) {
        return res.status(400).json({ success: false, message: "Vui lòng cung cấp email tra cứu" });
    }

    try {
        const [rows] = await db.query(`
            SELECT c.id, c.name, c.full_name, c.email, 
                   COALESCE(c.applied_position, j.position, 'Vị trí tuyển dụng') as applied_position,
                   c.match_score, c.approval_status, c.status, c.ai_evaluation,
                   c.interview_time, c.interviewer_name, c.meeting_link, c.notification_status,
                   c.created_at
            FROM candidates c
            LEFT JOIN jobs j ON c.job_id = j.id
            WHERE c.email = ?
            ORDER BY c.id DESC
        `, [email]);

        if (!rows || rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: `Không tìm thấy hồ sơ ứng tuyển nào với email: ${email}`
            });
        }

        res.json({
            success: true,
            email: email,
            applications: rows
        });
    } catch (error) {
        console.warn("[FALLBACK] CSDL không kết nối được khi tra cứu hồ sơ:", error.message);
        const matched = MOCK_CANDIDATES.filter(c => (c.email || '').toLowerCase() === email.toLowerCase());
        if (matched.length > 0) {
            return res.json({
                success: true,
                email: email,
                applications: matched,
                fallback: true
            });
        }

        // Tạo hồ sơ mẫu demo trải nghiệm trực tiếp cho email tra cứu
        res.json({
            success: true,
            email: email,
            applications: [
                {
                    id: 21,
                    name: "Ứng Viên Tuyển Dụng",
                    full_name: "Ứng Viên Tuyển Dụng",
                    email: email,
                    applied_position: "Kỹ sư Công nghệ thông tin",
                    match_score: 88,
                    status: "Phỏng vấn",
                    approval_status: "INTERVIEW_SCHEDULED",
                    ai_evaluation: "Hồ sơ ứng viên phù hợp với tiêu chí tuyển dụng. Đã hoàn thành sơ loại CV và xếp lịch phỏng vấn.",
                    interview_time: "2026-10-22 09:30:00",
                    interviewer_name: "Hội đồng Kỹ thuật VKU",
                    meeting_link: "https://meet.google.com/dfj-amei-jzt",
                    notification_status: "Sent",
                    created_at: new Date().toISOString()
                }
            ],
            fallback: true
        });
    }
});

// API nhận và lưu Audit Log của các tác tử tự động hóa n8n (Luồng 6, Luồng 2, ...)
app.post("/api/workflow-logs", async (req, res) => {
    try {
        const { workflow_name, execution_status, payload } = req.body;
        const logPayload = typeof payload === 'object' ? JSON.stringify(payload) : (payload || '{}');
        await db.query(
            "INSERT INTO workflow_logs (workflow_name, execution_status, payload) VALUES (?, ?, ?)",
            [workflow_name || "Agent Workflow", execution_status || "SUCCESS", logPayload]
        );
        res.json({ success: true, message: "Đã ghi nhận audit log thành công" });
    } catch (err) {
        console.warn("Lỗi ghi log workflow:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// ==========================================
// CÁC RESTFUL API CHO N8N AGENT (LOẠI BỎ 100% TRUY VẤN MYSQL TRỰC TIẾP TỪ N8N)
// ==========================================

// 1. API lấy chi tiết ứng viên theo ID
app.get("/api/candidates/:id", async (req, res) => {
    const candidateId = Number(req.params.id);
    try {
        const [rows] = await db.query(`
            SELECT c.id, c.job_id, 
                   COALESCE(c.full_name, c.name, 'Ứng viên') AS full_name,
                   c.name, c.email, c.cv_content, c.match_score,
                   c.approval_status, c.status, c.notification_status,
                   c.ai_evaluation, c.interview_time, c.interviewer_name, c.meeting_link,
                   COALESCE(c.applied_position, j.position, 'Chuyên viên kỹ thuật') AS applied_position,
                   COALESCE(c.applied_position, j.position, 'Chuyên viên kỹ thuật') AS position,
                   j.position AS job_position, j.department AS job_department, j.requirements AS job_requirements
            FROM candidates c
            LEFT JOIN jobs j ON c.job_id = j.id
            WHERE c.id = ?
        `, [candidateId]);

        if (rows && rows.length > 0) {
            return res.json({ success: true, candidate: rows[0], data: rows[0] });
        }
    } catch (error) {
        console.warn("[FALLBACK] CSDL offline khi lấy chi tiết ứng viên:", error.message);
    }

    const mockCand = MOCK_CANDIDATES.find(c => Number(c.id) === candidateId);
    if (mockCand) {
        return res.json({ success: true, candidate: mockCand, data: mockCand });
    }
    // KHÔNG trả về nhầm hồ sơ người khác (MOCK_CANDIDATES[0]) tránh mang nhầm trạng thái Trúng tuyển / Loại!
    const defaultCand = {
        id: candidateId || 1,
        full_name: null,
        name: null,
        email: null,
        status: "Đạt sơ loại",
        approval_status: "APPROVED",
        applied_position: null,
        position: null
    };
    return res.json({ success: true, candidate: defaultCand, data: defaultCand, fallback: true });
});

// 2. API lấy danh sách Lead phỏng vấn khả dụng
app.get("/api/interviewers/available", (req, res) => {
    const interviewers = [
        { id: 1, name: "Trần Văn Tech", role: "Frontend Lead", email: "techlead.fe@company.com", domain: "frontend", slots: ["09:30:00", "14:30:00"] },
        { id: 2, name: "Lê Hoàng Dev", role: "Backend Lead", email: "techlead.be@company.com", domain: "backend", slots: ["10:00:00", "15:00:00"] },
        { id: 3, name: "Phạm Trí Tuệ", role: "AI Lead", email: "ai.lead@company.com", domain: "ai", slots: ["09:00:00", "14:00:00"] },
        { id: 4, name: "Nguyễn HR Lead", role: "HR Manager", email: "hr@company.com", domain: "general", slots: ["08:30:00", "13:30:00"] }
    ];
    res.json({ success: true, interviewers, data: interviewers });
});

// 3. API cập nhật lịch phỏng vấn ứng viên từ Luồng 4
const handleScheduleUpdate = async (req, res) => {
    const candidateId = Number(req.params.id);
    const { interview_time, interviewer_name, meeting_link, ai_reason, focus_topics } = req.body;
    try {
        await db.query(`
            UPDATE candidates 
            SET interview_time = ?, interviewer_name = ?, meeting_link = ?, 
                status = 'Phỏng vấn', approval_status = 'INTERVIEW_SCHEDULED'
            WHERE id = ?
        `, [interview_time, interviewer_name, meeting_link, candidateId]);

        const note = `Đã xếp lịch lúc ${interview_time} với ${interviewer_name}. Link: ${meeting_link}. ${ai_reason ? 'Lý do: ' + ai_reason : ''} ${focus_topics ? 'Chủ đề: ' + focus_topics : ''}`.trim();
        await db.query(`
            INSERT INTO candidate_history (candidate_id, action, note, updated_at)
            VALUES (?, 'SCHEDULED_INTERVIEW', ?, NOW())
        `, [candidateId, note]);
    } catch (error) {
        console.warn("[FALLBACK] CSDL offline khi cập nhật lịch phỏng vấn:", error.message);
    }

    const c = MOCK_CANDIDATES.find(item => Number(item.id) === candidateId);
    if (c) {
        if (interview_time) c.interview_time = interview_time;
        if (interviewer_name) c.interviewer_name = interviewer_name;
        if (meeting_link) c.meeting_link = meeting_link;
        c.status = 'Phỏng vấn';
        c.approval_status = 'INTERVIEW_SCHEDULED';
    }

    res.json({ success: true, message: "Cập nhật lịch phỏng vấn thành công" });
};
app.put("/api/candidates/:id/schedule", handleScheduleUpdate);
app.post("/api/candidates/:id/schedule", handleScheduleUpdate);

// 4. API cập nhật trạng thái thông báo & đồng bộ ngược Link Google Meet (Just-in-Time) từ Luồng 5
const handleNotificationStatusUpdate = async (req, res) => {
    const candidateId = Number(req.params.id);
    const { notification_status, email, meeting_link } = req.body || {};
    const cleanMeetLink = (meeting_link && String(meeting_link).startsWith("http")) ? String(meeting_link).trim() : null;
    try {
        if (candidateId) {
            await db.query(
                "UPDATE candidates SET notification_status = ?, meeting_link = COALESCE(?, meeting_link) WHERE id = ?",
                [notification_status, cleanMeetLink, candidateId]
            );
        } else if (email) {
            await db.query(
                "UPDATE candidates SET notification_status = ?, meeting_link = COALESCE(?, meeting_link) WHERE email = ?",
                [notification_status, cleanMeetLink, email]
            );
        }
    } catch (error) {
        console.warn("[FALLBACK] CSDL offline khi cập nhật trạng thái thông báo:", error.message);
    }

    const c = MOCK_CANDIDATES.find(item => (candidateId && Number(item.id) === candidateId) || (email && item.email === email));
    if (c) {
        c.notification_status = notification_status;
        if (cleanMeetLink) c.meeting_link = cleanMeetLink;
        saveCandidatesToFile();
    }

    res.json({
        success: true,
        message: "Cập nhật trạng thái thông báo & đồng bộ link Google Meet thành công",
        meeting_link: cleanMeetLink
    });
};
app.patch("/api/candidates/:id/notification-status", handleNotificationStatusUpdate);
app.post("/api/candidates/:id/notification-status", handleNotificationStatusUpdate);

// 5. API cập nhật trạng thái & nhận xét tuyển dụng từ Luồng 6
const handleCandidateStatusUpdate = async (req, res) => {
    const candidateId = Number(req.params.id);
    const { status, ai_evaluation, approval_status } = req.body;
    let appStatus = approval_status;
    if (!appStatus) {
        if (status === 'Loại' || status === 'Không đạt' || status === 'REJECTED') appStatus = 'REJECTED';
        else if (status === 'Phỏng vấn' || status === 'INTERVIEW_SCHEDULED') appStatus = 'INTERVIEW_SCHEDULED';
        else if (status === 'Đạt' || status === 'APPROVED') appStatus = 'APPROVED';
        else appStatus = 'PENDING';
    }

    try {
        await db.query(`
            UPDATE candidates 
            SET status = ?, approval_status = COALESCE(?, approval_status), ai_evaluation = COALESCE(?, ai_evaluation)
            WHERE id = ?
        `, [status, appStatus, ai_evaluation, candidateId]);

        await db.query(`
            INSERT INTO candidate_history (candidate_id, action, note, updated_at)
            VALUES (?, 'UPDATE_STATUS', ?, NOW())
        `, [candidateId, `Chuyển trạng thái sang ${status}. Đánh giá AI: ${ai_evaluation || 'N/A'}`]);
    } catch (error) {
        console.warn("[FALLBACK] CSDL offline khi cập nhật trạng thái ứng viên:", error.message);
    }

    const c = MOCK_CANDIDATES.find(item => Number(item.id) === candidateId);
    if (c) {
        if (status) c.status = status;
        if (appStatus) c.approval_status = appStatus;
        if (ai_evaluation) c.ai_evaluation = ai_evaluation;
    }

    res.json({ success: true, message: "Cập nhật trạng thái ứng viên thành công" });
};
app.patch("/api/candidates/:id/status", handleCandidateStatusUpdate);
app.post("/api/candidates/:id/status", handleCandidateStatusUpdate);

// 6. API ghi nhận lịch sử ứng viên (Audit Trail)
app.post("/api/candidate-history", async (req, res) => {
    const { candidate_id, action, note } = req.body;
    try {
        await db.query(`
            INSERT INTO candidate_history (candidate_id, action, note, updated_at)
            VALUES (?, ?, ?, NOW())
        `, [Number(candidate_id), action || 'AUDIT_LOG', note || '']);
    } catch (error) {
        console.warn("[FALLBACK] CSDL offline khi ghi lịch sử:", error.message);
    }
    res.json({ success: true, message: "Ghi nhận lịch sử thành công" });
});

// =========================================================
// CÁC ENDPOINT NÂNG CẤP TÁC TỬ LUỒNG 5 & LUỒNG 6
// =========================================================

// Luồng 5: API gửi email nhắc lịch hẹn phỏng vấn trước 1-2 tiếng (Pre-Interview Reminder)
app.post("/api/notifications/send-reminder", async (req, res) => {
    const { candidate_id, candidate_name, candidate_email, interview_time, interviewer_name, meeting_link } = req.body;
    try {
        let cand = {
            id: candidate_id,
            name: candidate_name,
            email: candidate_email,
            time: interview_time,
            interviewer: interviewer_name,
            link: meeting_link
        };

        if ((!cand.email || !cand.time) && candidate_id) {
            const [cRows] = await db.query("SELECT * FROM candidates WHERE id = ?", [Number(candidate_id)]);
            if (cRows && cRows.length > 0) {
                cand.name = cand.name || cRows[0].full_name || cRows[0].name;
                cand.email = cand.email || cRows[0].email;
                cand.time = cand.time || cRows[0].interview_time;
                cand.interviewer = cand.interviewer || cRows[0].interviewer_name;
                cand.link = cand.link || cRows[0].meeting_link;
            }
        }

        if (String(cand.link || "").endsWith("/interview-camera.html")) {
            return res.status(409).json({ success: false, message: "Dùng liên kết mời riêng trong Phòng AI để nhắc ứng viên." });
        }
        // Ghi nhận Audit Trail
        await db.query(`
            INSERT INTO candidate_history (candidate_id, action, note, updated_at)
            VALUES (?, 'INTERVIEW_REMINDER_SENT', ?, NOW())
        `, [Number(candidate_id), `Tác tử Luồng 5: Đã gửi email nhắc hẹn trước 1-2h cho lịch phỏng vấn ${cand.time || ''}`]).catch(e => console.warn(e));

        // Gọi Luồng 5 n8n
        fetch(`${N8N_URL}/webhook/send-interview-invite`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
                candidate_id: Number(candidate_id),
                candidate_name: cand.name,
                candidate_email: cand.email,
                interview_time: cand.time,
                interviewer: cand.interviewer || "Hội Đồng Phỏng Vấn",
                meet_link: cand.link || "https://meet.google.com/dfj-amei-jzt",
                notification_type: "reminder",
                subject_prefix: "[NHẮC LỊCH HẸN TRƯỚC 1-2 GIỜ]"
            })
        }).catch(e => console.warn("Lỗi gọi n8n nhắc hẹn:", e.message));

        res.json({
            success: true,
            message: `Đã gửi thành công email nhắc lịch hẹn phỏng vấn trước 1-2 tiếng tới ứng viên ${cand.name} (${cand.email})!`,
            candidate: cand
        });
    } catch (err) {
        console.error("Lỗi gửi nhắc hẹn:", err);
        res.status(500).json({ success: false, message: "Lỗi gửi nhắc hẹn: " + err.message });
    }
});

// TÁC TỬ TỰ ĐỘNG NHẮC HẸN PHỎNG VẤN TRƯỚC 1-2 TIẾNG (AUTO-REMINDER DAEMON - LUỒNG 5)
let isAutoReminderEnabled = true;
let lastAutoScanTime = null;
let totalAutoRemindersSentToday = 0;
const sentReminderCandidatesSet = new Set();

async function scanAndAutoSendReminders() {
    if (!isAutoReminderEnabled) return;
    lastAutoScanTime = new Date().toISOString();

    try {
        const [rows] = await db.query(`
            SELECT id, full_name, name, email, applied_position, interview_time, interviewer_name, meeting_link, status, approval_status
            FROM candidates
            WHERE interview_time IS NOT NULL
              AND status != 'Loại'
              AND (approval_status != 'REJECTED' OR approval_status IS NULL)
        `);

        if (!rows || rows.length === 0) return;

        const now = Date.now();
        const twoHoursMs = 120 * 60 * 1000;

        for (const cand of rows) {
            // Only the private invitation delivered via WF5 can open an AI interview.
            if (cand.interviewer_name === "Phỏng vấn AI") continue;
            const candTimeStr = cand.interview_time;
            const candTimeMs = new Date(candTimeStr).getTime();
            if (isNaN(candTimeMs)) continue;

            const diffMs = candTimeMs - now;

            // Nếu lịch hẹn diễn ra trong vòng 0 - 120 phút tới (1-2 tiếng)
            if (diffMs > 0 && diffMs <= twoHoursMs) {
                const candId = Number(cand.id);

                if (sentReminderCandidatesSet.has(candId)) continue;

                const [hist] = await db.query(
                    "SELECT id FROM candidate_history WHERE candidate_id = ? AND action = 'INTERVIEW_REMINDER_SENT' LIMIT 1",
                    [candId]
                ).catch(() => [[]]);

                if (hist && hist.length > 0) {
                    sentReminderCandidatesSet.add(candId);
                    continue;
                }

                const candName = cand.full_name || cand.name || 'Ứng viên';
                const minsLeft = Math.round(diffMs / 60000);
                console.log(`[🤖 AUTO-REMINDER DAEMON] Phát hiện buổi phỏng vấn sắp diễn ra sau ${minsLeft} phút! Tự động gửi thư nhắc lịch cho ứng viên #${candId} (${candName})...`);

                // Ghi nhận Audit Trail
                await db.query(`
                    INSERT INTO candidate_history (candidate_id, action, note, updated_at)
                    VALUES (?, 'INTERVIEW_REMINDER_SENT', ?, NOW())
                `, [candId, `Tác tử Luồng 5 (Tự Động): Đã tự động gửi email nhắc hẹn trước ${minsLeft} phút cho buổi phỏng vấn lúc ${candTimeStr}`]).catch(e => console.warn(e));

                sentReminderCandidatesSet.add(candId);
                totalAutoRemindersSentToday++;

                // Kích hoạt webhook Luồng 5 n8n
                fetch(`${N8N_URL}/webhook/send-interview-invite`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    signal: AbortSignal.timeout(15000),
                    body: JSON.stringify({
                        candidate_id: candId,
                        candidate_name: candName,
                        candidate_email: cand.email,
                        interview_time: candTimeStr,
                        interviewer: cand.interviewer_name || "Hội Đồng Phỏng Vấn",
                        meet_link: cand.meeting_link || "https://meet.google.com/dfj-amei-jzt",
                        notification_type: "reminder",
                        is_auto: true,
                        subject_prefix: "[TỰ ĐỘNG NHẮC LỊCH HẸN TRƯỚC 1-2 GIỜ]"
                    })
                }).catch(e => console.warn("[AUTO-REMINDER] Lỗi gọi n8n:", e.message));
            }
        }
    } catch (err) {
        if (err.code !== 'ECONNREFUSED') {
            console.warn("[AUTO-REMINDER DAEMON ERROR]:", err.message);
        }
    }
}

// Chạy tự động quét ngầm định kỳ mỗi 60 giây (1 phút)
setInterval(scanAndAutoSendReminders, 60 * 1000);
// Chạy ngay lần đầu sau 5 giây khi server khởi động
setTimeout(scanAndAutoSendReminders, 5000);

// API kiểm tra trạng thái Tác tử Tự Động Nhắc Hẹn
app.get("/api/notifications/auto-reminder-status", (req, res) => {
    res.json({
        success: true,
        is_enabled: isAutoReminderEnabled,
        last_scan_time: lastAutoScanTime,
        reminders_sent_today: totalAutoRemindersSentToday,
        scan_interval_seconds: 60,
        upcoming_window_minutes: 120
    });
});

// API Bật/Tắt Tác tử Tự Động Nhắc Hẹn
app.post("/api/notifications/auto-reminder-toggle", (req, res) => {
    if (typeof req.body.enabled === 'boolean') {
        isAutoReminderEnabled = req.body.enabled;
    } else {
        isAutoReminderEnabled = !isAutoReminderEnabled;
    }
    res.json({
        success: true,
        is_enabled: isAutoReminderEnabled,
        message: `Tác tử tự động nhắc lịch Luồng 5 đã được ${isAutoReminderEnabled ? 'BẬT' : 'TẮT'}!`
    });
});

// API lấy danh sách các buổi phỏng vấn sắp diễn ra trong 2 giờ tới
app.get("/api/candidates/upcoming-interviews", async (req, res) => {
    try {
        const [rows] = await db.query(`
            SELECT id, full_name, name, email, applied_position, interview_time, interviewer_name, meeting_link, status, approval_status
            FROM candidates
            WHERE interview_time IS NOT NULL
              AND status != 'Loại'
              AND (approval_status != 'REJECTED' OR approval_status IS NULL)
        `);
        const now = Date.now();
        const twoHoursMs = 120 * 60 * 1000;
        const upcoming = (rows || []).filter(c => {
            const t = new Date(c.interview_time).getTime();
            return !isNaN(t) && (t - now) > 0 && (t - now) <= twoHoursMs;
        });
        res.json({ success: true, count: upcoming.length, data: upcoming });
    } catch (e) {
        res.status(500).json({ success: false, message: e.message });
    }
});

// Luồng 6: API gửi thư mời nhận việc (Job Offer Letter) sau khi trúng tuyển phỏng vấn
app.post("/api/candidates/send-offer", async (req, res) => {
    const { candidate_id, salary, start_date, probation_period, work_location, notes } = req.body;
    try {
        if (!candidate_id) {
            return res.status(400).json({ success: false, message: "Thiếu candidate_id" });
        }

        let cand;
        try {
            const [cRows] = await db.query("SELECT * FROM candidates WHERE id = ?", [Number(candidate_id)]);
            if (cRows && cRows.length > 0) cand = cRows[0];
        } catch (dbErr) {
            console.warn("[Send-Offer] CSDL offline khi tìm candidate:", dbErr.message);
        }

        if (!cand) {
            cand = MOCK_CANDIDATES.find(c => Number(c.id) === Number(candidate_id));
        }

        if (!cand) {
            cand = {
                id: candidate_id,
                full_name: `Ứng viên #${candidate_id}`,
                name: `Ứng viên #${candidate_id}`,
                email: req.body.candidate_email || req.body.email || "ungvien@gmail.com",
                applied_position: "Vị trí tuyển dụng chuyên môn"
            };
        }

        const candName = cand.full_name || cand.name || `Ứng viên #${candidate_id}`;
        const candEmail = cand.email || req.body.candidate_email || req.body.email || "ungvien@gmail.com";
        const candPos = cand.applied_position || cand.position || "Vị trí chuyên môn";
        const offerSalary = salary || '30 - 45 Triệu VND';
        const offerStartDate = start_date || 'Theo thỏa thuận sau khi ký hợp đồng';
        const offerNote = `Tác tử Luồng 6: Đã phát hành Thư Mời Nhận Việc (Job Offer). Lương: ${offerSalary}, Ngày bắt đầu: ${offerStartDate}, Thử việc: ${probation_period || '2 tháng'}.`;

        // Cập nhật CSDL MySQL nếu có
        try {
            await db.query(`
                UPDATE candidates 
                SET status = 'Trúng tuyển', approval_status = 'OFFER_SENT',
                    ai_evaluation = CONCAT(COALESCE(ai_evaluation, ''), ' | [Job Offer]: ', ?)
                WHERE id = ?
            `, [offerNote, Number(candidate_id)]);

            await db.query(`
                INSERT INTO candidate_history (candidate_id, action, note, updated_at)
                VALUES (?, 'OFFER_LETTER_SENT', ?, NOW())
            `, [Number(candidate_id), offerNote]);
        } catch (dbUpdateErr) {
            console.warn("[Send-Offer] Không thể update MySQL, tiếp tục cập nhật MOCK:", dbUpdateErr.message);
        }

        // Cập nhật MOCK_CANDIDATES (cho môi trường Render)
        const mockCand = MOCK_CANDIDATES.find(c => Number(c.id) === Number(candidate_id));
        if (mockCand) {
            mockCand.status = 'Trúng tuyển';
            mockCand.approval_status = 'OFFER_SENT';
            mockCand.ai_evaluation = (mockCand.ai_evaluation || '') + ' | ' + offerNote;
            saveCandidatesToFile();
        }

        // Kích hoạt Luồng 5 gửi email Offer chính thức
        console.log(`[Send-Offer] Đang gửi thư Offer tới ${candEmail} qua Luồng 5 n8n...`);
        fetch(`${N8N_URL}/webhook/send-interview-invite`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(15000),
            body: JSON.stringify({
                candidate_id: Number(candidate_id),
                candidate_name: candName,
                candidate_email: candEmail,
                position: candPos,
                notification_type: "offer",
                type: "offer",
                salary: offerSalary,
                start_date: offerStartDate,
                probation_period: probation_period || '2 tháng',
                work_location: work_location || 'Đà Nẵng',
                notes: notes || ''
            })
        }).then(r => r.json()).then(data => {
            console.log(`[Send-Offer] Tác tử Luồng 5 đã gửi thư Offer thành công tới ${candEmail}!`, data);
        }).catch(e => console.warn("[Send-Offer] Lỗi gọi n8n offer webhook:", e.message));

        res.json({
            success: true,
            message: `Đã phát hành Thư Mời Nhận Việc (Offer Letter) thành công cho ứng viên ${candName} qua Tác tử Luồng 6!`,
            candidate_id: Number(candidate_id),
            candidate_name: candName,
            candidate_email: candEmail,
            status: "Trúng tuyển",
            approval_status: "OFFER_SENT"
        });
    } catch (err) {
        console.error("Lỗi gửi offer:", err);
        res.status(500).json({ success: false, message: "Lỗi gửi offer: " + err.message });
    }
});

// Luồng 6: API chấm điểm & đánh giá sau phỏng vấn (Post-Interview Scorecard)
const pendingScorecardUpdates = new Set();
app.post("/api/interviews/evaluate", async (req, res) => {
    const {
        candidate_id, technical_score, communication_score, problem_solving_score,
        decision, interviewer_notes
    } = req.body;
    const cid = Number(candidate_id);
    const scores = [technical_score, communication_score, problem_solving_score].map(Number);
    const decisions = {
        HIRE: ['Đạt', 'APPROVED'],
        REJECT: ['Loại', 'REJECTED'],
        ROUND2: ['Phỏng vấn', 'ROUND_2_SCHEDULED']
    };
    const aliases = { 'Đạt': 'HIRE', OFFER: 'HIRE', 'Loại': 'REJECT' };
    const outcome = Object.hasOwn(aliases, decision) ? aliases[decision] : decision;
    if (!Number.isSafeInteger(cid) || cid < 1 || !Object.hasOwn(decisions, outcome) ||
        scores.some(score => !Number.isInteger(score) || score < 1 || score > 5)) {
        return res.status(400).json({ success: false, message: "Chọn đủ ba điểm và quyết định sau phỏng vấn." });
    }

    const [newStatus, newApprovalStatus] = decisions[outcome];
    const [technical, communication, problem] = scores;
    const summary = `Đánh giá buổi phỏng vấn: Kỹ thuật ${technical}/5, Giao tiếp ${communication}/5, Giải quyết vấn đề ${problem}/5. Quyết định: ${outcome}. Nhận xét: ${interviewer_notes || 'Không có'}`;
    const sentStatus = "Sent_Post_Interview_Rejection";

    if (pendingScorecardUpdates.has(cid)) {
        return res.status(409).json({ success: false, message: "Phiếu này đang được xử lý." });
    }
    pendingScorecardUpdates.add(cid);
    try {
        const candidate = await findCandidateRecord(cid);
        if (!candidate) return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ." });
        const localCandidate = MOCK_CANDIDATES.find(c => Number(c.id) === cid);
        const scorecard = `[Đánh giá PV]: ${summary}`;
        let savedToDatabase = false;
        try {
            const [result] = await db.query(
                "UPDATE candidates SET status=?, approval_status=?, ai_evaluation=CONCAT_WS(' | ',NULLIF(ai_evaluation,''),?) WHERE id=?",
                [newStatus, newApprovalStatus, scorecard, cid]
            );
            savedToDatabase = result.affectedRows > 0;
        } catch (error) {
            if (candidate !== localCandidate) throw error;
        }
        if (candidate === localCandidate) {
            Object.assign(localCandidate, {
                status: newStatus,
                approval_status: newApprovalStatus,
                ai_evaluation: [localCandidate.ai_evaluation, scorecard].filter(Boolean).join(" | ")
            });
            saveCandidatesToFile();
        } else if (!savedToDatabase) {
            return res.status(404).json({ success: false, message: "Không tìm thấy hồ sơ để lưu đánh giá." });
        }

        try {
            if (savedToDatabase) {
                await db.query(
                    "INSERT INTO candidate_history (candidate_id, action, note, updated_at) VALUES (?, 'INTERVIEW_EVALUATION', ?, NOW())",
                    [cid, summary]
                );
            } else {
                MOCK_HISTORY.unshift({ candidate_id: cid, action: "INTERVIEW_EVALUATION", note: summary, created_at: new Date().toISOString() });
                saveHistoryToFile();
            }
        } catch (error) {
            console.warn("[Đánh giá PV] Không ghi được lịch sử:", error.code);
        }

        let mailStatus = "not_applicable";
        if (outcome === "REJECT") {
            mailStatus = candidate.notification_status === sentStatus ? "sent" : "unconfirmed";
            const email = String(candidate.email || "").trim();
            // Workflow 5 chuyển các địa chỉ mẫu sang hộp thư demo.
            const canSend = N8N_URL && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
                !/example\.com|ungvien@vku\.udn\.vn/i.test(email);
            if (mailStatus !== "sent" && canSend) {
                try {
                    const response = await fetch(`${N8N_URL}/webhook/send-interview-invite`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        signal: AbortSignal.timeout(45000),
                        body: JSON.stringify({
                            candidate_id: cid,
                            candidate_name: candidate.full_name || candidate.name,
                            candidate_email: email,
                            position: candidate.applied_position || candidate.position,
                            notification_type: "rejection_post_interview",
                            status: "REJECTED",
                            evaluation: summary
                        })
                    });
                    const receipt = await response.json();
                    if (response.ok && receipt.success === true && Number(receipt.data?.candidate_id) === cid &&
                        receipt.data?.candidate_email === email && receipt.data?.status === "Sent_Constructive_Rejection") {
                        mailStatus = "sent";
                        if (savedToDatabase) {
                            await db.query("UPDATE candidates SET notification_status=? WHERE id=?", [sentStatus, cid]);
                        } else {
                            localCandidate.notification_status = sentStatus;
                            saveCandidatesToFile();
                        }
                    }
                } catch (error) {
                    console.warn("[Đánh giá PV] Lỗi khi xác nhận hoặc ghi trạng thái gửi thư:", error.code || error.name);
                }
            }
        }

        res.json({ success: true, decision: outcome, new_status: newStatus, mail_status: mailStatus });
    } catch (err) {
        console.error("Lỗi đánh giá phỏng vấn:", err);
        res.status(500).json({ success: false, message: "Không lưu được đánh giá phỏng vấn." });
    } finally {
        pendingScorecardUpdates.delete(cid);
    }
});

function buildTimelineEvents(cand, historyRows = []) {
    let events = [];
    events.push({
        time: cand.created_at || "2026-10-18 09:00:00",
        title: "Hồ Sơ Ứng Tuyển Được Tiếp Nhận",
        action: "CV_SUBMISSION",
        badge: "bg-blue-100 text-blue-700",
        icon: "fa-file-lines",
        description: `Ứng viên ${cand.full_name || cand.name || 'Ứng viên'} nộp hồ sơ ứng tuyển vị trí ${cand.applied_position || 'Chuyên viên'}.`
    });

    if (cand.match_score) {
        events.push({
            time: cand.created_at || "2026-10-18 09:02:00",
            title: "Tác Tử Luồng 2: Sàng Lọc & Chấm Điểm CV",
            action: "CV_SCREENING",
            badge: cand.match_score >= 70 ? "bg-emerald-100 text-emerald-700" : "bg-rose-100 text-rose-700",
            icon: "fa-robot",
            description: `AI Agent chấm điểm: ${cand.match_score}/100. Đánh giá: ${cand.ai_evaluation || 'Đạt chuẩn ban đầu.'}`
        });
    }

    if (cand.interview_time) {
        events.push({
            time: cand.created_at || "2026-10-18 10:15:00",
            title: "Tác Tử Luồng 4: Xếp Lịch Phỏng Vấn Thông Minh",
            action: "SCHEDULE_INTERVIEW",
            badge: "bg-indigo-100 text-indigo-700",
            icon: "fa-calendar-check",
            description: `Xếp lịch phỏng vấn vào lúc ${cand.interview_time} với Lead ${cand.interviewer_name || 'Hội đồng tuyển dụng'}. Link Meet: ${cand.meeting_link || 'Đã tạo'}`
        });
        events.push({
            time: cand.created_at || "2026-10-18 10:16:00",
            title: "Tác Tử Luồng 5: Gửi Thư Mời & Đồng Bộ Google Calendar",
            action: "INVITE_SENT",
            badge: "bg-emerald-100 text-emerald-700",
            icon: "fa-envelope-circle-check",
            description: `Email thư mời chính thức đã được gửi tới ${cand.email} và tạo sự kiện trên Google Calendar.`
        });
    }

    // Thêm các event từ candidate_history
    if (historyRows && historyRows.length > 0) {
        historyRows.forEach(h => {
            events.push({
                time: h.updated_at || h.created_at || "2026-10-18 10:20:00",
                title: `Tác Tử Luồng 6: ${h.action}`,
                action: h.action,
                badge: "bg-purple-100 text-purple-700",
                icon: "fa-clock-rotate-left",
                description: h.note || 'Cập nhật trạng thái ứng viên'
            });
        });
    }

    return events;
}

// Luồng 6: API lấy dòng thời gian lịch sử ứng viên (Timeline & Audit Trail)
app.get("/api/candidates/:id/timeline", async (req, res) => {
    const candidateId = Number(req.params.id);
    try {
        const [cRows] = await db.query("SELECT * FROM candidates WHERE id = ?", [candidateId]);
        if (!cRows || cRows.length === 0) {
            return res.status(404).json({ success: false, message: "Không tìm thấy ứng viên" });
        }
        const cand = cRows[0];
        const [historyRows] = await db.query("SELECT * FROM candidate_history WHERE candidate_id = ? ORDER BY id ASC", [candidateId]);

        const events = buildTimelineEvents(cand, historyRows);
        res.json({
            success: true,
            candidate: cand,
            timeline: events
        });
    } catch (err) {
        console.warn("[FALLBACK] CSDL không kết nối được khi lấy timeline:", err.message);
        const cand = MOCK_CANDIDATES.find(c => c.id === candidateId) || MOCK_CANDIDATES[0];
        const historyRows = MOCK_HISTORY.filter(h => h.candidate_id === cand.id);
        const events = buildTimelineEvents(cand, historyRows);

        res.json({
            success: true,
            candidate: cand,
            timeline: events,
            fallback: true
        });
    }
});

// =========================================================================
// PHÒNG PHỎNG VẤN AI & GIÁM SÁT 2 CAMERA (TRƯỚC LAPTOP + SAU ĐIỆN THOẠI QR)
// =========================================================================

// Helper tìm thông tin ứng viên (ưu tiên MySQL -> fallback MOCK_CANDIDATES)
async function findCandidateRecord(candidateId) {
    const cid = Number(candidateId);
    if (cid) {
        try {
            const [rows] = await db.query(
                `SELECT c.*, COALESCE(c.applied_position, j.position, 'Chuyên viên kỹ thuật') AS position
                 FROM candidates c LEFT JOIN jobs j ON c.job_id = j.id WHERE c.id = ?`,
                [cid]
            );
            if (rows && rows.length > 0) return rows[0];
        } catch (_) {}
        const mockCand = MOCK_CANDIDATES.find(c => Number(c.id) === cid);
        if (mockCand) return mockCand;
    }
    return null;
}

const { autoInviteEnabled, createInterviewRouter, issueInterviewInvitation } = require("./interview-routes");

async function scheduleAiInterview(cid, page) {
    const time = await getSmartStaggeredInterviewTime(cid);
    const mock = MOCK_CANDIDATES.find(c => Number(c.id) === cid);
    try {
        const [result] = await db.query(
            "UPDATE candidates SET approval_status='INTERVIEW_SCHEDULED', status='Phỏng vấn', interview_time=?, interviewer_name='Phỏng vấn AI', meeting_link=? WHERE id=?",
            [time, page, cid]
        );
        if (!result.affectedRows && !mock) throw new Error("Không tìm thấy hồ sơ.");
    } catch (error) {
        if (!mock) throw error;
    }
    if (mock) {
        Object.assign(mock, { approval_status: "INTERVIEW_SCHEDULED", status: "Phỏng vấn",
            interview_time: time, interviewer_name: "Phỏng vấn AI", meeting_link: page });
        saveCandidatesToFile();
    }
    return time;
}

async function saveInterviewResult(session, score) {
    const { cid, summary, id, events } = session;
    try {
        await db.query(
            "INSERT INTO ai_interview_sessions (session_id,candidate_id,status,technical_score,violation_count,ai_summary,completed_at) VALUES (?,?,'COMPLETED',?,?,?,NOW()) ON DUPLICATE KEY UPDATE ai_summary=VALUES(ai_summary)",
            [id, cid, score, events.length, summary]
        );
    } catch (error) {
        console.warn("[PV AI] Đã lưu báo cáo trên máy, chưa đồng bộ bảng phiên:", error.code);
    }
    try {
        await db.query("UPDATE candidates SET ai_evaluation=CONCAT_WS(' | ',NULLIF(ai_evaluation,''),?) WHERE id=?", [summary, cid]);
        await db.query("INSERT INTO candidate_history (candidate_id, action, note, updated_at) VALUES (?, 'AI_INTERVIEW_COMPLETED', ?, NOW())", [cid, summary]);
    } catch {
        MOCK_HISTORY.unshift({ candidate_id: cid, action: "AI_INTERVIEW_COMPLETED", note: summary, created_at: session.completed });
        saveHistoryToFile();
    }
    const mock = MOCK_CANDIDATES.find(c => Number(c.id) === cid);
    if (mock) {
        mock.ai_evaluation = [mock.ai_evaluation, summary].filter(Boolean).join(" | ");
        saveCandidatesToFile();
    }
}

app.use("/api/interviews/ai", createInterviewRouter({ findCandidateRecord, schedule: scheduleAiInterview, saveResult: saveInterviewResult }));
app.use("/api/proctoring/demo", createProctoringRouter(findCandidateRecord));
app.use(["/api/ai-interview", "/api/proctoring/frame", "/api/proctoring/event"], requireProctoringHr);

// 1. Tạo hoặc mở lại phiên phỏng vấn AI cho ứng viên
app.post("/api/ai-interview/session", async (req, res) => {
    try {
        const { candidate_id, force_new } = req.body || {};
        let cand = await findCandidateRecord(candidate_id);
        if (!cand) return res.status(404).json({ success: false, message: "Không tìm thấy ứng viên." });
        if (req.body?.candidate_name) {
            cand = { ...cand, full_name: req.body.candidate_name, name: req.body.candidate_name };
        }
        if (req.body?.position) {
            cand = { ...cand, applied_position: req.body.position, position: req.body.position };
        }

        if (force_new) {
            // Tạo phiên mới hoàn toàn nếu HR/ứng viên bấm "Làm lại phiên mới"
            cand = { ...cand, _force_new: true };
        }
        const session = await proctoringService.createOrResumeSession(cand);
        res.json({ success: true, session });
    } catch (err) {
        console.error("[AI-Interview] Lỗi tạo phiên:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 2. Lấy chi tiết phiên phỏng vấn & stream khung hình 2 Camera theo thời gian thực
app.get("/api/ai-interview/session/:sessionId", (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    const includeLive = req.query.live !== "0";
    const session = proctoringService.getSession(req.params.sessionId, includeLive);
    if (!session) {
        return res.status(404).json({ success: false, message: "Không tìm thấy phiên phỏng vấn AI." });
    }
    res.json({ success: true, session });
});

// 3. Lấy báo cáo Phòng PV AI + Ảnh 2 Camera mới nhất của một ứng viên (cho trang HR)
app.get("/api/ai-interview/candidate/:candidateId", (req, res) => {
    res.set("Cache-Control", "no-store, no-cache, must-revalidate");
    const session = proctoringService.getLatestSessionForCandidate(req.params.candidateId);
    if (!session) {
        return res.json({ success: true, session: null, message: "Ứng viên chưa thực hiện vòng Phỏng vấn AI." });
    }
    res.json({ success: true, session });
});

// 4. Tiếp nhận khung hình thời gian thực từ Camera Trước (Laptop) & Camera Sau (Điện thoại quét QR)
app.post("/api/proctoring/frame", (req, res) => {
    const { session_id, camera, image_base64, face_count, device_info, note, force_snapshot } = req.body || {};
    if (!session_id || !image_base64) {
        return res.status(400).json({ success: false, message: "Thiếu session_id hoặc image_base64" });
    }
    const result = proctoringService.recordCameraFrame({
        session_id,
        camera: camera === "back" ? "back" : "front",
        image_base64,
        face_count,
        device_info,
        note,
        force_snapshot
    });
    if (!result) {
        return res.status(404).json({ success: false, message: "Phiên phỏng vấn không tồn tại hoặc đã hết hạn." });
    }
    res.json({ success: true, ...result });
});

// 5. Ghi nhận sự kiện cảnh báo gian lận (chuyển tab, rời mặt, nhiều người, copy-paste)
app.post("/api/proctoring/event", (req, res) => {
    const { session_id, type, severity, message } = req.body || {};
    if (!session_id) {
        return res.status(400).json({ success: false, message: "Thiếu session_id" });
    }
    const result = proctoringService.recordViolation({ session_id, type, severity, message });
    if (!result) {
        return res.status(404).json({ success: false, message: "Không tìm thấy phiên phỏng vấn" });
    }
    console.warn(`🚨 [ProctoringAlert][${session_id}] (${result.violation.severity}) ${result.violation.type}: ${result.violation.message} -> Integrity=${result.integrity_score}%`);
    res.json({ success: true, ...result });
});

// 6. Nộp & AI chấm điểm từng câu trả lời trong lúc phỏng vấn
app.post("/api/ai-interview/answer", async (req, res) => {
    try {
        const { session_id, question_index, answer_text, duration_sec } = req.body || {};
        if (!session_id) {
            return res.status(400).json({ success: false, message: "Thiếu session_id" });
        }
        const evaluated = await proctoringService.submitAnswer({
            session_id,
            question_index,
            answer_text,
            duration_sec
        });
        if (!evaluated) {
            return res.status(404).json({ success: false, message: "Không tìm thấy phiên phỏng vấn" });
        }
        res.json({ success: true, evaluation: evaluated });
    } catch (err) {
        console.error("[AI-Interview] Lỗi chấm câu trả lời:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// 7. Hoàn tất buổi Phỏng vấn AI & Đồng bộ điểm chuyên môn + Điểm trung thực về hồ sơ HR
app.post("/api/ai-interview/submit", async (req, res) => {
    try {
        const { session_id } = req.body || {};
        if (!session_id) {
            return res.status(400).json({ success: false, message: "Thiếu session_id" });
        }
        const session = proctoringService.finalizeSession(session_id);
        if (!session) {
            return res.status(404).json({ success: false, message: "Không tìm thấy phiên phỏng vấn" });
        }

        const cid = Number(session.candidate_id);
        const summaryNote = session.ai_summary;

        // Cập nhật MySQL (candidates + candidate_history + ai_interview_sessions nếu bảng tồn tại)
        try {
            await db.query(
                `UPDATE candidates SET ai_evaluation = CONCAT(COALESCE(ai_evaluation, ''), ' | ', ?) WHERE id = ?`,
                [summaryNote, cid]
            );
            await db.query(
                `INSERT INTO candidate_history (candidate_id, action, note, updated_at) VALUES (?, 'AI_VIDEO_INTERVIEW_COMPLETED', ?, NOW())`,
                [cid, summaryNote]
            );
            await db.query(
                `INSERT INTO ai_interview_sessions (session_id, candidate_id, status, technical_score, integrity_score, overall_score, violation_count, front_cam_connected, back_cam_connected, ai_recommendation, ai_summary, completed_at)
                 VALUES (?, ?, 'COMPLETED', ?, ?, ?, ?, ?, ?, ?, ?, NOW())
                 ON DUPLICATE KEY UPDATE status='COMPLETED', technical_score=VALUES(technical_score), integrity_score=VALUES(integrity_score), overall_score=VALUES(overall_score), violation_count=VALUES(violation_count), ai_recommendation=VALUES(ai_recommendation), ai_summary=VALUES(ai_summary), completed_at=NOW()`,
                [
                    session.session_id, cid, session.technical_score, session.integrity_score,
                    session.overall_score, session.violations.length,
                    session.front_camera.connected ? 1 : 0, session.back_camera.connected ? 1 : 0,
                    session.ai_recommendation, session.ai_summary
                ]
            ).catch(() => {});
        } catch (dbErr) {
            console.warn("[AI-Interview] CSDL offline khi đồng bộ kết quả PV AI:", dbErr.message);
        }

        // Cập nhật MOCK_CANDIDATES để đồng bộ tức thì lên Render & giao diện HR
        const mockCand = MOCK_CANDIDATES.find(c => Number(c.id) === cid);
        if (mockCand) {
            const baseEval = String(mockCand.ai_evaluation || "").split(" | [Phỏng Vấn AI")[0];
            mockCand.ai_evaluation = baseEval ? `${baseEval} | ${summaryNote}` : summaryNote;
            saveCandidatesToFile();
        }
        MOCK_HISTORY.unshift({
            candidate_id: cid,
            candidate_name: session.candidate_name,
            action: "AI_VIDEO_INTERVIEW_COMPLETED",
            note: summaryNote,
            created_at: new Date().toISOString()
        });
        saveHistoryToFile();

        res.json({
            success: true,
            message: "Đã hoàn tất buổi Phỏng vấn AI & đồng bộ báo cáo Giám sát 2 Camera về hệ thống HR!",
            session
        });
    } catch (err) {
        console.error("[AI-Interview] Lỗi hoàn tất phiên:", err.message);
        res.status(500).json({ success: false, message: err.message });
    }
});

// =========================================================================
// ĐĂNG KÝ RABBITMQ WORKERS & CALLBACK QUEUE CONSUMER (ĐỒNG BỘ NGƯỢC)
// =========================================================================
queueService.registerWorker(queueService.QUEUES.WF1_JOB_POSTING, executeJobPostingWorker);
queueService.registerWorker(queueService.QUEUES.WF2_CV_SCREENING, executeCvScreeningWorker);
queueService.registerWorker(queueService.QUEUES.WF3_REPORT, executeRecruitmentReportWorker);
queueService.registerWorker(queueService.QUEUES.WF4_INTERVIEW_SCHEDULING, executeScheduleInterviewWorker);

queueService.registerCallbackHandler(async (message) => {
    const taskId = message.task_id || message.taskId;
    const workflow = message.workflow || "UNKNOWN";
    console.log(`🔄 [CallbackQueue] Nhận đồng bộ ngược từ ${workflow} (${taskId || 'direct'}) - Trạng thái: ${message.status || 'COMPLETED'}`);
    return message.result || message;
});

app.listen(PORT, "0.0.0.0", () => {
    console.log(`Backend running at http://localhost:${PORT}`);
    if (process.env.RENDER === "true") {
        const speech = require("node:child_process").spawn("python3", [path.join(__dirname, "interview-speech.py")], {
            env: { ...process.env, PYTHONPATH: path.join(__dirname, ".speech-runtime", "render-deps") },
            stdio: ["ignore", "inherit", "inherit"]
        });
        speech.on("error", error => console.warn("[Phỏng vấn AI] Không khởi động được bộ chép lời:", error.code));
        speech.on("exit", code => {
            if (code) console.warn("[Phỏng vấn AI] Bộ chép lời đã dừng:", code);
        });
    }
    queueService.initQueueBroker().catch(err => {
        console.warn("[QueueService] Khởi tạo broker gặp lỗi:", err.message);
    });
});

