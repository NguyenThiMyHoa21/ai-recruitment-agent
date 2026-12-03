const zlib = require("zlib");

/**
 * Tầng Bóc Tách CV PDF Phía Server (Server-side PDF Parser & OCR Fallback)
 * - Layer 1: Kiểm tra magic bytes (%PDF-) & bóc tách text trực tiếp từ stream nén (FlateDecode / Tj / TJ)
 * - Layer 2: Nếu dùng thư viện pdf-parse (nếu có cài), ưu tiên dùng trước
 * - Layer 3: Nếu là PDF dạng ảnh scan / Canva (không có text layer), tự động gọi Gemini Multimodal OCR (nếu có GEMINI_API_KEY)
 */

function decodePdfLiteralString(raw) {
    let out = "";
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === "\\" && i + 1 < raw.length) {
            const next = raw[i + 1];
            if (next === "n") { out += "\n"; i++; }
            else if (next === "r") { out += "\r"; i++; }
            else if (next === "t") { out += "\t"; i++; }
            else if (next === "(" || next === ")" || next === "\\") { out += next; i++; }
            else if (/[0-7]/.test(next)) {
                let oct = next;
                let j = i + 2;
                while (j < raw.length && oct.length < 3 && /[0-7]/.test(raw[j])) {
                    oct += raw[j++];
                }
                out += String.fromCharCode(parseInt(oct, 8));
                i = j - 1;
            } else {
                out += next;
                i++;
            }
        } else {
            out += ch;
        }
    }
    return out;
}

function extractTextOperatorsFromStream(streamText) {
    const pieces = [];
    // Khớp các mảng TJ: [(text) -20 (text)] TJ
    const tjArrayRegex = /\[((?:[^\]\\]|\\.)*)\]\s*TJ/g;
    let m;
    while ((m = tjArrayRegex.exec(streamText)) !== null) {
        const inner = m[1];
        const strRegex = /\(((?:[^()\\]|\\.)*)\)/g;
        let sm;
        let line = "";
        while ((sm = strRegex.exec(inner)) !== null) {
            line += decodePdfLiteralString(sm[1]);
        }
        if (line.trim()) pieces.push(line);
    }

    // Khớp các toán tử Tj đơn: (text) Tj
    const tjSingleRegex = /\(((?:[^()\\]|\\.)*)\)\s*Tj/g;
    while ((m = tjSingleRegex.exec(streamText)) !== null) {
        const txt = decodePdfLiteralString(m[1]).trim();
        if (txt) pieces.push(txt);
    }

    return pieces.join(" ");
}

function nativeExtractPdfText(buffer) {
    const latin1 = buffer.toString("latin1");
    const pageMatches = latin1.match(/\/Type\s*\/Page\b/g);
    const pagesDetected = pageMatches ? pageMatches.length : 1;

    const extractedChunks = [];
    const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
    let match;

    while ((match = streamRegex.exec(latin1)) !== null) {
        const rawStream = Buffer.from(match[1], "latin1");
        let content = "";
        try {
            const inflated = zlib.inflateSync(rawStream);
            content = inflated.toString("utf8");
        } catch (_) {
            try {
                const inflatedRaw = zlib.inflateRawSync(rawStream);
                content = inflatedRaw.toString("utf8");
            } catch (__) {
                content = rawStream.toString("latin1");
            }
        }

        if (content.includes("Tj") || content.includes("TJ")) {
            const txt = extractTextOperatorsFromStream(content);
            if (txt && txt.trim().length > 0) {
                extractedChunks.push(txt.trim());
            }
        }
    }

    const cleaned = extractedChunks
        .join("\n")
        .replace(/[^\x20-\x7E\u00C0-\u1EF9\n\r\t]/g, " ")
        .replace(/[ \t]{2,}/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();

    return { text: cleaned, pagesDetected };
}

async function ocrPdfWithGemini(base64Pdf) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) return null;

    const model = process.env.GEMINI_OCR_MODEL || "gemini-2.0-flash";
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const resp = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(25000),
        body: JSON.stringify({
            contents: [{
                parts: [
                    {
                        text: "Hãy trích xuất toàn bộ nội dung văn bản (OCR) từ tệp CV PDF này bằng tiếng Việt/Anh nguyên bản, giữ nguyên thông tin họ tên, email, kỹ năng, kinh nghiệm làm việc và học vấn. Chỉ trả về nội dung văn bản trích xuất."
                    },
                    {
                        inline_data: {
                            mime_type: "application/pdf",
                            data: base64Pdf
                        }
                    }
                ]
            }]
        })
    });

    if (!resp.ok) {
        throw new Error(`Gemini OCR HTTP ${resp.status}`);
    }
    const data = await resp.json();
    const ocrText = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("\n").trim();
    return ocrText || null;
}

