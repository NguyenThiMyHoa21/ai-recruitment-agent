const express = require("express");
const fs = require("fs");
const path = require("path");
const { randomUUID, createHmac, createHash } = require("crypto");
const camera = require("./proctoring-service");
const { configuredKey, requireConfiguredKey, requireProctoringHr, matchesToken, roomToken } = require("./proctoring-routes");
const { buildBank, reviewAnswer } = require("./interview-questions");

const folder = path.join(__dirname, "data", "interviews");
const questionAudio = path.join(__dirname, "question-audio");
const limit = 8;
const busy = new Set();
const grading = new Set();
const publicPage = "/interview-camera.html";

function file(s, suffix) {
    return path.join(folder, s.id + suffix);
}

function save(s) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const target = file(s, ".json");
    fs.writeFileSync(target + ".tmp", JSON.stringify(s), { mode: 0o600 });
    fs.renameSync(target + ".tmp", target);
}

function read(id) {
    if (typeof id !== "string" || !/^[a-f0-9-]{36}$/.test(id)) return null;
    const name = path.join(folder, id + ".json");
    return fs.existsSync(name) ? JSON.parse(fs.readFileSync(name, "utf8")) : null;
}

function latest(cid) {
    if (!Number.isSafeInteger(Number(cid)) || !fs.existsSync(folder)) return null;
    const pointer = path.join(folder, Number(cid) + ".latest");
    return fs.existsSync(pointer) ? read(fs.readFileSync(pointer, "utf8")) : null;
}

function token(s, scope = "invite") {
    return createHmac("sha256", configuredKey()).update(scope + ":" + s.id).digest("base64url");
}

function invite(s) {
    return s.page + "#" + new URLSearchParams({ interview: s.id, token: token(s) });
}

function canEmail(page) {
    const url = new URL(page);
    return url.protocol === "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
}

function canSendInvitation(page) {
    return canEmail(page) || (process.env.AI_INTERVIEW_LOCAL_EMAIL === "true" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(new URL(page).hostname));
}

function countHiddenTabs(events = []) {
    return events.filter(event => event.type === "TAB_HIDDEN").length;
}

function tabHiddenCount(s, room) {
    const previous = s.tabHiddenCount ?? countHiddenTabs(s.events);
    return previous + (s.completed ? 0 : (room?.tab_hidden_count ?? countHiddenTabs(room?.violations)));
}

function summarizeAssessment(s) {
    const graded = s.answers.filter(answer => Number.isFinite(answer.score));
    const score = graded.length
        ? Math.round(graded.reduce((sum, answer) => sum + answer.score, 0) / graded.length)
        : null;
    const withoutTranscript = s.answers.filter(answer => !answer.answer?.trim()).length;
    const pending = s.answers.length - graded.length - withoutTranscript;
    const methods = [];
    if (graded.length) methods.push(`Gemini: ${score}/100 trên ${graded.length}/${s.answers.length} câu.`);
    if (withoutTranscript) methods.push(`${withoutTranscript} câu chưa có bản chép lời.`);
    if (pending > 0) methods.push(`${pending} câu có bản chép lời đang chờ Gemini chấm.`);
    return { score, summary: `Phỏng vấn AI · ${s.answers.length} câu. ${methods.join(" ")}` };
}

async function gradeSavedAnswer(s, index) {
    const answer = s.answers[index];
    const assessment = await reviewAnswer({
        position: s.position,
        bank: [answer],
        current: 0,
        answers: s.answers.slice(0, index)
    }, answer.answer);
    const current = read(s.id);
    Object.assign(current.answers[index], {
        source: assessment.source, feedback: assessment.feedback, score: assessment.score
    });
    current.summary = summarizeAssessment(current).summary;
    save(current);
    return assessment;
}

function invitationData(s, candidate) {
    return {
        name: s.name, time: s.time, link: invite(s), notified: s.notified,
        email: candidate?.email || null, publicLink: canEmail(s.page)
    };
}

