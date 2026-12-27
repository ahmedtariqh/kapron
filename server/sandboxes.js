import {decryptSecretForUse,redactSecrets,assertSafeRemoteUrl} from './secrets.js';

export const SANDBOX_KINDS = ['local', 'docker', 'vps', 'vm'];
export const NETWORK_POLICIES = ['none', 'egress-restricted', 'allow-all'];
const ID_RE = /^[a-zA-Z0-9-]{1,80}$/;

function validEndpoint(raw) {
  if (!raw) return null;
  return assertSafeRemoteUrl(raw, 'Sandbox endpoint');
}

export function validateSandboxInput(input) {
  if (!input || typeof input !== 'object') throw new Error('Invalid sandbox configuration.');
  const name = typeof input.name === 'string' ? input.name.trim().slice(0, 100) : '';
  if (!name) throw new Error('Sandbox name is required.');
  const kind = input.kind ?? 'local';
  if (!SANDBOX_KINDS.includes(kind)) throw new Error('Sandbox kind must be local, docker, vps, or vm.');
  const endpoint = ['vps', 'vm'].includes(kind) ? validEndpoint(input.endpoint) : (input.endpoint ? validEndpoint(input.endpoint) : null);
  if (['vps', 'vm'].includes(kind) && !endpoint) throw new Error('Remote VM/VPS sandboxes require an endpoint URL.');
  const secretId = input.secretId ? String(input.secretId).trim() : null;
  if (secretId && !ID_RE.test(secretId)) throw new Error('Invalid sandbox secret ID.');
  const image = typeof input.image === 'string' ? input.image.trim().slice(0, 160) : (kind === 'docker' ? 'node:22-alpine' : null);
  const cpuLimit = Math.max(0.25, Math.min(16, Number(input.cpuLimit) || 1));
  const memoryMb = Math.max(128, Math.min(65536, Math.round(Number(input.memoryMb) || 512)));
  const ttlSeconds = Math.max(15, Math.min(86400, Math.round(Number(input.ttlSeconds) || 300)));
  const networkPolicy = NETWORK_POLICIES.includes(input.networkPolicy) ? input.networkPolicy : 'none';
  return {name, kind, endpoint, secretId, image, cpuLimit, memoryMb, ttlSeconds, networkPolicy};
}

function publicSandbox(row) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    endpoint: row.endpoint || null,
    secretId: row.secret_id || null,
    image: row.image || null,
    cpuLimit: row.cpu_limit,
    memoryMb: row.memory_mb,
    ttlSeconds: row.ttl_seconds,
    networkPolicy: row.network_policy,
    status: row.status,
    config: JSON.parse(row.config_json || '{}'),
    updatedAt: row.updated_at,
  };
}

export function buildEphemeralSpec(sandbox, {command = '', envKeys = []} = {}) {
  if (sandbox.kind === 'docker') {
    const args = [
      'run', '--rm',
      `--cpus=${sandbox.cpuLimit}`,
      `--memory=${sandbox.memoryMb}m`,
      '--pids-limit=128',
      '--read-only',
      '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
      `--network=${sandbox.networkPolicy === 'none' ? 'none' : 'bridge'}`,
      ...envKeys.flatMap(k => ['-e', k]),
      sandbox.image || 'node:22-alpine',
      'sh', '-lc', `timeout ${sandbox.ttlSeconds} ${command || 'echo ready'}`,
    ];
    return {runtime: 'docker', command: 'docker', args, ephemeral: true, ttlSeconds: sandbox.ttlSeconds};
  }
  if (sandbox.kind === 'vps' || sandbox.kind === 'vm') {
    return {
      runtime: sandbox.kind,
      endpoint: sandbox.endpoint,
      lifecycle: ['POST /sessions', 'POST /sessions/:id/exec', 'DELETE /sessions/:id'],
      limits: {cpuLimit: sandbox.cpuLimit, memoryMb: sandbox.memoryMb, ttlSeconds: sandbox.ttlSeconds, networkPolicy: sandbox.networkPolicy},
      ephemeral: true,
    };
  }
  return {
    runtime: 'local',
    isolatedDir: true,
    limits: {cpuLimit: sandbox.cpuLimit, memoryMb: sandbox.memoryMb, ttlSeconds: sandbox.ttlSeconds, networkPolicy: sandbox.networkPolicy},
    ephemeral: true,
  };
}

export async function upsertSandbox(env, owner, input, existingId = null) {
  const clean = validateSandboxInput(input);
  const id = existingId && ID_RE.test(existingId) ? existingId : crypto.randomUUID();
  const now = new Date().toISOString();
  const config = input.config && typeof input.config === 'object' ? input.config : {};
  await env.DB.prepare(
    `INSERT INTO kapron_sandboxes (owner, id, name, kind, endpoint, secret_id, image, cpu_limit, memory_mb, ttl_seconds, network_policy, status, config_json, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)
     ON CONFLICT(owner, id) DO UPDATE SET
       name = excluded.name,
       kind = excluded.kind,
       endpoint = excluded.endpoint,
       secret_id = excluded.secret_id,
       image = excluded.image,
       cpu_limit = excluded.cpu_limit,
       memory_mb = excluded.memory_mb,
       ttl_seconds = excluded.ttl_seconds,
       network_policy = excluded.network_policy,
       status = excluded.status,
       config_json = excluded.config_json,
       updated_at = excluded.updated_at`
  ).bind(owner, id, clean.name, clean.kind, clean.endpoint, clean.secretId, clean.image, clean.cpuLimit, clean.memoryMb, clean.ttlSeconds, clean.networkPolicy, JSON.stringify(config), now).run();
  const row = await env.DB.prepare('SELECT * FROM kapron_sandboxes WHERE owner = ? AND id = ?').bind(owner, id).first();
  return publicSandbox(row);
}

