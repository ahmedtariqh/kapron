import {decryptSecretForUse,redactSecrets} from './secrets.js';
import {executeInSandbox} from './sandboxes.js';

const ID_RE = /^[a-zA-Z0-9-]{1,80}$/;
export const GROUP_KINDS = ['business', 'life', 'custom'];
export const AGENT_STATUSES = ['running', 'paused', 'error'];
const MAX_CONSECUTIVE_ERRORS = 5;

export const STARTER_TEAMS = [
  {
    key: 'business',
    name: 'Business Ops Team',
    kind: 'business',
    description: 'Always-on micro-agents monitoring leads, operations, bugs, and daily executive summaries.',
    agents: [
      {name: 'Lead & Inbox Triage', role: 'coordinator', intervalMs: 300000, prompt: 'Scan queued business signals, classify urgency, and post action items to the team blackboard.'},
      {name: 'Revenue & Bug Sentinel', role: 'worker', intervalMs: 600000, prompt: 'Check revenue, SLA alerts, and open bugs; escalate blockers to the coordinator.'},
      {name: 'Executive Brief Writer', role: 'worker', intervalMs: 3600000, prompt: 'Synthesize team blackboard notes into a concise daily brief with top 3 priorities.'},
    ],
  },
  {
    key: 'life',
    name: 'Life OS Team',
    kind: 'life',
    description: 'Personal assistant micro-agents managing schedule buffers, habits, goals, and opportunity digests.',
    agents: [
      {name: 'Schedule & Shift Sentinel', role: 'coordinator', intervalMs: 600000, prompt: 'Review upcoming shifts, commitments, and travel buffers; flag conflicts early.'},
      {name: 'Habit & Goal Coach', role: 'worker', intervalMs: 1800000, prompt: 'Track active daily goals and habits, suggest the next highest-leverage 25-minute block.'},
      {name: 'Opportunity Scout', role: 'worker', intervalMs: 3600000, prompt: 'Surface saved learning, research, and career opportunities aligned with active goals.'},
    ],
  },
];

function publicGroup(row) {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    description: row.description || '',
    coordinatorId: row.coordinator_id || null,
    sharedMemory: JSON.parse(row.shared_memory_json || '{}'),
    enabled: Boolean(row.enabled),
    updatedAt: row.updated_at,
  };
}

function publicAgent(row) {
  return {
    id: row.id,
    name: row.name,
    groupId: row.group_id || null,
    role: row.role,
    status: row.status,
    intervalMs: row.interval_ms,
    sandboxId: row.sandbox_id || null,
    connectionId: row.connection_id,
    model: row.model,
    prompt: row.prompt,
    state: JSON.parse(row.state_json || '{}'),
    secretIds: JSON.parse(row.secret_ids_json || '[]'),
    skillIds: JSON.parse(row.skill_ids_json || '[]'),
    connectorIds: JSON.parse(row.connector_ids_json || '[]'),
    maxRunsPerHour: row.max_runs_per_hour,
    runCount: row.run_count,
    consecutiveErrors: row.consecutive_errors,
    lastRunAt: row.last_run_at || null,
    nextRunAt: row.next_run_at || null,
    lastError: row.last_error || null,
    lastOutput: row.last_output || null,
    updatedAt: row.updated_at,
  };
}

export async function upsertGroup(env, owner, input, existingId = null) {
  const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 100) : '';
  if (!name) throw new Error('Team name is required.');
  const kind = GROUP_KINDS.includes(input.kind) ? input.kind : 'custom';
  const description = typeof input.description === 'string' ? input.description.trim().slice(0, 400) : '';
  const id = existingId && ID_RE.test(existingId) ? existingId : crypto.randomUUID();
  const now = new Date().toISOString();
  const enabled = input.enabled === false ? 0 : 1;
  await env.DB.prepare(
    `INSERT INTO kapron_agent_groups (owner, id, name, kind, description, coordinator_id, shared_memory_json, enabled, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, '{}', ?, ?)
     ON CONFLICT(owner, id) DO UPDATE SET
       name = excluded.name,
       kind = excluded.kind,
       description = excluded.description,
       coordinator_id = excluded.coordinator_id,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at`
  ).bind(owner, id, name, kind, description, input.coordinatorId || null, enabled, now).run();
  const row = await env.DB.prepare('SELECT * FROM kapron_agent_groups WHERE owner = ? AND id = ?').bind(owner, id).first();
  return publicGroup(row);
}

