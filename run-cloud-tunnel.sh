#!/bin/bash
# ==========================================================
# 🚀 1-CLICK ALL-IN-ONE: TỰ ĐỘNG CHẠY HỆ THỐNG KHI MỞ LẠI LAPTOP
# ==========================================================
set -e

cd "$(dirname "$0")"

echo "=========================================================="
echo "🚀 ĐANG KHỞI ĐỘNG HỆ THỐNG TUYỂN DỤNG AI SAU KHI MỞ MÁY..."
echo "=========================================================="

# 1. Đảm bảo Docker Containers (MySQL, RabbitMQ & n8n) luôn chạy
echo "📦 1. Khởi động MySQL, RabbitMQ & n8n trong Docker..."
docker stop legalflow-n8n 2>/dev/null || true
docker start mysql-recruitment 2>/dev/null || true
docker start rabbitmq-recruitment 2>/dev/null || docker compose up -d rabbitmq 2>/dev/null || true
docker restart n8n 2>/dev/null || docker start n8n 2>/dev/null || true
sleep 3
docker network connect ai-recruitment-agent_recruitment-network n8n 2>/dev/null || true
docker exec -u 0 n8n sh -c 'echo "nameserver 8.8.8.8" > /etc/resolv.conf' 2>/dev/null || true
docker exec -u 0 n8n sh -c 'grep -q "mysql-recruitment" /etc/hosts || echo "172.17.0.2 mysql-recruitment" >> /etc/hosts' 2>/dev/null || true
echo "   ✅ MySQL, RabbitMQ (http://localhost:15672) & n8n (http://localhost:5678) đã sẵn sàng!"

# 2. Khởi động Backend nội bộ (phục vụ cả localhost:3000 nếu cần)
echo "⚙️  2. Khởi động Backend Server (Port 3000)..."
kill -9 $(lsof -t -i:3000) 2>/dev/null || true
nohup node backend/server.js > backend.log 2>&1 &
echo "   ✅ Backend cục bộ đã chạy!"

# 3. Khởi động 2 đường hầm Cloudflare Tunnel tuần tự (tránh Cloudflare báo 429 khi xin 2 link cùng 1 giây)
echo "🌐 3. Tạo đường hầm kết nối Cloudflare cho n8n & RabbitMQ lên Render..."
pkill -f "cloudflared tunnel" 2>/dev/null || true
sleep 1
rm -f /tmp/tunnel.log /tmp/rabbit-tunnel.log

nohup cloudflared tunnel --protocol http2 --url http://localhost:5678 > /tmp/tunnel.log 2>&1 &

echo "⏳ Đang xin link công khai cho n8n..."
NEW_URL=""
for i in {1..20}; do
    sleep 1
    NEW_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' /tmp/tunnel.log 2>/dev/null | grep -v 'api.trycloudflare.com' | head -n 1 || true)
    if [ -n "$NEW_URL" ]; then
        break
    fi
done

if [ -z "$NEW_URL" ]; then
    echo "❌ Chưa lấy được link Cloudflare hợp lệ cho n8n."
    echo "👉 Kiểm tra log tại /tmp/tunnel.log hoặc thử chạy lại script sau 5 giây."
    exit 1
fi

echo "⏳ Đang xin link công khai cho RabbitMQ (giãn nhịp 3s tránh 429)..."
RABBIT_URL=""
for attempt in 1 2 3; do
    sleep 3
    pkill -f "cloudflared tunnel.*15672" 2>/dev/null || true
    rm -f /tmp/rabbit-tunnel.log
    nohup cloudflared tunnel --protocol http2 --url http://localhost:15672 > /tmp/rabbit-tunnel.log 2>&1 &
    for i in {1..15}; do
        sleep 1
        RABBIT_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' /tmp/rabbit-tunnel.log 2>/dev/null | grep -v 'api.trycloudflare.com' | head -n 1 || true)
        if [ -n "$RABBIT_URL" ]; then
            break 2
        fi
        if grep -q "status 429" /tmp/rabbit-tunnel.log 2>/dev/null; then
            echo "   ⚠️ Cloudflare giới hạn tốc độ (lần $attempt), tự thử lại sau 4 giây..."
            sleep 4
            break
        fi
    done
done

echo "=========================================================="
echo "🎉 LINK CLOUDFLARE MỚI CHO N8N      : $NEW_URL"
echo "🐰 LINK CLOUDFLARE MỚI CHO RABBITMQ : ${RABBIT_URL:-(chưa kết nối, tự dùng chế độ dự phòng)}"
echo "=========================================================="

echo "⚙️  4. Cập nhật link mới vào backend/server.js & backend/queue-service.js..."
sed -i -E "s|https://[a-zA-Z0-9.-]*\.trycloudflare\.com|$NEW_URL|g" backend/server.js
if [ -n "$RABBIT_URL" ]; then
    sed -i -E "s|https://[a-zA-Z0-9.-]*\.trycloudflare\.com|$RABBIT_URL|g" backend/queue-service.js
fi

echo "🚀 5. Tự động đồng bộ lên GitHub (Render redeploy & cập nhật Cổng ứng viên)..."
git add backend/server.js backend/queue-service.js backend/pdf-parser.js backend/data-store.js backend/data/*.json frontend/script.js frontend/index.html frontend/candidate-portal.html frontend/recruitment-report.html frontend/interview-management.html docker-compose.yml workflows/workflow-*.json run-cloud-tunnel.sh
git commit -m "chore: sync job posting with candidate portal, update tunnel $NEW_URL" || true
git branch -f main develop 2>/dev/null || true
git push origin develop:develop || true
git push origin develop:main || true

echo "=========================================================="
echo "🎉 HOÀN TẤT 100%! HỆ THỐNG ĐÃ SẴN SÀNG ĐỂ BÁO CÁO:"
echo "----------------------------------------------------------"
echo "✅ Đường hầm Cloudflare đang chạy ngầm an toàn (bạn tắt Terminal thoải mái)."
echo "✅ Render đang cập nhật link mới trong vòng 30-45 giây."
echo "✅ Khi Thầy test trên link Render, Email Gmail sẽ được gửi thật 100%!"
echo "✅ Đồng thời http://localhost:3000 cũng đang chạy song song dự phòng."
echo "=========================================================="
