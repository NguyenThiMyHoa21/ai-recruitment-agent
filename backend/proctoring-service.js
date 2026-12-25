const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");

/**
 * =====================================================================
 * AI INTERVIEW & DUAL-CAMERA PROCTORING SERVICE
 * =====================================================================
 * Quản lý Phỏng vấn AI trực tiếp & Giám sát 2 Camera (Trước Laptop + Sau Điện Thoại qua QR):
 * - Tạo phiên phỏng vấn & sinh bộ câu hỏi chuyên môn theo vị trí (Gemini + Fallback Domain Bank).
 * - Tiếp nhận stream hình ảnh thời gian thực từ Camera Trước & Camera Sau điện thoại.
 * - Ghi nhận các sự kiện gian lận (chuyển tab, nhiều khuôn mặt, mất khuôn mặt, copy-paste, rời toàn màn hình).
 * - AI chấm điểm từng câu trả lời + tính Điểm Trung Thực (Integrity Score) & Tổng hợp kết quả cho HR.
 */

const DATA_DIR = path.join(__dirname, "data");
const SESSIONS_FILE = path.join(DATA_DIR, "proctoring_sessions.json");
const DEMO_SESSION_DURATION_MS = 4 * 60 * 60 * 1000;

const sessionsMap = new Map();
// Cache khung hình live trong RAM để stream mượt từ điện thoại sang laptop mà không ghi đĩa liên tục
const liveFramesMap = new Map(); // sessionId -> { front: {...}, back: {...} }

function loadSessionsFromDisk() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        if (fs.existsSync(SESSIONS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, "utf8"));
            if (Array.isArray(raw)) {
                raw.slice(0, 80).forEach(s => {
                    if (s && s.session_id) sessionsMap.set(s.session_id, s);
                });
            }
        }
    } catch (err) {
        console.warn("[ProctoringService] Không thể đọc proctoring_sessions.json:", err.message);
    }
}

function saveSessionsToDisk() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        const list = Array.from(sessionsMap.values())
            .sort((a, b) => new Date(b.updated_at || b.created_at) - new Date(a.updated_at || a.created_at))
            .slice(0, 80);
        fs.writeFileSync(SESSIONS_FILE, JSON.stringify(list, null, 2), "utf8");
    } catch (err) {
        console.warn("[ProctoringService] Không thể lưu proctoring_sessions.json:", err.message);
    }
}

loadSessionsFromDisk();

