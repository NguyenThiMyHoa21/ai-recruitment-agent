const fs = require("fs");
const path = require("path");
const { randomBytes } = require("crypto");

const localFile = path.join(__dirname, "data", ".hr-demo-key");
let localKey;

function configuredKey() {
    if (process.env.PROCTORING_DEMO_KEY !== undefined) return process.env.PROCTORING_DEMO_KEY;
    if (process.env.NODE_ENV === "production" || process.env.RENDER) return "";
    if (localKey) return localKey;
    try {
        fs.mkdirSync(path.dirname(localFile), { recursive: true });
        if (!fs.existsSync(localFile)) {
            try {
                fs.writeFileSync(localFile, randomBytes(18).toString("base64url"), { flag: "wx", mode: 0o600 });
            } catch (error) {
                if (error.code !== "EEXIST") throw error;
            }
        }
        localKey = fs.readFileSync(localFile, "utf8").trim();
        return localKey;
    } catch (error) {
        console.warn("Không thể đọc mã HR trên máy:", error.code);
        return "";
    }
}

if (require.main === module) {
    const key = configuredKey();
    if (key.length < 16) {
        console.error("Cần đặt PROCTORING_DEMO_KEY có ít nhất 16 ký tự trên backend.");
        process.exitCode = 1;
    } else {
        console.log("Mã HR dùng cho môi trường này (chỉ nhập trên trang HR):", key);
    }
}

module.exports = configuredKey;
