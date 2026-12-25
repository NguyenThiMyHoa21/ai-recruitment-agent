const express = require("express");
const { createHmac, timingSafeEqual } = require("crypto");
const qrCode = require("qrcode");
const proctoring = require("./proctoring-service");

const configuredKey = require("./hr-key");

function sendError(res, status, message) {
    return res.status(status).json({ success: false, message });
}

function matchesToken(req, expected) {
    const auth = req.get("authorization") || "";
    const supplied = Buffer.from(auth.startsWith("Bearer ") ? auth.slice(7) : "");
    const wanted = Buffer.from(expected);
    return wanted.length > 0 && supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

function requireConfiguredKey(req, res, next) {
    res.set("Cache-Control", "no-store");
    if (configuredKey().length < 16) {
        return sendError(res, 503, "Hãy cấu hình PROCTORING_DEMO_KEY (tối thiểu 16 ký tự) trên backend.");
    }
    next();
}

function requireProctoringHr(req, res, next) {
    return requireConfiguredKey(req, res, () => {
        if (!matchesToken(req, configuredKey())) return sendError(res, 401, "Mã truy cập HR không hợp lệ.");
        next();
    });
}

function roomToken(session, camera) {
    return createHmac("sha256", configuredKey()).update(`${session.session_id}:${camera}`).digest("base64url");
}

function requireRoomCamera(...cameras) {
    return (req, res, next) => {
        const session = proctoring.getSession(req.params.sessionId);
        const camera = cameras.find(role => session && matchesToken(req, roomToken(session, role)));
        if (!camera || !session.monitoring_only) return sendError(res, 403, "Liên kết phòng phỏng vấn không hợp lệ.");
        if (!proctoring.isDemoSessionActive(session)) return sendError(res, 410, "Phiên phỏng vấn đã kết thúc hoặc hết hạn.");
        res.locals.session = session;
        res.locals.camera = camera;
        next();
    };
}

function roomStatus(session, includeFrames = false) {
    const active = proctoring.isDemoSessionActive(session);
    const live = active && includeFrames ? proctoring.getSession(session.session_id, true) : {};
    const cameraStatus = (camera, lastSeen) => ({
        connected: Boolean(active && lastSeen && Date.now() - Date.parse(lastSeen) < 15000),
        last_seen: lastSeen,
        ...(includeFrames ? { image: live[`live_${camera}_frame`] || null } : {})
    });
    return {
        session_id: session.session_id,
        candidate_id: session.candidate_id,
        candidate_name: session.candidate_name,
        position: session.position,
        status: active ? "IN_PROGRESS" : session.status === "COMPLETED" ? "COMPLETED" : "EXPIRED",
        front: cameraStatus("front", session.front_camera.last_seen),
        back: cameraStatus("back", session.back_camera.last_seen),
        ...(includeFrames ? { events: session.violations } : {})
    };
}

function createProctoringRouter(findCandidateRecord) {
    const router = express.Router();
    router.use(requireConfiguredKey);

    router.get("/candidates/:candidateId", requireProctoringHr, (req, res) => {
        const session = proctoring.getLatestSessionForCandidate(req.params.candidateId, true);
        res.json({ success: true, room: session ? roomStatus(session, true) : null });
    });

    router.post("/candidates/:candidateId", requireProctoringHr, async (req, res) => {
        const activeRoom = proctoring.getLatestSessionForCandidate(req.params.candidateId, true);
        if (activeRoom?.interview_id && proctoring.isDemoSessionActive(activeRoom)) {
            return sendError(res, 409, "Ứng viên đang phỏng vấn AI. Hãy chọn Xem phiên gần nhất để theo dõi.");
        }
        const candidate = await findCandidateRecord(req.params.candidateId);
        if (!candidate) return sendError(res, 404, "Không tìm thấy ứng viên.");
        const session = await proctoring.createOrResumeSession(candidate, { monitoringOnly: true });
        res.json({ success: true, room: roomStatus(session), token: roomToken(session, "front") });
    });

    router.get("/rooms/:sessionId", requireRoomCamera("front"), (req, res) => {
        res.json({ success: true, room: roomStatus(res.locals.session) });
    });

    router.post("/rooms/:sessionId/pair", requireRoomCamera("front"), async (req, res) => {
        let phoneUrl;
        try {
            phoneUrl = new URL("/interview-camera.html", req.body?.origin);
        } catch {
            return sendError(res, 400, "Địa chỉ phòng phỏng vấn không hợp lệ.");
        }
        if (phoneUrl.protocol !== "https:" && phoneUrl.protocol !== "http:") {
            return sendError(res, 400, "Địa chỉ phòng phỏng vấn không hợp lệ.");
        }
        const session = res.locals.session;
        phoneUrl.hash = new URLSearchParams({ room: session.session_id, camera: "back", token: roomToken(session, "back") }).toString();
        const url = phoneUrl.href;
        res.json({ success: true, url, qr: await qrCode.toDataURL(url, { width: 280 }) });
    });

    router.post("/rooms/:sessionId/frames", requireRoomCamera("front", "back"), (req, res) => {
        const image = req.body?.image;
        if (typeof image !== "string" || image.length > 300000 || !/^data:image\/jpeg;base64,[A-Za-z0-9+/]+={0,2}$/.test(image)) {
            return sendError(res, 400, "Ảnh camera phải là JPEG và có dung lượng hợp lệ.");
        }
        proctoring.recordCameraFrame({
            session_id: res.locals.session.session_id,
            camera: res.locals.camera,
            image_base64: image
        });
        res.json({ success: true });
    });

    router.post("/rooms/:sessionId/events", requireRoomCamera("front"), (req, res) => {
        const result = proctoring.recordViolation({
            session_id: res.locals.session.session_id,
            type: "TAB_HIDDEN",
            severity: "LOW",
            message: "Tab phòng phỏng vấn chuyển sang trạng thái ẩn."
        });
        res.json({ success: true, event: result.violation });
    });

    router.post("/rooms/:sessionId/finish", requireRoomCamera("front"), (req, res) => {
        if (res.locals.session.interview_id) return sendError(res, 409, "Hãy nộp bài từ trang phỏng vấn AI.");
        proctoring.completeDemoSession(res.locals.session);
        res.json({ success: true });
    });

    return router;
}

module.exports = { configuredKey, createProctoringRouter, requireProctoringHr, roomToken, matchesToken, requireConfiguredKey };
