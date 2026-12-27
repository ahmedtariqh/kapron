import {listSecrets} from './secrets.js';
import {listSandboxes, upsertSandbox, deleteSandbox} from './sandboxes.js';
import {listAgents, listGroups, provisionStarterTeam, setAgentStatus, upsertAgent, deleteAgent} from './agents.js';
import {loadWorkspace} from './jobs.js';
import {listMcpServers,upsertMcpServer,deleteMcpServer,setMcpEnabled} from './mcp.js';

/**
 * Parses slash commands (e.g. "/kapron list skills") or natural-language control intents
 * so the chat assistant can inspect and manage connectors, skills, workflows, agents, teams,
 * sandboxes, and secrets metadata (NEVER exposing plaintext secret values).
 */
export function parseControlCommand(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const slash = raw.match(/^\/kapron\s+([a-z]+)(?:\s+([a-z-]+))?(?:\s+([\s\S]*))?$/i);
  if (slash) {
    return {
      action: slash[1].toLowerCase(),
      target: (slash[2] || '').toLowerCase(),
      arg: (slash[3] || '').trim(),
      source: 'slash',
    };
  }
  const nlList = raw.match(/^(?:list|show|view|get)\s+(?:my\s+|all\s+)?(connectors|connections|skills|workflows|agents|teams|groups|sandboxes|secrets|mcp)\b/i);
  if (nlList) {
    const map = {connections: 'connectors', groups: 'teams'};
    const target = nlList[1].toLowerCase();
    return {action: 'list', target: map[target] || target, arg: '', source: 'natural'};
  }
  const nlAgent = raw.match(/^(pause|resume|start|stop|delete)\s+agent\s+(.+)$/i);
  if (nlAgent) {
    const verb = nlAgent[1].toLowerCase();
    const action = verb === 'start' ? 'resume' : verb === 'stop' ? 'pause' : verb;
    return {action, target: 'agent', arg: nlAgent[2].trim(), source: 'natural'};
  }
  const nlTeam = raw.match(/^(?:create|add|provision)\s+(business|life)\s+(?:team|group|agents)\b/i);
  if (nlTeam) {
    return {action: 'provision', target: 'team', arg: nlTeam[1].toLowerCase(), source: 'natural'};
  }
  return null;
}

const MUTATING_ACTIONS = new Set(['create', 'update', 'delete', 'enable', 'disable', 'pause', 'resume', 'provision']);

async function saveWorkspaceState(env, owner, nextState) {
  const row = await env.DB.prepare('SELECT revision FROM kapron_workspace WHERE owner = ?').bind(owner).first();
  if (!row) {
    await env.DB.prepare('INSERT INTO kapron_workspace (owner, revision, document) VALUES (?, 1, ?)').bind(owner, JSON.stringify(nextState)).run();
    return;
  }
  await env.DB.prepare('UPDATE kapron_workspace SET revision = revision + 1, document = ? WHERE owner = ? AND revision = ?')
    .bind(JSON.stringify(nextState), owner, row.revision).run();
}

function findByIdOrName(items, query) {
  const q = String(query || '').trim().toLowerCase();
  return (items ?? []).find(x => x.id.toLowerCase() === q || (x.name || '').toLowerCase() === q);
}