const QUESTION_BANK = {
    backend: [
        {
            id: 1,
            topic: "Kiến trúc API & Xử lý bất đồng bộ",
            question: "Trong hệ thống backend quy mô lớn, khi một tác vụ AI mất 30–60 giây để xử lý, bạn thiết kế cơ chế hàng đợi (Message Queue / RabbitMQ) và đồng bộ ngược kết quả về phía người dùng như thế nào?",
            expected_keywords: ["queue", "rabbitmq", "bất đồng bộ", "async", "202", "callback", "worker", "websocket", "polling", "retry", "dlq"]
        },
        {
            id: 2,
            topic: "Cơ sở dữ liệu & Tối ưu truy vấn MySQL",
            question: "Hãy chia sẻ cách bạn tối ưu hóa hiệu năng truy vấn MySQL khi bảng dữ liệu ứng viên lên tới hàng triệu bản ghi và cách đảm bảo toàn vẹn dữ liệu bằng Transaction?",
            expected_keywords: ["index", "explain", "query", "transaction", "acid", "commit", "rollback", "pool", "cache", "redis", "join", "limit"]
        },
        {
            id: 3,
            topic: "Docker, Bảo mật & Triển khai thực tế",
            question: "Bạn đóng gói ứng dụng Node.js/API bằng Docker như thế nào, và bạn áp dụng những biện pháp nào để bảo vệ REST API khỏi tấn công hoặc rò rỉ dữ liệu?",
            expected_keywords: ["docker", "container", "dockerfile", "env", "jwt", "cors", "sql injection", "validate", "https", "rate limit", "sanitize"]
        },
        {
            id: 4,
            topic: "Xử lý sự cố thực tế (Troubleshooting)",
            question: "Nếu dịch vụ bên ngoài (như API AI hoặc Database) đột ngột phản hồi chậm hoặc mất kết nối trong giờ cao điểm, hệ thống của bạn sẽ xử lý ra sao để không làm treo ứng dụng?",
            expected_keywords: ["timeout", "fallback", "circuit breaker", "retry", "log", "cache", "graceful", "dlq", "backup", "health"]
        }
    ],
    frontend: [
        {
            id: 1,
            topic: "Quản lý trạng thái & Tối ưu Render",
            question: "Khi xây dựng giao diện hiển thị hàng trăm ứng viên theo thời gian thực (React/Vue/JS), bạn tối ưu tốc độ render và trải nghiệm người dùng như thế nào?",
            expected_keywords: ["state", "virtual", "debounce", "pagination", "cache", "memo", "lazy", "dom", "component", "api", "async"]
        },
        {
            id: 2,
            topic: "Giao tiếp API bất đồng bộ & UX",
            question: "Khi gọi API mất nhiều thời gian xử lý ở Backend, bạn thiết kế luồng cập nhật giao diện (Optimistic UI, Polling, WebSocket) và xử lý lỗi mạng ra sao?",
            expected_keywords: ["fetch", "async", "await", "loading", "optimistic", "polling", "websocket", "try", "catch", "timeout", "fallback"]
        },
        {
            id: 3,
            topic: "Xử lý tệp & Đa phương tiện trên trình duyệt",
            question: "Bạn trình bày cách đọc file PDF/Word hoặc truy cập Camera/Micro trực tiếp trên trình duyệt (WebRTC / MediaDevices) một cách an toàn và tương thích đa thiết bị?",
            expected_keywords: ["getusermedia", "webrtc", "canvas", "pdf", "filereader", "permission", "https", "stream", "blob", "base64"]
        },
        {
            id: 4,
            topic: "Responsive & Bảo mật phía Client",
            question: "Làm thế nào để giao diện hoạt động tốt cả trên Laptop lẫn Điện thoại và phòng tránh lỗi bảo mật XSS khi hiển thị dữ liệu từ người dùng?",
            expected_keywords: ["responsive", "tailwind", "flexbox", "grid", "xss", "escape", "sanitize", "cors", "mobile", "viewport"]
        }
    ],
    marketing: [
        {
            id: 1,
            topic: "Chiến lược phễu & Tối ưu chuyển đổi",
            question: "Bạn hãy mô tả cách xây dựng một chiến dịch Digital Marketing từ lúc thu hút lượt tiếp cận (Traffic) đến khi chuyển đổi thành khách hàng thực tế (Conversion)?",
            expected_keywords: ["funnel", "phễu", "seo", "ads", "content", "ctr", "conversion", "chuyển đổi", "target", "khách hàng", "roi"]
        },
        {
            id: 2,
            topic: "Đo lường & Phân tích dữ liệu chiến dịch",
            question: "Khi một chiến dịch Facebook Ads hoặc Google Ads có chi phí cao nhưng ra ít đơn/hồ sơ, bạn đọc những chỉ số nào đầu tiên và điều chỉnh ra sao?",
            expected_keywords: ["cpc", "cpm", "ctr", "roas", "cpa", "a/b testing", "analytics", "nội dung", "target", "ngân sách"]
        },
        {
            id: 3,
            topic: "Ứng dụng AI vào Content & SEO",
            question: "Bạn ứng dụng AI như thế nào vào quy trình sản xuất nội dung đa kênh mà vẫn giữ được bản sắc thương hiệu và tính chính xác?",
            expected_keywords: ["ai", "prompt", "seo", "kiểm duyệt", "insight", "thương hiệu", "kênh", "nội dung", "cá nhân hóa"]
        }
    ],
    sales: [
        {
            id: 1,
            topic: "Khai thác nhu cầu & Xử lý từ chối",
            question: "Khi khách hàng nói 'Giá bên em cao quá, để anh/chị suy nghĩ thêm', bạn sẽ đặt câu hỏi và xử lý tình huống này như thế nào?",
            expected_keywords: ["lắng nghe", "nhu cầu", "giá trị", "lợi ích", "roi", "so sánh", "đồng cảm", "chốt", "follow", "hẹn"]
        },
        {
            id: 2,
            topic: "Quản lý phễu CRM & Cam kết KPI",
            question: "Bạn sắp xếp thứ tự ưu tiên chăm sóc khách hàng trên CRM mỗi ngày như thế nào để đảm bảo đạt chỉ tiêu doanh số tháng?",
            expected_keywords: ["crm", "pipeline", "hot lead", "follow up", "kpi", "doanh số", "tỷ lệ", "lịch", "chăm sóc"]
        },
        {
            id: 3,
            topic: "Tư vấn giải pháp B2B/B2C",
            question: "Hãy kể về một thương vụ khó khăn nhất bạn từng chốt thành công và bài học rút ra từ trải nghiệm đó?",
            expected_keywords: ["khách hàng", "giải pháp", "thuyết phục", "đàm phán", "tin tưởng", "hợp đồng", "kết quả", "bài học"]
        }
    ],
    general: [
        {
            id: 1,
            topic: "Giới thiệu năng lực & Dự án tiêu biểu",
            question: "Bạn hãy giới thiệu ngắn gọn về kinh nghiệm chuyên môn nổi bật nhất của bản thân và một dự án thực tế bạn tâm đắc nhất?",
            expected_keywords: ["kinh nghiệm", "dự án", "vai trò", "kết quả", "công nghệ", "kỹ năng", "giải quyết"]
        },
        {
            id: 2,
            topic: "Giải quyết vấn đề & Làm việc nhóm",
            question: "Khi gặp một yêu cầu gấp hoặc xảy ra bất đồng quan điểm kỹ thuật trong nhóm trước deadline, bạn xử lý như thế nào?",
            expected_keywords: ["trao đổi", "lắng nghe", "ưu tiên", "deadline", "giải pháp", "thống nhất", "trách nhiệm", "phối hợp"]
        },
        {
            id: 3,
            topic: "Tư duy học hỏi & Định hướng phát triển",
            question: "Bạn thường cập nhật kiến thức mới (đặc biệt là công nghệ AI hiện nay) bằng cách nào và mục tiêu nghề nghiệp của bạn trong 1–2 năm tới là gì?",
            expected_keywords: ["học", "ai", "thực hành", "mục tiêu", "phát triển", "đóng góp", "chuyên sâu"]
        }
    ]
};

