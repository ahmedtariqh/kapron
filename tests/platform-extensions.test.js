import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes, webcrypto} from 'node:crypto';
globalThis.crypto ??= webcrypto;
import {putSecret, listSecrets, deleteSecret, getSecretAudit, decryptSecretForUse, maskSecret} from '../server/secrets.js';
import {upsertSandbox, listSandboxes, buildEphemeralSpec, executeInSandbox, probeSandboxHealth} from '../server/sandboxes.js';
import {provisionStarterTeam, upsertAgent, listAgents, listGroups, setAgentStatus, tickAgents, listAgentLogs} from '../server/agents.js';
import {parseControlCommand, executeControlCommand} from '../server/control-plane.js';

/**
 * Lightweight D1-compatible in-memory SQL mock supporting the exact queries used
 * by secrets.js, sandboxes.js, agents.js, control-plane.js, and jobs.js.
 */
function createMockEnv() {
  const secrets = new Map();
  const audit = [];
  const sandboxes = new Map();
  const groups = new Map();
  const agents = new Map();
  const logs = [];
  const workspace = new Map();
  let autoId = 1;

  const DB = {
    prepare(sql) {
      const q = sql.replace(/\s+/g, ' ').trim();
      return {
        bind(...v) {
          return {
            async first() {
              if (q.includes('FROM kapron_secrets WHERE owner = ? AND id = ?')) return secrets.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_sandboxes WHERE owner = ? AND id = ?')) return sandboxes.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_agent_groups WHERE owner = ? AND id = ?')) return groups.get(`${v[0]}:${v[1]}`) ?? null;
              if (q.includes('FROM kapron_agents WHERE owner = ? AND id = ?')) return agents.get(`${v[0]}:${v[1]}`) ?? null;
              if (/FROM kapron_workspace WHERE owner\s*=\s*\?/i.test(q)) return workspace.get(v[0]) ?? null;
              return null;
            },
            async all() {
              if (q.includes('FROM kapron_secrets WHERE owner = ?')) return {results: [...secrets.values()].filter(r => r.owner === v[0])};
              if (q.includes('FROM kapron_secret_audit WHERE owner = ? AND secret_id = ?')) return {results: audit.filter(r => r.owner === v[0] && r.secret_id === v[1]).slice(-v[2]).reverse()};
              if (q.includes('FROM kapron_secret_audit WHERE owner = ?')) return {results: audit.filter(r => r.owner === v[0]).slice(-v[1]).reverse()};
              if (q.includes('FROM kapron_sandboxes WHERE owner = ?')) return {results: [...sandboxes.values()].filter(r => r.owner === v[0])};
              if (q.includes('FROM kapron_agent_groups WHERE owner = ?')) return {results: [...groups.values()].filter(r => r.owner === v[0])};
              if (q.includes('FROM kapron_agents WHERE owner = ? AND group_id = ?')) return {results: [...agents.values()].filter(r => r.owner === v[0] && r.group_id === v[1])};
              if (q.includes('FROM kapron_agents WHERE owner = ?')) return {results: [...agents.values()].filter(r => r.owner === v[0])};
              if (q.includes("FROM kapron_agents WHERE status = 'running'")) return {results: [...agents.values()].filter(r => r.status === 'running' && (!r.next_run_at || r.next_run_at <= v[0])).slice(0, v[1])};
              if (q.includes('FROM kapron_agent_logs WHERE owner = ? AND agent_id = ?')) return {results: logs.filter(r => r.owner === v[0] && r.agent_id === v[1]).slice(-v[2]).reverse()};
              if (q.includes('FROM kapron_agent_logs WHERE owner = ?')) return {results: logs.filter(r => r.owner === v[0]).slice(-v[1]).reverse()};
              return {results: []};
            },
            async run() {
              if (q.startsWith('INSERT INTO kapron_secrets')) {
                const [owner, id, name, scope, scope_id, description, masked, sealed, expires_at, created_at, updated_at] = v;
                const key = `${owner}:${id}`;
                const prev = secrets.get(key);
                secrets.set(key, {owner, id, name, scope, scope_id, description, masked, sealed, expires_at, created_at: prev?.created_at ?? created_at, updated_at, last_used_at: prev?.last_used_at ?? null, use_count: prev?.use_count ?? 0});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('UPDATE kapron_secrets SET last_used_at')) {
                const [last_used_at, owner, id] = v;
                const row = secrets.get(`${owner}:${id}`);
                if (row) { row.last_used_at = last_used_at; row.use_count += 1; return {meta: {changes: 1}}; }
                return {meta: {changes: 0}};
              }
              if (q.startsWith('DELETE FROM kapron_secrets')) {
                return {meta: {changes: secrets.delete(`${v[0]}:${v[1]}`) ? 1 : 0}};
              }
              if (q.startsWith('INSERT INTO kapron_secret_audit')) {
                audit.push({id: autoId++, owner: v[0], secret_id: v[1], actor: v[2], purpose: v[3], created_at: v[4]});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('INSERT INTO kapron_sandboxes')) {
                const [owner, id, name, kind, endpoint, secret_id, image, cpu_limit, memory_mb, ttl_seconds, network_policy, config_json, updated_at] = v;
                sandboxes.set(`${owner}:${id}`, {owner, id, name, kind, endpoint, secret_id, image, cpu_limit, memory_mb, ttl_seconds, network_policy, status: 'ready', config_json, updated_at});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('DELETE FROM kapron_sandboxes')) {
                return {meta: {changes: sandboxes.delete(`${v[0]}:${v[1]}`) ? 1 : 0}};
              }
              if (q.startsWith('INSERT INTO kapron_agent_groups')) {
                const [owner, id, name, kind, description, coordinator_id, enabled, updated_at] = v;
                const prev = groups.get(`${owner}:${id}`);
                groups.set(`${owner}:${id}`, {owner, id, name, kind, description, coordinator_id, shared_memory_json: prev?.shared_memory_json ?? '{}', enabled, updated_at});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('UPDATE kapron_agent_groups SET shared_memory_json')) {
                const [shared_memory_json, updated_at, owner, id] = v;
                const row = groups.get(`${owner}:${id}`);
                if (row) { row.shared_memory_json = shared_memory_json; row.updated_at = updated_at; }
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('INSERT INTO kapron_agents')) {
                const [owner, id, name, group_id, role, status, interval_ms, sandbox_id, connection_id, model, prompt, secret_ids_json, skill_ids_json, connector_ids_json, max_runs_per_hour, next_run_at, updated_at] = v;
                const prev = agents.get(`${owner}:${id}`);
                agents.set(`${owner}:${id}`, {owner, id, name, group_id, role, status, interval_ms, sandbox_id, connection_id, model, prompt, state_json: prev?.state_json ?? '{}', secret_ids_json, skill_ids_json, connector_ids_json, max_runs_per_hour, run_count: prev?.run_count ?? 0, consecutive_errors: prev?.consecutive_errors ?? 0, last_run_at: prev?.last_run_at ?? null, next_run_at, last_error: prev?.last_error ?? null, last_output: prev?.last_output ?? null, updated_at});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('UPDATE kapron_agents SET status = ?, next_run_at = ?, consecutive_errors = ?, updated_at = ?')) {
                const [status, next_run_at, consecutive_errors, updated_at, owner, id] = v;
                const row = agents.get(`${owner}:${id}`);
                if (row) Object.assign(row, {status, next_run_at, consecutive_errors, updated_at});
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('UPDATE kapron_agents SET state_json = ?')) {
                const [state_json, last_run_at, next_run_at, last_output, updated_at, owner, id] = v;
                const row = agents.get(`${owner}:${id}`);
                if (row) Object.assign(row, {state_json, run_count: row.run_count + 1, consecutive_errors: 0, last_run_at, next_run_at, last_error: null, last_output, updated_at});
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('UPDATE kapron_agents SET status = ?, consecutive_errors = ?')) {
                const [status, consecutive_errors, last_run_at, next_run_at, last_error, updated_at, owner, id] = v;
                const row = agents.get(`${owner}:${id}`);
                if (row) Object.assign(row, {status, consecutive_errors, last_run_at, next_run_at, last_error, updated_at});
                return {meta: {changes: row ? 1 : 0}};
              }
              if (q.startsWith('UPDATE kapron_agents SET group_id = NULL')) {
                for (const r of agents.values()) if (r.owner === v[0] && r.group_id === v[1]) r.group_id = null;
                return {meta: {changes: 1}};
              }
              if (q.startsWith('DELETE FROM kapron_agents')) {
                return {meta: {changes: agents.delete(`${v[0]}:${v[1]}`) ? 1 : 0}};
              }
              if (q.startsWith('INSERT INTO kapron_agent_logs')) {
                logs.push({id: autoId++, owner: v[0], agent_id: v[1], group_id: v[2], status: v[3], sandbox_id: v[4], output: q.includes('error') ? null : v[5], error: q.includes('error') ? v[5] : null, duration_ms: v[6], created_at: v[7]});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('INSERT INTO kapron_workspace')) {
                workspace.set(v[0], {owner: v[0], revision: 1, document: v[1]});
                return {meta: {changes: 1}};
              }
              if (q.startsWith('UPDATE kapron_workspace')) {
                const [doc, owner] = v;
                const row = workspace.get(owner);
                if (row) { row.revision += 1; row.document = doc; }
                return {meta: {changes: row ? 1 : 0}};
              }
              return {meta: {changes: 0}};
            },
          };
        },
      };
    },
  };

  return {DB, KAPRON_VAULT_KEY: randomBytes(32).toString('base64')};
}