export async function executeControlCommand(env, owner, command, {confirmed = false} = {}) {
  const parsed = typeof command === 'string' ? parseControlCommand(command) : command;
  if (!parsed) return {handled: false};
  const {action, target, arg} = parsed;

  if (action === 'list') {
    if (target === 'secrets') {
      const secrets = await listSecrets(env, owner);
      return {handled: true, action, target, data: secrets, summary: `Found ${secrets.length} encrypted secret(s). Plaintext values are never exposed in chat.`};
    }
    if (target === 'mcp') {
      const servers = await listMcpServers(env, owner);
      return {handled: true, action, target, data: servers, summary: `Found ${servers.length} MCP server(s).`};
    }
    if (target === 'sandboxes') {
      const sandboxes = await listSandboxes(env, owner);
      return {handled: true, action, target, data: sandboxes, summary: `Found ${sandboxes.length} sandbox environment(s).`};
    }
    if (target === 'agents') {
      const agents = await listAgents(env, owner);
      return {handled: true, action, target, data: agents, summary: `Found ${agents.length} agent(s).`};
    }
    if (target === 'teams') {
      const teams = await listGroups(env, owner);
      return {handled: true, action, target, data: teams, summary: `Found ${teams.length} team(s).`};
    }
    const workspace = await loadWorkspace(env, owner);
    if (target === 'connectors') {
      return {handled: true, action, target, data: workspace.connections, summary: `Found ${workspace.connections.length} connector(s).`};
    }
    if (target === 'skills') {
      return {handled: true, action, target, data: workspace.skills ?? [], summary: `Found ${(workspace.skills ?? []).length} skill(s).`};
    }
    if (target === 'workflows') {
      return {handled: true, action, target, data: workspace.workflows ?? [], summary: `Found ${(workspace.workflows ?? []).length} workflow(s).`};
    }
    return {handled: true, error: `Unknown list target "${target}". Use connectors, skills, workflows, agents, teams, sandboxes, or secrets.`};
  }

  if (MUTATING_ACTIONS.has(action) && !confirmed) {
    return {
      handled: true,
      requiresConfirmation: true,
      action,
      target,
      arg,
      summary: `Confirm action: ${action} ${target}${arg ? ` ("${arg}")` : ''}? Re-send with confirmed=true to apply.`,
    };
  }

  if (action === 'provision' && target === 'team') {
    const result = await provisionStarterTeam(env, owner, arg);
    return {handled: true, action, target, data: result, summary: `Provisioned ${result.group.name} with ${result.agents.length} micro-agents (paused until you start them).`};
  }

  if ((action === 'pause' || action === 'resume' || action === 'delete') && target === 'agent') {
    const agents = await listAgents(env, owner);
    const match = findByIdOrName(agents, arg);
    if (!match) return {handled: true, error: `Agent "${arg}" not found.`};
    if (action === 'delete') {
      await deleteAgent(env, owner, match.id);
      return {handled: true, action, target, summary: `Deleted agent "${match.name}".`};
    }
    const updated = await setAgentStatus(env, owner, match.id, action === 'resume' ? 'running' : 'paused');
    return {handled: true, action, target, data: updated, summary: `Agent "${updated.name}" is now ${updated.status}.`};
  }

  if (action === 'delete' && target === 'sandbox') {
    const sandboxes = await listSandboxes(env, owner);
    const match = findByIdOrName(sandboxes, arg);
    if (!match) return {handled: true, error: `Sandbox "${arg}" not found.`};
    await deleteSandbox(env, owner, match.id);
    return {handled: true, action, target, summary: `Deleted sandbox "${match.name}".`};
  }

  if (action === 'create' && target === 'sandbox') {
    const payload = JSON.parse(arg || '{}');
    const created = await upsertSandbox(env, owner, payload);
    return {handled: true, action, target, data: created, summary: `Created ${created.kind} sandbox "${created.name}".`};
  }

  if (target === 'mcp') {
    if (action === 'create') {
      const payload = JSON.parse(arg || '{}');
      const created = await upsertMcpServer(env, owner, payload);
      return {handled: true, action, target, data: created, summary: `Created MCP server "${created.name}" (${created.transport}).`};
    }
    const servers = await listMcpServers(env, owner);
    const match = findByIdOrName(servers, arg);
    if (!match) return {handled: true, error: `MCP server "${arg}" not found.`};
    if (action === 'delete') {
      await deleteMcpServer(env, owner, match.id);
      return {handled: true, action, target, summary: `Deleted MCP server "${match.name}".`};
    }
    if (action === 'enable' || action === 'disable') {
      const updated = await setMcpEnabled(env, owner, match.id, action === 'enable');
      return {handled: true, action, target, data: updated, summary: `MCP server "${updated.name}" ${action}d.`};
    }
  }

  if (action === 'create' && target === 'agent') {
    const payload = JSON.parse(arg || '{}');
    const created = await upsertAgent(env, owner, payload);
    return {handled: true, action, target, data: created, summary: `Created agent "${created.name}" (${created.status}).`};
  }

  if (['skill', 'workflow', 'connector'].includes(target)) {
    const workspace = await loadWorkspace(env, owner);
    const key = target === 'connector' ? 'connections' : target + 's';
    const items = [...(workspace[key] ?? [])];
    const now = new Date().toISOString();

    if (action === 'enable' || action === 'disable') {
      const match = findByIdOrName(items, arg);
      if (!match) return {handled: true, error: `${target} "${arg}" not found.`};
      const next = items.map(x => x.id === match.id ? {...x, enabled: action === 'enable', updated: now} : x);
      await saveWorkspaceState(env, owner, {...workspace, [key]: next});
      return {handled: true, action, target, summary: `${target} "${match.name}" ${action}d.`};
    }

    if (action === 'delete') {
      const match = findByIdOrName(items, arg);
      if (!match) return {handled: true, error: `${target} "${arg}" not found.`};
      const next = items.filter(x => x.id !== match.id);
      await saveWorkspaceState(env, owner, {...workspace, [key]: next});
      return {handled: true, action, target, summary: `Removed ${target} "${match.name}".`};
    }

    if (action === 'create') {
      const payload = JSON.parse(arg || '{}');
      if (!payload.name) return {handled: true, error: `A "name" field is required to create a ${target}.`};
      const record = {id: crypto.randomUUID(), enabled: true, ...payload, updated: now};
      await saveWorkspaceState(env, owner, {...workspace, [key]: [record, ...items]});
      return {handled: true, action, target, data: record, summary: `Created ${target} "${record.name}".`};
    }

    if (action === 'update') {
      const payload = JSON.parse(arg || '{}');
      const match = findByIdOrName(items, payload.id || payload.name);
      if (!match) return {handled: true, error: `${target} not found.`};
      const next = items.map(x => x.id === match.id ? {...x, ...payload, id: match.id, updated: now} : x);
      await saveWorkspaceState(env, owner, {...workspace, [key]: next});
      return {handled: true, action, target, summary: `Updated ${target} "${match.name}".`};
    }
  }

  return {handled: true, error: `Unsupported command: ${action} ${target}.`};
}
