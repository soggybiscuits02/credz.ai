/**
 * credz.ai Seller Node — MV3 service worker.
 *
 * Responsibilities:
 *  - Own the persisted config (chrome.storage.local) and validate it.
 *  - Ensure the offscreen document exists (reason WORKERS) and forward
 *    start/stop/status commands to it.
 *  - A 20s chrome.alarms keep-alive pings the offscreen document (the same
 *    20s heartbeat the protocol spec calls for) so the poll loop survives
 *    service-worker suspension.
 *  - Reflect connection state on the action badge.
 *
 * The connector itself lives in offscreen.js so it is not killed at 30s.
 */
const OFFSCREEN_PATH = 'offscreen.html';
const KEEPALIVE_ALARM = 'credz-keepalive';
const DEFAULT_OFFSCREEN_URL = chrome.runtime.getURL(OFFSCREEN_PATH);

const DEFAULT_CONFIG = {
  routerUrl: 'http://localhost:8787',
  nodeId: '',
  kind: 'local',
  models: ['llama-3.3-70b'],
  upstreamBaseUrl: 'http://localhost:11434/v1',
  upstreamDeployment: '',
  upstreamApiKey: '',
  maxConcurrent: 4,
};

async function getConfig() {
  const { config } = await chrome.storage.local.get(['config']);
  return { ...DEFAULT_CONFIG, ...(config ?? {}) };
}

function validateConfig(cfg) {
  const errors = [];
  try {
    const u = new URL(cfg.routerUrl);
    if (!/^https?:$/.test(u.protocol)) errors.push('routerUrl must be http(s)');
  } catch {
    errors.push('routerUrl must be a valid URL');
  }
  try {
    const u = new URL(cfg.upstreamBaseUrl);
    if (!/^https?:$/.test(u.protocol)) errors.push('upstreamBaseUrl must be http(s)');
  } catch {
    errors.push('upstreamBaseUrl must be a valid URL');
  }
  if (!cfg.nodeId || typeof cfg.nodeId !== 'string') errors.push('nodeId is required');
  if (!['ptu', 'cloud', 'local', 'byok'].includes(cfg.kind)) errors.push('kind must be ptu|cloud|local|byok');
  if (!Array.isArray(cfg.models) || cfg.models.length === 0) errors.push('models must be a non-empty array');
  return { ok: errors.length === 0, errors };
}

async function hasOffscreen() {
  if (!chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [DEFAULT_OFFSCREEN_URL],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['WORKERS'],
      justification: 'credz.ai pull-only capacity connector needs a persistent poll loop and WebGPU-capable DOM context.',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Creating an already-existing document throws; treat as success.
    if (!msg.includes('Only a single offscreen')) throw err;
  }
}

async function sendToOffscreen(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch {
    // Offscreen may still be booting; retry once after a short delay.
    await new Promise((r) => setTimeout(r, 150));
    return chrome.runtime.sendMessage(message);
  }
}

async function startConnector() {
  const cfg = await getConfig();
  const v = validateConfig(cfg);
  if (!v.ok) return { ok: false, error: v.errors.join('; ') };
  await ensureOffscreen();
  await chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.33 }); // ~20s
  const res = await sendToOffscreen({ type: 'credz:start', config: cfg });
  await chrome.storage.local.set({ enabled: true });
  await updateBadge(res?.status?.running === true);
  return res ?? { ok: false, error: 'no response from offscreen worker' };
}

async function stopConnector() {
  await chrome.alarms.clear(KEEPALIVE_ALARM);
  let res = null;
  if (await hasOffscreen()) {
    res = await sendToOffscreen({ type: 'credz:stop' }).catch(() => null);
  }
  await chrome.storage.local.set({ enabled: false });
  await updateBadge(false);
  return res ?? { ok: true };
}

async function updateBadge(running) {
  try {
    await chrome.action.setBadgeText({ text: running ? 'ON' : '' });
    await chrome.action.setBadgeBackgroundColor({ color: running ? '#22c55e' : '#64748b' });
  } catch {
    /* ignore */
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    const cfg = await getConfig();
    await chrome.storage.local.set({ config: cfg });
  })();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      switch (msg?.type) {
        case 'credz:get-config':
          sendResponse({ ok: true, config: await getConfig(), enabled: (await chrome.storage.local.get(['enabled'])).enabled === true });
          break;
        case 'credz:save-config': {
          const next = { ...(await getConfig()), ...(msg.config ?? {}) };
          const v = validateConfig(next);
          if (!v.ok) {
            sendResponse({ ok: false, error: v.errors.join('; ') });
            break;
          }
          await chrome.storage.local.set({ config: next });
          sendResponse({ ok: true, config: next });
          break;
        }
        case 'credz:start':
          sendResponse(await startConnector());
          break;
        case 'credz:stop':
          sendResponse(await stopConnector());
          break;
        case 'credz:status': {
          if (!(await hasOffscreen())) {
            sendResponse({ ok: true, status: { running: false, stats: null } });
            break;
          }
          const res = await sendToOffscreen({ type: 'credz:status' }).catch(() => null);
          sendResponse(res ?? { ok: true, status: { running: false, stats: null } });
          break;
        }
        default:
          sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return true;
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  void (async () => {
    if (!(await hasOffscreen())) {
      const { enabled } = await chrome.storage.local.get(['enabled']);
      if (enabled) await startConnector().catch(() => undefined);
      return;
    }
    // 20s ping keeps the offscreen worker warm and lets it re-poll promptly.
    await sendToOffscreen({ type: 'credz:status' }).catch(() => undefined);
  })();
});
