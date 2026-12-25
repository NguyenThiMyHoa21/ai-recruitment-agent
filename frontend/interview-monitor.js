const apiBase = '/api/proctoring/demo';
const byId = id => document.getElementById(id);
const formatTime = value => new Date(value).toLocaleTimeString('vi-VN');

async function request(path, token, body, { keepalive = false } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${apiBase}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
    keepalive,
    signal: AbortSignal.timeout(8000)
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data.message || 'Không thể kết nối phòng phỏng vấn.');
    error.status = response.status;
    throw error;
  }
  return data;
}

function connectCopy(button, input) {
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(input.value);
      const label = button.textContent;
      button.textContent = 'Đã sao chép';
      button.disabled = true;
      setTimeout(() => {
        button.textContent = label;
        button.disabled = false;
      }, 1500);
    } catch {
      input.hidden = false;
      input.select();
    }
  });
}

function startHrMonitor() {
  const form = byId('room-form');
  const status = byId('room-status');
  const invite = byId('invite-panel');
  const link = byId('room-link');
  let generation = 0;
  let pollTimer;

  const query = new URLSearchParams(location.search);
  const singleCamera = query.get('mode') === 'ai';
  form.elements.candidate.value = query.get('candidate') || '';
  if (singleCamera) {
    form.elements.candidate.readOnly = Boolean(query.get('candidate'));
    byId('back-frame').closest('section').hidden = true;
    byId('open-room').hidden = true;
    document.querySelector('.feeds').classList.add('single-camera');
  }
  function updateLinks() {
    const id = form.elements.candidate.value;
    byId('go-report').href = id ? 'interview-report.html?candidate=' + encodeURIComponent(id) + '&schedule=1' : 'interview-management.html';
    byId('room-title').textContent = (id ? 'Hồ sơ #' + id + ' · ' : '') + 'Với phòng AI, chọn “Xem phiên gần nhất” khi ứng viên đã vào phòng.';
  }
  updateLinks();
  form.elements.candidate.addEventListener('input', () => {
    clearTimeout(pollTimer);
    generation++;
    renderRoom(null);
    updateLinks();
    status.textContent = '';
    invite.hidden = true;
    link.value = '';
  });
  connectCopy(byId('copy-room-link'), link);

  function renderRoom(room) {
    if (room) form.elements.candidate.value = room.candidate_id;
    if (room) byId('room-title').textContent = `${room.candidate_name} · ${room.position}`;
    for (const camera of ['front', 'back']) {
      const feed = room?.[camera];
      byId(camera + '-status').dataset.live = Boolean(feed?.connected);
      const frame = byId(`${camera}-frame`);
      if (feed?.image) {
        if (frame.getAttribute('src') !== feed.image) frame.src = feed.image;
        frame.hidden = false;
      } else {
        frame.hidden = true;
        frame.removeAttribute('src');
      }
      const label = feed?.connected ? 'Đang nhận ảnh' : feed?.last_seen ? 'Đã ngừng nhận ảnh' : 'Chưa kết nối';
      byId(`${camera}-status`).textContent = feed?.last_seen ? `${label} · ${formatTime(feed.last_seen)}` : label;
    }

    const events = room?.events || [];
    byId('empty-events').hidden = events.length > 0;
    byId('event-list').replaceChildren(...events.map(event => {
      const item = document.createElement('li');
      const time = document.createElement('time');
      time.dateTime = event.timestamp;
      time.textContent = formatTime(event.timestamp);
      item.append(time, event.message);
      return item;
    }));
  }

  async function poll(path, key, current) {
    if (current !== generation) return;
    try {
      const { room } = await request(path, key);
      if (current !== generation) return;
      renderRoom(room);
      const labels = { IN_PROGRESS: 'Phiên đang mở', COMPLETED: 'Phiên đã kết thúc', EXPIRED: 'Phiên đã hết hạn' };
      status.textContent = room ? labels[room.status] : 'Ứng viên chưa có phiên giám sát.';
      status.dataset.state = room ? 'success' : '';
      if (room && room.status !== 'IN_PROGRESS') {
        invite.hidden = true;
        return;
      }
    } catch (error) {
      if (current !== generation) return;
      status.textContent = error.message;
      status.dataset.state = 'error';
      if (error.status === 401 || error.status === 503) return;
    }
    pollTimer = setTimeout(() => poll(path, key, current), singleCamera ? 350 : 2000);
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    clearTimeout(pollTimer);
    const current = ++generation;
    const key = form.elements.key.value.trim();
    const path = `/candidates/${encodeURIComponent(form.elements.candidate.value)}`;
    const reviewOnly = event.submitter === byId('review-room');
    const buttons = [byId('open-room'), byId('review-room')];
    buttons.forEach(button => { button.disabled = true; });
    invite.hidden = true;
    link.value = '';
    renderRoom(null);
    status.dataset.state = '';
    status.textContent = 'Đang kết nối…';
    try {
      if (!reviewOnly) {
        const { room, token } = await request(path, key, {});
        const url = new URL('interview-camera.html', location.href);
        url.hash = new URLSearchParams({ room: room.session_id, camera: 'front', token }).toString();
        link.value = url.href;
        invite.hidden = false;
      }
      await poll(path, key, current);
    } catch (error) {
      status.dataset.state = 'error';
      status.textContent = error.message;
    } finally {
      buttons.forEach(button => { button.disabled = false; });
    }
  });

  window.addEventListener('pagehide', () => {
    generation++;
    clearTimeout(pollTimer);
  });
}

