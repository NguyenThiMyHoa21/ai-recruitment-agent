#!/bin/bash
set -e
cd "$(dirname "$0")"

rm -f /tmp/rabbit-tunnel-live.log
nohup cloudflared tunnel --protocol http2 --url http://localhost:15672 > /tmp/rabbit-tunnel-live.log 2>&1 &

echo "⏳ Đang xin link công khai cho RabbitMQ (không đụng vào n8n)..."
RABBIT_URL=""
for i in {1..15}; do
    sleep 1
    RABBIT_URL=$(grep -oE 'https://[a-zA-Z0-9-]+\.trycloudflare\.com' /tmp/rabbit-tunnel-live.log 2>/dev/null | grep -v 'api.trycloudflare.com' | head -n 1 || true)
    if [ -n "$RABBIT_URL" ]; then
        break
    fi
done

if [ -z "$RABBIT_URL" ]; then
    echo "❌ Cloudflare đang bận, thử chạy lại lệnh này sau 5 giây nhé!"
    tail -n 5 /tmp/rabbit-tunnel-live.log
    exit 1
fi

echo "=========================================================="
echo "🐰 LINK RABBITMQ ONLINE MỚI: $RABBIT_URL"
echo "=========================================================="
sed -i -E "s|https://[a-zA-Z0-9.-]*\.trycloudflare\.com|$RABBIT_URL|g" backend/queue-service.js
git add backend/queue-service.js
git commit -m "chore(rabbit): update live RabbitMQ tunnel $RABBIT_URL" || true
git branch -f main develop 2>/dev/null || true
git push origin develop:develop || true
git push origin develop:main || true
echo "✅ XONG 100%! Đợi 40 giây rồi mở $RABBIT_URL (hoặc http://localhost:15672)!"