export async function listGroups(env, owner) {
  const {results} = await env.DB.prepare('SELECT * FROM kapron_agent_groups WHERE owner = ? ORDER BY updated_at DESC').bind(owner).all();
  return (results ?? []).map(publicGroup);
}

export async function deleteGroup(env, owner, id) {
  if (!ID_RE.test(id)) throw new Error('Invalid team ID.');
  await env.DB.prepare('UPDATE kapron_agents SET group_id = NULL WHERE owner = ? AND group_id = ?').bind(owner, id).run();
  const res = await env.DB.prepare('DELETE FROM kapron_agent_groups WHERE owner = ? AND id = ?').bind(owner, id).run();
  return {removed: res.meta.changes > 0};
}

export async function upsertAgent(env, owner, input, existingId = null) {
  const name = typeof input?.name === 'string' ? input.name.trim().slice(0, 100) : '';
  if (!name) throw new Error('Agent name is required.');
  const id = existingId && ID_RE.test(existingId) ? existingId : crypto.randomUUID();
  const now = new Date().toISOString();
  const status = AGENT_STATUSES.includes(input.status) ? input.status : 'paused';
  const intervalMs = Math.max(5000, Math.min(86400000, Math.round(Number(input.intervalMs) || 60000)));
  const maxRunsPerHour = Math.max(1, Math.min(720, Math.round(Number(input.maxRunsPerHour) || 60)));
  const secretIds = Array.isArray(input.secretIds) ? input.secretIds.filter(x => ID_RE.test(x)).slice(0, 20) : [];
  const skillIds = Array.isArray(input.skillIds) ? input.skillIds.filter(x => ID_RE.test(x)).slice(0, 20) : [];
  const connectorIds = Array.isArray(input.connectorIds) ? input.connectorIds.filter(x => ID_RE.test(x)).slice(0, 20) : [];
  const nextRunAt = status === 'running' ? new Date(Date.now() + intervalMs).toISOString() : null;

  await env.DB.prepare(
    `INSERT INTO kapron_agents (owner, id, name, group_id, role, status, interval_ms, sandbox_id, connection_id, model, prompt, state_json, secret_ids_json, skill_ids_json, connector_ids_json, max_runs_per_hour, run_count, consecutive_errors, next_run_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, 0, 0, ?, ?)
     ON CONFLICT(owner, id) DO UPDATE SET
       name = excluded.name,
       group_id = excluded.group_id,
       role = excluded.role,
       status = excluded.status,
       interval_ms = excluded.interval_ms,
       sandbox_id = excluded.sandbox_id,
       connection_id = excluded.connection_id,
       model = excluded.model,
       prompt = excluded.prompt,
       secret_ids_json = excluded.secret_ids_json,
       skill_ids_json = excluded.skill_ids_json,
       connector_ids_json = excluded.connector_ids_json,
       max_runs_per_hour = excluded.max_runs_per_hour,
       next_run_at = excluded.next_run_at,
       updated_at = excluded.updated_at`
  ).bind(
    owner, id, name, input.groupId || null,
    input.role === 'coordinator' ? 'coordinator' : 'worker',
    status, intervalMs, input.sandboxId || null,
    input.connectionId || 'demo', input.model || 'local-demo',
    String(input.prompt || '').slice(0, 12000),
    JSON.stringify(secretIds), JSON.stringify(skillIds), JSON.stringify(connectorIds),
    maxRunsPerHour, nextRunAt, now
  ).run();

  const row = await env.DB.prepare('SELECT * FROM kapron_agents WHERE owner = ? AND id = ?').bind(owner, id).first();
  return publicAgent(row);
}

