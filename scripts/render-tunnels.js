const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
require('node:dns').setDefaultResultOrder('ipv4first');

const services = [
    {
        name: 'n8n', variable: 'N8N_URL', port: 5678,
        routes: new Set(['job-posting', 'interview-schedule', 'send-interview-invite',
            'cv-screening-clean', 'generate-recruitment-report', 'update-candidate-status']
            .map(name => 'POST /webhook/' + name))
    },
    {
        name: 'RabbitMQ', variable: 'RABBITMQ_HTTP_URL', port: 15672,
        routes: new Set(['GET /api/overview', 'POST /api/exchanges/%2F/amq.default/publish'])
    }
];

// A browser needs its own private entry link before it can reach the login UI.
// The Render API prefix grants only the enumerated routes, never an admin session.
function bridge(service, prefix, key) {
    const cookie = '__Host-demo=' + key;
    function admin(req) {
        return req.headers.cookie?.split(/; */).includes(cookie);
    }
    function target(req, route) {
        const headers = { ...req.headers, 'x-forwarded-proto': 'https' };
        if (headers.cookie) {
            headers.cookie = headers.cookie.split(/; */).filter(c => !c.startsWith('__Host-demo=')).join('; ');
        }
        delete headers['x-forwarded-for'];
        delete headers['x-forwarded-host'];
        return { hostname: '127.0.0.1', port: service.port, method: req.method, path: route, headers };
    }
    const server = http.createServer((req, res) => {
        if (req.method === 'GET' && req.url === '/open/' + key) {
            res.writeHead(303, {
                'Set-Cookie': cookie + '; Secure; HttpOnly; SameSite=Strict; Path=/; Max-Age=14400',
                'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', Location: '/'
            }).end();
            return;
        }
        const isAdmin = admin(req);
        if (!isAdmin && req.method === 'GET' && req.url === '/') {
            return res.end(service.name + ' - API cho Render');
        }
        const route = isAdmin ? req.url : req.url.slice(prefix.length);
        if (!isAdmin && (!req.url.startsWith(prefix) || !service.routes.has(req.method + ' ' + route))) {
            res.writeHead(404).end();
            return;
        }
        if (!route.startsWith('/') || route.startsWith('//')) return res.writeHead(400).end();
        const upstream = http.request(target(req, route), response => {
            res.writeHead(response.statusCode, { ...response.headers, 'cache-control': 'private, no-store' });
            response.pipe(res);
        });
        upstream.on('error', () => {
            if (res.headersSent) res.destroy();
            else res.writeHead(502).end();
        });
        req.pipe(upstream);
    });
    // n8n streams execution updates to the editor over a WebSocket.
    server.on('upgrade', (req, socket, head) => {
        if (!admin(req) || !req.url.startsWith('/rest/push') ||
            req.headers.origin !== 'https://' + req.headers.host) return socket.destroy();
        const upstream = http.request(target(req, req.url));
        upstream.on('upgrade', (response, peer, data) => {
            socket.write('HTTP/1.1 101 Switching Protocols\r\n');
            for (const [name, value] of Object.entries(response.headers)) {
                socket.write(name + ': ' + value + '\r\n');
            }
            socket.write('\r\n');
            if (head.length) peer.write(head);
            if (data.length) socket.write(data);
            peer.on('error', () => socket.destroy());
            socket.on('close', () => peer.destroy());
            peer.pipe(socket).pipe(peer);
        });
        socket.on('error', () => upstream.destroy());
        upstream.on('response', response => { response.resume(); socket.destroy(); });
        upstream.on('error', () => socket.destroy());
        upstream.end();
    });
    return server;
}

