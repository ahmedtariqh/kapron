import {Brain} from 'lucide-react';

export function ReasoningBlock({reasoning,thinkingInProgress=false,durationMs}){
  if(!reasoning&&!thinkingInProgress)return null;
  const label=thinkingInProgress
    ?'Thinking…'
    :durationMs?`Thought process (${(durationMs/1000).toFixed(1)}s)`:'Thought process';
  return <details className="reasoning-block" open={thinkingInProgress}>
    <summary className="reasoning-summary">
      <Brain size={14}/>
      <span>{label}</span>
    </summary>
    <div className="reasoning-body" dir="auto">{reasoning||'Working through the steps…'}</div>
  </details>;
}