async function parsePdfBase64(base64Input, fileName = "cv.pdf") {
    const cleanBase64 = String(base64Input || "").replace(/^data:application\/pdf;base64,/i, "").trim();
    if (!cleanBase64) {
        return {
            success: false,
            error: "Thiếu dữ liệu PDF (base64)",
            parse_method: "none"
        };
    }

    const buffer = Buffer.from(cleanBase64, "base64");
    const header = buffer.slice(0, 5).toString("ascii");
    if (header !== "%PDF-") {
        return {
            success: false,
            error: "Tệp không đúng định dạng PDF hợp lệ (không có header %PDF-).",
            parse_method: "validation_failed"
        };
    }

    // 1. Thử thư viện pdf-parse nếu được cài đặt trong môi trường
    try {
        const pdfParse = require("pdf-parse");
        const parsed = await pdfParse(buffer);
        if (parsed && parsed.text && parsed.text.trim().length >= 30) {
            return {
                success: true,
                file_name: fileName,
                text: parsed.text.trim(),
                pages_detected: parsed.numpages || 1,
                char_count: parsed.text.trim().length,
                is_scanned_pdf: false,
                parse_method: "server-pdf-parse"
            };
        }
    } catch (_) {
        // Bỏ qua nếu chưa cài pdf-parse, chuyển sang bộ trích xuất native
    }

    // 2. Bộ trích xuất PDF native bằng Node.js zlib (không cần thư viện ngoài)
    const nativeRes = nativeExtractPdfText(buffer);
    if (nativeRes.text && nativeRes.text.length >= 30) {
        return {
            success: true,
            file_name: fileName,
            text: nativeRes.text,
            pages_detected: nativeRes.pagesDetected,
            char_count: nativeRes.text.length,
            is_scanned_pdf: false,
            parse_method: "server-native-pdf-stream"
        };
    }

    // 3. Nếu là PDF dạng ảnh scan / Canva -> thử Gemini Multimodal OCR
    try {
        const ocrText = await ocrPdfWithGemini(cleanBase64);
        if (ocrText && ocrText.length >= 20) {
            return {
                success: true,
                file_name: fileName,
                text: ocrText,
                pages_detected: nativeRes.pagesDetected,
                char_count: ocrText.length,
                is_scanned_pdf: true,
                parse_method: "server-gemini-multimodal-ocr"
            };
        }
    } catch (ocrErr) {
        console.warn("[PDFParser] Gemini OCR fallback không khả dụng:", ocrErr.message);
    }

    return {
        success: true,
        file_name: fileName,
        text: nativeRes.text || "",
        pages_detected: nativeRes.pagesDetected,
        char_count: (nativeRes.text || "").length,
        is_scanned_pdf: true,
        parse_method: "scanned-pdf-detected",
        warning: "Phát hiện tệp PDF dạng ảnh scan / Canva chưa có lớp văn bản nhúng. Vui lòng dán bổ sung nội dung kỹ năng hoặc cấu hình GEMINI_API_KEY để bật OCR tự động."
    };
}

module.exports = {
    parsePdfBase64
};
