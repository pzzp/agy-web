/* global window */
const api = window.agyDesktop;

const contentEl = document.getElementById('content');
const bannerEl = document.getElementById('banner');
const configPathHintEl = document.getElementById('configPathHint');
const navTabs = Array.from(document.querySelectorAll('#navTabs .tab'));

let appState = null;
let uiView = null;
let editingRemoteId = null;
let logKind = 'web';
let logPayload = null;
let busy = false;

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'className') node.className = v;
    else if (k === 'textContent') node.textContent = v;
    else if (k === 'checked') node.checked = Boolean(v);
    else if (k === 'disabled') node.disabled = Boolean(v);
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (v !== undefined && v !== null) {
      node.setAttribute(k, String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function statusBadge(status) {
  if (!status) return el('span', { className: 'badge', textContent: '未检测' });
  if (status.reachable && status.authRequired) {
    return el('span', { className: 'badge warn', textContent: '在线（需登录）' });
  }
  if (status.reachable) {
    const ver = status.version ? ` v${status.version}` : '';
    return el('span', { className: 'badge ok', textContent: `在线${ver}` });
  }
  return el('span', { className: 'badge err', textContent: '离线' });
}

function setBanner(banner) {
  if (!banner || !banner.text) {
    bannerEl.className = 'banner hidden';
    bannerEl.textContent = '';
    return;
  }
  bannerEl.className = `banner ${banner.kind || 'info'}`;
  bannerEl.textContent = banner.text;
}

function updateNav() {
  for (const tab of navTabs) {
    const active = tab.getAttribute('data-view') === uiView;
    tab.classList.toggle('active', active);
  }
}

async function runAction(fn) {
  if (busy) return;
  busy = true;
  try {
    await fn();
  } finally {
    busy = false;
  }
}

function buildLocalFormCard({ heading, subtitle, submitLabel, existing, onAfterSave }) {
  const cwdInput = el('input', {
    type: 'text',
    value: existing?.cwd || '',
    placeholder: '留空使用系统主目录',
  });
  const binaryInput = el('input', {
    type: 'text',
    value: existing?.binaryPath || '',
    placeholder: appState?.detectedLauncher
      ? `自动检测：${appState.detectedLauncher.displayPath}`
      : '未自动检测到，请手动选择 agy-web',
  });
  const autoStartInput = el('input', {
    type: 'checkbox',
    checked: existing ? existing.autoStart !== false : true,
  });
  const isolateInput = el('input', {
    type: 'checkbox',
    checked: existing ? existing.isolateSessions !== false : true,
  });

  const submit = async (connectNow) => {
    await runAction(async () => {
      const res = await api.createOrSaveLocal({
        cwd: cwdInput.value.trim() || undefined,
        binaryPath: binaryInput.value.trim() || undefined,
        autoStart: autoStartInput.checked,
        isolateSessions: isolateInput.checked,
        connectNow,
      });
      if (res?.state) applyState(res.state, false);
      if (res?.ok && onAfterSave) onAfterSave();
    });
  };

  return el('section', { className: 'card' }, [
    el('div', { className: 'card-title-row' }, [
      el('h2', { textContent: heading }),
      existing ? statusBadge(appState.localStatus) : null,
    ]),
    subtitle ? el('div', { className: 'muted', textContent: subtitle }) : null,
    el('div', { className: 'field' }, [
      el('label', { textContent: '默认工作目录（可选）' }),
      el('div', { className: 'row' }, [
        el('div', { className: 'grow' }, [cwdInput]),
        el('button', {
          type: 'button',
          className: 'btn',
          textContent: '浏览…',
          onclick: async () => {
            const picked = await api.pickDirectory(cwdInput.value.trim() || undefined);
            if (picked) cwdInput.value = picked;
          },
        }),
      ]),
    ]),
    el('label', { className: 'checkbox-row' }, [
      autoStartInput,
      el('span', { textContent: '打开桌面端时自动拉起本机私有后台' }),
    ]),
    el('label', { className: 'checkbox-row' }, [
      isolateInput,
      el('span', { textContent: '隔离会话记录（独立于本机 CLI，需单独登录一次）' }),
    ]),
    el('details', {}, [
      el('summary', { className: 'muted', style: 'cursor:pointer', textContent: '高级选项（自定义可执行文件）' }),
      el('div', { className: 'field', style: 'margin-top:8px' }, [
        el('label', { textContent: 'agy-web 可执行文件（留空使用内置/自动检测）' }),
        el('div', { className: 'row' }, [
          el('div', { className: 'grow' }, [binaryInput]),
          el('button', {
            type: 'button',
            className: 'btn',
            textContent: '选择…',
            onclick: async () => {
              const picked = await api.pickBinary();
              if (picked) binaryInput.value = picked;
            },
          }),
        ]),
      ]),
    ]),
    el('div', { className: 'actions' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        textContent: submitLabel,
        onclick: () => void submit(true),
      }),
      existing
        ? el('button', {
            type: 'button',
            className: 'btn',
            textContent: '仅保存配置',
            onclick: () => void submit(false),
          })
        : null,
    ]),
  ]);
}