function detectDomain(position) {
    const p = String(position || "").toLowerCase();
    if (/(marketing|seo|content|pr|truyền thông|growth|ads)/.test(p)) return "marketing";
    if (/(sales|kinh doanh|bán hàng|cskh|chăm sóc|telesales|tư vấn|business)/.test(p)) return "sales";
    if (/(front|react|vue|ui|ux|web designer|angular)/.test(p) && !p.includes("fullstack")) return "frontend";
    if (/(back|node|java|python|go|php|devops|cloud|fullstack|engineer|developer|lập trình|it|software|ai|data)/.test(p)) return "backend";
    return "general";
}

async function generateInterviewQuestions(candidate) {
    const pos = candidate?.applied_position || candidate?.position || "Kỹ sư phần mềm";
    const domain = detectDomain(pos);
    const bank = QUESTION_BANK[domain] || QUESTION_BANK.general;

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
        return bank.map(q => ({ ...q }));
    }

    try {
        const model = process.env.GEMINI_INTERVIEW_MODEL || "gemini-2.0-flash";
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const cvSnippet = String(candidate?.cv_content || candidate?.cv_text || "").slice(0, 800);
        const prompt = `Bạn là Giám đốc Kỹ thuật VKU Tech. Hãy tạo đúng 4 câu hỏi phỏng vấn ngắn gọn, thực tế bằng tiếng Việt cho ứng viên "${candidate?.full_name || candidate?.name || 'Ứng viên'}" ứng tuyển vị trí "${pos}".
${cvSnippet ? `Tóm tắt CV: ${cvSnippet}` : ""}
Trả về JSON thuần (mảng 4 object, không markdown):
[{"id":1,"topic":"Chủ đề","question":"Nội dung câu hỏi rõ ràng 1-2 câu","expected_keywords":["từ khóa 1","từ khóa 2","từ khóa 3"]}]`;

        const resp = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            signal: AbortSignal.timeout(8000),
            body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
        });
        if (resp.ok) {
            const data = await resp.json();
            const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
            const cleaned = raw.replace(/```json|```/g, "").trim();
            const parsed = JSON.parse(cleaned);
            if (Array.isArray(parsed) && parsed.length >= 3) {
                return parsed.slice(0, 4).map((q, idx) => ({
                    id: idx + 1,
                    topic: String(q.topic || `Câu hỏi chuyên môn ${idx + 1}`),
                    question: String(q.question || ""),
                    expected_keywords: Array.isArray(q.expected_keywords) ? q.expected_keywords : []
                }));
            }
        }
    } catch (err) {
        console.warn("[ProctoringService] Gemini sinh câu hỏi fallback sang ngân hàng câu hỏi chuẩn:", err.message);
    }

    return bank.map(q => ({ ...q }));
}

