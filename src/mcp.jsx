import {useEffect,useState} from 'react';
import {Play,Plug,Plus,RefreshCw,Trash2} from 'lucide-react';
import {get} from './api.js';

export function McpConsole({onToast}){
  const [servers,setServers]=useState([]);
  const [secrets,setSecrets]=useState([]);
  const [form,setForm]=useState({name:'',transport:'streamable-http',url:'',command:'',args:'',secretId:'',autoStart:false});
  const [toolCall,setToolCall]=useState({serverId:'',toolName:'',args:'{}'});
  const [output,setOutput]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);

  async function refresh(){
    try{
      const [m,s]=await Promise.all([get('mcp'),get('secrets')]);
      setServers(m.servers??[]);
      setSecrets(s.secrets??[]);
    }catch(e){setError(e.message);}
  }
  useEffect(()=>{refresh();},[]);

  async function save(e){
    e.preventDefault();setBusy(true);setError('');
    try{
      const payload={
        name:form.name,
        transport:form.transport,
        url:form.transport==='stdio'?undefined:form.url,
        command:form.transport==='stdio'?form.command:undefined,
        args:form.transport==='stdio'?form.args.split(/\s+/).filter(Boolean):[],
        secretId:form.secretId||null,
        autoStart:form.autoStart,
      };
      await get('mcp',{method:'POST',body:payload});
      setForm({name:'',transport:'streamable-http',url:'',command:'',args:'',secretId:'',autoStart:false});
      await refresh();
      onToast?.('MCP server saved');
    }catch(err){setError(err.message);}finally{setBusy(false);}
  }

  async function discover(server){
    setError('');
    try{
      const res=await get(`mcp/${server.id}/discover`,{method:'POST'});
      await refresh();
      onToast?.(`Discovered ${(res.tools??[]).length} tool(s) from ${server.name}`);
    }catch(e){setError(e.message);await refresh();}
  }

  async function runTool(e){
    e.preventDefault();setError('');setOutput('');
    try{
      const parsedArgs=JSON.parse(toolCall.args||'{}');
      const res=await get(`mcp/${toolCall.serverId}/call`,{method:'POST',body:{toolName:toolCall.toolName,args:parsedArgs}});
      setOutput(JSON.stringify(res,null,2));
    }catch(err){setError(err.message);}
  }

  async function remove(server){
    try{
      await get(`mcp/${server.id}`,{method:'DELETE'});
      await refresh();
      onToast?.('MCP server removed');
    }catch(e){setError(e.message);}
  }

  return <section className="page-section" aria-label="MCP Connectors">
    <div className="page-heading">
      <span className="page-icon"><Plug size={23}/></span>
      <div>
        <p className="eyebrow">MODEL CONTEXT PROTOCOL</p>
        <h1>MCP Connectors</h1>
        <p>Connect external tools over Streamable HTTP, SSE, or local stdio commands. Auth tokens are bound to your encrypted Secrets Vault.</p>
      </div>
    </div>

    <form className="workspace-card modal-form" onSubmit={save}>
      <h2>Add MCP server</h2>
      <div className="select-model">
        <label>Name<input required maxLength={100} placeholder="GitHub / Fetch / Custom MCP" value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></label>
        <label>Transport<select value={form.transport} onChange={e=>setForm({...form,transport:e.target.value})}>
          <option value="streamable-http">Streamable HTTP</option>
          <option value="sse">SSE</option>
          <option value="stdio">Local stdio</option>
        </select></label>
      </div>
      {form.transport==='stdio'?<div className="select-model">
        <label>Command<input required placeholder="npx" value={form.command} onChange={e=>setForm({...form,command:e.target.value})}/></label>
        <label>Arguments<input placeholder="@modelcontextprotocol/server-fetch" value={form.args} onChange={e=>setForm({...form,args:e.target.value})}/></label>
      </div>:<div className="select-model">
        <label>Endpoint URL<input required type="url" placeholder="https://mcp.example.com/mcp" value={form.url} onChange={e=>setForm({...form,url:e.target.value})}/></label>
        <label>Auth secret<select value={form.secretId} onChange={e=>setForm({...form,secretId:e.target.value})}><option value="">None</option>{secrets.map(s=><option key={s.id} value={s.id}>{s.name} ({s.scope})</option>)}</select></label>
      </div>}
      <label className="checkbox"><input type="checkbox" checked={form.autoStart} onChange={e=>setForm({...form,autoStart:e.target.checked})}/>Auto-start on local/VPS runner</label>
      {error&&<p className="form-error" role="alert">{error}</p>}
      <button className="button primary" disabled={busy}><Plus size={16}/>Save MCP server</button>
    </form>

    <div className="card-grid">
      {servers.map(s=><article className="workspace-card" key={s.id}>
        <div className="card-head">
          <span className="mini-icon"><Plug size={18}/></span>
          <span className="push"/>
          <button type="button" className="icon-button" title="Discover tools" aria-label={'Discover '+s.name} onClick={()=>discover(s)}><RefreshCw size={16}/></button>
          <button type="button" className="icon-button" title="Delete MCP server" aria-label={'Delete '+s.name} onClick={()=>remove(s)}><Trash2 size={16}/></button>
        </div>
        <h2>{s.name}</h2>
        <p>{s.transport} · {s.status} · {(s.tools??[]).length} tool(s)</p>
        <small>{s.url||`${s.command} ${(s.args??[]).join(' ')}`}</small>
        {s.lastError&&<p className="form-error"><small>{s.lastError}</small></p>}
        {(s.tools??[]).length>0&&<div className="modal-actions">
          {s.tools.slice(0,6).map(t=><button key={t.name} type="button" className="plain-button" onClick={()=>setToolCall({serverId:s.id,toolName:t.name,args:'{}'})}><Play size={13}/>{t.name}</button>)}
        </div>}
      </article>)}
    </div>

    {toolCall.serverId&&<form className="workspace-card modal-form" onSubmit={runTool}>
      <h2>Test MCP tool: <code>{toolCall.toolName}</code></h2>
      <label>JSON arguments<textarea rows={3} value={toolCall.args} onChange={e=>setToolCall({...toolCall,args:e.target.value})}/></label>
      <div className="modal-actions">
        <button type="button" className="button secondary" onClick={()=>{setToolCall({serverId:'',toolName:'',args:'{}'});setOutput('');}}>Close</button>
        <button className="button primary"><Play size={15}/>Invoke tool</button>
      </div>
      {output&&<pre className="file-preview">{output}</pre>}
    </form>}
  </section>;
}
