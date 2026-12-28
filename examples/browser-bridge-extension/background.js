const EXTENSION_VERSION =
  (typeof chrome !== 'undefined' && chrome.runtime?.getManifest?.().version) || '0.2.1';
const ALARM_NAME = 'acp-bridge-watchdog';
const STORAGE_KEY_SETTINGS = 'bridgeSettings';
const STORAGE_KEY_AUDIT = 'bridgeAudit';
const STORAGE_KEY_CLIENT_ID = 'bridgeClientId';

const DEFAULT_SETTINGS = {
  enabled: true,
  gatewayUrl: 'http://127.0.0.1:31004',
  allowedHosts: [],
  allowWrite: false,
};

const FORBIDDEN_REQ_HEADERS = new Set([
  'cookie',
  'authorization',
  'proxy-authorization',
  'host',
  'origin',
  'referer',
]);

const FORBIDDEN_RESP_HEADERS = new Set([
  'set-cookie',
  'set-cookie2',
  'authorization',
  'proxy-authenticate',
  'www-authenticate',
]);

const MAX_AUDIT_ENTRIES = 25;
const DEFAULT_FETCH_MAX_BYTES = 512 * 1024;
const HARD_FETCH_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_PAGE_MAX_CHARS = 120_000;
const HARD_PAGE_MAX_CHARS = 500_000;

let runtimeState = {
  connection: 'connecting', // 'connecting' | 'connected' | 'auth_required' | 'error' | 'paused'
  lastError: '',
  lastConnectedAt: null,
  inFlight: 0,
};

let loopGeneration = 0;
let activeAbortController = null;
let pollRunning = false;

function normalizeGatewayUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  return trimmed || DEFAULT_SETTINGS.gatewayUrl;
}

function normalizeAllowedHosts(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(/[\n,]+/)
        .map((s) => s.trim());
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const clean = String(item || '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

function isHostAllowed(urlStr, allowedHosts) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  for (const rule of allowedHosts || []) {
    if (!rule) continue;
    if (rule.startsWith('*.')) {
      const suffix = rule.slice(1); // keeps leading '.'
      if (host.endsWith(suffix) && host.length > suffix.length) return true;
    } else if (host === rule) {
      return true;
    }
  }
  return false;
}

function isLikelyLoginUrl(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  if (host.startsWith('accounts.') || host.startsWith('passport.') || host.startsWith('login.')) {
    return true;
  }
  if (path === '/__login' || path.startsWith('/accounts/page/login') || path === '/login') {
    return true;
  }
  return false;
}

async function getSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEY_SETTINGS);
  const raw = stored[STORAGE_KEY_SETTINGS] || {};
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_SETTINGS.enabled,
    gatewayUrl: normalizeGatewayUrl(raw.gatewayUrl || DEFAULT_SETTINGS.gatewayUrl),
    allowedHosts:
      Array.isArray(raw.allowedHosts) && raw.allowedHosts.length > 0
        ? normalizeAllowedHosts(raw.allowedHosts)
        : Array.isArray(raw.allowedHosts)
          ? []
          : [...DEFAULT_SETTINGS.allowedHosts],
    allowWrite: typeof raw.allowWrite === 'boolean' ? raw.allowWrite : DEFAULT_SETTINGS.allowWrite,
  };
}

async function saveSettings(patch) {
  const current = await getSettings();
  const next = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    gatewayUrl:
      patch.gatewayUrl !== undefined ? normalizeGatewayUrl(patch.gatewayUrl) : current.gatewayUrl,
    allowedHosts:
      patch.allowedHosts !== undefined
        ? normalizeAllowedHosts(patch.allowedHosts)
        : current.allowedHosts,
    allowWrite: typeof patch.allowWrite === 'boolean' ? patch.allowWrite : current.allowWrite,
  };
  await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: next });
  return next;
}

async function getClientId() {
  const stored = await chrome.storage.local.get(STORAGE_KEY_CLIENT_ID);
  if (typeof stored[STORAGE_KEY_CLIENT_ID] === 'string' && stored[STORAGE_KEY_CLIENT_ID]) {
    return stored[STORAGE_KEY_CLIENT_ID];
  }
  const id = crypto.randomUUID();
  await chrome.storage.local.set({ [STORAGE_KEY_CLIENT_ID]: id });
  return id;
}

async function getAuditLog() {
  const stored = await chrome.storage.local.get(STORAGE_KEY_AUDIT);
  return Array.isArray(stored[STORAGE_KEY_AUDIT]) ? stored[STORAGE_KEY_AUDIT] : [];
}

let auditWriteQueue = Promise.resolve();