async function dispatch(pathname, payload) {
    if (process.env.AI_INTERVIEW_N8N !== "true") return false;
    try {
        const response = await fetch((process.env.N8N_URL || "http://localhost:5678") + "/webhook/" + pathname, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload), signal: AbortSignal.timeout(15000)
        });
        const body = await response.json();
        return response.ok && body.success === true && body.session_id === payload.session_id;
    } catch {
        return false;
    }
}

async function notifyCandidate(s, candidate) {
    if (!candidate.email || !canSendInvitation(s.page)) return s;
    const notified = await dispatch("interview-schedule", {
        interview_mode: "AI", session_id: s.id, candidate_id: s.cid,
        source: process.env.RENDER ? "render" : "local", proof: token(s, "notification")
    });
    const updated = { ...read(s.id), notified };
    save(updated);
    return updated;
}

const scheduling = new Map();

function issueInterviewInvitation(cand, schedule, repeat = false) {
    const cid = Number(cand.id || cand.candidate_id);
    if (!scheduling.has(cid)) {
        scheduling.set(cid, createInvitation(cand, cid, schedule, repeat).finally(() => scheduling.delete(cid)));
    }
    return scheduling.get(cid);
}

async function createInvitation(cand, cid, schedule, repeat) {
    const origin = new URL(process.env.PUBLIC_APP_URL || "http://localhost:" + (process.env.PORT || 3000));
    if (!["http:", "https:"].includes(origin.protocol)) throw new Error("PUBLIC_APP_URL không hợp lệ");
    const page = new URL(publicPage, origin).href;
    const existing = latest(cid);
    if (existing && !existing.completed && Date.now() < existing.expires) {
        // An invitation created on localhost can be issued once the public app is configured.
        if (!existing.notified && canSendInvitation(page) && process.env.AI_INTERVIEW_N8N === "true") {
            const updated = { ...existing, page };
            save(updated);
            return invitationData(await notifyCandidate(updated, cand), cand);
        }
        return invitationData(existing, cand);
    }
    if (existing?.completed && !repeat) {
        return null;
    }
    const position = cand.applied_position || cand.position || "Chuyên viên";
    const time = await schedule(cid, page);
    const scheduled = Date.parse(String(time).replace(" ", "T"));
    const s = {
        id: randomUUID(), cid, position, time, name: cand.full_name || cand.name, page,
        expires: Math.max(Date.now(), scheduled || 0) + 7 * 86400000, answers: [], current: 0, bank: buildBank(position), notified: false
    };
    save(s);
    fs.writeFileSync(path.join(folder, cid + ".latest"), s.id);
    return invitationData(await notifyCandidate(s, cand), cand);
}

async function speechRequest(route, body, contentType) {
    const port = Number(process.env.INTERVIEW_SPEECH_PORT || 35145);
    try {
        const response = await fetch(`http://127.0.0.1:${port}/${route}`, {
            method: "POST", headers: { "Content-Type": contentType }, body,
            signal: AbortSignal.timeout(route === "tts" ? 25000 : 15000)
        });
        if (response.ok) return response;
    } catch {
        // Browser speech and the original recording remain usable without the worker.
    }
    return null;
}

async function transcribeClip(s, index) {
    const clip = await fs.promises.readFile(file(s, "-" + index + ".webm"));
    const response = await speechRequest("asr", clip, "video/webm");
    if (!response) return null;
    const data = await response.json();
    return typeof data.text === "string" ? data.text.trim().slice(0, 4000) : "";
}

