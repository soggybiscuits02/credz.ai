/**
 * credz.ai Seller Node — popup controller.
 * Talks only to the service worker (which owns config + offscreen control).
 */
const $ = (id) => document.getElementById(id);

const FIELDS = ['kind', 'routerUrl', 'nodeId', 'maxConcurrent', 'models', 'upstreamBaseUrl', 'upstreamDeployment', 'upstreamApiKey'];

function readForm() {
  return {
    kind: $('kind').value,
    routerUrl: $('routerUrl').value.trim(),
    nodeId: $('nodeId').value.trim(),
    maxConcurrent: Number($('maxConcurrent').value) || 4,
    models: $('models').value.split(',').map((s) => s.trim()).filter(Boolean),
    upstreamBaseUrl: $('upstreamBaseUrl').value.trim(),
    upstreamDeployment: $('upstreamDeployment').value.trim(),
    upstreamApiKey: $('upstreamApiKey').value,
  };
}

function writeForm(cfg) {
  $('kind').value = cfg.kind ?? 'local';
  $('routerUrl').value = cfg.routerUrl ?? '';
  $('nodeId').value = cfg.nodeId ?? '';
  $('maxConcurrent').value = cfg.maxConcurrent ?? 4;
  $('models').value = Array.isArray(cfg.models) ? cfg.models.join(', ') : '';
  $('upstreamBaseUrl').value = cfg.upstreamBaseUrl ?? '';
  $('upstreamDeployment').value = cfg.upstreamDeployment ?? '';
  $('upstreamApiKey').value = cfg.upstreamApiKey ?? '';
}

function setError(msg) {
  $('error-msg').textContent = msg || '';
}

function setPill(running) {
  const pill = $('state-pill');
  pill.classList.toggle('on', running);
  $('state-text').textContent = running ? 'live' : 'off';
}

function fmtMillis(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  return d.toLocaleTimeString();
}

function renderStatus(status) {
  const s = status?.stats ?? {};
  const running = status?.running === true;
  setPill(running);
  $('st-running').textContent = running ? 'yes' : 'no';
  $('st-polls').textContent = s.polls ?? 0;
  $('st-leases').textContent = s.leasesHandled ?? 0;
  $('st-preempted').textContent = s.preempted ?? 0;
  $('st-errors').textContent = s.errors ?? 0;
  $('st-lastpoll').textContent = fmtMillis(s.lastPollAt);
}

async function refresh() {
  const cfgRes = await chrome.runtime.sendMessage({ type: 'credz:get-config' });
  if (cfgRes?.ok) writeForm(cfgRes.config);
  const st = await chrome.runtime.sendMessage({ type: 'credz:status' });
  renderStatus(st?.status ?? null);
}

async function onSave() {
  setError('');
  const res = await chrome.runtime.sendMessage({ type: 'credz:save-config', config: readForm() });
  if (!res?.ok) {
    setError(res?.error ?? 'save failed');
    return;
  }
  $('saved-msg').textContent = 'Saved.';
  setTimeout(() => ($('saved-msg').textContent = ''), 1500);
}

async function onStart() {
  setError('');
  await onSave();
  $('start').disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'credz:start' });
    if (!res?.ok) setError(res?.error ?? 'start failed');
    else renderStatus(res?.status ?? null);
  } finally {
    $('start').disabled = false;
  }
}

async function onStop() {
  setError('');
  const res = await chrome.runtime.sendMessage({ type: 'credz:stop' });
  if (!res?.ok) setError(res?.error ?? 'stop failed');
  renderStatus(res?.status ?? { running: false });
}

$('save').addEventListener('click', onSave);
$('start').addEventListener('click', onStart);
$('stop').addEventListener('click', onStop);

// Live updates from the connector loop.
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'credz:event') {
    void chrome.runtime.sendMessage({ type: 'credz:status' }).then((res) => renderStatus(res?.status ?? null));
  }
});

void refresh();
setInterval(() => void refresh(), 2000);