function appendAudit(entry) {
  const task = auditWriteQueue.then(async () => {
    const list = await getAuditLog();
    list.unshift({
      ts: new Date().toISOString(),
      action: entry.action,
      method: entry.method,
      url: String(entry.url || '').slice(0, 500),
      status: String(entry.status || '').slice(0, 120),
      durationMs: Math.round(entry.durationMs || 0),
    });
    const trimmed = list.slice(0, MAX_AUDIT_ENTRIES);
    await chrome.storage.local.set({ [STORAGE_KEY_AUDIT]: trimmed });
    return trimmed;
  });
  auditWriteQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

async function updateBadge(settings) {
  try {
    if (!settings.enabled) {
      await chrome.action.setBadgeText({ text: 'OFF' });
      await chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
      return;
    }
    if (runtimeState.connection === 'connected') {
      await chrome.action.setBadgeText({ text: 'ON' });
      await chrome.action.setBadgeBackgroundColor({ color: '#16a34a' });
    } else if (runtimeState.connection === 'auth_required') {
      await chrome.action.setBadgeText({ text: '!' });
      await chrome.action.setBadgeBackgroundColor({ color: '#d97706' });
    } else if (runtimeState.connection === 'connecting') {
      await chrome.action.setBadgeText({ text: '...' });
      await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
    } else {
      await chrome.action.setBadgeText({ text: 'ERR' });
      await chrome.action.setBadgeBackgroundColor({ color: '#dc2626' });
    }
  } catch {
    // Ignore badge API failures during worker teardown.
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function postReply(gatewayUrl, payload) {
  const clientId = await getClientId();
  const recentAudit = await getAuditLog();
  try {
    await fetch(`${gatewayUrl}/api/browser-bridge/reply`, {
      method: 'POST',
      credentials: 'include',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId, recentAudit, ...payload }),
    });
  } catch (err) {
    console.warn('[acp-browser-bridge] failed to post reply:', err);
  }
}

async function executeFetchAction(params, settings) {
  const targetUrl = String(params?.url || '').trim();
  if (!isHostAllowed(targetUrl, settings.allowedHosts)) {
    throw {
      code: 'HOST_NOT_ALLOWED',
      message: `Host is not in browser bridge allowlist: ${targetUrl}`,
    };
  }

  const method = String(params?.method || 'GET').trim().toUpperCase();
  if (!settings.allowWrite && method !== 'GET' && method !== 'HEAD') {
    throw {
      code: 'WRITE_DISABLED',
      message: `Write method ${method} is blocked (read-only mode is enabled)`,
    };
  }

  const headers = {};
  if (params?.headers && typeof params.headers === 'object') {
    for (const [k, v] of Object.entries(params.headers)) {
      const lower = k.toLowerCase();
      if (FORBIDDEN_REQ_HEADERS.has(lower) || lower.startsWith('sec-')) continue;
      if (typeof v === 'string') headers[k] = v;
    }
  }

  const maxRedirects = 5;
  let currentUrl = targetUrl;
  let currentMethod = method;
  let currentBody =
    method !== 'GET' && method !== 'HEAD' && params?.body !== undefined
      ? typeof params.body === 'string'
        ? params.body
        : JSON.stringify(params.body)
      : undefined;
  let resp = null;

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const init = {
      method: currentMethod,
      headers,
      credentials: 'include',
      redirect: 'manual',
    };
    if (currentMethod !== 'GET' && currentMethod !== 'HEAD' && currentBody !== undefined) {
      init.body = currentBody;
    }

    resp = await fetch(currentUrl, init);
    if (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)) {
      const location = resp.headers.get('location');
      if (!location) {
        throw {
          code: 'HOST_NOT_ALLOWED',
          message: `Blocked opaque or unresolvable redirect from ${currentUrl}`,
        };
      }
      if (hop === maxRedirects) {
        throw {
          code: 'TOO_MANY_REDIRECTS',
          message: `Exceeded maximum redirects (${maxRedirects})`,
        };
      }
      let nextUrl;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw {
          code: 'HOST_NOT_ALLOWED',
          message: `Invalid redirect target: ${location}`,
        };
      }
      if (isLikelyLoginUrl(nextUrl)) {
        throw {
          code: 'AUTH_REQUIRED',
          message: `Local browser session is not logged in (redirected to ${nextUrl})`,
        };
      }
      if (!isHostAllowed(nextUrl, settings.allowedHosts)) {
        throw {
          code: 'HOST_NOT_ALLOWED',
          message: `Redirect target is outside browser bridge allowlist: ${nextUrl}`,
        };
      }
      if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && currentMethod === 'POST')) {
        currentMethod = 'GET';
        currentBody = undefined;
      }
      currentUrl = nextUrl;
      continue;
    }
    break;
  }

  const finalUrl = resp?.url || currentUrl;
  if (isLikelyLoginUrl(finalUrl)) {
    throw {
      code: 'AUTH_REQUIRED',
      message: `Local browser session is not logged in (redirected to ${finalUrl})`,
    };
  }
  if (!isHostAllowed(finalUrl, settings.allowedHosts)) {
    throw {
      code: 'HOST_NOT_ALLOWED',
      message: `Redirect target is outside browser bridge allowlist: ${finalUrl}`,
    };
  }

  const respHeaders = {};
  resp.headers.forEach((value, key) => {
    if (!FORBIDDEN_RESP_HEADERS.has(key.toLowerCase())) {
      respHeaders[key] = value;
    }
  });

  const requestedMax = Number(params?.maxBytes);
  const maxBytes = Number.isFinite(requestedMax) && requestedMax > 0
    ? Math.min(requestedMax, HARD_FETCH_MAX_BYTES)
    : DEFAULT_FETCH_MAX_BYTES;

  let bodyText = '';
  let truncated = false;
  if (method !== 'HEAD' && resp.body) {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          bodyText += decoder.decode(value.subarray(0, remaining), { stream: false });
        }
        truncated = true;
        try {
          await reader.cancel();
        } catch {
          // ignore
        }
        break;
      }
      total += value.byteLength;
      bodyText += decoder.decode(value, { stream: true });
    }
    if (!truncated) {
      bodyText += decoder.decode();
    }
  }

  return {
    status: resp.status,
    statusText: resp.statusText,
    url: finalUrl,
    redirected: resp.redirected,
    headers: respHeaders,
    body: bodyText,
    truncated,
  };
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, arg) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      fn(arg);
    };

    const onUpdated = (id, changeInfo, tab) => {
      if (id !== tabId) return;
      if (changeInfo.status === 'complete') {
        finish(resolve, tab);
      }
    };

    const onRemoved = (id) => {
      if (id !== tabId) return;
      finish(reject, { code: 'TAB_CLOSED', message: 'Temporary background tab was closed early' });
    };

    const timer = setTimeout(async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        finish(resolve, tab);
      } catch {
        finish(reject, { code: 'PAGE_LOAD_TIMEOUT', message: `Page load timed out after ${timeoutMs}ms` });
      }
    }, timeoutMs);

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);

    chrome.tabs.get(tabId).then((tab) => {
      if (tab && tab.status === 'complete') {
        finish(resolve, tab);
      }
    }).catch(() => {});
  });
}

