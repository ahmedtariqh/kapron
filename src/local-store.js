import {initial} from '../server/state.js';

const DB_NAME = 'kapron-local-hybrid';
const DB_VERSION = 2;
const STORES = ['meta', 'workspace', 'secrets', 'agents', 'groups', 'agentLogs', 'sandboxes', 'mcp', 'whispr'];
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function hasIdb() {
  return typeof indexedDB !== 'undefined';
}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of STORES) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Local storage unavailable.'));
  });
}

async function idbGet(storeName, key) {
  if (!hasIdb()) return null;
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).get(key);
      tx.oncomplete = () => resolve(req.result ?? null);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('IndexedDB read failed.'));
    });
  } finally { db.close(); }
}

async function idbPut(storeName, key, value) {
  if (!hasIdb()) return;
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('IndexedDB write failed.'));
    });
  } finally { db.close(); }
}

async function idbDelete(storeName, key) {
  if (!hasIdb()) return;
  const db = await openDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.objectStore(storeName).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('IndexedDB delete failed.'));
    });
  } finally { db.close(); }
}

async function idbAll(storeName) {
  if (!hasIdb()) return [];
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, 'readonly');
      const req = tx.objectStore(storeName).getAll();
      tx.oncomplete = () => resolve(req.result ?? []);
      tx.onerror = tx.onabort = () => reject(tx.error || new Error('IndexedDB scan failed.'));
    });
  } finally { db.close(); }
}

/**
 * Stable per-device UUID stored in both IndexedDB and localStorage so clearing
 * browser cookies never loses the device's identity or local workspace mirror.
 */
export async function getOrCreateDeviceId() {
  let id = null;
  try { id = await idbGet('meta', 'deviceId'); } catch {}
  if (!id || !UUID_RE.test(id)) {
    try { id = localStorage.getItem('kapron:device-id'); } catch {}
  }
  if (!id || !UUID_RE.test(id)) id = crypto.randomUUID();
  try { await idbPut('meta', 'deviceId', id); } catch {}
  try { localStorage.setItem('kapron:device-id', id); } catch {}
  return id;
}

export async function getLocalWorkspace() {
  const saved = await idbGet('workspace', 'current').catch(() => null);
  return saved?.state ? saved : {revision: 0, state: initial()};
}

export async function saveLocalWorkspace(revision, state) {
  await idbPut('workspace', 'current', {revision, state, updatedAt: new Date().toISOString()}).catch(() => {});
}

async function localCryptoKey() {
  let key = await idbGet('meta', 'vaultKey');
  if (!key) {
    key = await crypto.subtle.generateKey({name: 'AES-GCM', length: 256}, false, ['encrypt', 'decrypt']);
    await idbPut('meta', 'vaultKey', key);
  }
  return key;
}

function mask(v) {
  const s = String(v ?? '').trim();
  return s.length <= 8 ? '••••' : s.slice(0, 3) + '…' + s.slice(-4);
}

const STARTER_TEAMS = {
  business: {
    name: 'Business Ops Team',
    kind: 'business',
    description: 'Always-on micro-agents monitoring leads, operations, bugs, and daily executive summaries.',
    agents: [
      {name: 'Lead & Inbox Triage', role: 'coordinator', intervalMs: 300000, prompt: 'Scan queued business signals and classify urgency.'},
      {name: 'Revenue & Bug Sentinel', role: 'worker', intervalMs: 600000, prompt: 'Check revenue alerts and open bugs; escalate blockers.'},
      {name: 'Executive Brief Writer', role: 'worker', intervalMs: 3600000, prompt: 'Synthesize team blackboard notes into a daily brief.'},
    ],
  },
  life: {
    name: 'Life OS Team',
    kind: 'life',
    description: 'Personal assistant micro-agents managing schedule buffers, habits, goals, and opportunity digests.',
    agents: [
      {name: 'Schedule & Shift Sentinel', role: 'coordinator', intervalMs: 600000, prompt: 'Review upcoming shifts and commitments; flag conflicts early.'},
      {name: 'Habit & Goal Coach', role: 'worker', intervalMs: 1800000, prompt: 'Track active daily goals and suggest the next 25-minute block.'},
      {name: 'Opportunity Scout', role: 'worker', intervalMs: 3600000, prompt: 'Surface saved learning and career opportunities aligned with goals.'},
    ],
  },
};