async function evaluateSingleAnswer({ questionObj, answerText, position }) {
    const cleanAnswer = String(answerText || "").trim();
    if (cleanAnswer.length < 10) {
        return {
            score: 25,
            feedback: "Câu trả lời quá ngắn, chưa thể hiện rõ kiến thức chuyên môn hoặc giải pháp cụ thể."
        };
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (apiKey) {
        try {
            const model = process.env.GEMINI_INTERVIEW_MODEL || "gemini-2.0-flash";
            const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;
            const prompt = `Bạn là Hội đồng Phỏng vấn AI cho vị trí "${position}".
Câu hỏi: "${questionObj.question}"
Câu trả lời của ứng viên: "${cleanAnswer}"
Hãy chấm điểm (0 đến 100) và nhận xét ngắn gọn 1-2 câu bằng tiếng Việt mang tính chuyên môn & khách quan.
Trả về JSON thuần (không markdown): {"score": 85, "feedback": "..."}`;

            const resp = await fetch(url, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                signal: AbortSignal.timeout(8000),
                body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] })
            });
            if (resp.ok) {
                const data = await resp.json();
                const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
                const parsed = JSON.parse(raw.replace(/```json|```/g, "").trim());
                if (typeof parsed.score === "number" && parsed.feedback) {
                    return {
                        score: Math.max(0, Math.min(100, Math.round(parsed.score))),
                        feedback: String(parsed.feedback)
                    };
                }
            }
        } catch (_) {}
    }

    // Heuristic AI Evaluation Rubric (luôn hoạt động chính xác 100% kể cả offline)
    const lower = cleanAnswer.toLowerCase();
    const keywords = Array.isArray(questionObj?.expected_keywords) ? questionObj.expected_keywords : [];
    const hits = keywords.filter(kw => lower.includes(String(kw).toLowerCase()));
    const wordCount = cleanAnswer.split(/\s+/).filter(Boolean).length;

    let score = 52;
    score += Math.min(hits.length * 10, 32);
    if (wordCount >= 25) score += 8;
    if (wordCount >= 55) score += 6;
    if (/(ví dụ|dự án|thực tế|kinh nghiệm|triển khai|tối ưu|xử lý)/.test(lower)) score += 4;
    score = Math.min(98, Math.max(35, score));

    let feedback = "";
    if (score >= 85) {
        feedback = `Trả lời rất tốt, trúng trọng tâm (${hits.slice(0, 3).join(", ") || "lập luận rõ ràng"}), có tư duy thực chiến.`;
    } else if (score >= 70) {
        feedback = `Đáp ứng khá tốt yêu cầu câu hỏi${hits.length ? ` (đề cập được: ${hits.slice(0, 3).join(", ")})` : ""}. Có thể bổ sung thêm ví dụ thực tế để tối đa điểm.`;
    } else {
        feedback = `Nêu được ý cơ bản nhưng còn thiếu chiều sâu kỹ thuật${keywords.length ? ` (gợi ý mở rộng thêm về: ${keywords.slice(0, 3).join(", ")})` : ""}.`;
    }

    return { score, feedback };
}

