#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
umask 077
state="${XDG_STATE_HOME:-$HOME/.local/state}/ai-recruitment-agent"
mkdir -p "$state"

ready() {
    curl -fsS --max-time 3 "$1" >/dev/null 2>&1
}

wait_for() {
    for i in {1..60}; do
        if ready "$1"; then return 0; fi
        sleep 1
    done
    echo "Chưa kết nối được $1. $2" >&2
    return 1
}

case "${1:-}" in
    --cloud|--local|"") ;;
    *) echo "Cách chạy: ./run-cloud-tunnel.sh [--cloud|--local]" >&2; exit 2 ;;
esac

echo "Đang kiểm tra MySQL, RabbitMQ và n8n..."
for service in mysql-recruitment rabbitmq-recruitment n8n; do
    if ! docker inspect "$service" >/dev/null 2>&1; then
        name=$service
        if [[ $service == rabbitmq-recruitment ]]; then name=rabbitmq; fi
        docker compose up -d --no-recreate "$name"
    elif [[ $(docker inspect -f '{{.State.Running}}' "$service") != true ]]; then
        docker start "$service"
    fi
done
wait_for http://localhost:5678/healthz "Kiểm tra docker logs n8n."
wait_for http://localhost:15672/ "Kiểm tra docker logs rabbitmq-recruitment."
if ! ready http://localhost:3000/api/health; then
    nohup npm run start:mail-local </dev/null >"$state/backend.log" 2>&1 &
    wait_for http://localhost:3000/api/health "Xem $state/backend.log."
fi

if [[ ${1:-} != --local ]]; then
    command -v cloudflared >/dev/null || { echo "Thiếu cloudflared trên máy."; exit 1; }
    echo "Đang kiểm tra hai kết nối Cloudflare cho Render..."
    exec node scripts/render-tunnels.js "$state"
fi

echo "Ctrl + click để mở trên laptop:"
echo "Web HR     http://localhost:3000/index.html"
echo "n8n        http://localhost:5678"
echo "RabbitMQ   http://localhost:15672"
web="${RENDER_WEB_URL:-${RENDER_EXTERNAL_URL:-}}"
if [[ -n "$web" ]]; then
    echo "Web Render ${web%/}/index.html"
    if ! curl -fsS --max-time 12 "${web%/}/api/health" 2>/dev/null | grep -q 'AI Recruitment Agent'; then
        echo "Chưa xác minh được web Render. Kiểm tra lại sau khi dịch vụ khởi động."
    fi
else
    echo "Lấy URL web tại https://dashboard.render.com (chọn Web Service của dự án)."
fi

echo "Để kết nối Cloudflare cho Render, chạy ./run-cloud-tunnel.sh"