function buildRemoteFormCard({ heading, subtitle, submitLabel, existing, onCancel }) {
  const nameInput = el('input', {
    type: 'text',
    value: existing?.name || '',
    placeholder: '例如：办公室 Linux 服务器 / WSL2',
  });
  const urlInput = el('input', {
    type: 'text',
    value: existing?.url || '',
    placeholder: 'http://192.168.1.20:9527 或 https://agy.example.com',
  });
  const tokenInput = el('input', {
    type: 'password',
    value: '',
    placeholder: existing?.authToken ? '已保存 Token，留空保持不变' : '可选（仅服务端开启鉴权时需要）',
  });

  const submit = async (connectNow) => {
    await runAction(async () => {
      const typedToken = tokenInput.value.trim();
      const res = await api.saveRemoteProfile({
        ...(existing?.id ? { id: existing.id } : {}),
        name: nameInput.value.trim(),
        url: urlInput.value.trim(),
        authToken: typedToken || undefined,
        keepExistingToken: Boolean(existing?.authToken && !typedToken),
        connectNow,
      });
      if (res?.state) applyState(res.state, false);
      if (res?.ok && onCancel) onCancel();
    });
  };

  return el('section', { className: 'card' }, [
    el('h2', { textContent: heading }),
    subtitle ? el('div', { className: 'muted', textContent: subtitle }) : null,
    el('div', { className: 'field' }, [el('label', { textContent: '备注名称' }), nameInput]),
    el('div', { className: 'field' }, [el('label', { textContent: '服务器地址' }), urlInput]),
    el('div', { className: 'field' }, [el('label', { textContent: '访问 Token（可选）' }), tokenInput]),
    el('div', { className: 'actions' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-primary',
        textContent: submitLabel,
        onclick: () => void submit(true),
      }),
      el('button', {
        type: 'button',
        className: 'btn',
        textContent: '仅保存',
        onclick: () => void submit(false),
      }),
      onCancel
        ? el('button', {
            type: 'button',
            className: 'btn',
            textContent: '取消',
            onclick: onCancel,
          })
        : null,
    ]),
  ]);
}

function renderOnboarding() {
  return el('div', {}, [
    el('div', { className: 'hero' }, [
      el('h1', { textContent: '选择 AGY Web 运行方式' }),
      el('p', {
        textContent:
          '当前还没有保存本地后台记录。你可以一键启用本机私有环境，也可以只作为远程客户端连接已有服务器。',
      }),
    ]),
    el('div', { className: 'grid-2' }, [
      el('section', { className: 'card' }, [
        el('h2', { textContent: '启用本地环境' }),
        el('div', {
          className: 'muted',
          textContent:
            '由桌面端在后台自动创建并托管私有服务（自动分配空闲端口，不与外部服务共享）。如需对其他设备共享，请自行启动服务并通过右侧“连接远程服务器”接入。',
        }),
        el('div', { className: 'actions', style: 'margin-top: auto' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            textContent: '启用并进入',
            onclick: () =>
              void runAction(async () => {
                const res = await api.createOrSaveLocal({
                  autoStart: true,
                  connectNow: true,
                });
                if (res?.state) applyState(res.state, false);
              }),
          }),
        ]),
      ]),
      buildRemoteFormCard({
        heading: '连接远程服务器',
        subtitle: '不启动任何本地后台，直接连接到你自行启动的服务或远程服务器。',
        submitLabel: '保存并连接',
      }),
    ]),
  ]);
}

function renderConnecting() {
  return el('section', { className: 'card connecting-box' }, [
    el('div', { className: 'spinner' }),
    el('h2', { textContent: appState.banner?.text || '正在连接…' }),
    el('div', { className: 'muted', textContent: '连接成功后会自动打开主界面。' }),
    el('div', { className: 'actions', style: 'justify-content: center' }, [
      el('button', {
        type: 'button',
        className: 'btn',
        textContent: '切换到连接管理',
        onclick: () => {
          uiView = 'manage';
          render();
        },
      }),
    ]),
  ]);
}