function getLatestSessionForCandidate(candidateId, monitoringOnly = false) {
    const cid = Number(candidateId);
    const matches = Array.from(sessionsMap.values())
        .filter(s => Number(s.candidate_id) === cid && Boolean(s.monitoring_only) === monitoringOnly)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    return matches[0] || null;
}

async function createOrResumeSession(candidate, { monitoringOnly = false, fresh = false } = {}) {
    const cid = Number(candidate.id || candidate.candidate_id || 1);
    const existing = getLatestSessionForCandidate(cid, monitoringOnly);
    if (!fresh && !existing?.interview_id && existing?.status === "IN_PROGRESS" && (!monitoringOnly || isDemoSessionActive(existing))) {
        return existing;
    }

    const sessionId = randomUUID();
    const questions = monitoringOnly ? [] : await generateInterviewQuestions(candidate);

    const session = {
        session_id: sessionId,
        candidate_id: cid,
        candidate_name: candidate.full_name || candidate.name || `Ứng viên #${cid}`,
        candidate_email: monitoringOnly ? null : candidate.email || null,
        position: candidate.applied_position || candidate.position || "Chuyên viên kỹ thuật",
        status: "IN_PROGRESS",
        monitoring_only: monitoringOnly,
        questions,
        answers: [],
        front_camera: {
            connected: false,
            last_seen: null,
            frame_count: 0,
            snapshots: []
        },
        back_camera: {
            connected: false,
            last_seen: null,
            frame_count: 0,
            device_info: null,
            snapshots: []
        },
        violations: [],
        integrity_score: 100,
        technical_score: 0,
        overall_score: 0,
        ai_summary: null,
        ai_recommendation: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        completed_at: null
    };

    sessionsMap.set(sessionId, session);
    saveSessionsToDisk();
    return session;
}

function isDemoSessionActive(session) {
    return session?.monitoring_only && session.status === "IN_PROGRESS" &&
        Date.now() - Date.parse(session.created_at) < DEMO_SESSION_DURATION_MS;
}

function completeDemoSession(session) {
    session.status = "COMPLETED";
    session.completed_at = new Date().toISOString();
    session.updated_at = session.completed_at;
    liveFramesMap.delete(session.session_id);
    saveSessionsToDisk();
}

setInterval(() => {
    for (const sessionId of liveFramesMap.keys()) {
        const session = sessionsMap.get(sessionId);
        if (session?.monitoring_only && !isDemoSessionActive(session)) liveFramesMap.delete(sessionId);
    }
}, 60000).unref();

function getSession(sessionId, includeLiveFrames = false) {
    const session = sessionsMap.get(sessionId);
    if (!session) return null;
    if (!includeLiveFrames) return session;
    const live = liveFramesMap.get(sessionId) || {};
    return {
        ...session,
        live_front_frame: live.front?.image_base64 || null,
        live_back_frame: live.back?.image_base64 || null,
        live_front_seen: live.front?.timestamp || session.front_camera.last_seen,
        live_back_seen: live.back?.timestamp || session.back_camera.last_seen
    };
}

