const el = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
const cid = Number(query.get('candidate'));
const base = '/api/interviews/ai';
const scheduling = query.has('schedule');
const validId = Number.isSafeInteger(cid) && cid > 0;
const subtitle = scheduling ? 'Xếp lịch, gửi lời mời và xem lại câu trả lời.' : 'Xem lại buổi phỏng vấn và liên kết đã tạo.';
el('candidate').textContent = validId ? 'Hồ sơ #' + cid + ' · ' + subtitle : 'Hãy chọn một hồ sơ từ trang Lịch phỏng vấn.';
el('monitor').href = 'interview-monitor.html?candidate=' + cid + '&mode=ai';
el('schedule').hidden = !scheduling;
const status = el('result');
const localHost = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
el('host-key-tip').hidden = localHost;
el('local-key-tip').hidden = !localHost;

async function call(path, method = 'GET') {
  const response = await fetch(base + path, {
    method, headers: { Authorization: 'Bearer ' + el('key').value.trim() }, cache: 'no-store'
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (response.status === 503) throw new Error(localHost
      ? 'Backend chưa nhận mã HR. Kiểm tra cấu hình rồi chạy npm run hr:key.'
      : 'Host chưa cấu hình mã HR. Hãy liên hệ quản trị viên.');
    if (response.status === 401) throw new Error(localHost
      ? 'Mã HR không khớp. Hãy chạy npm run hr:key để lấy mã trên máy này.'
      : 'Mã HR không khớp. Hãy dùng mã được cấp cho host này.');
    throw new Error(data.message || 'Không đọc được dữ liệu. Kiểm tra mã HR và thử lại.');
  }
  return response;
}

function showLink(data) {
  const link = data?.link;
  el('share').hidden = !link;
  el('link').value = link || '';
  el('link-fallback').hidden = true;
  el('preview-invite').hidden = !link || data.publicLink;
  el('copy').hidden = !link || !data.publicLink;
  el('invite-time').textContent = link ? 'Giờ hẹn: ' + data.time : '';
  el('open').href = link || '#';
  const mail = el('email-invite');
  mail.hidden = true;
  mail.removeAttribute('href');
  if (!link) return;
  const email = String(data.email || '').trim();
  const note = el('email-note');
  if (data.notified) {
    note.textContent = 'Hệ thống đã xác nhận gửi thư mời.';
    return;
  }
  if (!/^[^\s@,;?<>]+@[^\s@,;?<>]+\.[^\s@,;?<>]+$/.test(email)) {
    note.textContent = 'Hồ sơ thiếu địa chỉ email hợp lệ. HR có thể sao chép liên kết riêng.';
    return;
  }
  const subject = 'Thư mời phỏng vấn AI';
  const body = [
    'Chào bạn,', '',
    'Bạn đã qua vòng sàng lọc CV. Mời bạn tham gia buổi phỏng vấn AI vào ' + data.time + '.',
    'Đến giờ hẹn, mở liên kết sau bằng Chrome trên máy tính:', link, '',
    'Bạn cần camera và micro. Sau khi đồng ý ghi hình, hãy nghe câu hỏi, nói trực tiếp rồi bấm Trả lời xong. Sau câu 8, bấm Nộp bài và kết thúc.',
    'Vui lòng giữ kín liên kết mời riêng của bạn.', '', 'Trân trọng,', 'Bộ phận Tuyển dụng'
  ].join('\r\n');
  if (!data.publicLink) {
    const draft = new URL('https://mail.google.com/mail/');
    draft.search = new URLSearchParams({
      view: 'cm', fs: '1', to: email, su: '[DEMO] ' + subject,
      body: body + '\r\n\r\nBản demo: mở liên kết trên đúng máy đang chạy dự án.'
    });
    mail.href = draft.href;
    mail.target = '_blank';
    mail.rel = 'noopener noreferrer';
    mail.lastElementChild.textContent = 'Soạn thư demo trong Gmail';
    note.textContent = 'Chưa gửi thư tự động. Để demo nhận email trên máy này, mở bản nháp Gmail, kiểm tra địa chỉ rồi bấm Gửi. Link localhost chỉ dùng được trên máy chạy dự án.';
  } else {
    mail.href = 'mailto:' + encodeURIComponent(email) + '?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
    mail.removeAttribute('target');
    mail.removeAttribute('rel');
    mail.lastElementChild.textContent = 'Soạn thư mời ứng viên';
    note.textContent = 'Chưa có xác nhận gửi tự động. Kiểm tra thư nháp rồi bấm Gửi trong ứng dụng email.';
  }
  mail.hidden = false;

}

el('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(el('link').value);
    el('email-note').textContent = 'Đã sao chép liên kết mời.';
  } catch {
    el('link-fallback').hidden = false;
    el('link').select();
    el('email-note').textContent = 'Nhấn Ctrl+C để sao chép liên kết mời.';
  }
};

const player = el('playback');
function resetVideo() {
  player.pause();
  URL.revokeObjectURL(player.src);
  player.removeAttribute('src');
  player.hidden = true;
}