export async function provisionStarterTeam(env, owner, key, {status = 'paused', sandboxId = null} = {}) {
  const template = STARTER_TEAMS.find(t => t.key === key);
  if (!template) throw new Error('Unknown starter team template.');
  const group = await upsertGroup(env, owner, {name: template.name, kind: template.kind, description: template.description});
  const agents = [];
  let coordinatorId = null;
  for (const spec of template.agents) {
    const agent = await upsertAgent(env, owner, {...spec, groupId: group.id, status, sandboxId});
    if (spec.role === 'coordinator') coordinatorId = agent.id;
    agents.push(agent);
  }
  if (coordinatorId) await upsertGroup(env, owner, {...group, coordinatorId}, group.id);
  return {group: {...group, coordinatorId}, agents};
}

export async function listAgents(env, owner, groupId = null) {
  const {results} = groupId
    ? await env.DB.prepare('SELECT * FROM kapron_agents WHERE owner = ? AND group_id = ? ORDER BY updated_at DESC').bind(owner, groupId).all()
    : await env.DB.prepare('SELECT * FROM kapron_agents WHERE owner = ? ORDER BY updated_at DESC').bind(owner).all();
  return (results ?? []).map(publicAgent);
}

export async function setAgentStatus(env, owner, id, status) {
  if (!AGENT_STATUSES.includes(status)) throw new Error('Invalid agent status.');
  const row = await env.DB.prepare('SELECT * FROM kapron_agents WHERE owner = ? AND id = ?').bind(owner, id).first();
  if (!row) throw new Error('Agent not found.');
  const now = new Date().toISOString();
  const nextRunAt = status === 'running' ? now : null;
  const resetErrors = status === 'running' ? 0 : row.consecutive_errors;
  await env.DB.prepare(
    'UPDATE kapron_agents SET status = ?, next_run_at = ?, consecutive_errors = ?, updated_at = ? WHERE owner = ? AND id = ?'
  ).bind(status, nextRunAt, resetErrors, now, owner, id).run();
  const updated = await env.DB.prepare('SELECT * FROM kapron_agents WHERE owner = ? AND id = ?').bind(owner, id).first();
  return publicAgent(updated);
}

export async function deleteAgent(env, owner, id) {
  if (!ID_RE.test(id)) throw new Error('Invalid agent ID.');
  const res = await env.DB.prepare('DELETE FROM kapron_agents WHERE owner = ? AND id = ?').bind(owner, id).run();
  return {removed: res.meta.changes > 0};
}

export async function listAgentLogs(env, owner, agentId = null, limit = 50) {
  const bounded = Math.max(1, Math.min(200, Number(limit) || 50));
  const {results} = agentId
    ? await env.DB.prepare('SELECT * FROM kapron_agent_logs WHERE owner = ? AND agent_id = ? ORDER BY id DESC LIMIT ?').bind(owner, agentId, bounded).all()
    : await env.DB.prepare('SELECT * FROM kapron_agent_logs WHERE owner = ? ORDER BY id DESC LIMIT ?').bind(owner, bounded).all();
  return results ?? [];
}

/**
 * Executes a single heartbeat tick for an agent.
 * Injects ONLY its explicitly bound secrets (JIT decrypted) and updates shared team memory.
 */