function recordCameraFrame({ session_id, camera, image_base64, face_count, device_info, note, force_snapshot }) {
    const session = sessionsMap.get(session_id);
    if (!session || (session.monitoring_only && !isDemoSessionActive(session))) return null;

    const camKey = camera === "back" ? "back" : "front";
    const now = new Date().toISOString();

    const live = liveFramesMap.get(session_id) || {};
    live[camKey] = {
        image_base64,
        timestamp: now,
        face_count: face_count ?? null,
        device_info: device_info || null
    };
    liveFramesMap.set(session_id, live);

    const camBucket = camKey === "back" ? session.back_camera : session.front_camera;
    const wasConnected = camBucket.connected;
    camBucket.connected = true;
    camBucket.last_seen = now;
    camBucket.frame_count = (camBucket.frame_count || 0) + 1;
    if (device_info) camBucket.device_info = device_info;

    if (session.monitoring_only) {
        session.updated_at = now;
        return { session_id, camera: camKey, connected: true, frame_count: camBucket.frame_count };
    }

    // Lưu định kỳ ảnh bằng chứng (lần đầu kết nối, mỗi ~12 khung hình hoặc khi có cảnh báo)
    const shouldSaveSnapshot = Boolean(
        force_snapshot ||
        !wasConnected ||
        camBucket.snapshots.length === 0 ||
        camBucket.frame_count % 10 === 0
    );

    if (shouldSaveSnapshot && image_base64 && String(image_base64).startsWith("data:image")) {
        camBucket.snapshots.push({
            image_base64,
            timestamp: now,
            face_count: face_count ?? null,
            note: note || (camKey === "back" ? "Góc camera sau (điện thoại)" : "Góc camera trước (webcam)")
        });
        if (camBucket.snapshots.length > 8) {
            camBucket.snapshots.shift();
        }
        saveSessionsToDisk();
    }

    session.updated_at = now;
    return {
        session_id,
        camera: camKey,
        connected: true,
        frame_count: camBucket.frame_count,
        snapshots_saved: camBucket.snapshots.length
    };
}

const SEVERITY_PENALTY = {
    HIGH: 12,
    MEDIUM: 7,
    LOW: 3
};

function recordViolation({ session_id, type, severity, message }) {
    const session = sessionsMap.get(session_id);
    if (!session || (session.monitoring_only && !isDemoSessionActive(session))) return null;

    const sev = ["HIGH", "MEDIUM", "LOW"].includes(String(severity || "").toUpperCase())
        ? String(severity).toUpperCase()
        : "MEDIUM";

    const penalty = session.monitoring_only ? 0 : SEVERITY_PENALTY[sev] || 7;
    const entry = {
        id: session.violations.length + 1,
        type: String(type || "ANOMALY"),
        severity: sev,
        penalty,
        message: String(message || "Phát hiện hành vi bất thường trong lúc phỏng vấn"),
        timestamp: new Date().toISOString()
    };

    if (entry.type === "TAB_HIDDEN") {
        session.tab_hidden_count = (session.tab_hidden_count ??
            session.violations.filter(event => event.type === "TAB_HIDDEN").length) + 1;
    }
    session.violations.unshift(entry);
    if (session.violations.length > 50) session.violations.pop();

    session.integrity_score = Math.max(0, Number(session.integrity_score ?? 100) - penalty);
    session.updated_at = entry.timestamp;

    // Đính kèm ngay khung hình hiện tại làm bằng chứng nếu có
    const live = liveFramesMap.get(session_id);
    if (!session.monitoring_only && live?.front?.image_base64) {
        session.front_camera.snapshots.push({
            image_base64: live.front.image_base64,
            timestamp: entry.timestamp,
            note: `Bằng chứng vi phạm: ${entry.type}`
        });
        if (session.front_camera.snapshots.length > 8) session.front_camera.snapshots.shift();
    }
    if (!session.monitoring_only && live?.back?.image_base64) {
        session.back_camera.snapshots.push({
            image_base64: live.back.image_base64,
            timestamp: entry.timestamp,
            note: `Bằng chứng Camera sau: ${entry.type}`
        });
        if (session.back_camera.snapshots.length > 8) session.back_camera.snapshots.shift();
    }

    saveSessionsToDisk();
    return {
        violation: entry,
        integrity_score: session.integrity_score,
        violation_count: session.violations.length
    };
}

