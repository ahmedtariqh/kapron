import {useEffect,useState} from 'react';
import {Container,Play,Plus,Server,Trash2} from 'lucide-react';
import {get} from './api.js';

export function SandboxesConsole({onToast}){
  const [sandboxes,setSandboxes]=useState([]);
  const [secrets,setSecrets]=useState([]);
  const [form,setForm]=useState({name:'',kind:'local',endpoint:'',secretId:'',image:'node:22-alpine',cpuLimit:1,memoryMb:512,ttlSeconds:300,networkPolicy:'none'});
  const [result,setResult]=useState(null);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);

  async function refresh(){
    try{
      const [sb,sec]=await Promise.all([get('sandboxes'),get('secrets')]);
      setSandboxes(sb.sandboxes??[]);
      setSecrets(sec.secrets??[]);
    }catch(e){setError(e.message);}
  }
  useEffect(()=>{refresh();},[]);

  async function submit(e){
    e.preventDefault();setBusy(true);setError('');
    try{
      await get('sandboxes',{method:'POST',body:form});
      setForm({name:'',kind:'local',endpoint:'',secretId:'',image:'node:22-alpine',cpuLimit:1,memoryMb:512,ttlSeconds:300,networkPolicy:'none'});
      await refresh();
      onToast?.('Sandbox environment saved');
    }catch(err){setError(err.message);}finally{setBusy(false);}
  }

  async function probe(sb){
    setError('');
    try{
      const res=await get(`sandboxes/${sb.id}/probe`,{method:'POST'});
      setResult({id:sb.id,kind:'health',text:JSON.stringify(res,null,2)});
    }catch(e){setError(e.message);}
  }

  async function remove(sb){
    try{
      await get(`sandboxes/${sb.id}`,{method:'DELETE'});
      await refresh();
      onToast?.('Sandbox removed');
    }catch(e){setError(e.message);}
  }

  return <section className="page-section" aria-label="Ephemeral Sandboxes">
    <div className="page-heading">
      <span className="page-icon"><Container size={23}/></span>
      <div>
        <p className="eyebrow">EPHEMERAL COMPUTE</p>
        <h1>Sandboxes</h1>
        <p>Run micro-agents locally on your device, inside isolated Docker containers, or on a custom ephemeral VM/VPS with automatic teardown and vaulted auth tokens.</p>
      </div>
    </div>

    <form className="workspace-card modal-form" onSubmit={submit}>
      <h2>Register sandbox environment</h2>
      <div className="select-model">
        <label>Name<input required maxLength={100} placeholder="Local Agent Worker" value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></label>
        <label>Runtime<select value={form.kind} onChange={e=>setForm({...form,kind:e.target.value})}>
          <option value="local">Local device</option>
          <option value="docker">Docker container</option>
          <option value="vps">Remote VPS runner</option>
          <option value="vm">Custom VM runner</option>
        </select></label>
      </div>
      {(form.kind==='vps'||form.kind==='vm')&&<div className="select-model">
        <label>Runner URL<input required type="url" placeholder="https://sandbox.example.com" value={form.endpoint} onChange={e=>setForm({...form,endpoint:e.target.value})}/></label>
        <label>Auth secret<select value={form.secretId} onChange={e=>setForm({...form,secretId:e.target.value})}><option value="">None</option>{secrets.map(s=><option key={s.id} value={s.id}>{s.name} ({s.scope})</option>)}</select></label>
      </div>}
      {form.kind==='docker'&&<label>Container image<input maxLength={160} value={form.image} onChange={e=>setForm({...form,image:e.target.value})}/></label>}
      <div className="select-model">
        <label>CPU limit<input type="number" step="0.25" min="0.25" max="16" value={form.cpuLimit} onChange={e=>setForm({...form,cpuLimit:Number(e.target.value)})}/></label>
        <label>Memory (MB)<input type="number" min="128" max="65536" value={form.memoryMb} onChange={e=>setForm({...form,memoryMb:Number(e.target.value)})}/></label>
        <label>TTL (seconds)<input type="number" min="15" max="86400" value={form.ttlSeconds} onChange={e=>setForm({...form,ttlSeconds:Number(e.target.value)})}/></label>
        <label>Network<select value={form.networkPolicy} onChange={e=>setForm({...form,networkPolicy:e.target.value})}>
          <option value="none">Isolated (none)</option>
          <option value="egress-restricted">Egress restricted</option>
          <option value="allow-all">Allow all</option>
        </select></label>
      </div>
      {error&&<p className="form-error" role="alert">{error}</p>}
      <button className="button primary" disabled={busy}><Plus size={16}/>Save sandbox</button>
    </form>

    <div className="card-grid">
      {sandboxes.map(sb=><article className="workspace-card" key={sb.id}>
        <div className="card-head">
          <span className="mini-icon"><Server size={18}/></span>
          <span className="push"/>
          <button type="button" className="icon-button" title="Probe health" aria-label={'Probe '+sb.name} onClick={()=>probe(sb)}><Play size={16}/></button>
          <button type="button" className="icon-button" title="Delete sandbox" aria-label={'Delete '+sb.name} onClick={()=>remove(sb)}><Trash2 size={16}/></button>
        </div>
        <h2>{sb.name}</h2>
        <p>{sb.kind} · {sb.cpuLimit} CPU · {sb.memoryMb} MB · TTL {sb.ttlSeconds}s</p>
        <small>Network: {sb.networkPolicy}{sb.image?` · Image: ${sb.image}`:''}{sb.endpoint?` · ${sb.endpoint}`:''}</small>
        {result?.id===sb.id&&<pre className="file-preview">{result.text}</pre>}
      </article>)}
    </div>
  </section>;
}