export async function runAgentOnce(env, owner, agentRow, {runner = null, fetcher = fetch, nowMs = Date.now()} = {}) {
  const agent = publicAgent(agentRow);
  const started = nowMs;
  const nowIso = new Date(nowMs).toISOString();
  const decryptedNames = [];
  const envMap = {};

  try {
    for (const secretId of agent.secretIds) {
      const secret = await decryptSecretForUse(env, owner, secretId, {
        actor: `agent:${agent.id}`,
        purpose: `heartbeat:${agent.name}`,
        allowedScope: 'agent',
      });
      envMap[secret.name] = secret.value;
      decryptedNames.push(secret.name);
    }

    let groupMemory = {};
    if (agent.groupId) {
      const gRow = await env.DB.prepare('SELECT * FROM kapron_agent_groups WHERE owner = ? AND id = ?').bind(owner, agent.groupId).first();
      if (gRow && !gRow.enabled) {
        return {skipped: true, reason: 'group-paused', agentId: agent.id};
      }
      if (gRow) groupMemory = JSON.parse(gRow.shared_memory_json || '{}');
    }

    let sandboxResult = null;
    if (agent.sandboxId) {
      sandboxResult = await executeInSandbox(env, owner, agent.sandboxId, {prompt: agent.prompt, env: envMap}, {fetcher, actor: `agent:${agent.id}`});
    }

    const rawOutput = runner
      ? await runner({agent, envMap, groupMemory, sandboxResult})
      : `[${agent.name}] tick #${agent.runCount + 1} complete${sandboxResult ? ` (sandbox: ${sandboxResult.kind})` : ''}${decryptedNames.length ? ` [secrets used: ${decryptedNames.join(', ')}]` : ''}.`;
    const output = redactSecrets(rawOutput, Object.values(envMap));

    const nextRunAt = agent.status === 'running' ? new Date(nowMs + agent.intervalMs).toISOString() : null;
    const nextState = {...agent.state, lastTickAt: nowIso, lastRunSummary: String(output).slice(0, 500)};
    await env.DB.prepare(
      `UPDATE kapron_agents SET state_json = ?, run_count = run_count + 1, consecutive_errors = 0,
       last_run_at = ?, next_run_at = ?, last_error = NULL, last_output = ?, updated_at = ?
       WHERE owner = ? AND id = ?`
    ).bind(JSON.stringify(nextState), nowIso, nextRunAt, String(output).slice(0, 4000), nowIso, owner, agent.id).run();

    if (agent.groupId) {
      const updatedMemory = {...groupMemory, [agent.id]: {name: agent.name, role: agent.role, updatedAt: nowIso, summary: String(output).slice(0, 300)}};
      await env.DB.prepare('UPDATE kapron_agent_groups SET shared_memory_json = ?, updated_at = ? WHERE owner = ? AND id = ?')
        .bind(JSON.stringify(updatedMemory), nowIso, owner, agent.groupId).run();
    }

    await env.DB.prepare(
      'INSERT INTO kapron_agent_logs (owner, agent_id, group_id, status, sandbox_id, output, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(owner, agent.id, agent.groupId, 'ok', agent.sandboxId, String(output).slice(0, 4000), Math.max(0, Date.now() - started), nowIso).run();

    return {ok: true, agentId: agent.id, output, sandboxResult};
  } catch (error) {
    const errors = agent.consecutiveErrors + 1;
    const nextStatus = errors >= MAX_CONSECUTIVE_ERRORS ? 'error' : agent.status;
    const nextRunAt = nextStatus === 'running' ? new Date(nowMs + agent.intervalMs).toISOString() : null;
    const message = redactSecrets(String(error?.message || error), Object.values(envMap)).slice(0, 500);
    await env.DB.prepare(
      `UPDATE kapron_agents SET status = ?, consecutive_errors = ?, last_run_at = ?, next_run_at = ?, last_error = ?, updated_at = ?
       WHERE owner = ? AND id = ?`
    ).bind(nextStatus, errors, nowIso, nextRunAt, message, nowIso, owner, agent.id).run();
    await env.DB.prepare(
      'INSERT INTO kapron_agent_logs (owner, agent_id, group_id, status, sandbox_id, error, duration_ms, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(owner, agent.id, agent.groupId, 'error', agent.sandboxId, message, Math.max(0, Date.now() - started), nowIso).run();
    return {ok: false, agentId: agent.id, error: message, pausedForErrors: nextStatus === 'error'};
  }
}

/**
 * Always-on scheduler loop invoked by Cron Trigger or local daemon interval.
 */
export async function tickAgents(env, {nowMs = Date.now(), limit = 20, runner = null, fetcher = fetch} = {}) {
  const nowIso = new Date(nowMs).toISOString();
  const {results} = await env.DB.prepare(
    `SELECT * FROM kapron_agents WHERE status = 'running' AND (next_run_at IS NULL OR next_run_at <= ?) ORDER BY next_run_at ASC LIMIT ?`
  ).bind(nowIso, limit).all();
  const outcomes = [];
  for (const row of results ?? []) {
    outcomes.push(await runAgentOnce(env, row.owner, row, {runner, fetcher, nowMs}));
  }
  return {checked: (results ?? []).length, outcomes};
}
