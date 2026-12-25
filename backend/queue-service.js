const fs = require("fs");
const path = require("path");

/**
 * =====================================================================
 * ENTERPRISE MESSAGE QUEUE SERVICE (RabbitMQ + Callback Queue + DLQ)
 * =====================================================================
 * Giải quyết bài toán xử lý bất đồng bộ (Asynchronous AI Processing):
 * 1. Producer (Backend API) đẩy yêu cầu vào Request Queue và trả về 202 Accepted ngay (< 100ms).
 * 2. Consumer (Worker / n8n RabbitMQ Trigger) lấy job chạy AI Gemini ngầm, không khóa trình duyệt.
 * 3. Reverse Sync (Callback Queue: `recruitment.callback.response`) đồng bộ ngược kết quả về Backend.
 * 4. Retry & Dead Letter Queue (`recruitment.dlq`) chống mất dữ liệu khi AI quá tải/lỗi.
 * 5. Tự động chuyển sang In-Process Async Queue trên Render Free Tier nếu chưa có broker RabbitMQ.
 */

const QUEUES = {
    WF1_JOB_POSTING: "wf1.job_posting.request",
    WF2_CV_SCREENING: process.env.AI_INTERVIEW_N8N === "true" && process.env.N8N_DIRECT_RABBITMQ !== "true"
        ? "wf2.cv_screening.backend.request"
        : "wf2.cv_screening.request",
    WF3_REPORT: "wf3.recruitment_report.request",
    WF4_INTERVIEW_SCHEDULING: "wf4.interview_scheduling.request",
    WF5_NOTIFICATION: "wf5.candidate_notification.request",
    CALLBACK_RESPONSE: "recruitment.callback.response",
    DEAD_LETTER: "recruitment.dlq"
};

const DATA_DIR = path.join(__dirname, "data");
const TASKS_FILE = path.join(DATA_DIR, "queue_tasks.json");

const RABBITMQ_URL = process.env.RABBITMQ_URL || "amqp://recruitment:recruitment123@127.0.0.1:5672";
const RABBITMQ_HTTP_URL = (process.env.RABBITMQ_HTTP_URL || (process.env.RENDER ? "" : "http://127.0.0.1:15672")).trim().replace(/\/+$/, "");
const RABBITMQ_USER = process.env.RABBITMQ_USER || "recruitment";
const RABBITMQ_PASS = process.env.RABBITMQ_PASS || "recruitment123";
const N8N_DIRECT_RABBITMQ = process.env.N8N_DIRECT_RABBITMQ === "true";

let amqpConnection = null;
let amqpChannel = null;
let brokerMode = "In-Process Async Queue"; // "RabbitMQ (AMQP)" | "RabbitMQ (HTTP API)" | "In-Process Async Queue"
let reconnectTimer = null;
let rabbitIssue = null;

const workerHandlers = new Map();
let callbackHandler = null;
const tasksMap = new Map();
const dlqMessages = [];

function loadTasksFromDisk() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        if (fs.existsSync(TASKS_FILE)) {
            const raw = JSON.parse(fs.readFileSync(TASKS_FILE, "utf8"));
            if (Array.isArray(raw)) {
                raw.slice(0, 100).forEach(t => {
                    if (t && t.taskId) tasksMap.set(t.taskId, t);
                });
            }
        }
    } catch (err) {
        console.warn("[QueueService] Không thể đọc queue_tasks.json:", err.message);
    }
}

function saveTasksToDisk() {
    try {
        if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
        const list = Array.from(tasksMap.values())
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
            .slice(0, 100);
        fs.writeFileSync(TASKS_FILE, JSON.stringify(list, null, 2), "utf8");
    } catch (err) {
        console.warn("[QueueService] Không thể lưu queue_tasks.json:", err.message);
    }
}

loadTasksFromDisk();

function generateTaskId(workflowTag) {
    const rand = Math.random().toString(36).substring(2, 7).toUpperCase();
    return `TASK-${workflowTag}-${Date.now().toString().slice(-6)}-${rand}`;
}