function createInterviewRouter({ findCandidateRecord, schedule, saveResult }) {
    const router = express.Router();
    router.use(requireConfiguredKey);
    router.use((req, res, next) => {
        res.set("Cache-Control", "private, no-store");
        next();
    });
    router.post("/schedule/:cid", requireProctoringHr, async (req, res) => {
        const cid = Number(req.params.cid);
        if (!Number.isSafeInteger(cid) || cid < 1) return res.sendStatus(400);
        const cand = await findCandidateRecord(cid);
        if (!cand) return res.status(404).json({ message: "Không tìm thấy ứng viên." });
        const invitation = await issueInterviewInvitation(cand, schedule, req.body?.repeat === true);
        if (!invitation) return res.status(409).json({ message: "Ứng viên đã nộp bài. Hãy chọn Xem báo cáo." });
        res.json(invitation);
    });

    // WF5 resolves the recipient and link on the backend, never from user-supplied mail fields.
    router.post("/notification", async (req, res) => {
        const s = read(String(req.body?.session_id || ""));
        if (!s || !matchesToken(req, token(s, "notification"))) return res.sendStatus(403);
        if (s.completed || Date.now() >= s.expires || latest(s.cid)?.id !== s.id || s.notified) return res.sendStatus(410);
        const candidate = await findCandidateRecord(s.cid);
        if (!candidate?.email) return res.sendStatus(404);
        res.json({ candidate_email: candidate.email, interview_time: s.time, meet_link: invite(s), local_only: !canEmail(s.page) });
    });

    router.get("/report/:cid", requireProctoringHr, async (req, res) => {
        const s = latest(req.params.cid);
        if (!s) return res.status(404).json({ message: "Chưa có buổi phỏng vấn AI." });
        const room = camera.getSession(s.room);
        const candidate = !s.completed && Date.now() < s.expires ? await findCandidateRecord(s.cid) : null;
        res.json({
            email: candidate?.email || null, publicLink: canEmail(s.page), notified: s.notified,
            name: s.name, position: s.position, time: s.time, completed: s.completed, synced: s.synced,
            link: !s.completed && Date.now() < s.expires ? invite(s) : null,
            events: s.completed ? s.events : [...(s.events || []), ...(room?.violations || [])],
            tabHiddenCount: tabHiddenCount(s, room),
            grading: grading.has(s.id),
            answers: s.answers, id: s.id,
            summary: s.completed ? summarizeAssessment(s).summary : s.summary, recorded: s.consentAt
        });
    });

    router.get("/video/:id/:index", requireProctoringHr, (req, res) => {
        const s = read(req.params.id);
        const index = Number(req.params.index);
        if (!s || !Number.isInteger(index) || !s.answers[index]) return res.sendStatus(404);
        res.type("video/webm").sendFile(file(s, "-" + index + ".webm"));
    });

    router.post("/video/:id/:index/transcript", requireProctoringHr, async (req, res) => {
        let s = read(req.params.id);
        const index = Number(req.params.index);
        if (!s || !Number.isInteger(index) || !s.answers[index]) return res.sendStatus(404);
        if (!s.completed) return res.status(409).json({ message: "Chờ ứng viên nộp bài trước khi chép lại lời." });
        if (s.answers[index].answer) return res.json({ text: s.answers[index].answer });
        const text = await transcribeClip(s, index);
        if (text === null) return res.status(503).json({ message: "Bộ chép lời tiếng Việt chưa sẵn sàng." });
        if (!text) return res.status(422).json({ message: "Không nhận ra lời nói trong video câu này." });
        s = read(s.id);
        s.answers[index].answer = s.answers[index].answer || text;
        save(s);
        res.json({ text: s.answers[index].answer });
    });

    router.post("/report/:id/grade/:index", requireProctoringHr, async (req, res) => {
        const s = read(req.params.id);
        const index = Number(req.params.index);
        const answer = Number.isInteger(index) ? s?.answers[index] : null;
        if (!answer) return res.sendStatus(404);
        if (!s.completed || busy.has(s.id) || grading.has(s.id))
            return res.status(409).json({ message: "Hãy đợi phiên nộp bài hoặc chấm xong rồi thử lại." });
        if (!answer.answer?.trim())
            return res.status(422).json({ message: "Hãy chép lời từ video câu này trước khi chấm." });
        if (!process.env.GEMINI_API_KEY?.trim())
            return res.status(503).json({ message: "Máy chủ chưa cấu hình GEMINI_API_KEY để chấm nội dung." });
        if (Number.isFinite(answer.score)) return res.json({ success: true });

        busy.add(s.id);
        try {
            const assessment = await gradeSavedAnswer(s, index);
            if (!Number.isFinite(assessment.score))
                return res.status(503).json({ message: assessment.feedback });
            res.json({ success: true });
        } finally {
            busy.delete(s.id);
        }
    });

    router.use("/session/:id", (req, res, next) => {
        const s = read(req.params.id);
        if (!s || !matchesToken(req, token(s))) return res.status(403).json({ message: "Liên kết mời không hợp lệ." });
        if (Date.now() >= s.expires || s.completed || latest(s.cid)?.id !== s.id)
            return res.status(410).json({ message: "Phiên đã kết thúc hoặc hết hạn." });
        res.locals.interview = s;
        if (req.method === "GET") return next();
        if (busy.has(s.id)) return res.status(409).json({ message: "Đang lưu câu trả lời. Hãy đợi một chút." });
        busy.add(s.id);
        res.once("finish", () => busy.delete(s.id));
        res.once("close", () => busy.delete(s.id));
        next();
    });

    function progress(s) {
        return { index: s.answers.length, total: limit, position: s.position, question: s.bank[s.current]?.question };
    }

    router.get("/session/:id", (req, res) => {
        const { name, position, time } = res.locals.interview;
        res.json({ name, position, time });
    });

    router.get("/session/:id/question-audio/:index", async (req, res) => {
        const s = res.locals.interview;
        const question = s.bank[s.current]?.question;
        if (!question || Number(req.params.index) !== s.answers.length) return res.sendStatus(404);
        const audioFile = path.join(questionAudio, createHash("sha256").update(question).digest("hex") + ".mp3");
        if (fs.existsSync(audioFile)) return res.sendFile(audioFile);
        const response = await speechRequest("tts", JSON.stringify({ text: question }), "application/json");
        if (!response) return res.sendStatus(503);
        res.type("audio/wav").send(Buffer.from(await response.arrayBuffer()));
    });

    router.post("/session/:id/start", async (req, res) => {
        const s = res.locals.interview;
        if (req.body?.consent !== true) return res.status(400).json({ message: "Cần đồng ý ghi hình trước khi bắt đầu." });
        let room = camera.getSession(s.room);
        if (!camera.isDemoSessionActive(room)) {
            const cand = await findCandidateRecord(s.cid);
            if (!cand) return res.status(404).json({ message: "Không tìm thấy hồ sơ." });
            if (room) {
                s.tabHiddenCount = tabHiddenCount(s, room);
                s.events = [...(s.events || []), ...room.violations];
            }
            room = await camera.createOrResumeSession(cand, { monitoringOnly: true, fresh: true });
            room.interview_id = s.id;
            camera.saveSessionsToDisk();
            s.room = room.session_id;
            s.consentAt = new Date().toISOString();
            save(s);
        }
        res.json({ ...progress(s), room: s.room, token: roomToken(room, "front") });
    });

    router.post("/session/:id/video/:index", express.raw({ type: "video/webm", limit: "32mb" }), async (req, res) => {
        const s = res.locals.interview;
        if (!s.room || Number(req.params.index) !== s.answers.length || s.current === null)
            return res.status(409).json({ message: "Câu hỏi đã thay đổi. Hãy tải lại trang." });
        if (!Buffer.isBuffer(req.body) || req.body.length < 16 || req.body.readUInt32BE(0) !== 0x1a45dfa3)
            return res.status(400).json({ message: "Không nhận được video WebM hợp lệ." });
        const video = file(s, "-" + s.answers.length + ".webm");
        await fs.promises.writeFile(video + ".tmp", req.body, { mode: 0o600 });
        await fs.promises.rename(video + ".tmp", video);
        res.json({ success: true });
    });

    router.post("/session/:id/answer", async (req, res) => {
        const s = res.locals.interview;
        const index = s.answers.length;
        const browserAnswer = String(req.body?.answer || "").trim();
        const q = s.bank[s.current];
        if (!q || req.body?.index !== index || !fs.existsSync(file(s, "-" + index + ".webm")))
            return res.status(409).json({ message: "Hãy kiểm tra bản ghi và thứ tự câu hỏi." });
        if (browserAnswer.length > 4000) return res.status(400).json({ message: "Bản chép lời quá dài." });
        const answer = browserAnswer || await transcribeClip(s, index) || "";
        const assessment = answer ? await reviewAnswer(s, answer) : {
            source: "video", score: null, probe: 1,
            feedback: "HR hãy nghe bản ghi để đánh giá câu này."
        };
        s.answers.push({ ...q, answer, ...assessment, at: new Date().toISOString() });
        s.current = index + 1 === limit ? null : index % 2 === 0 ? q.id + assessment.probe : (q.group + 1) * 5;
        save(s);
        res.json(progress(s));
    });

    router.post("/session/:id/finish", async (req, res) => {
        const s = res.locals.interview;
        if (s.answers.length !== limit) return res.status(409).json({ message: "Chưa trả lời đủ câu hỏi." });
        const room = camera.getSession(s.room);
        if (room) {
            s.tabHiddenCount = tabHiddenCount(s, room);
            s.events = [...(s.events || []), ...room.violations];
            camera.completeDemoSession(room);
        }
        s.completed = new Date().toISOString();
        s.summary = summarizeAssessment(s).summary;
        save(s);
        grading.add(s.id);
        res.json({ success: true });
        finalizeAssessment(s.id).catch(error => {
            console.warn("[Phỏng vấn AI] Không thể hoàn tất đánh giá:", error.code || error.name);
        }).finally(() => grading.delete(s.id));
    });

    async function finalizeAssessment(id) {
        const session = read(id);
        if (process.env.GEMINI_API_KEY?.trim()) {
            for (let index = 0; index < session.answers.length; index++) {
                let current = read(id);
                const answer = current.answers[index];
                if (Number.isFinite(answer.score)) continue;
                if (!answer.answer?.trim()) {
                    const text = await transcribeClip(current, index).catch(() => null);
                    if (!text) continue;
                    current = read(id);
                    current.answers[index].answer ||= text;
                    save(current);
                }
                const assessment = await gradeSavedAnswer(current, index);
                if (!Number.isFinite(assessment.score)) break;
            }
        }
        const gradedSession = read(id);
        await saveResult(gradedSession, summarizeAssessment(gradedSession).score);
        const synced = await dispatch("update-candidate-status", {
            event: "AI_INTERVIEW_COMPLETED", candidate_id: gradedSession.cid, session_id: id,
            summary: gradedSession.summary, report_path: "/interview-report.html?candidate=" + gradedSession.cid
        });
        save({ ...read(id), synced });
    }
    router.use((err, req, res, next) => {
        if (res.headersSent) return next(err);
        if (err.status === 413) return res.status(413).json({ message: "Bản ghi vượt quá 32 MB." });
        console.warn("[Phỏng vấn AI]", err.code || err.name);
        res.status(500).json({ message: "Không thể lưu dữ liệu phỏng vấn. Hãy kiểm tra backend và thử lại." });
    });
    return router;
}

function autoInviteEnabled() {
    return process.env.AI_INTERVIEW_N8N === "true" && configuredKey().length >= 16 &&
        Boolean(process.env.PUBLIC_APP_URL) && canSendInvitation(process.env.PUBLIC_APP_URL);
}

module.exports = { autoInviteEnabled, createInterviewRouter, issueInterviewInvitation };
