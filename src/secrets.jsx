import {useEffect,useState} from 'react';
import {KeyRound,Plus,RefreshCw,ShieldCheck,Trash2} from 'lucide-react';
import {get} from './api.js';

const SCOPES=['global','agent','group','connector','sandbox','workflow'];

export function SecretsVault({onToast}){
  const [secrets,setSecrets]=useState([]);
  const [audit,setAudit]=useState([]);
  const [form,setForm]=useState({name:'',scope:'global',scopeId:'',description:'',expiresAt:'',value:''});
  const [editing,setEditing]=useState(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');

  async function refresh(){
    try{
      const data=await get('secrets');
      setSecrets(data.secrets??[]);
      setAudit(data.audit??[]);
    }catch(e){setError(e.message);}
  }
  useEffect(()=>{refresh();},[]);

  async function submit(e){
    e.preventDefault();setBusy(true);setError('');
    try{
      const path=editing?`secrets/${editing.id}`:'secrets';
      await get(path,{method:editing?'PUT':'POST',body:form});
      setForm({name:'',scope:'global',scopeId:'',description:'',expiresAt:'',value:''});
      setEditing(null);
      await refresh();
      onToast?.(editing?'Secret rotated and re-encrypted':'Secret encrypted and saved');
    }catch(err){setError(err.message);}finally{setBusy(false);}
  }

  async function remove(item){
    try{
      await get(`secrets/${item.id}`,{method:'DELETE'});
      await refresh();
      onToast?.('Secret removed from vault');
    }catch(err){setError(err.message);}
  }

  return <section className="page-section" aria-label="Secrets Vault">
    <div className="page-heading">
      <span className="page-icon"><ShieldCheck size={23}/></span>
      <div>
        <p className="eyebrow">ENCRYPTED VAULT</p>
        <h1>Secrets &amp; Tokens</h1>
        <p>Stored encrypted with AES-256-GCM bound to owner and scope. Plaintext is never returned to the browser or chat and is decrypted only just-in-time during server execution.</p>
      </div>
    </div>

    <form className="workspace-card modal-form" onSubmit={submit}>
      <h2>{editing?`Rotate ${editing.name}`:'Add secret or token'}</h2>
      <div className="select-model">
        <label>Name<input required maxLength={80} placeholder="OPENAI_BOT_TOKEN" value={form.name} onChange={e=>setForm({...form,name:e.target.value})}/></label>
        <label>Scope<select value={form.scope} onChange={e=>setForm({...form,scope:e.target.value})}>{SCOPES.map(s=><option key={s} value={s}>{s}</option>)}</select></label>
      </div>
      {form.scope!=='global'&&<label>Scope ID (optional)<input maxLength={80} placeholder="Agent, group, or sandbox ID" value={form.scopeId} onChange={e=>setForm({...form,scopeId:e.target.value})}/></label>}
      <label>Secret value<input type="password" required maxLength={8000} autoComplete="new-password" placeholder="Paste token or API key" value={form.value} onChange={e=>setForm({...form,value:e.target.value})}/></label>
      <div className="select-model">
        <label>Description<input maxLength={280} placeholder="What uses this secret" value={form.description} onChange={e=>setForm({...form,description:e.target.value})}/></label>
        <label>Expires at (optional)<input type="date" value={form.expiresAt} onChange={e=>setForm({...form,expiresAt:e.target.value})}/></label>
      </div>
      {error&&<p className="form-error" role="alert">{error}</p>}
      <div className="modal-actions">
        {editing&&<button type="button" className="button secondary" onClick={()=>{setEditing(null);setForm({name:'',scope:'global',scopeId:'',description:'',expiresAt:'',value:''});}}>Cancel</button>}
        <button className="button primary" disabled={busy}><Plus size={16}/>{editing?'Rotate secret':'Encrypt & Save'}</button>
      </div>
    </form>

    <div className="card-grid">
      {secrets.map(item=><article className="workspace-card" key={item.id}>
        <div className="card-head">
          <span className="mini-icon"><KeyRound size={18}/></span>
          <span className="push"/>
          <button type="button" className="icon-button" title="Rotate secret" aria-label={'Rotate '+item.name} onClick={()=>{setEditing(item);setForm({name:item.name,scope:item.scope,scopeId:item.scopeId||'',description:item.description||'',expiresAt:item.expiresAt?item.expiresAt.slice(0,10):'',value:''});}}><RefreshCw size={16}/></button>
          <button type="button" className="icon-button" title="Delete secret" aria-label={'Delete '+item.name} onClick={()=>remove(item)}><Trash2 size={16}/></button>
        </div>
        <h2>{item.name}</h2>
        <p><code>{item.masked}</code> · {item.scope}{item.scopeId?`:${item.scopeId}`:''}</p>
        {item.description&&<small>{item.description}</small>}
        <small>Used {item.useCount} time(s){item.expiresAt?` · Expires ${item.expiresAt.slice(0,10)}${item.expired?' (EXPIRED)':''}`:''}</small>
      </article>)}
    </div>

    {audit.length>0&&<div className="workspace-card">
      <h2>Recent access audit</h2>
      <div className="audit-list">
        {audit.slice(0,15).map((entry,i)=><p key={entry.id??i}><small><code>{entry.created_at}</code> · <strong>{entry.actor}</strong> · {entry.purpose}</small></p>)}
      </div>
    </div>}
  </section>;
}