// Executed inside the target page via chrome.scripting.executeScript.
// Must remain completely self-contained (no outer closures).
async function extractPageInTab(options) {
  const waitMs = Math.max(500, Math.min(Number(options?.waitMs) || 4000, 20000));
  const maxChars = Math.max(2000, Math.min(Number(options?.maxChars) || 120000, 500000));
  const mode = options?.mode === 'html' ? 'html' : 'text';
  const allowedHosts = Array.isArray(options?.allowedHosts) ? options.allowedHosts : [];
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const isCurrentHostAllowed = (urlStr) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();
    const hostPort = parsed.host.toLowerCase();
    return allowedHosts.some((rule) => {
      if (!rule) return false;
      if (rule.startsWith('*.')) {
        const suffix = rule.slice(2);
        return hostname === suffix || hostname.endsWith(`.${suffix}`);
      }
      return rule.includes(':') ? hostPort === rule : hostname === rule;
    });
  };

  const isFeishuDoc = () =>
    Boolean(
      document.querySelector('[data-block-id], [data-record-id], .bear-web-x-container, .docx-container'),
    );

  // Wait for SPA hydration before extracting.
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const hasBlocks = document.querySelectorAll('[data-block-id], [data-record-id]').length >= 2;
    const textLen = (document.body?.innerText || '').trim().length;
    if (hasBlocks || textLen > 200) {
      await pause(900);
      break;
    }
    await pause(250);
  }

  const finalUrl = location.href;
  if (allowedHosts.length > 0 && !isCurrentHostAllowed(finalUrl)) {
    return { blocked: true, url: finalUrl };
  }
  const title = (document.title || '').trim();

  if (mode === 'html') {
    const rawHtml = document.body?.outerHTML || document.documentElement?.outerHTML || '';
    const truncated = rawHtml.length > maxChars;
    return {
      url: finalUrl,
      title,
      kind: 'html',
      content: truncated ? rawHtml.slice(0, maxChars) : rawHtml,
      truncated,
      links: [],
    };
  }

  const cleanText = (str) =>
    String(str || '')
      .replace(/\u200b/g, '')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  const collectLinks = () => {
    const seen = new Set();
    const links = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.href;
      if (!href || (!href.startsWith('http://') && !href.startsWith('https://'))) continue;
      if (seen.has(href)) continue;
      seen.add(href);
      const label = cleanText(a.innerText || a.textContent || '').slice(0, 140);
      links.push({ text: label, href });
      if (links.length >= 100) break;
    }
    return links;
  };

  if (isFeishuDoc()) {
    const findScrollContainer = () => {
      const preferred = [
        '.bear-web-x-container',
        '.doc-scroller',
        '.docx-scroller',
        '.suite-body-wrapper',
        '.wiki-content-scroller',
      ];
      for (const sel of preferred) {
        const el = document.querySelector(sel);
        if (el && el.scrollHeight > el.clientHeight + 80) return el;
      }
      let best = null;
      let bestDelta = 80;
      for (const el of document.querySelectorAll('div, main, section')) {
        if (el.clientHeight < 200) continue;
        const delta = el.scrollHeight - el.clientHeight;
        if (delta <= bestDelta) continue;
        const oy = getComputedStyle(el).overflowY;
        if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') {
          best = el;
          bestDelta = delta;
        }
      }
      return best || document.scrollingElement || document.documentElement;
    };

    const formatTableEl = (tableEl) => {
      const rows = [];
      const trs = tableEl.querySelectorAll('tr');
      for (const tr of trs) {
        const cells = Array.from(tr.querySelectorAll('th, td')).map((cell) =>
          cleanText(cell.innerText || cell.textContent || '')
            .replace(/\|/g, '\\|')
            .replace(/\n+/g, '<br>'),
        );
        if (cells.length > 0) rows.push(cells);
      }
      if (rows.length === 0) return '';
      const cols = Math.max(...rows.map((r) => r.length));
      const pad = (r) => {
        const out = r.slice();
        while (out.length < cols) out.push('');
        return `| ${out.join(' | ')} |`;
      };
      const sep = `| ${Array(cols).fill('---').join(' | ')} |`;
      return [pad(rows[0]), sep, ...rows.slice(1).map(pad)].join('\n');
    };

    const formatCodeEl = (el) => {
      const langBtn = el.querySelector('.code-block-header-btn');
      const rawLang = cleanText(langBtn?.innerText || '');
      const lang = rawLang && rawLang.toLowerCase() !== 'plain text' ? rawLang : '';
      const lineNodes = el.querySelectorAll('.code-block-content .ace-line, .code-block-zone-container .ace-line');
      if (lineNodes.length > 0) {
        const lines = Array.from(lineNodes).map((n) =>
          String(n.textContent || '').replace(/\u200b/g, '').replace(/\r\n/g, '\n'),
        );
        const code = lines.join('\n').trimEnd();
        if (!code) return '';
        return `\`\`\`${lang}\n${code}\n\`\`\``;
      }
      const code = String(el.innerText || '')
        .replace(/\u200b/g, '')
        .replace(/\r\n/g, '\n')
        .trim();
      if (!code) return '';
      return `\`\`\`${lang}\n${code}\n\`\`\``;
    };

    const CONTAINER_TYPES = new Set([
      'page',
      'grid',
      'grid_column',
      'view',
      'synced_source',
      'synced_reference',
      'table_cell',
      'callout',
    ]);

    const collected = new Map();

    const harvestVisibleBlocks = () => {
      // Capture page title header if rendered outside leaf text blocks.
      const pageHeader = document.querySelector(
        'h1.page-block-content, .page-block-header h1, [data-block-type="page"] h1',
      );
      if (pageHeader && !collected.has('__page_title__')) {
        const headerText = cleanText(pageHeader.innerText || '');
        if (headerText && headerText.length < 300) {
          collected.set('__page_title__', `# ${headerText}`);
        }
      }

      const covered = new Set();
      const nodes = document.querySelectorAll('[data-block-id], [data-record-id]');
      for (const el of nodes) {
        const id = el.getAttribute('data-block-id') || el.getAttribute('data-record-id');
        if (!id || covered.has(id)) continue;

        const blockType = (el.getAttribute('data-block-type') || '').toLowerCase();
        if (CONTAINER_TYPES.has(blockType)) continue;

        // Skip blocks nested inside an already-captured table/code block.
        const parentTableOrCode = el.parentElement?.closest(
          '[data-block-type="table"], [data-block-type="code"], table',
        );
        if (parentTableOrCode && parentTableOrCode !== el) continue;

        let formatted = '';
        if (blockType === 'table' || el.tagName === 'TABLE' || el.querySelector(':scope > table')) {
          const tableNode = el.tagName === 'TABLE' ? el : el.querySelector('table');
          formatted = tableNode ? formatTableEl(tableNode) : cleanText(el.innerText || '');
          for (const child of el.querySelectorAll('[data-block-id], [data-record-id]')) {
            const cid = child.getAttribute('data-block-id') || child.getAttribute('data-record-id');
            if (cid) covered.add(cid);
          }
        } else if (blockType === 'code') {
          formatted = formatCodeEl(el);
          for (const child of el.querySelectorAll('[data-block-id], [data-record-id]')) {
            const cid = child.getAttribute('data-block-id') || child.getAttribute('data-record-id');
            if (cid) covered.add(cid);
          }
        } else if (blockType === 'divider') {
          formatted = '---';
        } else {
          // If this block contains child data-block-id elements, let children emit themselves.
          if (el.querySelector('[data-block-id], [data-record-id]')) continue;
          const raw = cleanText(el.innerText || '');
          if (!raw) continue;
          const headingMatch = blockType.match(/^heading([1-9])$/);
          if (headingMatch) {
            const level = Math.min(6, Number(headingMatch[1]));
            formatted = `${'#'.repeat(level)} ${raw}`;
          } else if (blockType === 'bullet') {
            formatted = `- ${raw}`;
          } else if (blockType === 'ordered') {
            formatted = /^\d+[.)]\s/.test(raw) ? raw : `1. ${raw}`;
          } else if (blockType === 'quote') {
            formatted = raw
              .split('\n')
              .map((line) => `> ${line}`)
              .join('\n');
          } else if (blockType === 'todo') {
            formatted = `- [ ] ${raw}`;
          } else {
            formatted = raw;
          }
        }

        if (formatted) {
          const prev = collected.get(id);
          if (!prev || formatted.length > prev.length) {
            collected.set(id, formatted);
          }
        }
      }
    };

    const scroller = findScrollContainer();
    const initialTop = scroller.scrollTop || 0;
    scroller.scrollTop = 0;
    await pause(250);
    harvestVisibleBlocks();

    let stagnant = 0;
    let lastTop = -1;
    const maxSteps = 70;
    for (let step = 0; step < maxSteps; step++) {
      const viewH = Math.max(300, scroller.clientHeight || window.innerHeight || 800);
      const maxTop = Math.max(0, scroller.scrollHeight - viewH);
      if (maxTop <= 0) break;
      const nextTop = Math.min(maxTop, (scroller.scrollTop || 0) + Math.floor(viewH * 0.72));
      scroller.scrollTop = nextTop;
      await pause(180);
      harvestVisibleBlocks();
      if (Math.abs((scroller.scrollTop || 0) - lastTop) < 4) {
        stagnant++;
        if (stagnant >= 2) break;
      } else {
        stagnant = 0;
      }
      lastTop = scroller.scrollTop || 0;
      if (lastTop >= maxTop - 4) break;
    }

    scroller.scrollTop = initialTop;

    const blocks = Array.from(collected.values());
    let content = blocks.join('\n\n');
    if (content.trim().length < 40) {
      content = cleanText(document.body?.innerText || '');
    }
    const truncated = content.length > maxChars;
    return {
      url: finalUrl,
      title,
      kind: 'feishu-doc',
      blockCount: blocks.length,
      content: truncated ? content.slice(0, maxChars) : content,
      truncated,
      links: collectLinks(),
    };
  }

  // Generic authenticated web page extraction
  const root =
    document.querySelector('main, article, [role="main"]') || document.body;
  let content = cleanText(root?.innerText || '');
  if (content.length < 40 && root !== document.body) {
    content = cleanText(document.body?.innerText || '');
  }
  const truncated = content.length > maxChars;
  return {
    url: finalUrl,
    title,
    kind: 'page',
    content: truncated ? content.slice(0, maxChars) : content,
    truncated,
    links: collectLinks(),
  };
}