const tunnels = [];
function stop() {
    if (process.exitCode) return;
    process.exitCode = 1;
    for (const child of tunnels) child.kill();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

async function start(service) {
    const prefix = '/' + randomBytes(32).toString('hex');
    const key = randomBytes(32).toString('hex');
    const server = bridge(service, prefix, key);
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const child = spawn('cloudflared', ['tunnel', '--protocol', 'http2', '--url', origin],
        { stdio: ['ignore', 'ignore', 'pipe'] });
    tunnels.push(child);
    let log = '';
    let url;
    let failure = 'Chưa nhận được URL từ cloudflared';
    child.stderr.setEncoding('utf8').on('data', data => {
        log = (log + data).slice(-8192);
        url ||= log.match(/https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/i)?.[0];
        if (data.includes('Registered tunnel connection')) console.log(service.name + ' đã kết nối tới Cloudflare, đang kiểm tra HTTPS...');
    });
    child.on('error', err => { log = err.message; });
    child.on('close', () => {
        server.close();
        if (process.exitCode) return;
        console.error(service.name + ' đã ngắt kết nối. Chạy lại lệnh để tạo link mới.');
        stop();
    });
    // New quick tunnel names can take over a minute to resolve on the laptop.
    const deadline = Date.now() + 120000;
    for (let i = 0; Date.now() < deadline && !process.exitCode; i++) {
        await delay(1000);
        if (/Unauthorized|status (401|403)/i.test(log)) {
            throw new Error('Cloudflare từ chối kết nối ' + service.name + ' (Unauthorized).');
        }
        if (/status 429|too many requests/i.test(log)) {
            throw new Error('Cloudflare giới hạn số lần tạo link. Vui lòng thử lại sau.');
        }
        if (!url) continue;
        try {
            const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error' });
            failure = 'HTTP ' + response.status;
            if (response.ok && await response.text() === service.name + ' - API cho Render') {
                console.log(service.name + ' đã sẵn sàng cho Render.');
                return { setting: service.variable + '=' + url + prefix, ui: url + '/open/' + key };
            }
        } catch (err) {
            failure = err.cause?.code || err.name;
        }
        if (i === 3 || i === 10) console.log(service.name + ' đang chờ tên miền Cloudflare hoạt động...');
    }
    throw new Error('Chưa kết nối được ' + service.name + '. ' +
        (log.includes('ENOENT') ? 'Kiểm tra cài đặt cloudflared.' : failure));
}

function showLinks(links) {
    console.log('Ctrl + click vào link riêng để mở trang đăng nhập. Giữ kín phần sau /open/.');
    services.forEach((service, index) => console.log(service.name + '    ' + links[index]));
}

async function reuseLinks(file, uiFile) {
    if (!fs.existsSync(uiFile)) return false;
    const ui = fs.readFileSync(uiFile, 'utf8').trim().split('\n');
    if (!fs.existsSync(file)) return false;
    const settings = fs.readFileSync(file, 'utf8').split('\n');
    const links = await Promise.all(services.map(async (service, index) => {
        const key = service.variable + '=';
        const value = settings.find(line => line.startsWith(key))?.slice(key.length);
        if (!/^https:\/\/[a-z0-9-]+\.trycloudflare\.com\/[a-f0-9]{64}$/.test(value)) return;
        const origin = new URL(value).origin;
        if (!ui[index]?.startsWith(origin + '/open/') || !/^[a-f0-9]{64}$/.test(ui[index].split('/open/')[1])) return;
        try {
            const response = await fetch(origin, { signal: AbortSignal.timeout(8000), redirect: 'error' });
            if (response.ok && await response.text() === service.name + ' - API cho Render') {
                return true;
            }
        } catch { /* The old tunnel may have stopped. */ }
    }));
    if (!links.every(Boolean)) return false;
    showLinks(ui);
    console.log('Đang dùng lại hai link cũ. Giữ Terminal tạo link ban đầu mở.');
    console.log('Nếu chưa cấu hình Render, dùng hai giá trị trong ' + file);
    return true;
}

async function main() {
    const file = path.join(process.argv[2], 'render.env');
    const web = process.env.RENDER_WEB_URL || process.env.RENDER_EXTERNAL_URL ||
        'https://ai-recruitment-agent-gaan.onrender.com';
    const base = new URL(web);
    if (base.protocol !== 'https:') throw new Error('URL Render cần dùng HTTPS.');
    console.log('Ctrl + click để mở giao diện demo:');
    console.log('Web HR trên Render    ' + base.origin + '/index.html');
    console.log('Kiểm tra hàng đợi     ' + base.origin + '/api/queue/status');
    const uiFile = path.join(process.argv[2], 'demo-links.txt');
    console.log('Cổng ứng viên         ' + base.origin + '/candidate-portal.html');
    try {
        const result = await fetch(base.origin + '/api/health', { signal: AbortSignal.timeout(15000) });
        const health = await result.json();
        if (!result.ok || !health.message?.includes('AI Recruitment Agent')) throw new Error();
        console.log(health.rabbitmq_connected ? 'Render đã kết nối RabbitMQ.' :
            'Render chưa kết nối RabbitMQ. Kiểm tra cấu hình Environment của Render.');
    } catch {
        console.error('Chưa xác minh được web Render. Kiểm tra tại https://dashboard.render.com');
    }
    if (await reuseLinks(file, uiFile)) return;
    console.log('Đang tạo link mới, có thể mất vài phút. Vui lòng giữ Terminal mở.');
    const n8n = await start(services[0]);
    await delay(3000);
    if (process.exitCode) return;
    const rabbit = await start(services[1]);
    if (process.exitCode) return;
    const links = [n8n.ui, rabbit.ui];
    const privateLinks = uiFile + '.' + process.pid;
    fs.writeFileSync(privateLinks, links.join('\n') + '\n', { mode: 0o600, flag: 'wx' });
    fs.renameSync(privateLinks, uiFile);
    showLinks(links);
    const temp = file + '.' + process.pid;
    fs.writeFileSync(temp, [n8n.setting, rabbit.setting, ''].join('\n'), { mode: 0o600, flag: 'wx' });
    fs.renameSync(temp, file);
    console.log('Trong Render → Environment, cập nhật 2 biến từ tệp riêng trên máy: ' + file);
    console.log('Chọn Save and deploy. Giữ Terminal này mở. Ctrl+C để dừng hai kết nối.');
}

if (require.main === module) {
    main().catch(err => {
        console.error(err.message);
        stop();
    });
}
