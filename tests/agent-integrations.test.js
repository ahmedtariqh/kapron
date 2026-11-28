import assert from 'node:assert/strict';
import test from 'node:test';
import {initial,assembleContext} from '../server/state.js';
import {parseSkillMarkdown,skillMarkdown} from '../server/agent-skills.js';
import {agentToolsAvailable,useAgentTools} from '../server/agent-tools.js';
import {agentToolRequest,agentWebRequest} from '../src/agent-tools.js';
import {consultCouncil} from '../src/council.js';

test('built-in skills and imported DSPy profiles are scoped to matching turns',()=>{
  const state=initial(), chat={messages:[]};
  const run=(prompt,skills)=>assembleContext(state,chat,null,{skills},prompt).instruction;
  state.settings.agent.profile={format:'kapron-dspy-v1',family:'coding',instruction:'Use a specific checklist.',examples:[]};
  assert.match(run('Debug this bug',true),/Superpowers coding workflow[\s\S]+Karpathy[\s\S]+DSPy/);
  assert.match(run('Prepare a PDF',true),/Anthropic PDF workflow/);
  assert.equal(run('Tell me a joke',true),'');
  assert.equal(run('Debug this bug',false),'');
  state.settings.agent.skills=false;
  assert.doesNotMatch(run('Debug this bug',true),/Superpowers/);
});

test('Agent Skills support folded YAML and enforce portable names and trust limits',()=>{
  const raw='---\nname: work-plan\ndescription: >\n  Plan work and review\n  the result.\n---\n# Plan\n';
  const skill=parseSkillMarkdown(raw,'work-plan');
  assert.deepEqual(skill,{name:'work-plan',description:'Plan work and review the result.',text:'# Plan'});
  assert.deepEqual(parseSkillMarkdown(skillMarkdown(skill)),skill);
  assert.throws(()=>parseSkillMarkdown(raw,'renamed'),/matches the folder/);
  assert.throws(()=>parseSkillMarkdown(raw.replace('work-plan','work--plan')),/lowercase/);
  assert.throws(()=>parseSkillMarkdown('---\nname: &x valid\ndescription: *x\n---\n# Test'),/Alias/);
});

test('agent companion receives only validated commands and scoped memory data',async()=>{
  const calls=[];
  const env={LOCAL_USER:1,KAPRON_AGENT_TOOLS_URL:'http://127.0.0.1:8870',KAPRON_AGENT_TOOLS_TOKEN:'fixture',
    AGENT_TOOLS_FETCH:async request=>{
      assert.equal(request.url,'http://127.0.0.1:8870/execute');
      assert.equal(request.headers.get('authorization'),'Bearer fixture');
      calls.push(await request.json());
      return Response.json({facts:['A memory']});
    }};
  const state=initial();
  state.projects.push({id:'one',memoryMode:'project'},{id:'two',memoryMode:'disabled'});
  const run=input=>useAgentTools({env,owner:'local-owner',state,input,signal:new AbortController().signal});
  assert.equal(agentToolsAvailable(env,'another'),false);
  assert.equal(agentToolsAvailable({...env,KAPRON_AGENT_TOOLS_URL:'https://example.com'},'local-owner'),false);
  assert.deepEqual(await run({action:'memory-search',projectId:'two',value:'query'}),{facts:[]});
  assert.deepEqual(await run({action:'memory-search',projectId:'one',value:'query'}),{facts:['A memory']});
  await assert.rejects(run({action:'memory-search',projectId:'absent',value:'query'}),{status:404});
  await assert.rejects(run({action:'git',value:'status',interaction:{kind:'click',selector:'#link'}}),{status:400});
  assert.deepEqual(calls,[{action:'memory-search',scope:'project-one',value:'query'}]);
  assert.equal(agentToolRequest('The docs say /mcp-file foo'),null);
  const capabilities={browser:true,fetch:true,webHosts:['example.com']};
  assert.equal(agentWebRequest('Open https://example.com/',capabilities).action,'browser');
  assert.equal(agentWebRequest('Read https://example.com/ and explain it.',capabilities).action,'fetch');
  assert.equal(agentWebRequest('Read https://other.example/',capabilities),null);
  assert.deepEqual(agentToolRequest('/browse https://example.com\nSummarize this.'),{
    action:'browser',value:'https://example.com',question:'Summarize this.',
  });
});

test('council submissions contain only the current request and review blind proposals',async()=>{
  const state=initial();
  state.connections=[{id:'a',provider:'openai',model:'gpt-a'},{id:'b',provider:'gemini',model:'gemini-b'}];
  state.settings.agent.members=state.connections.map(({id,model})=>({connectionId:id,model}));
  const route={connection:state.connections[0],model:'gpt-a',context:{instruction:'private instructions',messages:[{role:'user',text:'older private content'},{role:'user',text:'Compare these options.'}]}};
  const calls=[], params={state,route,prompt:'Compare these options.',options:{},limits:{},user:'owner',signal:new AbortController().signal};
  const received=await consultCouncil({...params,stream:async ({model,context})=>{
    calls.push(context);
    return context.instruction.startsWith('Independently')?'Independent idea '+(model==='gpt-a'?'one':'two'):'Proposal 1 is stronger.';
  }});
  assert.equal(calls.length,4);
  assert.ok(calls.every(context=>!JSON.stringify(context).includes('private')));
  assert.ok(calls.slice(2).every(context=>!/gpt-a|gemini-b/.test(context.messages[0].text)));
  assert.equal(received.members,2);
  assert.equal(received.reviews,2);
  assert.match(received.context.instruction,/fallible reference data[\s\S]+private instructions/);
  assert.match(received.context.messages.at(-1).text,/Proposal 1 is stronger/);
  assert.equal(await consultCouncil({...params,limits:{maxRunUsd:0},stream:()=>assert.fail('A budgeted call needs pricing.')}),null);
});