async function executeReadPageAction(params, settings) {
  const targetUrl = String(params?.url || '').trim();
  if (!isHostAllowed(targetUrl, settings.allowedHosts)) {
    throw {
      code: 'HOST_NOT_ALLOWED',
      message: `Host is not in browser bridge allowlist: ${targetUrl}`,
    };
  }

  const tab = await chrome.tabs.create({ url: targetUrl, active: false });
  const tabId = tab.id;
  if (typeof tabId !== 'number') {
    throw { code: 'TAB_CREATE_FAILED', message: 'Failed to open background tab' };
  }

  try {
    const loadTimeoutMs = Math.max(5_000, Math.min(Number(params?.loadTimeoutMs) || 20_000, 45_000));
    const loadedTab = await waitForTabComplete(tabId, loadTimeoutMs);
    const currentUrl = loadedTab?.url || targetUrl;

    if (isLikelyLoginUrl(currentUrl)) {
      throw {
        code: 'AUTH_REQUIRED',
        message: `Local browser session is not logged in (redirected to ${currentUrl})`,
      };
    }
    if (currentUrl && currentUrl !== 'about:blank' && !isHostAllowed(currentUrl, settings.allowedHosts)) {
      throw {
        code: 'HOST_NOT_ALLOWED',
        message: `Page redirected outside browser bridge allowlist: ${currentUrl}`,
      };
    }

    const waitMs = Number(params?.waitMs) || 4000;
    const requestedMaxChars = Number(params?.maxChars);
    const maxChars = Number.isFinite(requestedMaxChars) && requestedMaxChars > 0
      ? Math.min(requestedMaxChars, HARD_PAGE_MAX_CHARS)
      : DEFAULT_PAGE_MAX_CHARS;
    const mode = params?.mode === 'html' ? 'html' : 'text';

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: extractPageInTab,
      args: [{ waitMs, maxChars, mode, allowedHosts: settings.allowedHosts }],
    });

    const extracted = results?.[0]?.result;
    if (!extracted) {
      throw { code: 'EXTRACT_FAILED', message: 'Failed to extract page content from tab' };
    }
    if (extracted.blocked || (extracted.url && !isHostAllowed(extracted.url, settings.allowedHosts))) {
      throw {
        code: 'HOST_NOT_ALLOWED',
        message: `Page navigated outside browser bridge allowlist: ${extracted.url || currentUrl}`,
      };
    }
    if (extracted.url && isLikelyLoginUrl(extracted.url)) {
      throw {
        code: 'AUTH_REQUIRED',
        message: `Local browser session is not logged in (redirected to ${extracted.url})`,
      };
    }
    return extracted;
  } finally {
    chrome.tabs.remove(tabId).catch(() => {});
  }
}

