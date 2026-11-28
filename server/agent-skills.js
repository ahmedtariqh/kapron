import {parseDocument,stringify} from 'yaml';

export const skillNamePattern=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function parseSkillMarkdown(markdown,folder){
  if(typeof markdown!=='string'||markdown.length>64000)throw new Error('Choose a SKILL.md under 64 KB.');
  const parts=markdown.replace(/^\uFEFF/,'').match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)([\s\S]*)$/);
  if(!parts)throw new Error('SKILL.md needs YAML frontmatter and Markdown instructions.');
  const document=parseDocument(parts[1],{schema:'core'});
  if(document.errors.length)throw new Error('SKILL.md contains invalid YAML.');
  const metadata=document.toJS({maxAliasCount:0});
  const {name,description}=metadata??{};
  if(typeof name!=='string'||name.length>64||!skillNamePattern.test(name)||folder!==undefined&&folder!==name)
    throw new Error('Use a lowercase skill name that matches the folder, with hyphens between words.');
  if(typeof description!=='string'||!description.trim()||description.length>1024)
    throw new Error('Describe when to use the skill in up to 1,024 characters.');
  const text=parts[2].trim();
  if(!text||text.length>40000)throw new Error('Provide up to 40,000 characters of skill instructions.');
  return {name,description:description.trim(),text};
}

export function skillMarkdown({name,description,text}){
  return '---\n'+stringify({name,description})+'---\n\n'+text+'\n';
}