/**
 * Full local-first API fallback used when the device is offline or when the
 * deployed Worker has no D1 database bound (storageMode === 'browser').
 */
export async function handleLocalApi(path, {method = 'GET', body} = {}) {
  const clean = path.replace(/^\/+/, '');
  const now = new Date().toISOString();

  if (clean === 'session' && method === 'GET') {
    const deviceId = await getOrCreateDeviceId();
    return {
      user: {id: 'device:' + deviceId, email: 'This device (local)', local: true, deviceId},
      vaultAvailable: Boolean(crypto?.subtle),
      gatewayProvider: null,
      authMode: 'device',
      storageMode: 'browser',
    };
  }

  if (clean === 'workspace' && method === 'GET') {
    return getLocalWorkspace();
  }
  if (clean === 'workspace' && method === 'PUT') {
    const nextRev = (body?.revision ?? 0) + 1;
    await saveLocalWorkspace(nextRev, body.state);
    return {revision: nextRev};
  }

  if (clean === 'connection-readiness') return {ready: []};
  if (clean === 'model-quota') return {limit: null, used: 0, day: now.slice(0, 10)};
  if (clean === 'integrations') return {notebooklm: {configured: false}};
  if (clean === 'jobs' && method === 'GET') return {runs: []};
  if (clean === 'shares' && method === 'GET') return {shares: []};
  if (clean === 'access-keys' && method === 'GET') return {keys: []};

  // Encrypted local secrets vault (WebCrypto AES-GCM with non-extractable key)
  if (clean === 'secrets' && method === 'GET') {
    const rows = await idbAll('secrets');
    return {
      secrets: rows.map(({sealed, iv, ...pub}) => pub),
      audit: [],
    };
  }
  if ((clean === 'secrets' && method === 'POST') || (/^secrets\/[^/]+$/.test(clean) && method === 'PUT')) {
    const id = method === 'PUT' ? clean.split('/')[1] : crypto.randomUUID();
    const key = await localCryptoKey();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const enc = await crypto.subtle.encrypt({name: 'AES-GCM', iv}, key, new TextEncoder().encode(String(body?.value ?? '')));
    const rec = {
      id,
      name: String(body?.name ?? '').trim(),
      scope: body?.scope || 'global',
      scopeId: body?.scopeId || null,
      description: String(body?.description ?? '').trim(),
      masked: mask(body?.value),
      expiresAt: body?.expiresAt ? new Date(body.expiresAt).toISOString() : null,
      createdAt: now,
      updatedAt: now,
      lastUsedAt: null,
      useCount: 0,
      expired: false,
      iv: Array.from(iv),
      sealed: Array.from(new Uint8Array(enc)),
    };
    await idbPut('secrets', id, rec);
    const {sealed: _s, iv: _i, ...pub} = rec;
    return pub;
  }
  if (/^secrets\/[^/]+$/.test(clean) && method === 'DELETE') {
    await idbDelete('secrets', clean.split('/')[1]);
    return {removed: true};
  }

  // Local sandboxes
  if (clean === 'sandboxes' && method === 'GET') return {sandboxes: await idbAll('sandboxes')};
  if (clean === 'sandboxes' && method === 'POST') {
    const id = crypto.randomUUID();
    const rec = {id, ...body, status: 'ready', updatedAt: now};
    await idbPut('sandboxes', id, rec);
    return rec;
  }
  if (/^sandboxes\/[^/]+\/probe$/.test(clean) && method === 'POST') {
    return {ok: true, mode: 'local-browser', checkedAt: now};
  }
  if (/^sandboxes\/[^/]+$/.test(clean) && method === 'DELETE') {
    await idbDelete('sandboxes', clean.split('/')[1]);
    return {removed: true};
  }

  // Local always-on agents & teams
  if (clean === 'agents' && method === 'GET') {
    return {groups: await idbAll('groups'), agents: await idbAll('agents'), logs: (await idbAll('agentLogs')).reverse().slice(0, 50)};
  }
  if (clean === 'agents' && method === 'POST') {
    const id = crypto.randomUUID();
    const rec = {
      id, name: body.name, groupId: body.groupId || null, role: body.role || 'worker', status: 'paused',
      intervalMs: Number(body.intervalMs) || 60000, sandboxId: body.sandboxId || null, prompt: body.prompt || '',
      secretIds: body.secretIds || [], runCount: 0, consecutiveErrors: 0, lastOutput: null, lastError: null, updatedAt: now,
    };
    await idbPut('agents', id, rec);
    return rec;
  }
  if (clean === 'agents/teams/provision' && method === 'POST') {
    const tpl = STARTER_TEAMS[body?.key];
    if (!tpl) throw new Error('Unknown team template.');
    const gid = crypto.randomUUID();
    const group = {id: gid, name: tpl.name, kind: tpl.kind, description: tpl.description, sharedMemory: {}, enabled: true, updatedAt: now};
    await idbPut('groups', gid, group);
    const agents = [];
    for (const a of tpl.agents) {
      const aid = crypto.randomUUID();
      const rec = {id: aid, ...a, groupId: gid, status: 'paused', sandboxId: null, secretIds: [], runCount: 0, consecutiveErrors: 0, lastOutput: null, lastError: null, updatedAt: now};
      await idbPut('agents', aid, rec);
      agents.push(rec);
    }
    return {group, agents};
  }
  if (/^agents\/[^/]+\/status$/.test(clean) && method === 'PATCH') {
    const id = clean.split('/')[1];
    const existing = await idbGet('agents', id);
    if (!existing) throw new Error('Agent not found.');
    const updated = {...existing, status: body?.status || 'paused', updatedAt: now};
    await idbPut('agents', id, updated);
    return updated;
  }
  if (/^agents\/[^/]+\/tick$/.test(clean) && method === 'POST') {
    const id = clean.split('/')[1];
    const existing = await idbGet('agents', id);
    if (!existing) throw new Error('Agent not found.');
    const output = `[${existing.name}] local browser tick #${existing.runCount + 1} complete.`;
    const updated = {...existing, runCount: existing.runCount + 1, lastRunAt: now, lastOutput: output, updatedAt: now};
    await idbPut('agents', id, updated);
    await idbPut('agentLogs', `${Date.now()}-${id}`, {agent_id: id, status: 'ok', output, created_at: now});
    return {ok: true, agentId: id, output};
  }
  if (/^agents\/[^/]+$/.test(clean) && method === 'DELETE') {
    await idbDelete('agents', clean.split('/')[1]);
    return {removed: true};
  }

  // Local MCP servers
  if (clean === 'mcp' && method === 'GET') return {servers: await idbAll('mcp')};
  if (clean === 'mcp' && method === 'POST') {
    const id = crypto.randomUUID();
    const rec = {id, ...body, status: 'idle', tools: [], lastError: null, enabled: true, updatedAt: now};
    await idbPut('mcp', id, rec);
    return rec;
  }
  if (/^mcp\/[^/]+$/.test(clean) && method === 'DELETE') {
    await idbDelete('mcp', clean.split('/')[1]);
    return {removed: true};
  }

  if (/^mcp\/[^/]+\/discover$/.test(clean) && method === 'POST') {
    const id = clean.split('/')[1];
    const existing = await idbGet('mcp', id);
    if (!existing) throw new Error('MCP server not found.');
    const updated = {...existing, status: existing.transport === 'stdio' ? 'local-ready' : 'configured', updatedAt: now};
    await idbPut('mcp', id, updated);
    return {server: updated, tools: updated.tools ?? []};
  }
  if (/^mcp\/[^/]+\/enabled$/.test(clean) && method === 'PATCH') {
    const id = clean.split('/')[1];
    const existing = await idbGet('mcp', id);
    if (!existing) throw new Error('MCP server not found.');
    const updated = {...existing, enabled: body?.enabled === true, updatedAt: now};
    await idbPut('mcp', id, updated);
    return updated;
  }
  if (clean === 'agents/teams' && method === 'POST') {
    const id = crypto.randomUUID();
    const rec = {id, name: body?.name || 'Custom Team', kind: body?.kind || 'custom', description: body?.description || '', sharedMemory: {}, enabled: true, updatedAt: now};
    await idbPut('groups', id, rec);
    return rec;
  }
  if (clean === 'control-plane' && method === 'POST') {
    const cmd = String(body?.command || '').trim();
    const m = cmd.match(/^\/kapron\s+([a-z]+)(?:\s+([a-z-]+))?(?:\s+([\s\S]*))?$/i);
    if (!m) return {handled: true, error: 'Use /kapron list <skills|workflows|connectors|agents|teams|sandboxes|secrets|mcp> or /kapron provision team <business|life>.'};
    const [, action, target = '', arg = ''] = m;
    if (action.toLowerCase() === 'list') {
      const t = target.toLowerCase();
      if (t === 'secrets') return {handled: true, data: (await handleLocalApi('secrets')).secrets, summary: 'Local encrypted secrets (plaintext hidden).'};
      if (t === 'agents') return {handled: true, data: (await handleLocalApi('agents')).agents, summary: 'Local agents.'};
      if (t === 'teams') return {handled: true, data: (await handleLocalApi('agents')).groups, summary: 'Local teams.'};
      if (t === 'sandboxes') return {handled: true, data: (await handleLocalApi('sandboxes')).sandboxes, summary: 'Local sandboxes.'};
      if (t === 'mcp') return {handled: true, data: (await handleLocalApi('mcp')).servers, summary: 'Local MCP servers.'};
      const ws = (await getLocalWorkspace()).state;
      const key = t === 'connectors' ? 'connections' : t;
      return {handled: true, data: ws[key] ?? [], summary: `Local ${t}: ${(ws[key] ?? []).length} item(s).`};
    }
    if (action.toLowerCase() === 'provision' && target.toLowerCase() === 'team') {
      if (!body?.confirmed) return {handled: true, requiresConfirmation: true, summary: `Confirm provisioning local ${arg} team?`};
      const res = await handleLocalApi('agents/teams/provision', {method: 'POST', body: {key: arg.toLowerCase()}});
      return {handled: true, data: res, summary: `Provisioned ${res.group.name} (${res.agents.length} agents) locally.`};
    }
    return {handled: true, error: `Local control-plane action "${action} ${target}" is not supported offline.`};
  }

  return null;
}