async function startCameraPage(interview = null) {
  const params = interview || new URLSearchParams(location.hash.slice(1));
  const token = params.get('token');
  const room = params.get('room');
  const camera = params.get('camera');
  if (!token || !room || !['front', 'back'].includes(camera)) return;

  const isFront = camera === 'front';
  const path = `/rooms/${encodeURIComponent(room)}`;
  const status = byId('camera-status');
  const preview = byId('preview');
  const start = byId('start-camera');
  const stop = byId('stop-camera');
  const finish = byId('finish-room');
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  let stream = null;
  let ended = false;
  let frameTimer;
  let roomTimer;

  byId('camera-title').textContent = isFront ? 'Camera trước · Laptop' : 'Camera sau · Điện thoại';
  byId('camera-description').textContent = isFront
    ? 'Khi bật camera, HR sẽ nhận ảnh định kỳ và sự kiện khi bạn rời tab phỏng vấn.'
    : 'Bật camera sau rồi giữ trang này mở trong buổi phỏng vấn.';

  function stopCamera() {
    clearTimeout(frameTimer);
    stream?.getTracks().forEach(track => track.stop());
    interview?.disconnected();
    stream = null;
    preview.srcObject = null;
    start.disabled = ended || !navigator.mediaDevices?.getUserMedia;
    stop.disabled = true;
  }

  function endRoom(message) {
    ended = true;
    stopCamera();
    clearTimeout(roomTimer);
    finish.disabled = true;
    byId('pair-panel').hidden = true;
    status.textContent = message;
  }

  async function uploadFrame(activeStream) {
    if (stream !== activeStream) return;
    try {
      if (preview.videoWidth > 0) {
        canvas.width = Math.min(preview.videoWidth, interview ? 384 : 480);
        canvas.height = Math.round(preview.videoHeight * canvas.width / preview.videoWidth);
        context.drawImage(preview, 0, 0, canvas.width, canvas.height);
        await request(`${path}/frames`, token, { image: canvas.toDataURL('image/jpeg', interview ? 0.58 : 0.65) });
        if (stream === activeStream) status.textContent = 'Đang gửi ảnh cho HR';
      }
    } catch (error) {
      if (stream !== activeStream) return;
      if (error.status === 403 || error.status === 410 || error.status === 503) {
        endRoom(error.message);
        return;
      }
      status.textContent = 'Gián đoạn kết nối. Đang thử lại…';
    }
    if (stream === activeStream) frameTimer = setTimeout(() => uploadFrame(activeStream), interview ? 350 : 2000);
  }

  start.disabled = !navigator.mediaDevices?.getUserMedia;
  if (start.disabled) status.textContent = 'Camera cần trang HTTPS. Trên laptop có thể dùng localhost để thử.';

  start.addEventListener('click', async () => {
    start.disabled = true;
    status.textContent = 'Đang mở camera…';
    try {
      const video = { width: { ideal: 640 } };
      if (!isFront) video.facingMode = { exact: 'environment' };
      const activeStream = await navigator.mediaDevices.getUserMedia({ video, audio: Boolean(interview) });
      if (ended) {
        activeStream.getTracks().forEach(track => track.stop());
        return;
      }
      stream = activeStream;
      preview.srcObject = activeStream;
      for (const track of activeStream.getTracks()) {
        track.addEventListener('ended', () => {
          if (stream !== activeStream) return;
          stopCamera();
          status.textContent = (track.kind === 'audio' ? 'Micro' : 'Camera') + ' đã ngắt. Hãy bật lại để tiếp tục.';
        });
      }
      await preview.play();
      interview?.connected(activeStream);
      uploadFrame(activeStream);
      if (stream === activeStream) stop.disabled = false;
    } catch (error) {
      if (ended) return;
      stopCamera();
      status.textContent = error.name === 'NotAllowedError'
        ? 'Trình duyệt chưa cấp quyền camera. Hãy kiểm tra quyền của trang và thử lại.'
        : 'Không mở được camera này. Hãy kiểm tra thiết bị và thử lại.';
    }
  });

  stop.addEventListener('click', () => {
    stopCamera();
    status.textContent = 'Camera đã tắt';
  });
  window.addEventListener('pagehide', () => {
    stopCamera();
    clearTimeout(roomTimer);
  });
  window.addEventListener('pageshow', event => {
    if (event.persisted) location.reload();
  });

  if (!isFront) return;

  document.addEventListener('visibilitychange', () => {
    if ((!stream && !interview) || ended || !document.hidden) return;
    request(`${path}/events`, token, {}, { keepalive: true }).catch(() => {});
  });

  if (interview) {
    byId('camera-title').textContent = 'Phỏng vấn AI';
    byId('camera-description').textContent = 'Bật camera và micro để ghi hình từng câu trả lời.';
    interview.end = endRoom;
    start.click();
    return;
  }
  const pairStatus = byId('pair-status');
  const phoneLink = byId('phone-link');
  const copy = byId('copy-phone-link');
  byId('pair-panel').hidden = false;
  byId('local-tip').hidden = !['localhost','127.0.0.1','[::1]'].includes(location.hostname);
  connectCopy(copy, phoneLink);

  async function pollRoom() {
    if (ended) return;
    try {
      const { room: info } = await request(path, token);
      if (ended) return;
      const back = info.back;
      pairStatus.textContent = back.connected ? 'Camera sau đã kết nối' : 'Đang chờ ảnh từ điện thoại';
    } catch (error) {
      if (error.status === 403 || error.status === 410 || error.status === 503) {
        endRoom(error.message);
        return;
      }
      pairStatus.textContent = 'Không đọc được trạng thái camera sau. Đang thử lại…';
    }
    if (!ended) roomTimer = setTimeout(pollRoom, 2500);
  }

  finish.addEventListener('click', async () => {
    finish.disabled = true;
    try {
      await request(`${path}/finish`, token, {});
      endRoom('Đã kết thúc phiên phỏng vấn.');
    } catch (error) {
      if (ended) return;
      finish.disabled = false;
      status.textContent = error.message;
    }
  });

  try {
    const paired = await request(`${path}/pair`, token, { origin: location.origin });
    phoneLink.value = paired.url;
    byId('pair-qr').src = paired.qr;
    byId('pair-qr').hidden = false;
    copy.disabled = false;
    finish.hidden = false;
    pollRoom();
  } catch (error) {
    endRoom(error.message);
  }
}

if (document.body.dataset.page === 'hr') startHrMonitor();
else if (new URLSearchParams(location.hash.slice(1)).has('room')) startCameraPage();
else setupAiInterview(startCameraPage);
