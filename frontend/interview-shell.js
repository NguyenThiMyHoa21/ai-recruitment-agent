// Local icons keep interview controls usable even without the ATS icon CDN.
const interviewIcons = {
  bolt: 'M13 2 4 14h7l-1 8 10-12h-7l1-8Z',
  robot: 'M12 7V3m-1 0h2M3 12H1m22 0h-2M6 7h12a3 3 0 0 1 3 3v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-8a3 3 0 0 1 3-3ZM8 12v1m8-1v1m-6 4h4',
  home: 'm2 10 10-8 10 8m-18-1v12h6v-7h4v7h6V9',
  calendar: 'M5 5h14a2 2 0 0 1 2 2v13H3V7a2 2 0 0 1 2-2ZM7 3v4m10-4v4M3 10h18m-13 5 3 3 5-5',
  users: 'M2 21v-2a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v2M9 3a4 4 0 1 1 0 8 4 4 0 1 1 0-8Zm8 1a4 4 0 0 1 0 7m1 4q4 1 4 6',
  chart: 'M3 3v18h18M8 15v-4m5 4V5m5 10V8',
  case: 'M3 7h18v13H3zM8 7V4h8v3M3 12q9 4 18 0m-9 1v3',
  key: 'M14 13a6 6 0 1 0-3-3l-9 9v3h4l2-2v-2h2l4-5Zm3-6h.01',
  eye: 'M2 12Q12 -3 22 12Q12 27 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
  video: 'M3 6h12v12H3zM15 10l6-3v10l-6-3',
  file: 'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6m-6 4h4',
  link: 'M10 13a5 5 0 0 0 7 0l4-4a5 5 0 0 0-7-7l-2 2M14 11a5 5 0 0 0-7 0l-4 4a5 5 0 0 0 7 7l2-2',
  right: 'm9 6 6 6-6 6',
  mic: 'M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0zM5 10v2a7 7 0 0 0 14 0v-2m-7 9v3',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3',
  laptop: 'M4 5h16v12H4zM2 20h20',
  mobile: 'M7 2h10v20H7zM11 19h2',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 6v6l4 2',
  list: 'M9 6h12M9 12h12M9 18h12M3 6h1m-1 6h1m-1 6h1',
  check: 'm4 12 5 5L20 6',
  plus: 'M12 5v14M5 12h14',
  copy: 'M8 8h13v13H8zM4 16H3V3h13v1'
};

function interviewIcon(name) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="1.9"><path d="${interviewIcons[name]}"/></svg>`;
}

const staffPage = document.body.dataset.page !== 'camera';
const topbar = document.createElement('header');
topbar.className = 'topbar';
topbar.innerHTML = `
  <div class="bar-inner">
    <a class="brand" href="${staffPage ? 'index.html' : 'candidate-portal.html'}">
      <span class="logo">${interviewIcon(staffPage ? 'robot' : 'bolt')}</span>
      <span>${staffPage ? 'VKU RECRUITMENT ATS <small>Multi-Agent v2.5</small>' : 'VKU TECH CAREERS'}
        <span class="tagline">${staffPage ? 'Hệ sinh thái Tuyển dụng Thông minh' : 'Cổng tuyển dụng và ứng tuyển'}</span>
      </span>
    </a>
    <nav aria-label="Điều hướng">
      ${staffPage ? `<a href="index.html">${interviewIcon('case')} Đăng tin</a>
      <a href="cv-screening.html">${interviewIcon('users')} Sàng lọc CV</a>
      <a href="recruitment-report.html">${interviewIcon('chart')} Báo cáo</a>
      <a class="active" href="interview-management.html">${interviewIcon('calendar')} Lịch phỏng vấn</a>` : ''}
      <a class="portal" href="candidate-portal.html">${interviewIcon('users')} Cổng ứng viên</a>
    </nav>
  </div>`;
document.body.prepend(topbar);

document.querySelectorAll('[data-icon]').forEach(node => {
  node.insertAdjacentHTML('afterbegin', interviewIcon(node.dataset.icon));
});

if (staffPage) {
  const input = document.querySelector('[name="key"]');
  const reveal = document.getElementById('reveal');
  reveal.onclick = () => {
    input.type = input.type === 'password' ? 'text' : 'password';
    reveal.setAttribute('aria-pressed', String(input.type === 'text'));
    reveal.title = input.type === 'password' ? 'Hiện mã HR' : 'Ẩn mã HR';
    input.focus();
  };

  document.getElementById('copy-command').onclick = async event => {
    const command = document.getElementById('command');
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(command.textContent);
      button.textContent = 'Đã chép';
      setTimeout(() => { button.textContent = 'Sao chép'; }, 2000);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(command);
      window.getSelection().removeAllRanges();
      window.getSelection().addRange(range);
      button.textContent = 'Nhấn Ctrl+C';
    }
  };
}