function render(data) {
  el('review-panel').hidden = false;
  const heading = el('review-status');
  heading.replaceChildren(document.createTextNode(data.completed ? 'Đã nộp bài phỏng vấn'
    : (data.recorded ? 'Đang phỏng vấn' : 'Chờ ứng viên tham gia')));
  heading.insertAdjacentHTML('afterbegin', interviewIcon('file'));
  el('review-count').textContent = data.answers.length + '/8 câu có bản ghi'
    + (data.completed ? ' · Chờ HR đánh giá' : '');
  const graded = data.answers.filter(answer => Number.isFinite(answer.score));
  const score = el('review-score');
  score.hidden = !data.completed;
  if (data.completed) {
    if (graded.length) {
      const average = Math.round(graded.reduce((sum, answer) => sum + answer.score, 0) / graded.length);
      score.textContent = 'Điểm AI: ' + average + '/100 · Đã chấm ' + graded.length + '/' + data.answers.length + ' câu.';
    } else if (data.grading) {
      score.textContent = 'Gemini đang tự chấm nội dung sau khi nộp bài. Điểm sẽ xuất hiện trong báo cáo.';
    } else {
      score.textContent = data.answers.some(answer => answer.answer)
        ? 'Chưa có điểm AI. HR có thể xem bản chép lời và nhận xét từng câu.'
        : 'Chưa có điểm AI vì chưa có bản chép lời. HR có thể nghe lại video.';
    }
  }
  el('summary').textContent = data.summary || data.position;
  el('sync').textContent = data.completed
    ? (data.synced ? 'Đã lưu kết quả vào luồng quản lý ứng viên.' : 'Bản ghi đã lưu. Chưa có xác nhận đồng bộ vào luồng quản lý ứng viên.')
    : (data.link ? 'Đã lên lịch ' + data.time : 'Liên kết đã hết hạn.');
  el('events').textContent = 'Tab phỏng vấn bị ẩn: ' + (data.tabHiddenCount ?? 0)
    + ' lần. Mốc cần xem lại: ' + ((data.events || []).map(event =>
    new Date(event.timestamp).toLocaleTimeString('vi-VN') + ' · ' + event.message).join(' / ') || 'Chưa có sự kiện.');
  data.answers.forEach((item, index) => {
    const article = document.createElement('article');
    article.className = 'panel setup';
    const title = document.createElement('h2');
    title.textContent = (index + 1) + '. ' + item.question;
    article.append(title);
    const lines = [item.answer ? 'Bản chép lời: ' + item.answer :
      'Chưa nhận dạng được lời nói. Có thể nghe lại video của câu này.', 'Tiêu chí tham chiếu: ' + item.reference];
    if (Number.isFinite(item.score)) lines.push('Gemini · ' + item.score + '/100 · ' + item.feedback);
    else if (item.answer) lines.push(item.source === 'pending' && !data.grading ? item.feedback :
      'Chờ Gemini đánh giá nội dung câu trả lời.');
    for (const text of lines) {
      const p = document.createElement('p');
      p.textContent = text;
      article.append(p);
    }
    const button = document.createElement('button');
    button.textContent = 'Xem video câu ' + (index + 1);
    button.onclick = async () => {
      button.disabled = true;
      try {
        const response = await call('/video/' + data.id + '/' + index);
        resetVideo();
        player.src = URL.createObjectURL(await response.blob());
        article.append(player);
        player.hidden = false;
        await player.play();
      } catch (error) {
        status.textContent = error.message;
      } finally {
        button.disabled = false;
      }
    };
    article.append(button);
    if (data.completed && !data.grading && item.answer && !Number.isFinite(item.score)) {
      const grade = document.createElement('button');
      grade.textContent = 'Chấm câu này bằng Gemini';
      grade.className = 'secondary';
      grade.onclick = async () => {
        grade.disabled = true;
        grade.textContent = 'Đang chấm…';
        try {
          await call('/report/' + data.id + '/grade/' + index, 'POST');
          el('access').requestSubmit(el('review'));
        } catch (error) {
          status.dataset.state = 'error';
          status.textContent = error.message;
          grade.textContent = 'Chấm câu này bằng Gemini';
          grade.disabled = false;
        }
      };
      article.append(grade);
    }
    if (data.completed && !item.answer) {
      const transcript = document.createElement('button');
      transcript.textContent = 'Chép lời từ video';
      transcript.className = 'secondary';
      transcript.onclick = async () => {
        transcript.disabled = true;
        transcript.textContent = 'Đang chép lời…';
        try {
          await call('/video/' + data.id + '/' + index + '/transcript', 'POST');
          el('access').requestSubmit(el('review'));
        } catch (error) {
          status.dataset.state = 'error';
          status.textContent = error.message;
          transcript.textContent = 'Thử chép lời lại';
          transcript.disabled = false;
        }
      };
      article.append(transcript);
    }
    el('answers').append(article);
  });
}

el('access').onsubmit = async event => {
  event.preventDefault();
  status.dataset.state = '';
  const schedule = event.submitter === el('schedule');
  if (!validId) {
    status.textContent = 'Hãy chọn một ứng viên từ trang quản lý.';
    return;
  }
  el('schedule').disabled = el('review').disabled = true;
  el('review-panel').hidden = true;
  resetVideo();
  el('answers').replaceChildren();
  showLink(null);
  status.textContent = schedule ? 'Đang tạo lịch phỏng vấn…' : 'Đang lấy báo cáo…';
  try {
    const response = await call((schedule ? '/schedule/' : '/report/') + cid, schedule ? 'POST' : 'GET');
    const data = await response.json();
    showLink(data);
    status.dataset.state = 'success';
    if (data.name) el('candidate').textContent = data.name + ' · Hồ sơ #' + cid;
    if (schedule) {
      el('share').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      status.textContent = 'Đã tạo lịch. Trạng thái thư mời hiển thị bên dưới.';
    } else {
      status.textContent = data.position;
      render(data);
    }
  } catch (error) {
    status.dataset.state = 'error';
    status.textContent = error.message;
  } finally {
    el('schedule').disabled = el('review').disabled = false;
  }
};