test('secrets vault seals, masks, audits, enforces scope/expiry, and hides plaintext', async () => {
  const env = createMockEnv();
  const created = await putSecret(env, 'alice', {name: 'CRM_TOKEN', scope: 'agent', description: 'CRM key', value: 'sk-super-secret-value-9876'});
  assert.equal(created.masked, 'sk-…9876');
  assert.equal(maskSecret('short'), '••••');
  assert.equal('value' in created, false);
  assert.equal('sealed' in created, false);

  const list = await listSecrets(env, 'alice');
  assert.equal(list.length, 1);
  assert.equal(JSON.stringify(list).includes('sk-super-secret-value-9876'), false);

  await assert.rejects(
    () => decryptSecretForUse(env, 'alice', created.id, {allowedScope: 'sandbox'}),
    /scoped to agent/
  );

  const dec = await decryptSecretForUse(env, 'alice', created.id, {actor: 'agent:1', purpose: 'sync', allowedScope: 'agent'});
  assert.equal(dec.value, 'sk-super-secret-value-9876');

  const rotated = await putSecret(env, 'alice', {name: 'CRM_TOKEN', scope: 'agent', value: 'sk-rotated-value-4321'}, created.id);
  assert.equal(rotated.masked, 'sk-…4321');
  const dec2 = await decryptSecretForUse(env, 'alice', created.id, {allowedScope: 'agent'});
  assert.equal(dec2.value, 'sk-rotated-value-4321');

  const audit = await getSecretAudit(env, 'alice', created.id);
  assert.ok(audit.length >= 4);

  const expired = await putSecret(env, 'alice', {name: 'OLD_KEY', scope: 'global', expiresAt: '2020-01-01', value: 'expired-secret-1234'});
  await assert.rejects(() => decryptSecretForUse(env, 'alice', expired.id), /expired/);

  assert.deepEqual(await deleteSecret(env, 'alice', expired.id), {removed: true});
});