// Executed inside the target page via chrome.scripting.executeScript for
// write-gated declarative DOM inspection and editing (e.g. rich-text drafts).
// Must remain completely self-contained (no outer closures).
async function runPageActionsInTab(options) {
  const waitMs = Math.max(500, Math.min(Number(options?.waitMs) || 5000, 20000));
  const actions = Array.isArray(options?.actions) ? options.actions : [];
  const allowedHosts = Array.isArray(options?.allowedHosts) ? options.allowedHosts : [];
  const pause = (ms) => new Promise((r) => setTimeout(r, ms));
  const SUBMIT_GUARD_RE = /(提交|发布|submit|publish)/i;
  const isCurrentHostAllowed = (urlStr) => {
    let parsed;
    try {
      parsed = new URL(urlStr);
    } catch {
      return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const hostname = parsed.hostname.toLowerCase();
    const hostPort = parsed.host.toLowerCase();
    return allowedHosts.some((rule) => {
      if (!rule) return false;
      if (rule.startsWith('*.')) {
        const suffix = rule.slice(2);
        return hostname === suffix || hostname.endsWith(`.${suffix}`);
      }
      return rule.includes(':') ? hostPort === rule : hostname === rule;
    });
  };

  const clean = (s) => String(s || '').replace(/\u200b|\ufeff/g, '').replace(/\s+/g, ' ').trim();

  // Wait for SPA content to mount.
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (allowedHosts.length > 0 && !isCurrentHostAllowed(location.href)) {
      return { blocked: true, url: location.href };
    }
    const textLen = (document.body?.innerText || '').trim().length;
    if (textLen > 200) {
      await pause(1000);
      break;
    }
    await pause(250);
  }
  if (allowedHosts.length > 0 && !isCurrentHostAllowed(location.href)) {
    return { blocked: true, url: location.href };
  }

  const findElements = (spec) => {
    const selector = typeof spec?.selector === 'string' && spec.selector.trim() ? spec.selector.trim() : '*';
    let list = Array.from(document.querySelectorAll(selector));
    if (typeof spec?.textContains === 'string' && spec.textContains) {
      const needle = spec.textContains;
      list = list.filter((el) => clean(el.innerText || el.textContent).includes(needle));
    }
    if (typeof spec?.exactText === 'string' && spec.exactText) {
      const needle = spec.exactText;
      list = list.filter((el) => clean(el.innerText || el.textContent) === needle);
    }
    if (spec?.visibleOnly) {
      list = list.filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
    }
    return list;
  };

  const describeEl = (el) => {
    const r = el.getBoundingClientRect();
    const editAncestor = el.closest('[contenteditable="true"], textarea, input');
    return {
      tag: el.tagName.toLowerCase(),
      id: el.id || '',
      className: typeof el.className === 'string' ? el.className.slice(0, 140) : '',
      role: el.getAttribute('role') || '',
      contentEditable: el.getAttribute('contenteditable') || '',
      dataAttrs: Array.from(el.attributes)
        .filter((a) => a.name.startsWith('data-'))
        .slice(0, 8)
        .map((a) => `${a.name}=${a.value.slice(0, 60)}`),
      text: clean(el.innerText || el.textContent).slice(0, 160),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
      hasEditableAncestor: Boolean(editAncestor),
      editableAncestorClass:
        editAncestor && typeof editAncestor.className === 'string'
          ? editAncestor.className.slice(0, 100)
          : '',
    };
  };

  const findNearestEditableAfterText = (anchorText, targetSelector, offsetIndex) => {
    const sel = targetSelector || '[contenteditable="true"], [data-slate-editor="true"], textarea, input[type="text"]';
    // Find the deepest visible element containing anchorText
    const all = Array.from(document.querySelectorAll('*')).filter((el) => {
      const t = clean(el.innerText || el.textContent);
      if (!t.includes(anchorText)) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    if (all.length === 0) return null;
    // Prefer the most specific (smallest text length) match
    all.sort((a, b) => clean(a.innerText || a.textContent).length - clean(b.innerText || b.textContent).length);
    const anchor = all[0];

    const candidates = Array.from(document.querySelectorAll(sel)).filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });

    // Elements strictly following anchor in DOM order (or inside anchor's container after anchor)
    const following = candidates.filter((el) => {
      if (el === anchor) return false;
      const pos = anchor.compareDocumentPosition(el);
      return Boolean(pos & Node.DOCUMENT_POSITION_FOLLOWING);
    });
    const idx = Math.max(0, Number(offsetIndex) || 0);
    return following[idx] || null;
  };

  const placeCaret = (el, position) => {
    el.scrollIntoView({ block: 'center' });
    el.focus();
    const tag = el.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea') {
      const len = el.value.length;
      const pos = position === 'start' ? 0 : len;
      el.setSelectionRange(pos, pos);
      return;
    }
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(position === 'start');
    sel.removeAllRanges();
    sel.addRange(range);
  };

  const results = [];
  for (let i = 0; i < actions.length; i++) {
    const act = actions[i] || {};
    const type = String(act.type || '');

    if (type === 'wait') {
      const ms = Math.max(0, Math.min(Number(act.ms) || 500, 15000));
      await pause(ms);
      results.push({ i, type, ok: true, waitedMs: ms });
      continue;
    }

    if (type === 'inspect') {
      const limit = Math.max(1, Math.min(Number(act.limit) || 30, 80));
      const matched = findElements(act);
      results.push({
        i,
        type,
        ok: true,
        count: matched.length,
        items: matched.slice(0, limit).map(describeEl),
      });
      continue;
    }

    if (type === 'inspectNearText') {
      const anchorText = String(act.anchorText || '');
      const all = Array.from(document.querySelectorAll('*')).filter((el) => {
        const t = clean(el.innerText || el.textContent);
        if (!t.includes(anchorText)) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      });
      all.sort((a, b) => clean(a.innerText || a.textContent).length - clean(b.innerText || b.textContent).length);
      const anchor = all[0] || null;
      let subtree = [];
      if (anchor) {
        let container = anchor;
        for (let up = 0; up < (Number(act.ascend) || 4); up++) {
          if (container.parentElement && container.parentElement !== document.body) {
            container = container.parentElement;
          }
        }
        const limit = Math.max(1, Math.min(Number(act.limit) || 40, 100));
        subtree = [describeEl(container), ...Array.from(container.querySelectorAll('*')).slice(0, limit).map(describeEl)];
      }
      results.push({
        i,
        type,
        ok: Boolean(anchor),
        anchor: anchor ? describeEl(anchor) : null,
        subtree,
      });
      continue;
    }

    if (type === 'focus') {
      let target = null;
      if (act.afterText) {
        target = findNearestEditableAfterText(String(act.afterText), act.selector, act.index);
      } else {
        const matched = findElements(act);
        target = matched[Math.max(0, Number(act.index) || 0)] || null;
      }
      if (!target) {
        results.push({ i, type, ok: false, error: 'Target element not found' });
        continue;
      }
      if (act.clickFirst !== false) {
        const rect = target.getBoundingClientRect();
        const cx = rect.left + Math.min(rect.width / 2, 20);
        const cy = rect.top + Math.min(rect.height / 2, 12);
        target.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
        target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }));
      }
      placeCaret(target, act.position === 'start' ? 'start' : 'end');
      await pause(150);
      results.push({ i, type, ok: true, target: describeEl(target) });
      continue;
    }

    if (type === 'insertText') {
      const text = String(act.text || '');
      let target = document.activeElement;
      if (act.afterText) {
        target = findNearestEditableAfterText(String(act.afterText), act.selector, act.index);
        if (target) {
          placeCaret(target, act.position === 'start' ? 'start' : 'end');
          await pause(120);
        }
      } else if (act.selector) {
        const matched = findElements(act);
        target = matched[Math.max(0, Number(act.index) || 0)] || null;
        if (target) {
          placeCaret(target, act.position === 'start' ? 'start' : 'end');
          await pause(120);
        }
      }
      if (!target) {
        results.push({ i, type, ok: false, error: 'No target element to insert text into' });
        continue;
      }

      const tag = target.tagName.toLowerCase();
      if (tag === 'input' || tag === 'textarea') {
        const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        const nextVal = act.replace ? text : `${target.value}${text}`;
        if (setter) setter.call(target, nextVal);
        else target.value = nextVal;
        target.dispatchEvent(new Event('input', { bubbles: true }));
        target.dispatchEvent(new Event('change', { bubbles: true }));
        results.push({ i, type, ok: true, method: 'value', length: nextVal.length });
        continue;
      }

      const beforeLen = clean(target.innerText || target.textContent).length;
      const method = act.method || 'auto';
      let used = 'none';

      if (method === 'paste' || method === 'auto') {
        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', text);
          const ev = new ClipboardEvent('paste', {
            bubbles: true,
            cancelable: true,
            clipboardData: dt,
          });
          target.dispatchEvent(ev);
          used = 'paste';
          await pause(200);
        } catch {
          // fall through to execCommand
        }
      }

      const afterPasteLen = clean(target.innerText || target.textContent).length;
      if ((method === 'execCommand' || (method === 'auto' && afterPasteLen === beforeLen))) {
        const lines = text.split('\n');
        for (let li = 0; li < lines.length; li++) {
          if (lines[li]) {
            document.execCommand('insertText', false, lines[li]);
          }
          if (li < lines.length - 1) {
            document.execCommand('insertParagraph', false);
          }
          await pause(40);
        }
        used = 'execCommand';
      }

      await pause(200);
      const finalLen = clean(target.innerText || target.textContent).length;
      results.push({ i, type, ok: finalLen > beforeLen || text.length === 0, method: used, beforeLen, finalLen });
      continue;
    }

    if (type === 'click') {
      const matched = findElements(act);
      const target = matched[Math.max(0, Number(act.index) || 0)] || null;
      if (!target) {
        results.push({ i, type, ok: false, error: 'Click target not found' });
        continue;
      }
      const label = clean(target.innerText || target.textContent || target.getAttribute('aria-label') || '');
      if (!act.allowSubmit && SUBMIT_GUARD_RE.test(label)) {
        results.push({ i, type, ok: false, error: `Blocked submit-like click target: "${label}"` });
        continue;
      }
      target.scrollIntoView({ block: 'center' });
      target.click();
      await pause(200);
      results.push({ i, type, ok: true, target: describeEl(target) });
      continue;
    }

    if (type === 'readText') {
      const maxChars = Math.max(500, Math.min(Number(act.maxChars) || 40000, 120000));
      const root = act.selector ? document.querySelector(act.selector) : document.body;
      const text = String(root?.innerText || '').slice(0, maxChars);
      results.push({ i, type, ok: true, length: text.length, text });
      continue;
    }

    results.push({ i, type, ok: false, error: `Unsupported action type: ${type}` });
  }

  return {
    url: location.href,
    title: document.title || '',
    results,
  };
}