function createTask({ workflow, queue, payload }) {
    const taskId = generateTaskId(workflow);
    const task = {
        taskId,
        workflow,
        queue,
        replyTo: QUEUES.CALLBACK_RESPONSE,
        broker: brokerMode,
        status: "QUEUED", // QUEUED | PROCESSING | COMPLETED | FAILED
        attempts: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        completed_at: null,
        summary: payload?.position || payload?.candidate_name || "Báo cáo chiến lược CHRO",
        result: null,
        error: null
    };
    tasksMap.set(taskId, task);
    saveTasksToDisk();
    return task;
}

function updateTask(taskId, patch) {
    const existing = tasksMap.get(taskId);
    if (!existing) return null;
    const updated = {
        ...existing,
        ...patch,
        updated_at: new Date().toISOString()
    };
    if (patch.status === "COMPLETED" || patch.status === "FAILED") {
        updated.completed_at = updated.completed_at || new Date().toISOString();
    }
    tasksMap.set(taskId, updated);
    saveTasksToDisk();
    return updated;
}

function getTask(taskId) {
    return tasksMap.get(taskId) || null;
}

function listTasks(limit = 30) {
    return Array.from(tasksMap.values())
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .slice(0, limit);
}

// =====================================================================
// KẾT NỐI RABBITMQ (AMQP NATIVE HOẶC HTTP MANAGEMENT FALLBACK)
// =====================================================================
function httpFailure(err) {
    if (!RABBITMQ_HTTP_URL) return "missing_http_url";
    if (err.status) return "http_" + err.status;
    if (err.name === "TimeoutError") return "timeout";
    if (err.cause?.code === "ENOTFOUND") return "dns_failed";
    if (err.cause?.code === "ERR_INVALID_URL") return "invalid_url";
    if (err instanceof SyntaxError) return "invalid_response";
    return "unreachable";
}

function useFallback(err) {
    const issue = httpFailure(err);
    if (issue !== rabbitIssue) console.warn("[QueueService] RabbitMQ HTTP:", issue);
    rabbitIssue = issue;
    brokerMode = "In-Process Async Queue";
    scheduleReconnect();
}

async function ensureRabbitMqQueuesHttp() {
    if (!RABBITMQ_HTTP_URL || RABBITMQ_HTTP_URL.includes("placeholder")) {
        throw new Error("RABBITMQ_HTTP_URL chưa được cấu hình");
    }
    const authHeader = "Basic " + Buffer.from(`${RABBITMQ_USER}:${RABBITMQ_PASS}`).toString("base64");
    const resp = await fetch(`${RABBITMQ_HTTP_URL}/api/overview`, {
        method: "GET",
        headers: { "Authorization": authHeader },
        signal: AbortSignal.timeout(4000)
    });
    if (!resp.ok) {
        throw Object.assign(new Error("RabbitMQ overview"), { status: resp.status });
    }
    const overview = await resp.json();
    if (!overview?.rabbitmq_version) throw new SyntaxError("Invalid RabbitMQ overview");
}

async function publishRabbitMqHttp(queueName, messageObj) {
    const authHeader = "Basic " + Buffer.from(`${RABBITMQ_USER}:${RABBITMQ_PASS}`).toString("base64");
    const resp = await fetch(`${RABBITMQ_HTTP_URL}/api/exchanges/%2F/amq.default/publish`, {
        method: "POST",
        headers: {
            "Authorization": authHeader,
            "Content-Type": "application/json"
        },
        signal: AbortSignal.timeout(3000),
        body: JSON.stringify({
            properties: { delivery_mode: 2, content_type: "application/json" },
            routing_key: queueName,
            payload: JSON.stringify(messageObj),
            payload_encoding: "string"
        })
    });
    if (!resp.ok) throw Object.assign(new Error("RabbitMQ publish"), { status: resp.status });
    return (await resp.json()).routed === true;
}