test('sandboxes validate, build ephemeral docker spec, and tear down remote VM sessions', async () => {
  const env = createMockEnv();
  const tok = await putSecret(env, 'alice', {name: 'VPS_RUNNER_TOKEN', scope: 'sandbox', value: 'vps-token-xyz-9999'});

  const dockerSb = await upsertSandbox(env, 'alice', {name: 'Local Docker', kind: 'docker', image: 'node:22-alpine', cpuLimit: 2, memoryMb: 1024, ttlSeconds: 120, networkPolicy: 'none'});
  const spec = buildEphemeralSpec(dockerSb, {command: 'node -v'});
  assert.equal(spec.runtime, 'docker');
  assert.ok(spec.args.includes('--rm'));
  assert.ok(spec.args.includes('--read-only'));
  assert.ok(spec.args.includes('--network=none'));

  const vpsSb = await upsertSandbox(env, 'alice', {name: 'My VPS', kind: 'vps', endpoint: 'https://runner.example.com', secretId: tok.id});
  const calls = [];
  const fakeFetch = async (url, init) => {
    calls.push({url, method: init.method, auth: init.headers?.authorization});
    if (url.endsWith('/health')) return {ok: true, status: 200};
    if (url.endsWith('/sessions') && init.method === 'POST') return {ok: true, json: async () => ({sessionId: 'sess-1'})};
    if (url.endsWith('/sessions/sess-1/exec')) return {ok: true, json: async () => ({output: 'hello sandbox', exitCode: 0})};
    if (url.endsWith('/sessions/sess-1') && init.method === 'DELETE') return {ok: true};
    return {ok: false, status: 404};
  };

  const health = await probeSandboxHealth(env, 'alice', vpsSb.id, {fetcher: fakeFetch});
  assert.equal(health.ok, true);

  const run = await executeInSandbox(env, 'alice', vpsSb.id, {code: 'console.log("hi")'}, {fetcher: fakeFetch});
  assert.equal(run.tornDown, true);
  assert.equal(run.output, 'hello sandbox');
  assert.ok(calls.some(c => c.method === 'DELETE' && c.url.endsWith('/sessions/sess-1')));
  assert.ok(calls.every(c => c.auth === 'Bearer vps-token-xyz-9999'));
  assert.equal((await listSandboxes(env, 'alice')).length, 2);
});

