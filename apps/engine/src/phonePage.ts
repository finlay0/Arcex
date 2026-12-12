// Served only by the private listener. Dynamic text is always assigned through
// textContent. No third-party assets, local storage, service worker or WS client.
export function phonePage(nonce: string) {
  return `<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Arcex · Companion</title>
<style nonce="${nonce}">
:root{color-scheme:dark light;font:16px/1.45 system-ui,sans-serif;--bg:#101012;--card:#1c1c20;--ink:#f1f1f3;--dim:#aeaeb7;--border:#38383e;--live:#85b9ff}
@media(prefers-color-scheme:light){:root{--bg:#f4f4f5;--card:white;--ink:#1a1a1c;--dim:#575760;--border:#d9d9df;--live:#1755b4}}
*{box-sizing:border-box}body{margin:0 auto;max-width:620px;background:var(--bg);color:var(--ink);padding:24px 16px calc(32px + env(safe-area-inset-bottom));overflow-wrap:anywhere}
header,footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}header{margin-bottom:24px}
small,p{color:var(--dim)}h1{font-size:1.55rem;line-height:1.2;letter-spacing:-.04em;margin:8px 0}h2{font-size:1rem;margin:0 0 12px}small{font-size:.85rem}
section{background:var(--card);padding:18px;border-radius:18px;border:1px solid var(--border);margin:12px 0}
input,textarea,button{font:inherit;color:inherit;border-radius:12px;min-height:48px;padding:10px 14px;background:var(--bg);border:1px solid var(--border)}
textarea,input{width:100%;margin:10px 0}button{cursor:pointer}button.primary{background:var(--ink);color:var(--bg);font-weight:600}button:disabled{opacity:.55}
pre{white-space:pre-wrap;overflow-wrap:anywhere;font:14px/1.5 monospace}summary{min-height:44px;cursor:pointer}#state{color:var(--live);font-weight:600}
</style>
<header><b>Arcex</b><small id="connection">Private companion</small></header>
<section id="pair" hidden><h1>Link this phone</h1><p>Enter the code in Arcex under Settings › General. Keep this computer awake and connected.</p>
<label>Pairing code<input id="code" inputmode="numeric" autocomplete="off" maxlength="8"></label><button class="primary" id="link">Connect</button></section>
<main id="chat" hidden>
<small id="project"></small><h1 id="title"></h1><div id="state"></div>
<section id="approval" hidden><h2 id="ask"></h2><p id="detail"></p><pre id="body"></pre><footer id="options"></footer></section>
<section id="controls" hidden><label>Queue a follow-up<textarea rows="3" maxlength="2000" id="text" placeholder="After this turn…"></textarea></label>
<small>Queued messages use your plan with full access after a successful turn.</small>
<p></p><footer><button id="stop">Stop turn</button><button class="primary" id="queue">Queue</button></footer></section>
<section><details><summary>Recent changed files</summary><small>Up to 20 paths from the most recent change report in the last 64 entries.</small><pre id="files"></pre></details></section>
</main><p id="notice" role="status"></p>
<script nonce="${nonce}">
const el=id=>document.getElementById(id), write=(id,text)=>el(id).textContent=text;
let busy=false, linked=false, version="", editing="";
async function request(path,data={}){
  const res=await fetch(path,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data),signal:AbortSignal.timeout(10000)});
  if(!res.ok) throw res.status;
  return res.json()
}
function show(view){
  linked=true;
  el("pair").hidden=true;el("chat").hidden=false;
  write("connection","Updated "+new Date().toLocaleTimeString());
  write("project",view.project+" · "+view.agent); write("title",view.title);
  write("state",(view.state==="needs_you"&&!view.approval?"Open on desktop to respond":view.state.replace("_"," "))+" · "+view.queued+" queued");
  write("files",view.files.join("\\n")||"No recent file report.");
  el("controls").hidden=!view.working;
  if(version===view.version)return;
  version=view.version;
  el("approval").hidden=!view.approval;
  el("options").replaceChildren();
  if(view.approval){
    const a=view.approval;write("ask",a.title);write("detail",a.detail);write("body",a.body);
    for(const o of a.options){
      const b=document.createElement("button"); b.textContent=(o.kind==="allow_once"?"Allow once · ":"Reject once · ")+o.name;
      b.onclick=()=>{if(confirm(b.textContent+" for this request?"))act({kind:"answer",itemId:a.id,optionId:o.id,confirmed:true})};
      el("options").append(b);
    }
  }
}
function failed(status){
  if([401,403,410].includes(status)){
    el("pair").hidden=false;el("chat").hidden=true;linked=false;version="";editing="";
    el("text").value="";el("options").replaceChildren();
    for(const id of ["body","detail","ask","project","title","files","state"])write(id,"");
    write("connection","Disconnected");write("notice","Use a current code from the desktop.");
  }else{
    el("chat").hidden=true;
    write("connection","Status unavailable");
    write("notice",status===409?"The turn changed. Review it again.":"Check the host and private connection. Check status before repeating an action.");
  }
}
async function refresh(){
  if(busy||document.hidden)return;
  busy=true;
  try{show(await request("/status"))}catch(e){failed(e)}finally{busy=false}
}
async function act(command){
  if(busy){write("notice","Refreshing. Try again shortly.");return}
  busy=true;
  try{
    await request("/act",{command,version});
    if(command.kind==="queue"){el("text").value="";editing=""}
    write("notice",command.kind==="queue"?"Follow-up queued.":command.kind==="stop"?"Stop requested.":"Response sent.");
  }catch(e){failed(e)}finally{busy=false;refresh()}
}
el("text").oninput=()=>{if(!el("text").value)editing="";else if(!editing)editing=version};
el("queue").onclick=()=>{
  const text=el("text").value.trim();if(!text)return;
  if(editing!==version&&!confirm("The turn changed while you were typing. Queue for the current turn?"))return;
  act({kind:"queue",text});
};
el("stop").onclick=()=>{if(confirm("Stop this turn? Partial changes may remain."))act({kind:"stop"})};
el("link").onclick=async()=>{
  if(busy)return;busy=true;
  try{await request("/pair",{code:el("code").value.trim()});el("code").value="";write("notice","");linked=true}
  catch(e){failed(e)}finally{busy=false;if(linked)refresh()}
};
refresh();setInterval(()=>{if(linked)refresh()},5000);
document.addEventListener("visibilitychange",()=>{if(!document.hidden)refresh()});
</script></html>`;
}