async function executePageActions(params, settings) {
  const targetUrl = String(params?.url || '').trim();
  if (!settings.allowWrite) {
    throw {
      code: 'WRITE_DISABLED',
      message: 'page-actions is blocked while read-only mode is enabled in extension popup',
    };
  }
  if (!isHostAllowed(targetUrl, settings.allowedHosts)) {
    throw {
      code: 'HOST_NOT_ALLOWED',
      message: `Host is not in browser bridge allowlist: ${targetUrl}`,
    };
  }

  const tab = await chrome.tabs.create({ url: targetUrl, active: false });
  const tabId = tab.id;
  if (typeof tabId !== 'number') {
    throw { code: 'TAB_CREATE_FAILED', message: 'Failed to open tab for page-actions' };
  }

  try {
    const loadTimeoutMs = Math.max(5_000, Math.min(Number(params?.loadTimeoutMs) || 20_000, 45_000));
    const loadedTab = await waitForTabComplete(tabId, loadTimeoutMs);
    const currentUrl = loadedTab?.url || targetUrl;

    if (isLikelyLoginUrl(currentUrl)) {
      throw {
        code: 'AUTH_REQUIRED',
        message: `Local browser session is not logged in (redirected to ${currentUrl})`,
      };
    }
    if (currentUrl && currentUrl !== 'about:blank' && !isHostAllowed(currentUrl, settings.allowedHosts)) {
      throw {
        code: 'HOST_NOT_ALLOWED',
        message: `Page redirected outside browser bridge allowlist: ${currentUrl}`,
      };
    }

    const waitMs = Number(params?.waitMs) || 5000;
    const actions = Array.isArray(params?.actions) ? params.actions : [];

    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: runPageActionsInTab,
      args: [{ waitMs, actions, allowedHosts: settings.allowedHosts }],
    });

    const out = results?.[0]?.result;
    if (!out) {
      throw { code: 'ACTION_FAILED', message: 'Failed to execute page actions in tab' };
    }
    if (out.blocked || (out.url && !isHostAllowed(out.url, settings.allowedHosts))) {
      throw {
        code: 'HOST_NOT_ALLOWED',
        message: `Page navigated outside browser bridge allowlist: ${out.url || currentUrl}`,
      };
    }
    return out;
  } finally {
    if (!params?.keepOpen) {
      chrome.tabs.remove(tabId).catch(() => {});
    }
  }
}