async function startAmqpConsumers() {
    if (!amqpChannel) return;

    // 1. Luôn bật Consumer cho Callback Queue (Đồng bộ ngược từ n8n / Worker về Backend)
    await amqpChannel.consume(QUEUES.CALLBACK_RESPONSE, async (msg) => {
        if (!msg) return;
        try {
            const parsed = JSON.parse(msg.content.toString("utf8"));
            await processCallbackMessage(parsed);
            amqpChannel.ack(msg);
        } catch (err) {
            console.error("[QueueService] Lỗi xử lý Callback Queue:", err.message);
            amqpChannel.nack(msg, false, false);
        }
    });

    // 2. Nếu n8n chưa bật RabbitMQ Trigger trực tiếp, Backend Worker Bridge sẽ tiêu thụ Request Queues
    if (!N8N_DIRECT_RABBITMQ) {
        const reqQueues = [
            QUEUES.WF1_JOB_POSTING,
            QUEUES.WF2_CV_SCREENING,
            QUEUES.WF3_REPORT,
            QUEUES.WF4_INTERVIEW_SCHEDULING,
            QUEUES.WF5_NOTIFICATION
        ];
        for (const q of reqQueues) {
            await amqpChannel.consume(q, async (msg) => {
                if (!msg) return;
                try {
                    const envelope = JSON.parse(msg.content.toString("utf8"));
                    // Nếu message được đẩy từ Render Cloud (.com) qua RabbitMQ HTTP Bridge -> ghi nhận & ack gọn, tránh chạy trùng 2 lần!
                    if (envelope && envelope.origin === "render-cloud") {
                        console.log(`☁️  [QueueService] Đã nhận & ack message từ Render Cloud tại ${q} (${envelope.task_id})`);
                        amqpChannel.ack(msg);
                        return;
                    }
                    await executeWorkerEnvelope(q, envelope);
                    amqpChannel.ack(msg);
                } catch (err) {
                    console.error(`[QueueService] Worker lỗi tại hàng đợi ${q}:`, err.message);
                    amqpChannel.nack(msg, false, false);
                }
            });
        }
    }
}

async function initQueueBroker() {
    // Bước 1: Thử kết nối RabbitMQ qua AMQP native (amqplib)
    let amqplib = null;
    try {
        amqplib = require("amqplib");
    } catch (_) {
        amqplib = null;
    }

    if (amqplib && (!process.env.RENDER || process.env.RABBITMQ_URL)) {
        try {
            amqpConnection = await amqplib.connect(RABBITMQ_URL, { timeout: 3000 });
            amqpConnection.on("error", (err) => {
                console.warn("[QueueService] Mất kết nối RabbitMQ:", err.message);
                amqpChannel = null;
                brokerMode = "In-Process Async Queue";
            });
            amqpConnection.on("close", () => {
                amqpChannel = null;
                brokerMode = "In-Process Async Queue";
                scheduleReconnect();
            });

            amqpChannel = await amqpConnection.createChannel();
            await amqpChannel.prefetch(3);

            // Khởi tạo Dead Letter Queue + Callback Queue + Request Queues (durable: true)
            await amqpChannel.assertQueue(QUEUES.DEAD_LETTER, { durable: true });
            await amqpChannel.assertQueue(QUEUES.CALLBACK_RESPONSE, { durable: true });

            for (const q of [
                QUEUES.WF1_JOB_POSTING,
                QUEUES.WF2_CV_SCREENING,
                QUEUES.WF3_REPORT,
                QUEUES.WF4_INTERVIEW_SCHEDULING,
                QUEUES.WF5_NOTIFICATION
            ]) {
                await amqpChannel.assertQueue(q, {
                    durable: true,
                    arguments: {
                        "x-dead-letter-exchange": "",
                        "x-dead-letter-routing-key": QUEUES.DEAD_LETTER
                    }
                });
            }

            brokerMode = "RabbitMQ (AMQP)";
            rabbitIssue = null;
            console.log(`✅ [QueueService] Đã kết nối RabbitMQ AMQP thành công! (${RABBITMQ_URL.replace(/:[^:@]+@/, ":***@")})`);
            console.log(`   📬 Request Queues : WF1, WF2, WF3, WF4, WF5`);
            console.log(`   🔄 Callback Queue : ${QUEUES.CALLBACK_RESPONSE}`);
            console.log(`   🛡️  Dead Letter Q  : ${QUEUES.DEAD_LETTER}`);
            await startAmqpConsumers();
            return;
        } catch (err) {
            console.warn("[QueueService] Chưa kết nối được RabbitMQ AMQP:", err.message);
        }
    }

    // Bước 2: Thử RabbitMQ Management HTTP API (nếu container RabbitMQ đang chạy nhưng chưa npm install amqplib)
    try {
        await ensureRabbitMqQueuesHttp();
        brokerMode = "RabbitMQ (HTTP API)";
        rabbitIssue = null;
        console.log(`✅ [QueueService] Đã kết nối RabbitMQ qua Management HTTP API`);
        return;
    } catch (err) {
        useFallback(err);
    }
}