test('always-on agents run in Business/Life teams, share memory, and trip circuit breaker', async () => {
  const env = createMockEnv();
  const secret = await putSecret(env, 'alice', {name: 'BOT_KEY', scope: 'agent', value: 'bot-secret-123456'});
  const sb = await upsertSandbox(env, 'alice', {name: 'Device Local', kind: 'local'});
  const biz = await provisionStarterTeam(env, 'alice', 'business', {status: 'running', sandboxId: sb.id});
  const life = await provisionStarterTeam(env, 'alice', 'life', {status: 'paused'});

  assert.equal(biz.agents.length, 3);
  assert.equal(life.agents.length, 3);
  assert.equal((await listGroups(env, 'alice')).length, 2);

  // Force business agents due now
  const custom = await upsertAgent(env, 'alice', {
    name: 'Lead Watcher', groupId: biz.group.id, status: 'running', intervalMs: 5000, secretIds: [secret.id], sandboxId: sb.id,
  });
  await setAgentStatus(env, 'alice', custom.id, 'running');

  const tick = await tickAgents(env, {nowMs: Date.now() + 60000});
  assert.ok(tick.checked >= 1);
  const logs = await listAgentLogs(env, 'alice', custom.id);
  assert.equal(logs[0].status, 'ok');
  assert.ok(logs[0].output.includes('BOT_KEY'));
  assert.equal(logs[0].output.includes('bot-secret-123456'), false);

  // Circuit breaker auto-pauses after 5 consecutive errors
  const failing = await upsertAgent(env, 'alice', {name: 'Flaky Agent', status: 'running', intervalMs: 5000});
  const baseMs = Date.now() + 120000;
  for (let i = 0; i < 5; i++) {
    const {outcomes} = await tickAgents(env, {nowMs: baseMs + i * 10000, runner: async () => { throw new Error('boom'); }});
    assert.ok(outcomes.some(o => o.agentId === failing.id && o.ok === false));
  }
  const after = (await listAgents(env, 'alice')).find(a => a.id === failing.id);
  assert.equal(after.status, 'error');
  assert.equal(after.consecutiveErrors, 5);
});

test('chat control plane manages skills, workflows, connectors, agents, and hides secret plaintext', async () => {
  const env = createMockEnv();
  await putSecret(env, 'alice', {name: 'HIDDEN_KEY', scope: 'global', value: 'never-show-this-token'});

  assert.deepEqual(parseControlCommand('list skills'), {action: 'list', target: 'skills', arg: '', source: 'natural'});
  assert.deepEqual(parseControlCommand('/kapron provision team business'), {action: 'provision', target: 'team', arg: 'business', source: 'slash'});

  const secView = await executeControlCommand(env, 'alice', 'list secrets');
  assert.equal(secView.handled, true);
  assert.equal(JSON.stringify(secView).includes('never-show-this-token'), false);

  const gated = await executeControlCommand(env, 'alice', 'create business team');
  assert.equal(gated.requiresConfirmation, true);

  const createdTeam = await executeControlCommand(env, 'alice', 'create business team', {confirmed: true});
  assert.equal(createdTeam.data.agents.length, 3);

  const skillRes = await executeControlCommand(env, 'alice', '/kapron create skill {"name":"SEO Audit","text":"Audit headings"}', {confirmed: true});
  assert.equal(skillRes.summary.includes('SEO Audit'), true);

  const disabled = await executeControlCommand(env, 'alice', '/kapron disable skill SEO Audit', {confirmed: true});
  assert.equal(disabled.summary.includes('disabled'), true);

  const listed = await executeControlCommand(env, 'alice', 'list skills');
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].enabled, false);
});
