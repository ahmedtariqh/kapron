import {useEffect,useState} from 'react';
import {Bot,Pause,Play,Plus,Trash2,Users,Zap} from 'lucide-react';
import {get} from './api.js';

export function AgentsConsole({onToast}){
  const [groups,setGroups]=useState([]);
  const [agents,setAgents]=useState([]);
  const [logs,setLogs]=useState([]);
  const [sandboxes,setSandboxes]=useState([]);
  const [secrets,setSecrets]=useState([]);
  const [form,setForm]=useState({name:'',groupId:'',role:'worker',intervalMs:60000,sandboxId:'',prompt:'',secretIds:[]});
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);

  async function refresh(){
    try{
      const [a,sb,sec]=await Promise.all([get('agents'),get('sandboxes'),get('secrets')]);
      setGroups(a.groups??[]);
      setAgents(a.agents??[]);
      setLogs(a.logs??[]);
      setSandboxes(sb.sandboxes??[]);
      setSecrets(sec.secrets??[]);
    }catch(e){setError(e.message);}
  }
  useEffect(()=>{refresh();},[]);

  async function provision(team){
    setBusy(true);setError('');
    try{
      await get('agents/teams/provision',{method:'POST',body:{key:team}});
      await refresh();
      onToast?.(`Provisioned ${team==='business'?'Business Ops':'Life OS'} team`);
    }catch(e){setError(e.message);}finally{setBusy(false);}
  }

  async function createAgent(e){
    e.preventDefault();setBusy(true);setError('');
    try{
      await get('agents',{method:'POST',body:form});
      setForm({name:'',groupId:'',role:'worker',intervalMs:60000,sandboxId:'',prompt:'',secretIds:[]});
      await refresh();
      onToast?.('Micro-agent created');
    }catch(err){setError(err.message);}finally{setBusy(false);}
  }

  async function toggle(agent){
    try{
      const next=agent.status==='running'?'paused':'running';
      await get(`agents/${agent.id}/status`,{method:'PATCH',body:{status:next}});
      await refresh();
      onToast?.(`${agent.name} is now ${next}`);
    }catch(e){setError(e.message);}
  }

  async function runNow(agent){
    try{
      await get(`agents/${agent.id}/tick`,{method:'POST'});
      await refresh();
      onToast?.(`Ran ${agent.name} once`);
    }catch(e){setError(e.message);}
  }

  async function remove(agent){
    try{
      await get(`agents/${agent.id}`,{method:'DELETE'});
      await refresh();
      onToast?.('Agent removed');
    }catch(e){setError(e.message);}
  }

  return <section className="page-section" aria-label="Always-On Agents and Teams">
    <div className="page-heading">
      <span className="page-icon"><Bot size={23}/></span>
      <div>
        <p className="eyebrow">ALWAYS-ON MICRO-AGENTS</p>
        <h1>Agents &amp; Teams</h1>
        <p>Persistent micro-agents running in continuous loops inside coordinated Business and Life teams with shared memory, bound secrets, and ephemeral sandboxes.</p>
      </div>
      <div className="modal-actions">
        <button className="button secondary" disabled={busy} onClick={()=>provision('business')}><Users size={16}/>Add Business Team</button>
        <button className="button primary" disabled={busy} onClick={()=>provision('life')}><Users size={16}/>Add Life OS Team</button>
      </div>
    </div>

    {error&&<p className="form-error" role="alert">{error}</p>}

    <form className="workspace-card modal-form" onSubmit={createAgent}>
      <h2>New micro-agent</h2>
      <div className="select-model">
        <label>Name<input required maxLength={100} placeholder="Lead Watcher" value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></label>
        <label>Team<select value={form.groupId} onChange={e=>setForm({...form,groupId:e.target.value})}><option value="">No team</option>{groups.map(g=><option key={g.id} value={g.id}>{g.name} ({g.kind})</option>)}</select></label>
      </div>
      <div className="select-model">
        <label>Role<select value={form.role} onChange={e=>setForm({...form,role:e.target.value})}><option value="worker">Worker</option><option value="coordinator">Coordinator</option></select></label>
        <label>Interval (ms)<input type="number" min={5000} max={86400000} value={form.intervalMs} onChange={e=>setForm({...form,intervalMs:Number(e.target.value)})}/></label>
        <label>Sandbox<select value={form.sandboxId} onChange={e=>setForm({...form,sandboxId:e.target.value})}><option value="">None (model only)</option>{sandboxes.map(s=><option key={s.id} value={s.id}>{s.name} ({s.kind})</option>)}</select></label>
      </div>
      <label>Instructions<textarea rows={3} maxLength={12000} placeholder="What should this agent monitor and report on every loop?" value={form.prompt} onChange={e=>setForm({...form,prompt:e.target.value})}/></label>
      {secrets.length>0&&<div className="checkbox-row">
        <small>Bound secrets (JIT decrypted only during tick):</small>
        {secrets.map(s=><label className="checkbox" key={s.id}><input type="checkbox" checked={form.secretIds.includes(s.id)} onChange={e=>setForm({...form,secretIds:e.target.checked?[...form.secretIds,s.id]:form.secretIds.filter(x=>x!==s.id)})}/>{s.name}</label>)}
      </div>}
      <button className="button primary" disabled={busy}><Plus size={16}/>Create agent</button>
    </form>

    {groups.length>0&&<div className="card-grid">
      {groups.map(group=><article className="workspace-card" key={group.id}>
        <div className="card-head"><span className="mini-icon"><Users size={18}/></span><span className="push"/><small>{group.kind}</small></div>
        <h2>{group.name}</h2>
        <p>{group.description}</p>
        <small>{agents.filter(a=>a.groupId===group.id).length} agent(s) · Shared memory keys: {Object.keys(group.sharedMemory??{}).length}</small>
      </article>)}
    </div>}

    <div className="card-grid">
      {agents.map(agent=><article className="workspace-card" key={agent.id}>
        <div className="card-head">
          <span className="mini-icon"><Bot size={18}/></span>
          <span className="push"/>
          <button type="button" className="icon-button" title="Run now" aria-label={'Run '+agent.name} onClick={()=>runNow(agent)}><Zap size={16}/></button>
          <button type="button" className="icon-button" title={agent.status==='running'?'Pause':'Start'} aria-label={'Toggle '+agent.name} onClick={()=>toggle(agent)}>{agent.status==='running'?<Pause size={16}/>:<Play size={16}/>}</button>
          <button type="button" className="icon-button" title="Delete" aria-label={'Delete '+agent.name} onClick={()=>remove(agent)}><Trash2 size={16}/></button>
        </div>
        <h2>{agent.name}</h2>
        <p>{agent.status} · {agent.role} · every {Math.round(agent.intervalMs/1000)}s</p>
        <small>Runs: {agent.runCount}{agent.secretIds.length?` · Secrets: ${agent.secretIds.length}`:''}{agent.sandboxId?' · Sandboxed':''}</small>
        {agent.lastOutput&&<p><small>{agent.lastOutput}</small></p>}
        {agent.lastError&&<p className="form-error"><small>{agent.lastError}</small></p>}
      </article>)}
    </div>

    {logs.length>0&&<div className="workspace-card">
      <h2>Recent heartbeat logs</h2>
      {logs.slice(0,12).map((entry,i)=><p key={entry.id??i}><small><code>{entry.created_at}</code> · <strong>{entry.status}</strong> · {entry.output||entry.error||''}</small></p>)}
    </div>}
  </section>;
}