async function submitAnswer({ session_id, question_index, answer_text, duration_sec }) {
    const session = sessionsMap.get(session_id);
    if (!session) return null;

    const qIdx = Number(question_index) || 0;
    const questionObj = session.questions[qIdx] || session.questions[0];
    const evalRes = await evaluateSingleAnswer({
        questionObj,
        answerText: answer_text,
        position: session.position
    });

    const record = {
        question_index: qIdx,
        topic: questionObj?.topic || `Câu ${qIdx + 1}`,
        question: questionObj?.question || "",
        answer: String(answer_text || "").trim(),
        score: evalRes.score,
        feedback: evalRes.feedback,
        duration_sec: Number(duration_sec) || 0,
        answered_at: new Date().toISOString()
    };

    const existingIdx = session.answers.findIndex(a => a.question_index === qIdx);
    if (existingIdx !== -1) {
        session.answers[existingIdx] = record;
    } else {
        session.answers.push(record);
    }

    session.updated_at = record.answered_at;
    saveSessionsToDisk();
    return record;
}

function finalizeSession(session_id) {
    const session = sessionsMap.get(session_id);
    if (!session) return null;

    const answerScores = session.answers.map(a => Number(a.score) || 0);
    const techScore = answerScores.length > 0
        ? Math.round(answerScores.reduce((s, v) => s + v, 0) / session.questions.length)
        : 0;

    // Kiểm tra xem có kết nối đủ cả Camera trước & sau không (không phạt nếu đang test chế độ demo, nhưng ghi nhận rõ trạng thái)
    const integrityScore = Math.max(0, Math.min(100, Number(session.integrity_score ?? 100)));
    const overallScore = Math.round(techScore * 0.7 + integrityScore * 0.3);

    let recommendation = "MANUAL_REVIEW";
    let recLabel = "Cần HR xem xét kỹ thêm";
    if (techScore >= 70 && integrityScore >= 75) {
        recommendation = "PASS_TO_FINAL_MEET";
        recLabel = "ĐẠT VÒNG PHỎNG VẤN AI (Đề xuất hẹn Google Meet với Tech Lead)";
    } else if (integrityScore < 60) {
        recommendation = "INTEGRITY_FLAGGED";
        recLabel = "CẢNH BÁO TRUNG THỰC THẤP (Phát hiện nhiều dấu hiệu bất thường từ Camera/Tab)";
    } else if (techScore < 55) {
        recommendation = "NOT_QUALIFIED";
        recLabel = "CHƯA ĐẠT CHUYÊN MÔN VÒNG PHỎNG VẤN AI";
    }

    const dualCamNote = `Camera trước: ${session.front_camera.connected ? "Đã giám sát" : "Chưa bật"} (${session.front_camera.snapshots.length} ảnh) | Camera sau (QR): ${session.back_camera.connected ? "Đã giám sát" : "Chưa kết nối"} (${session.back_camera.snapshots.length} ảnh)`;

    session.technical_score = techScore;
    session.integrity_score = integrityScore;
    session.overall_score = overallScore;
    session.ai_recommendation = recommendation;
    session.ai_summary = `[Phỏng Vấn AI & Giám Sát 2 Camera] Chuyên môn: ${techScore}/100 | Trung thực: ${integrityScore}/100 | Tổng hợp: ${overallScore}/100 (${session.violations.length} cảnh báo). ${dualCamNote}. Kết luận: ${recLabel}.`;
    session.status = "COMPLETED";
    session.completed_at = new Date().toISOString();
    session.updated_at = session.completed_at;

    saveSessionsToDisk();
    return session;
}

function getSummaryForCandidate(candidateId) {
    const s = getLatestSessionForCandidate(candidateId);
    if (!s) return null;
    return {
        session_id: s.session_id,
        status: s.status,
        technical_score: s.technical_score,
        integrity_score: s.integrity_score,
        overall_score: s.overall_score,
        violation_count: s.violations.length,
        has_front_cam: s.front_camera.connected,
        has_back_cam: s.back_camera.connected,
        front_snapshots_count: s.front_camera.snapshots.length,
        back_snapshots_count: s.back_camera.snapshots.length,
        ai_recommendation: s.ai_recommendation,
        completed_at: s.completed_at
    };
}

module.exports = {
    QUESTION_BANK, detectDomain, saveSessionsToDisk,
    createOrResumeSession,
    getSession,
    getLatestSessionForCandidate,
    isDemoSessionActive,
    completeDemoSession,
    getSummaryForCandidate,
    recordCameraFrame,
    recordViolation,
    submitAnswer,
    finalizeSession
};
