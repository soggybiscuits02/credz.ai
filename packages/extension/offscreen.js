/**
 * credz.ai Seller Node — offscreen document.
 *
 * Chrome MV3 service workers are terminated after ~30s of inactivity. The
 * offscreen document (reason: WORKERS) hosts the persistent pull-connector
 * loop and keeps it alive while the seller is offline/asleep. It also gives
 * the extension a DOM context (WebGPU-capable) for the future local
 * open-weight engine. The service worker wakes it on demand and forwards
 * config updates / status queries over chrome.runtime messaging.
 */
import { PullConnector } from './connector.js';

/** @type {PullConnector | null} */
let connector = null;
let currentKey = '';

function configKey(cfg) {
  return JSON.stringify(cfg);
}

async function startFromConfig(cfg) {
  const key = configKey(cfg);
  if (connector && key === currentKey) return status();
  await stopConnector();
  currentKey = key;
  connector = new PullConnector({ ...cfg, fetchImpl: globalThis.fetch.bind(globalThis) });
  connector.onEvent = (evt) => {
    // Persist lightweight status + forward events to the service worker/popup.
    void chrome.storage.local.get(['stats']).then(({ stats }) => {
      const next = {
        ...(stats ?? {}),
        nodeId: cfg.nodeId,
        kind: cfg.kind,
        routerUrl: cfg.routerUrl,
        running: connector?.running ?? false,
        ...connector.stats,
        lastEvent: { type: evt.type, at: Date.now(), ...(evt.message ? { message: evt.message } : {}) },
        updatedAt: Date.now(),
      };
      return chrome.storage.local.set({ stats: next });
    });
    chrome.runtime.sendMessage({ type: 'credz:event', evt }).catch(() => undefined);
  };
  await connector.start();
  return status();
}

async function stopConnector() {
  if (!connector) return { running: false };
  await connector.stop().catch(() => undefined);
  connector = null;
  currentKey = '';
  return { running: false };
}

function status() {
  return {
    running: !!connector?.running,
    nodeId: connector?.config.nodeId ?? null,
    kind: connector?.config.kind ?? null,
    stats: connector?.stats ?? null,
  };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    try {
      if (msg?.type === 'credz:start') {
        sendResponse({ ok: true, status: await startFromConfig(msg.config) });
      } else if (msg?.type === 'credz:stop') {
        sendResponse({ ok: true, status: await stopConnector() });
      } else if (msg?.type === 'credz:status') {
        sendResponse({ ok: true, status: status() });
      } else {
        sendResponse({ ok: false, error: 'unknown message' });
      }
    } catch (err) {
      sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  })();
  return true; // async response
});