function scheduleReconnect() {
    if (reconnectTimer) return;
    if (process.env.RENDER && !process.env.RABBITMQ_URL && !RABBITMQ_HTTP_URL) return;
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (brokerMode === "In-Process Async Queue") {
            initQueueBroker().catch(() => {});
        }
    }, 30000);
    if (reconnectTimer.unref) reconnectTimer.unref();
}

// =====================================================================
// ĐĂNG KÝ WORKER & CALLBACK HANDLER (REVERSE SYNC)
// =====================================================================
function registerWorker(queueName, handlerFn) {
    workerHandlers.set(queueName, handlerFn);
}

function registerCallbackHandler(fn) {
    callbackHandler = fn;
}

async function publishToQueue(queueName, envelope) {
    if (amqpChannel && brokerMode === "RabbitMQ (AMQP)") {
        amqpChannel.sendToQueue(
            queueName,
            Buffer.from(JSON.stringify(envelope)),
            { persistent: true, contentType: "application/json", correlationId: envelope.task_id }
        );
        return true;
    }

    if (brokerMode === "RabbitMQ (HTTP API)") {
        try {
            return await publishRabbitMqHttp(queueName, envelope);
        } catch (err) {
            useFallback(err);
        }
    }

    return false;
}

async function sendToDeadLetterQueue(queueName, envelope, errorMessage) {
    const dlqItem = {
        ...envelope,
        failed_queue: queueName,
        error: errorMessage,
        failed_at: new Date().toISOString()
    };
    dlqMessages.unshift(dlqItem);
    if (dlqMessages.length > 50) dlqMessages.pop();
    await publishToQueue(QUEUES.DEAD_LETTER, dlqItem);
}

async function processCallbackMessage(message) {
    const taskId = message.task_id || message.taskId;
    if (callbackHandler) {
        const finalResult = await callbackHandler(message);
        if (taskId) {
            updateTask(taskId, {
                status: message.status === "FAILED" ? "FAILED" : "COMPLETED",
                result: finalResult || message.result || message,
                error: message.error || null
            });
        }
        return finalResult;
    }
    if (taskId) {
        updateTask(taskId, {
            status: message.status === "FAILED" ? "FAILED" : "COMPLETED",
            result: message.result || message,
            error: message.error || null
        });
    }
    return message;
}

async function publishCallback(callbackEnvelope) {
    // Đẩy vào Callback Queue trên RabbitMQ để đồng bộ ngược
    const sentToAmqp = amqpChannel && brokerMode === "RabbitMQ (AMQP)"
        ? await publishToQueue(QUEUES.CALLBACK_RESPONSE, callbackEnvelope)
        : false;

    if (!sentToAmqp) {
        // Nếu dùng HTTP API hoặc In-Process, đẩy bản sao sang RabbitMQ HTTP (nếu có) và kích hoạt callback ngay
        if (brokerMode === "RabbitMQ (HTTP API)") {
            publishToQueue(QUEUES.CALLBACK_RESPONSE, callbackEnvelope).catch(() => {});
        }
        setImmediate(() => {
            processCallbackMessage(callbackEnvelope).catch(err =>
                console.error("[QueueService] Lỗi callback bất đồng bộ:", err.message)
            );
        });
    }
}

