function setupAiInterview(startCamera) {
  const el = id => document.getElementById(id);
  const params = new URLSearchParams(location.hash.slice(1));
  const id = params.get('interview');
  const key = params.get('token');
  const status = el('ai-status');
  const form = el('question-form');
  const send = el('send-answer');
  const finish = el('submit-ai');
  const layout = document.querySelector('.camera-layout');
  el('stop-camera').textContent = 'Dừng ghi và tắt camera';
  el('start-camera').textContent = 'Bật lại camera và mic';
  layout.hidden = true;
  layout.classList.add('single-camera');
  el('ai-panel').hidden = false;
  el('camera-title').textContent = 'Phỏng vấn AI';
  el('camera-description').textContent = 'Câu hỏi được chọn theo vị trí ứng tuyển và câu trả lời trước đó.';
  if (!id || !key) {
    el('invitation').hidden = false;
    el('invitation').onsubmit = event => {
      event.preventDefault();
      const url = new URL(el('invite-url').value);
      const hash = new URLSearchParams(url.hash.slice(1));
      if (url.origin !== location.origin || !hash.has('interview') || !hash.has('token')) {
        status.textContent = 'Hãy dùng liên kết mời đầy đủ của trang này.';
        return;
      }
      location.hash = url.hash;
      location.reload();
    };
    return;
  }

  async function post(action, body) {
    const video = body instanceof Blob;
    const response = await fetch('/api/interviews/ai/session/' + encodeURIComponent(id) + '/' + action, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': video ? 'video/webm' : 'application/json' },
      body: video ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(60000)
    });
    if (response.status === 413) throw new Error('Video quá lớn, hãy ghi lại câu này ngắn hơn.');
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || 'Không thể lưu. Vui lòng thử lại.');
    return data;
  }

  const Speech = window.SpeechRecognition || window.webkitSpeechRecognition;
  window.speechSynthesis?.getVoices();
  const read = el('read');
  const state = el('voice-state');
  const note = el('voice-note');
  const badge = el('voice-label');
  let progress, stream, recording, speechTimer, utterance, audio, audioUrl, speechRequest;
  let sending = false;
  let restartQuestion = false;
  const context = new URLSearchParams();

  function stopReading() {
    clearTimeout(speechTimer);
    speechRequest?.abort();
    speechRequest = null;
    if (audio) {
      audio.onended = audio.onerror = null;
      audio.pause();
      URL.revokeObjectURL(audioUrl);
      audio = null;
    }
    if (!utterance) return;
    utterance.onend = utterance.onerror = null;
    utterance = null;
    window.speechSynthesis.cancel();
  }

  function transcribe(take) {
    if (!Speech) return;
    // Transcription is optional. The WebM is the original answer.
    try {
      const recognition = new Speech();
      recognition.lang = 'vi-VN';
      recognition.continuous = true;
      recognition.interimResults = true;
      take.speechDone = new Promise(resolve => { take.resolveSpeech = resolve; });
      recognition.onresult = event => {
        if (recording !== take) return;
        const text = Array.from(event.results, result => result[0].transcript).join(' ');
        take.text = [take.previousText, text].filter(Boolean).join(' ').trim().slice(0, 4000);
      };
      recognition.onerror = event => { take.speechError = event.error; };
      recognition.onend = () => {
        take.recognition = null;
        if (recording === take && !take.stopping && !take.speechError && stream?.active) {
          try {
            recognition.start();
            take.recognition = recognition;
            take.previousText = take.text;
            return;
          } catch { /* The server may transcribe the saved recording. */ }
        }
        take.resolveSpeech?.();
      };
      recognition.start();
      take.recognition = recognition;
    } catch {
      take.recognition = null;
      take.resolveSpeech?.();
    }
  }

  function stopRecording() {
    const take = recording;
    if (!take || take.recorder.state === 'inactive') return;
    take.stopping = true;
    clearInterval(take.timer);
    take.recorder.stop();
    take.recognition?.stop();
    badge.dataset.recording = 'false';
  }

  function record() {
    stopReading();
    if (!stream?.active || recording || sending || !progress.question) return;
    read.hidden = true;
    const chunks = [];
    const recorder = new MediaRecorder(stream, {
      mimeType: 'video/webm', videoBitsPerSecond: 640000, audioBitsPerSecond: 64000
    });
    const take = { recorder, text: '' };
    take.video = new Promise(resolve => {
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
      recorder.onstop = () => {
        clearInterval(take.timer);
        take.recognition?.stop();
        resolve(new Blob(chunks, { type: 'video/webm' }));
        if (!sending && recording === take) {
          state.textContent = 'Đã dừng ghi';
          badge.dataset.recording = 'false';
          note.textContent = 'Bấm Trả lời xong để gửi phần đã ghi.';
          send.disabled = false;
        }
      };
    });
    recorder.start(1000);
    recording = take;
    transcribe(take);
    send.disabled = false;
    badge.dataset.recording = 'true';
    state.textContent = 'Đang ghi';
    status.textContent = '';
    note.textContent = 'Bạn hãy nói trực tiếp vào micro. Bản ghi sẽ tự gửi khi hết giờ.';
    const deadline = Date.now() + 120000;
    take.timer = setInterval(() => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      el('countdown').textContent = new Date(seconds * 1000).toISOString().slice(14, 19);
      if (seconds <= 0) form.requestSubmit();
    }, 1000);
  }

  async function ask() {
    if (!stream || sending || recording || !progress.question) return;
    const controller = new AbortController();
    speechRequest?.abort();
    speechRequest = controller;
    state.textContent = 'Đang chuẩn bị giọng đọc tiếng Việt';
    note.textContent = 'Khi thấy “Đang ghi”, hãy bắt đầu trả lời.';
    read.hidden = false;
    read.onclick = record;
    speechTimer = setTimeout(record, 28000);
    try {
      const response = await fetch('/api/interviews/ai/session/' + encodeURIComponent(id) + '/question-audio/' + progress.index, {
        headers: { Authorization: 'Bearer ' + key }, signal: controller.signal
      });
      if (response.ok) {
        const wav = await response.blob();
        if (controller.signal.aborted) return;
        audioUrl = URL.createObjectURL(wav);
        audio = new Audio(audioUrl);
        audio.onended = audio.onerror = record;
        state.textContent = 'VieNeu đang đọc câu hỏi';
        clearTimeout(speechTimer);
        speechTimer = setTimeout(record, 45000);
        await audio.play();
        return;
      }
    } catch {
      if (controller.signal.aborted) return;
    }
    if (controller.signal.aborted) return;
    clearTimeout(speechTimer);
    if (audio) {
      audio.onended = audio.onerror = null;
      audio.pause();
      URL.revokeObjectURL(audioUrl);
      audio = null;
    }
    const voices = window.speechSynthesis?.getVoices() || [];
    const vietnamese = voices.find(voice => voice.lang.toLowerCase() === 'vi-vn')
      || voices.find(voice => /^vi(?:[-_]|$)/i.test(voice.lang));
    if (!vietnamese || !window.SpeechSynthesisUtterance) {
      record();
      note.textContent = 'Thiết bị chưa có giọng đọc tiếng Việt. Bạn có thể đọc câu hỏi trên màn hình và nói khi thấy “Đang ghi”.';
      return;
    }
    state.textContent = 'Đang đọc câu hỏi';
    note.textContent = 'Khi thấy “Đang ghi”, hãy bắt đầu trả lời.';
    utterance = new SpeechSynthesisUtterance(progress.question);
    utterance.voice = vietnamese;
    utterance.lang = 'vi-VN';
    utterance.onend = utterance.onerror = record;
    read.hidden = false;
    read.onclick = record;
    speechTimer = setTimeout(record, 30000);
    try {
      speechSynthesis.speak(utterance);
    } catch {
      record();
    }
  }

  function render() {
    form.hidden = !progress.question;
    finish.hidden = !!progress.question;
    if (!progress.question) {
      context.end('Đã dừng ghi hình.');
      layout.hidden = true;
      status.textContent = 'Đã lưu đủ 8 câu. Bấm nộp bài để gửi báo cáo cho HR.';
      return;
    }
    if (recording) return;
    el('progress').textContent = progress.position + ' · Câu ' + (progress.index + 1) + '/' + progress.total;
    el('question').textContent = progress.question;
    el('countdown').textContent = '02:00';
    send.disabled = true;
    read.hidden = true;
    state.textContent = 'Đang chờ camera';
    note.textContent = '';
    ask();
  }

  form.onsubmit = async event => {
    event.preventDefault();
    if (sending || !recording) return;
    sending = true;
    send.disabled = true;
    stopRecording();
    state.textContent = 'Đang lưu';
    note.textContent = '';
    try {
      const take = recording;
      const clip = await take.video;
      if (clip.size > 32 * 1024 * 1024 || clip.size < 16) {
        recording = null;
        render();
        status.textContent = 'Bản ghi quá ngắn hoặc quá lớn. Hãy trả lời lại câu này.';
        return;
      }
      await post('video/' + progress.index, clip);
      if (take.speechDone) {
        await Promise.race([take.speechDone, new Promise(resolve => setTimeout(resolve, 1800))]);
      }
      progress = await post('answer', { answer: take.text, index: progress.index });
      recording = null;
    } catch (error) {
      status.textContent = error.message + ' Hãy thử gửi lại.';
      state.textContent = 'Đã dừng ghi';
      send.disabled = false;
    } finally {
      sending = false;
      if (!recording) render();
    }
  };

  el('consent').hidden = false;
  fetch('/api/interviews/ai/session/' + encodeURIComponent(id), {
    headers: { Authorization: 'Bearer ' + key }, cache: 'no-store'
  }).then(async response => {
    if (response.status === 403 || response.status === 410) {
      el('agree').disabled = true;
      status.textContent = (await response.json()).message;
      return;
    }
    if (!response.ok) return;
    const invitation = await response.json();
    el('invite-name').textContent = invitation.name || 'Ứng viên';
    el('invite-position').textContent = invitation.position;
    el('candidate-time').textContent = invitation.time;
    el('invite-details').hidden = false;
  }).catch(() => {});

  el('agree').onclick = async () => {
    if (!window.MediaRecorder?.isTypeSupported('video/webm') || !navigator.mediaDevices?.getUserMedia) {
      status.textContent = 'Hãy mở bằng Chrome trên localhost hoặc HTTPS để ghi hình WebM.';
      return;
    }
    el('agree').disabled = true;
    try {
      progress = await post('start', { consent: true });
      el('consent').hidden = true;
      if (!progress.question) {
        finish.hidden = false;
        status.textContent = 'Đã lưu đủ câu trả lời. Hãy nộp bài.';
        return;
      }
      context.set('room', progress.room);
      context.set('token', progress.token);
      context.set('camera', 'front');
      context.connected = active => {
        stream = active;
        render();
        if (restartQuestion) {
          restartQuestion = false;
          status.textContent = 'Camera đã bật lại. Hãy trả lời lại câu này.';
        }
      };
      context.disconnected = () => {
        stream = null;
        stopReading();
        if (!sending && progress.question) restartQuestion = true;
        stopRecording();
        if (restartQuestion) {
          recording = null;
          send.disabled = true;
          note.textContent = 'Bật lại camera để ghi lại câu này từ đầu.';
        }
        read.hidden = true;
        if (!recording && progress.question) state.textContent = 'Đã tắt camera';
      };
      layout.hidden = false;
      status.textContent = 'Cho phép truy cập camera và micro trên máy tính.';
      await startCamera(context);
    } catch (error) {
      el('agree').disabled = false;
      status.textContent = error.message;
    }
  };

  finish.onclick = async () => {
    finish.disabled = true;
    status.textContent = 'Đang nộp bài…';
    try {
      await post('finish', {});
      finish.hidden = true;
      el('camera-title').textContent = 'Đã nộp bài';
      el('camera-description').textContent = 'Cảm ơn bạn đã tham gia phỏng vấn.';
      status.textContent = 'HR đã có thể nghe và xem lại video từng câu. Bạn có thể đóng trang.';
      history.replaceState(null, '', location.pathname);
    } catch (error) {
      status.textContent = error.message;
      finish.disabled = false;
    }
  };
}
