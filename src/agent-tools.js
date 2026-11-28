import {get} from './api.js';

const commands={
  '/mcp-file':'file','/mcp-dir':'directory','/mcp-git':'git','/mcp-fetch':'fetch','/mcp-graph':'graph','/browse':'browser',
};

export function agentToolRequest(prompt){
  const match=prompt.match(/^(\/\S+)[ \t]+([^\r\n]+)(?:\r?\n([\s\S]*))?$/);
  const action=match&&commands[match[1].toLowerCase()];
  if(!action)return null;
  return {action,value:match[2].trim(),question:match[3]?.trim()};
}

export function agentWebRequest(prompt,caps){
  const request=prompt.match(/^\s*(?:please\s+)?(browse|open|read|summarize)\s+(?:the page at\s+)?(https:\/\/[^\s<>]+)/i);
  if(!request||!caps.webHosts?.length)return null;
  const value=request[2].replace(/[.,;)]+$/,'');
  if(!URL.canParse(value))return null;
  const url=new URL(value);
  if(url.username||url.password||url.port||!caps.webHosts.includes(url.hostname))return null;
  const preferred=/^(browse|open)$/i.test(request[1])?'browser':'fetch';
  const action=caps[preferred]?preferred:caps.fetch?'fetch':caps.browser?'browser':null;
  return action?{action,value,question:prompt}:null;
}

export const callAgentTool=(action,params={},signal)=>get('integrations/agent-tools',{method:'POST',body:{action,...params},signal});