async function handleBridgeRequest(req, gatewayUrl) {
  const startedAt = Date.now();
  const action =
    req.action === 'fetch'
      ? 'fetch'
      : req.action === 'page-actions'
        ? 'page-actions'
        : 'read-page';
  const targetUrl = String(req.params?.url || '');
  const method =
    action === 'fetch'
      ? String(req.params?.method || 'GET').toUpperCase()
      : action === 'page-actions'
        ? 'EDIT'
        : 'TAB';
  runtimeState.inFlight++;

  try {
    const settings = await getSettings();
    if (!settings.enabled) {
      throw { code: 'BRIDGE_PAUSED', message: 'Browser bridge is paused in extension popup' };
    }

    const result =
      action === 'fetch'
        ? await executeFetchAction(req.params, settings)
        : action === 'page-actions'
          ? await executePageActions(req.params, settings)
          : await executeReadPageAction(req.params, settings);

    const statusLabel =
      action === 'fetch'
        ? `OK (${result.status})`
        : action === 'page-actions'
          ? `OK (${(result.results || []).length} steps)`
          : `OK (${(result.content || '').length} chars)`;
    await appendAudit({
      action,
      method,
      url: targetUrl,
      status: statusLabel,
      durationMs: Date.now() - startedAt,
    });
    await postReply(gatewayUrl, { id: req.id, ok: true, result });
  } catch (err) {
    const code = err && typeof err.code === 'string' ? err.code : 'EXECUTION_ERROR';
    const message =
      err && typeof err.message === 'string'
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    await appendAudit({
      action,
      method,
      url: targetUrl,
      status: `ERR (${code})`,
      durationMs: Date.now() - startedAt,
    });
    await postReply(gatewayUrl, { id: req.id, ok: false, code, error: message });
  } finally {
    runtimeState.inFlight = Math.max(0, runtimeState.inFlight - 1);
  }
}