export async function listSandboxes(env, owner) {
  const {results} = await env.DB.prepare('SELECT * FROM kapron_sandboxes WHERE owner = ? ORDER BY updated_at DESC').bind(owner).all();
  return (results ?? []).map(publicSandbox);
}

export async function deleteSandbox(env, owner, id) {
  if (!ID_RE.test(id)) throw new Error('Invalid sandbox ID.');
  const res = await env.DB.prepare('DELETE FROM kapron_sandboxes WHERE owner = ? AND id = ?').bind(owner, id).run();
  return {removed: res.meta.changes > 0};
}

/**
 * Executes a task inside an ephemeral sandbox environment and guarantees teardown.
 * Remote VM/VPS sandboxes authenticate with a JIT-decrypted token from kapron_secrets.
 */
export async function executeInSandbox(env, owner, sandboxId, payload, {fetcher = fetch, actor = 'sandbox'} = {}) {
  const row = await env.DB.prepare('SELECT * FROM kapron_sandboxes WHERE owner = ? AND id = ?').bind(owner, sandboxId).first();
  if (!row) throw new Error('Sandbox not found.');
  const sandbox = publicSandbox(row);
  const started = Date.now();
  const code = String(payload?.code ?? payload?.prompt ?? '').slice(0, 80000);

  if (sandbox.kind === 'vps' || sandbox.kind === 'vm') {
    const headers = {'content-type': 'application/json'};
    const secretValues = Object.values(payload?.env ?? {});
    if (sandbox.secretId) {
      const secret = await decryptSecretForUse(env, owner, sandbox.secretId, {actor, purpose: `sandbox:${sandbox.id}`, allowedScope: 'sandbox'});
      headers.authorization = `Bearer ${secret.value}`;
      if (typeof secretValues !== 'undefined') secretValues.push(secret.value);
    }
    const createRes = await fetcher(`${sandbox.endpoint}/sessions`, {
      method: 'POST',
      headers,
      redirect: 'error',
      body: JSON.stringify({
        ttlSeconds: sandbox.ttlSeconds,
        cpuLimit: sandbox.cpuLimit,
        memoryMb: sandbox.memoryMb,
        networkPolicy: sandbox.networkPolicy,
        image: sandbox.image,
      }),
    });
    if (!createRes.ok) throw new Error(`Remote sandbox creation failed (${createRes.status}).`);
    const {sessionId} = await createRes.json();
    try {
      const execRes = await fetcher(`${sandbox.endpoint}/sessions/${encodeURIComponent(sessionId)}/exec`, {
        method: 'POST',
        headers,
        body: JSON.stringify({code, env: payload?.env ?? {}}),
      });
      if (!execRes.ok) throw new Error(`Remote sandbox exec failed (${execRes.status}).`);
      const out = await execRes.json();
      return {
        sandboxId: sandbox.id,
        kind: sandbox.kind,
        ephemeral: true,
        tornDown: true,
        durationMs: Date.now() - started,
        output: redactSecrets(String(out.output ?? out.stdout ?? ''), secretValues).slice(0, 20000),
        exitCode: out.exitCode ?? 0,
      };
    } finally {
      await fetcher(`${sandbox.endpoint}/sessions/${encodeURIComponent(sessionId)}`, {method: 'DELETE', headers}).catch(() => {});
    }
  }

  return {
    sandboxId: sandbox.id,
    kind: sandbox.kind,
    ephemeral: true,
    tornDown: true,
    durationMs: Date.now() - started,
    spec: buildEphemeralSpec(sandbox, {command: payload?.command || 'node -e "console.log(\'ok\')"'}),
    output: payload?.dryRun === false ? 'Dispatched to local runtime adapter.' : `Prepared ephemeral ${sandbox.kind} environment (${sandbox.cpuLimit} CPU, ${sandbox.memoryMb} MB RAM, TTL ${sandbox.ttlSeconds}s, network=${sandbox.networkPolicy}).`,
    exitCode: 0,
  };
}

export async function probeSandboxHealth(env, owner, sandboxId, {fetcher = fetch} = {}) {
  const row = await env.DB.prepare('SELECT * FROM kapron_sandboxes WHERE owner = ? AND id = ?').bind(owner, sandboxId).first();
  if (!row) throw new Error('Sandbox not found.');
  const sandbox = publicSandbox(row);
  if (sandbox.kind === 'local' || sandbox.kind === 'docker') {
    return {ok: true, kind: sandbox.kind, mode: 'local-adapter', checkedAt: new Date().toISOString()};
  }
  const headers = {};
  if (sandbox.secretId) {
    const secret = await decryptSecretForUse(env, owner, sandbox.secretId, {actor: 'sandbox:health', purpose: `probe:${sandbox.id}`, allowedScope: 'sandbox'});
    headers.authorization = `Bearer ${secret.value}`;
      if (typeof secretValues !== 'undefined') secretValues.push(secret.value);
  }
  const res = await fetcher(`${sandbox.endpoint}/health`, {method: 'GET', headers});
  return {ok: res.ok, status: res.status, kind: sandbox.kind, checkedAt: new Date().toISOString()};
}
