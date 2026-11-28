import {memoryContext} from './state.js';

export const toolActions=['file','directory','git','fetch','graph','browser'];
const memoryActions=['memory-list','memory-add','memory-delete','memory-search'];
const fail=(status,error)=>Object.assign(new Error(error),{status});

function companionConfig(env,owner){
  if(!env.LOCAL_USER||owner!=='local-owner'||!env.KAPRON_AGENT_TOOLS_URL||!env.KAPRON_AGENT_TOOLS_TOKEN)return null;
  let url;
  try{url=new URL(env.KAPRON_AGENT_TOOLS_URL);}catch{return null;}
  if(!['http:','https:'].includes(url.protocol)||!['localhost','127.0.0.1','[::1]'].includes(url.hostname)||
     url.username||url.password||url.search||url.hash||url.pathname!=='/')return null;
  return {url,token:env.KAPRON_AGENT_TOOLS_TOKEN};
}

export function agentToolsAvailable(env,owner){
  return !!companionConfig(env,owner);
}

async function callCompanion(config,body,env,signal){
  const request=new Request(new URL('/execute',config.url),{method:'POST',redirect:'error',credentials:'omit',
    headers:{'content-type':'application/json',authorization:'Bearer '+config.token},
    body:JSON.stringify(body),signal:AbortSignal.any([signal,AbortSignal.timeout(40000)])});
  try{
    const response=await (env.AGENT_TOOLS_FETCH??fetch)(request);
    if(!response.ok){
      await response.body?.cancel();
      throw fail(response.status===400||response.status===404||response.status===409?response.status:424,'The companion rejected the request or the selected tool is unavailable.');
    }
    const reader=response.body?.getReader();
    if(!reader)throw new Error();
    const decoder=new TextDecoder();
    let text='',size=0;
    try{
      for(;;){
        const {done,value}=await reader.read();
        if(done)break;
        size+=value.byteLength;
        if(size>65000)throw new Error();
        text+=decoder.decode(value,{stream:true});
      }
      return JSON.parse(text+decoder.decode());
    }finally{await reader.cancel().catch(()=>{});}
  }catch(error){
    if(error.status)throw error;
    if(signal.aborted)throw signal.reason;
    throw fail(424,'Could not reach the agent tools companion.');
  }
}

export async function useAgentTools({env,owner,state,input,signal}){
  const config=companionConfig(env,owner);
  if(!config)throw fail(409,'Set up the local agent tools companion first.');
  if(input?.action==='status')return callCompanion(config,{action:'status'},env,signal);
  if(toolActions.includes(input?.action)){
    if(typeof input.value!=='string'||input.value.length>2000)throw fail(400,'Enter a tool input under 2,000 characters.');
    let interaction;
    if(input.interaction!==undefined){
      const {kind,selector,text}=input.interaction??{};
      if(input.action!=='browser'||!['click','fill'].includes(kind)||typeof selector!=='string'||!selector.trim()||selector.length>180||
        (kind==='fill'&&(typeof text!=='string'||text.length>300)))throw fail(400,'Choose one click or fill interaction with a CSS selector.');
      interaction={kind,selector,...(kind==='fill'?{text}:{})};
    }
    return callCompanion(config,{action:input.action,value:input.value,interaction},env,signal);
  }
  if(!memoryActions.includes(input?.action))throw fail(400,'Choose a supported agent tool.');
  const {projectId,value=''}=input;
  if(projectId!=null&&(typeof projectId!=='string'||!state.projects.some(project=>project.id===projectId)))
    throw fail(404,'Memory scope is unavailable.');
  const mode=memoryContext(state,projectId).mode;
  if(input.action==='memory-search'&&mode==='disabled')return {facts:[]};
  if(typeof value!=='string'||value.length>2000||input.action!=='memory-list'&&!value.trim())
    throw fail(400,'Enter a memory input under 2,000 characters.');
  const scope=(input.action==='memory-search'?mode==='project':!!projectId)?'project-'+projectId:'personal';
  return callCompanion(config,{action:input.action,scope,value},env,signal);
}