async function runPollLoop(gen) {
  pollRunning = true;
  let backoffMs = 2000;
  let isFirstPoll = true;

  try {
    while (gen === loopGeneration) {
      const settings = await getSettings();
      const clientId = await getClientId();
      const recentAudit = await getAuditLog();
      const gatewayUrl = settings.gatewayUrl;

      const controller = new AbortController();
      activeAbortController = controller;

      try {
        const resp = await fetch(`${gatewayUrl}/api/browser-bridge/poll`, {
          method: 'POST',
          credentials: 'include',
          redirect: 'manual',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            clientId,
            version: EXTENSION_VERSION,
            userAgent: navigator.userAgent,
            enabled: settings.enabled,
            allowedHosts: settings.allowedHosts,
            allowWrite: settings.allowWrite,
            recentAudit,
            immediate: isFirstPoll,
          }),
          signal: controller.signal,
        });
        isFirstPoll = false;

        if (gen !== loopGeneration) break;

        if (resp.type === 'opaqueredirect' || resp.status === 302 || resp.status === 401) {
          runtimeState.connection = 'auth_required';
          runtimeState.lastError = `网关未登录，请先在浏览器打开 ${gatewayUrl}/`;
          await updateBadge(settings);
          await sleep(5000);
          continue;
        }

        if (!resp.ok) {
          runtimeState.connection = 'error';
          runtimeState.lastError = `网关返回 HTTP ${resp.status}`;
          await updateBadge(settings);
          await sleep(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 15000);
          continue;
        }

        runtimeState.connection = settings.enabled ? 'connected' : 'paused';
        runtimeState.lastError = '';
        runtimeState.lastConnectedAt = new Date().toISOString();
        backoffMs = 2000;
        await updateBadge(settings);

        const data = await resp.json();
        if (Array.isArray(data?.requests) && data.requests.length > 0) {
          for (const item of data.requests) {
            void handleBridgeRequest(item, gatewayUrl);
          }
        }
        if (data?.replaced) {
          await sleep(300);
        }
      } catch (err) {
        if (gen !== loopGeneration) break;
        if (err && err.name === 'AbortError') continue;
        runtimeState.connection = 'error';
        runtimeState.lastError = err instanceof Error ? err.message : String(err);
        await updateBadge(settings);
        await sleep(backoffMs);
        backoffMs = Math.min(backoffMs * 2, 15000);
      } finally {
        if (activeAbortController === controller) {
          activeAbortController = null;
        }
      }
    }
  } finally {
    if (gen === loopGeneration) {
      pollRunning = false;
    }
  }
}

function restartPollLoop() {
  loopGeneration++;
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  runtimeState.connection = 'connecting';
  void runPollLoop(loopGeneration);
}

function ensurePolling() {
  if (!pollRunning) {
    restartPollLoop();
  }
}

async function ensureWatchdogAlarm() {
  try {
    await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 0.5 });
  } catch {
    try {
      await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
    } catch {
      // ignore
    }
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void ensureWatchdogAlarm();
  restartPollLoop();
});

chrome.runtime.onStartup.addListener(() => {
  void ensureWatchdogAlarm();
  restartPollLoop();
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) {
    ensurePolling();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    if (msg?.type === 'getState') {
      const settings = await getSettings();
      const audit = await getAuditLog();
      sendResponse({ ok: true, settings, runtime: runtimeState, audit });
      return;
    }
    if (msg?.type === 'saveSettings') {
      const settings = await saveSettings(msg.patch || {});
      await updateBadge(settings);
      restartPollLoop();
      sendResponse({ ok: true, settings, runtime: runtimeState });
      return;
    }
    if (msg?.type === 'reconnect') {
      restartPollLoop();
      sendResponse({ ok: true });
      return;
    }
    if (msg?.type === 'clearAudit') {
      await chrome.storage.local.set({ [STORAGE_KEY_AUDIT]: [] });
      restartPollLoop();
      sendResponse({ ok: true });
      return;
    }
    sendResponse({ ok: false, error: 'Unknown message type' });
  })();
  return true;
});

void ensureWatchdogAlarm();
ensurePolling();
