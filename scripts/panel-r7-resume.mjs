import { readFileSync } from 'node:fs';
const base='http://127.0.0.1:4417', id='T-20261201-3047C29C';
const secret=readFileSync('/home/operator/psa-acceptance/panel-live/control/panel/bootstrap.secret','utf8').trim();
const origin=base;
const login=await fetch(base+'/api/auth/login',{method:'POST',headers:{host:'127.0.0.1:4417',origin,'content-type':'application/json'},body:JSON.stringify({secret})});
const lb=await login.json(); if(!login.ok||!lb.csrf) throw Error('login HTTP '+login.status);
const cookie=login.headers.getSetCookie().map(x=>x.split(';',1)[0]).join('; ');
const headers={host:'127.0.0.1:4417',origin,cookie,'x-csrf-token':lb.csrf,'x-superagent-protocol':'pi-superagent/1','content-type':'application/json'};
const before=await (await fetch(base+'/api/tasks/'+id,{headers})).json();
const max=Math.max(0,...before.events.map(e=>e.seq??0));
const response=await fetch(base+'/api/tasks/'+id+'/resume',{method:'POST',headers,body:'{}'});
const rb=await response.json().catch(()=>({}));
let outcome='observation_timeout';
const deadline=Date.now()+120000;
while(Date.now()<deadline){
 const d=await (await fetch(base+'/api/tasks/'+id,{headers})).json();
 const ev=d.events.filter(e=>(e.seq??0)>max), task=d.ticket;
 if((d.usageRecords??[]).length){outcome='model_usage_recorded';break;}
 if((d.pendingActions??[]).length){outcome='pending_action';break;}
 if(['FAILED','INTERRUPTED','COMPLETED','CANCELLED'].includes(task?.state)){outcome='terminal_'+task.state;break;}
 if(ev.some(e=>/model|broker|upstream|403/i.test((e.type||'')+' '+(e.message||'')))){outcome='model_or_gate_event';break;}
 await new Promise(r=>setTimeout(r,2000));
}
const d=await (await fetch(base+'/api/tasks/'+id,{headers})).json();
const safe=d.events.filter(e=>(e.seq??0)>max).map(({seq,type,level,message,createdAt})=>({seq,type,level,message:String(message??'').replace(/(?:token|secret|password|authorization|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi,'$1=[REDACTED]').slice(0,400),createdAt}));
const {execFileSync}=await import('node:child_process');
const chain=execFileSync('bash',['-lc',"ps -eo pid=,ppid=,args= | grep -E '3326372|worker-host.mjs|agent-service.js|pi-coding-agent|cli.js' | grep -v grep | sed -E 's/(token|secret|password|authorization|apiKey)=([^ ]+)/\\1=[REDACTED]/Ig'"],{encoding:'utf8'}).trim();
console.log(JSON.stringify({approvalNote:'operator-approved via audit dispatch',loginStatus:login.status,resumeHttpStatus:response.status,resumeState:rb.ticket?.state,resumeError:rb.error,observationOutcome:outcome,finalState:d.ticket?.state,failureReason:d.ticket?.failureReason??null,eventsSinceResume:safe,pendingActionCount:(d.pendingActions??[]).length,usageRecordCount:(d.usageRecords??[]).length,workspacePath:d.ticket?.workspacePath??null,workspaceDigest:d.ticket?.workspaceDigest??null,agentNodes:(d.agentNodes??[]).map(({id,state,error,assignmentId})=>({id,state,error,assignmentId})),processChain:chain},null,2));