async function executeWorkerEnvelope(queueName, envelope) {
    const handler = workerHandlers.get(queueName);
    const taskId = envelope.task_id;
    if (!handler) {
        console.warn(`[QueueService] Chưa đăng ký worker cho hàng đợi ${queueName}`);
        return;
    }

    const maxAttempts = 2;
    let lastError = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        updateTask(taskId, { status: "PROCESSING", attempts: attempt });
        try {
            const output = await handler(envelope.payload, { taskId, queueName, attempt });
            await publishCallback({
                task_id: taskId,
                workflow: envelope.workflow,
                source_queue: queueName,
                status: "COMPLETED",
                result: output,
                processed_at: new Date().toISOString()
            });
            return;
        } catch (err) {
            lastError = err;
            console.warn(`[QueueService] Lỗi lần ${attempt}/${maxAttempts} tại ${queueName} (${taskId}):`, err.message);
            if (attempt < maxAttempts) {
                await new Promise(r => setTimeout(r, 1200));
            }
        }
    }

    // Hết lượt retry -> đưa vào Dead Letter Queue (DLQ) & báo lỗi qua Callback Queue
    await sendToDeadLetterQueue(queueName, envelope, lastError?.message || "Unknown Worker Error");
    await publishCallback({
        task_id: taskId,
        workflow: envelope.workflow,
        source_queue: queueName,
        status: "FAILED",
        error: lastError?.message || "Worker xử lý thất bại sau nhiều lần thử lại",
        processed_at: new Date().toISOString()
    });
}

/**
 * Đưa tác vụ vào hàng đợi bất đồng bộ (Producer) -> Trả về ngay task object (< 20ms)
 */
async function enqueueTask({ workflow, queue, payload }) {
    const task = createTask({ workflow, queue, payload });
    const envelope = {
        task_id: task.taskId,
        workflow,
        origin: process.env.RENDER ? "render-cloud" : "local",
        reply_to: QUEUES.CALLBACK_RESPONSE,
        enqueued_at: task.created_at,
        payload
    };

    const publishedToAmqp = amqpChannel && brokerMode === "RabbitMQ (AMQP)"
        ? await publishToQueue(queue, envelope)
        : false;

    if (!publishedToAmqp) {
        if (brokerMode === "RabbitMQ (HTTP API)") {
            publishToQueue(queue, envelope).catch(() => {});
        }
        // Chạy nền hoàn toàn bất đồng bộ (không block HTTP request)
        setImmediate(() => {
            executeWorkerEnvelope(queue, envelope).catch(err =>
                console.error(`[QueueService] Lỗi nền tại ${queue}:`, err.message)
            );
        });
    }

    return task;
}

function getQueueStatus() {
    const tasks = listTasks(50);
    return {
        broker_mode: brokerMode,
        rabbitmq_connected: brokerMode.startsWith("RabbitMQ"),
        rabbitmq_issue: rabbitIssue,
        rabbitmq_retry_scheduled: Boolean(reconnectTimer),
        rabbitmq_management_ui: "http://localhost:15672",
        n8n_direct_rabbitmq: N8N_DIRECT_RABBITMQ,
        queues: QUEUES,
        metrics: {
            total_tracked: tasks.length,
            queued: tasks.filter(t => t.status === "QUEUED").length,
            processing: tasks.filter(t => t.status === "PROCESSING").length,
            completed: tasks.filter(t => t.status === "COMPLETED").length,
            failed: tasks.filter(t => t.status === "FAILED").length,
            dlq_count: dlqMessages.length
        },
        recent_tasks: tasks.slice(0, 15)
    };
}

module.exports = {
    QUEUES,
    initQueueBroker,
    registerWorker,
    registerCallbackHandler,
    enqueueTask,
    processCallbackMessage,
    getTask,
    listTasks,
    updateTask,
    getQueueStatus
};