function renderManage() {
  const { localService, remoteProfiles, activeTarget, closeToTray } = appState.config;
  const editingProfile = editingRemoteId
    ? remoteProfiles.find((p) => p.id === editingRemoteId)
    : null;

  const localCard = localService
    ? el('section', { className: 'card' }, [
        el('div', { className: 'card-title-row' }, [
          el('h2', { textContent: '本地工作环境' }),
          statusBadge(appState.localStatus),
        ]),
        el('div', { className: 'muted' }, [
          '由桌面端自动托管的私有后台（自动分配空闲端口、独立进程记录，仅本应用可访问）',
          localService.cwd ? ` · 目录：${localService.cwd}` : '',
        ]),
        el('div', { className: 'actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            textContent: activeTarget?.kind === 'local' ? '打开本地环境' : '切换到本地并连接',
            onclick: () =>
              void runAction(async () => {
                const res = await api.connectLocal();
                if (res?.state) applyState(res.state, false);
              }),
          }),
          el('button', {
            type: 'button',
            className: 'btn',
            textContent: '重启',
            onclick: () =>
              void runAction(async () => {
                const res = await api.restartLocal();
                if (res?.state) applyState(res.state, false);
              }),
          }),
          el('button', {
            type: 'button',
            className: 'btn',
            textContent: '停止',
            onclick: () =>
              void runAction(async () => {
                const res = await api.stopLocal();
                if (res?.state) applyState(res.state, false);
              }),
          }),
          el('button', {
            type: 'button',
            className: 'btn',
            textContent: '查看日志',
            onclick: async () => {
              uiView = 'logs';
              await loadLogs('web');
            },
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-danger',
            textContent: '移除并停止',
            onclick: () =>
              void runAction(async () => {
                const res = await api.deleteLocalConfig(true);
                if (res?.state) applyState(res.state, false);
              }),
          }),
        ]),
        el('details', {}, [
          el('summary', { className: 'muted', style: 'cursor:pointer', textContent: '编辑本地环境设置' }),
          el('div', { style: 'margin-top:10px' }, [
            buildLocalFormCard({
              heading: '修改本地配置',
              submitLabel: '保存并连接',
              existing: localService,
            }),
          ]),
        ]),
      ])
    : el('section', { className: 'card' }, [
        el('h2', { textContent: '尚未启用本地环境' }),
        el('div', {
          className: 'muted',
          textContent: '当前仅作为远程客户端运行。若需要可一键启用由桌面端私有托管的本机环境。',
        }),
        el('div', { className: 'actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-primary',
            textContent: '启用并进入',
            onclick: () =>
              void runAction(async () => {
                const res = await api.createOrSaveLocal({
                  autoStart: true,
                  connectNow: true,
                });
                if (res?.state) applyState(res.state, false);
              }),
          }),
        ]),
        el('details', {}, [
          el('summary', { className: 'muted', style: 'cursor:pointer', textContent: '高级设置' }),
          el('div', { style: 'margin-top:10px' }, [
            buildLocalFormCard({
              heading: '本地环境高级配置',
              submitLabel: '保存并启动',
              existing: null,
            }),
          ]),
        ]),
      ]);

  const remoteList =
    remoteProfiles.length > 0
      ? el(
          'div',
          { className: 'list' },
          remoteProfiles.map((p) => {
            const isActive =
              activeTarget?.kind === 'remote' && activeTarget.profileId === p.id;
            return el('div', { className: 'item' }, [
              el('div', { className: 'item-meta' }, [
                el('div', { className: 'item-name' }, [
                  el('span', { textContent: p.name }),
                  statusBadge(appState.remoteStatuses[p.id]),
                  isActive ? el('span', { className: 'badge ok', textContent: '当前' }) : null,
                ]),
                el('div', { className: 'item-url', textContent: p.url }),
              ]),
              el('div', { className: 'actions' }, [
                el('button', {
                  type: 'button',
                  className: 'btn btn-primary',
                  textContent: '连接',
                  onclick: () =>
                    void runAction(async () => {
                      const res = await api.connectRemote(p.id);
                      if (res?.state) applyState(res.state, false);
                    }),
                }),
                el('button', {
                  type: 'button',
                  className: 'btn',
                  textContent: '编辑',
                  onclick: () => {
                    editingRemoteId = p.id;
                    render();
                  },
                }),
                el('button', {
                  type: 'button',
                  className: 'btn btn-danger',
                  textContent: '删除',
                  onclick: () =>
                    void runAction(async () => {
                      const res = await api.deleteRemoteProfile(p.id);
                      if (res?.state) applyState(res.state, false);
                    }),
                }),
              ]),
            ]);
          }),
        )
      : el('div', { className: 'muted', textContent: '还没有保存的远程服务器。' });

  const closeToTrayCheckbox = el('input', {
    type: 'checkbox',
    checked: Boolean(closeToTray),
    onchange: async (ev) => {
      const next = await api.setCloseToTray(Boolean(ev.target.checked));
      applyState(next, false);
    },
  });

  return el('div', { className: 'section-stack' }, [
    el('div', { className: 'card-title-row' }, [
      el('h2', { textContent: '已保存连接' }),
      el('div', { className: 'actions' }, [
        el('button', {
          type: 'button',
          className: 'btn',
          textContent: '刷新状态',
          onclick: () =>
            void runAction(async () => {
              const next = await api.refreshStatuses();
              applyState(next, false);
            }),
        }),
        appState.hasMainWindow
          ? el('button', {
              type: 'button',
              className: 'btn',
              textContent: '返回主界面',
              onclick: () => void api.closeLauncher(),
            })
          : null,
      ]),
    ]),
    localCard,
    el('section', { className: 'card' }, [
      el('h2', { textContent: '远程服务器' }),
      remoteList,
      el('hr', { className: 'divider' }),
      buildRemoteFormCard({
        heading: editingProfile ? `编辑远程连接：${editingProfile.name}` : '新增远程服务器',
        submitLabel: editingProfile ? '保存并连接' : '添加并连接',
        existing: editingProfile,
        onCancel: editingProfile
          ? () => {
              editingRemoteId = null;
              render();
            }
          : null,
      }),
    ]),
    el('section', { className: 'card' }, [
      el('label', { className: 'checkbox-row' }, [
        closeToTrayCheckbox,
        el('span', { textContent: '关闭主窗口时最小化到系统托盘（保持会话连接与后台运行）' }),
      ]),
    ]),
  ]);
}