import {DEFAULT_WHISPR_SETTINGS, DEFAULT_TONE_STYLES} from './whispr-engine.js';

const WHISPR_LS_KEY = 'kapron:whispr-state:v1';

export function defaultWhisprState() {
  return {
    settings: {...DEFAULT_WHISPR_SETTINGS},
    dictionary: ['Kapron', 'OpenWhispr', 'Cloudflare', 'MCP'],
    autoLearned: [],
    snippets: [
      {id: 'snip-date', trigger: 'today date', replacement: '{{date_long}}'},
      {id: 'snip-sig', trigger: 'my signoff', replacement: 'Best regards,\n{{name}}'},
    ],
    toneStyles: {...DEFAULT_TONE_STYLES},
    history: [],
    notes: [],
  };
}

export async function getWhisprState() {
  const base = defaultWhisprState();
  let saved = null;
  try { saved = await idbGet('whispr', 'state'); } catch {}
  if (!saved) {
    try {
      const raw = localStorage.getItem(WHISPR_LS_KEY);
      if (raw) saved = JSON.parse(raw);
    } catch {}
  }
  if (!saved || typeof saved !== 'object') return base;
  return {
    ...base,
    ...saved,
    settings: {...base.settings, ...(saved.settings || {})},
    toneStyles: {...base.toneStyles, ...(saved.toneStyles || {})},
    dictionary: Array.isArray(saved.dictionary) ? saved.dictionary : base.dictionary,
    autoLearned: Array.isArray(saved.autoLearned) ? saved.autoLearned : [],
    snippets: Array.isArray(saved.snippets) ? saved.snippets : base.snippets,
    history: Array.isArray(saved.history) ? saved.history : [],
    notes: Array.isArray(saved.notes) ? saved.notes : [],
  };
}

export async function saveWhisprState(nextState) {
  const payload = {...nextState, updatedAt: new Date().toISOString()};
  try { await idbPut('whispr', 'state', payload); } catch {}
  try { localStorage.setItem(WHISPR_LS_KEY, JSON.stringify(payload)); } catch {}
  return payload;
}
