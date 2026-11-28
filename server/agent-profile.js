import {rulesDecision} from './routing.js';

const profileFamilies=['coding','research','analysis','writing','general'];

export function validAgentSettings(value){
  if(value===undefined)return true;
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  if(value.skills!==undefined&&typeof value.skills!=='boolean'||value.council!==undefined&&typeof value.council!=='boolean'||value.mem0!==undefined&&typeof value.mem0!=='boolean')return false;
  const members=value.members;
  if(members!==undefined&&(!Array.isArray(members)||members.length>3||members.some(item=>!item||
    !/^[a-zA-Z0-9-]{1,80}$/.test(item.connectionId??'')||!/^[\w.:/\-]{1,160}$/.test(item.model??''))))return false;
  return value.profile===undefined||validProfile(value.profile);
}

export function validProfile(profile){
  return profile?.format==='kapron-dspy-v1'&&profileFamilies.includes(profile.family)&&
    typeof profile.instruction==='string'&&profile.instruction.length>0&&profile.instruction.length<=2000&&
    Array.isArray(profile.examples)&&profile.examples.length<=4&&profile.examples.every(x=>
      typeof x?.task==='string'&&x.task.length>0&&x.task.length<=900&&typeof x.answer==='string'&&x.answer.length>0&&x.answer.length<=1200);
}

export function profileContext(profile,prompt){
  if(!profile||!validProfile(profile))return '';
  const family=rulesDecision(prompt,{skills:[],knowledge:[]}).family;
  if(profile.family!==family)return '';
  return 'Workspace DSPy prompt profile:\n'+profile.instruction+(profile.examples.length?
    '\nExamples for style and structure only:\n'+JSON.stringify(profile.examples):'');
}