async function loadLogs(kind) {
  logKind = kind;
  logPayload = await api.readLogs(kind);
  render();
}

function renderLogs() {
  return el('section', { className: 'card' }, [
    el('div', { className: 'card-title-row' }, [
      el('h2', { textContent: `本地服务日志（${logKind}）` }),
      el('div', { className: 'actions' }, [
        el('button', {
          type: 'button',
          className: `btn ${logKind === 'web' ? 'btn-primary' : ''}`,
          textContent: 'web.log',
          onclick: () => void loadLogs('web'),
        }),
        el('button', {
          type: 'button',
          className: `btn ${logKind === 'daemon' ? 'btn-primary' : ''}`,
          textContent: 'daemon.log',
          onclick: () => void loadLogs('daemon'),
        }),
        el('button', {
          type: 'button',
          className: 'btn',
          textContent: '刷新',
          onclick: () => void loadLogs(logKind),
        }),
      ]),
    ]),
    el('div', {
      className: 'muted',
      textContent: logPayload ? logPayload.path : '加载中…',
    }),
    el('pre', {
      className: 'log-pre',
      textContent: logPayload
        ? logPayload.exists
          ? logPayload.content || '(日志文件为空)'
          : '(日志文件尚未生成)'
        : '加载中…',
    }),
  ]);
}

function render() {
  if (!appState) return;
  configPathHintEl.textContent = appState.configPath || '';
  setBanner(appState.banner);
  updateNav();

  contentEl.innerHTML = '';
  if (uiView === 'connecting') {
    contentEl.appendChild(renderConnecting());
  } else if (uiView === 'onboarding') {
    contentEl.appendChild(renderOnboarding());
  } else if (uiView === 'logs') {
    contentEl.appendChild(renderLogs());
  } else {
    contentEl.appendChild(renderManage());
  }
}

function applyState(next, syncView = true) {
  appState = next;
  if (syncView || !uiView) {
    uiView = next.view || 'manage';
  } else if (next.view === 'connecting') {
    uiView = 'connecting';
  }
  render();
  if (uiView === 'logs' && !logPayload) {
    void loadLogs(logKind);
  }
}

for (const tab of navTabs) {
  tab.addEventListener('click', () => {
    const view = tab.getAttribute('data-view');
    uiView = view;
    if (view === 'logs') {
      void loadLogs(logKind);
    } else {
      render();
    }
  });
}

api.onStateChange((next) => applyState(next, true));
void api.getState().then((initial) => applyState(initial, true));
