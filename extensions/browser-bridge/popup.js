const statusBadge = document.getElementById('statusBadge');
const statusText = document.getElementById('statusText');
const errorBox = document.getElementById('errorBox');
const enabledInput = document.getElementById('enabledInput');
const allowWriteInput = document.getElementById('allowWriteInput');
const gatewayInput = document.getElementById('gatewayInput');
const hostsInput = document.getElementById('hostsInput');
const saveBtn = document.getElementById('saveBtn');
const openGatewayBtn = document.getElementById('openGatewayBtn');
const clearAuditBtn = document.getElementById('clearAuditBtn');
const auditList = document.getElementById('auditList');

let currentGatewayUrl = 'http://127.0.0.1:31004';

function renderState(res) {
  if (!res || !res.ok) return;
  const { settings, runtime, audit } = res;
  currentGatewayUrl = settings.gatewayUrl;

  enabledInput.checked = Boolean(settings.enabled);
  allowWriteInput.checked = Boolean(settings.allowWrite);
  if (document.activeElement !== gatewayInput) {
    gatewayInput.value = settings.gatewayUrl || '';
  }
  if (document.activeElement !== hostsInput) {
    hostsInput.value = (settings.allowedHosts || []).join('\n');
  }

  statusBadge.className = 'badge';
  if (!settings.enabled) {
    statusBadge.classList.add('badge-neutral');
    statusBadge.textContent = '已暂停';
    statusText.textContent = '已暂停响应后台请求';
  } else if (runtime.connection === 'connected') {
    statusBadge.classList.add('badge-ok');
    statusBadge.textContent = '已连接';
    statusText.textContent = runtime.inFlight > 0
      ? `正在处理 ${runtime.inFlight} 个请求`
      : '就绪，等待后台请求';
  } else if (runtime.connection === 'auth_required') {
    statusBadge.classList.add('badge-warn');
    statusBadge.textContent = '需登录';
    statusText.textContent = '请先在浏览器打开并登录 AGY Web';
  } else if (runtime.connection === 'connecting') {
    statusBadge.classList.add('badge-neutral');
    statusBadge.textContent = '连接中';
    statusText.textContent = '正在连接 AGY Web...';
  } else {
    statusBadge.classList.add('badge-err');
    statusBadge.textContent = '未连接';
    statusText.textContent = '无法连接 AGY Web';
  }

  if (runtime.lastError) {
    errorBox.textContent = runtime.lastError;
    errorBox.classList.remove('hidden');
  } else {
    errorBox.textContent = '';
    errorBox.classList.add('hidden');
  }

  auditList.innerHTML = '';
  if (!audit || audit.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'audit-empty';
    empty.textContent = '暂无请求记录';
    auditList.appendChild(empty);
    return;
  }

  for (const item of audit) {
    const row = document.createElement('div');
    row.className = 'audit-item';

    const meta = document.createElement('div');
    meta.className = 'audit-meta';
    const time = item.ts ? new Date(item.ts).toLocaleTimeString() : '';
    const left = document.createElement('span');
    left.textContent = `${item.action} · ${item.status}`;
    const right = document.createElement('span');
    right.textContent = `${item.durationMs}ms · ${time}`;
    meta.appendChild(left);
    meta.appendChild(right);

    const urlEl = document.createElement('div');
    urlEl.className = 'audit-url';
    urlEl.textContent = item.url;

    row.appendChild(meta);
    row.appendChild(urlEl);
    auditList.appendChild(row);
  }
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ type: 'getState' });
  renderState(res);
}

async function saveAll() {
  saveBtn.disabled = true;
  try {
    const hosts = hostsInput.value
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    await chrome.runtime.sendMessage({
      type: 'saveSettings',
      patch: {
        enabled: enabledInput.checked,
        allowWrite: allowWriteInput.checked,
        gatewayUrl: gatewayInput.value.trim(),
        allowedHosts: hosts,
      },
    });
    setTimeout(refresh, 400);
  } finally {
    saveBtn.disabled = false;
  }
}

enabledInput.addEventListener('change', saveAll);
allowWriteInput.addEventListener('change', saveAll);
saveBtn.addEventListener('click', saveAll);

openGatewayBtn.addEventListener('click', () => {
  const url = `${(gatewayInput.value.trim() || currentGatewayUrl).replace(/\/+$/, '')}/`;
  chrome.tabs.create({ url });
});

clearAuditBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clearAudit' });
  await refresh();
});

void refresh();
setInterval(refresh, 2000);
