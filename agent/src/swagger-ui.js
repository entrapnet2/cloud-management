"use strict";

// Offline try-it docs page for the loopback API: GET /docs serves a
// self-contained HTML page (inline <style> + <script>, no external URLs)
// that fetches /openapi.json live, renders each path+method with its
// summary/description, and builds one try-it form per operation (GET: query
// inputs from parameters; POST: form-urlencoded inputs from
// requestBody.content['application/x-www-form-urlencoded'].schema.properties).
// Submits via fetch and shows status + body text. Same handle(req, res) ->
// bool chain shape as openapi.js, so agent.js can chain it beside the rest.

function renderDocsPage() {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>API docs — Hyper-V agent</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:3em auto;padding:0 1em;color:#222}
.op{border:1px solid #ccc;border-radius:.5em;padding:1em;margin:1em 0}
.op h2{margin:.2em 0;font-size:1.05em;word-break:break-all}
.op .summary{font-weight:bold}
.op .desc{color:#444}
.try-form{margin:.6em 0}.try-form label{display:block;margin:.4em 0}.try-form input{box-sizing:border-box;padding:.4em;margin-left:.4em;width:20em;max-width:100%}
.try-form button{padding:.4em 1em;margin-top:.4em}
.result{background:#f4f4f4;border:1px solid #ccc;padding:.6em 1em;white-space:pre-wrap;word-break:break-word}
.dim{color:#666;font-size:.85em}
code{background:#f0f0f0;padding:.1em .3em;border-radius:.25em}:focus-visible{outline:2px solid #0a66d8;outline-offset:2px}</style>
</head><body>
<h1>API docs</h1>
<p>Offline try-it page for the loopback API. This page fetches <code>/openapi.json</code> and builds one form per operation.</p>
<p><a href="/ops">Local ops</a> · <a href="/provision">Provisioning</a> · <a href="/openapi.json">openapi.json</a></p>
<p class="dim">Example: expand <code>POST /ops/power</code> below, fill <code>vmName</code> + <code>action</code>, then Submit.</p>
<noscript><h2>Without JavaScript</h2><p>Enable JavaScript for the full try-it list, or post directly:</p><form method="post" action="/ops/power"><label>VM name <input name="vmName"></label><label>Action <input name="action" value="poweron"></label><button type="submit">Submit</button></form></noscript>
<p id="docs-status" aria-live="polite">Loading…</p>
<div id="docs-ops"></div>
<script>
(function(){
var status=document.getElementById('docs-status'),list=document.getElementById('docs-ops');
// Same escaping as ops.js escapeHtml: spec strings are untrusted markup here.
function escapeHtml(s){return String(s==null?"":s).replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");}
function upper(m){return String(m).toUpperCase();}
function paramsOf(op){return Array.isArray(op.parameters)?op.parameters:[];}
function propsOf(op){
try{
var rb=op.requestBody&&op.requestBody.content&&op.requestBody.content['application/x-www-form-urlencoded'];
var schema=rb&&rb.schema;
if(schema&&schema.properties&&typeof schema.properties==='object')return {properties:schema.properties,required:Array.isArray(schema.required)?schema.required:[]};
}catch(e){}
return {properties:{},required:[]};
}
function fieldHtml(name,def,required){
var desc=def&&def.description?'<span class="dim"> '+escapeHtml(def.description)+'</span>':'';
var enumHint=def&&Array.isArray(def.enum)?'<span class="dim"> one of: '+escapeHtml(def.enum.join(', '))+'</span>':'';
return '<label>'+escapeHtml(name)+(required?' <span class="dim">(required)</span>':'')+' <input name="'+escapeHtml(name)+'"'+(required?' required':'')+'></label>'+desc+enumHint;
}
function formHtml(path,method,op){
var html='';
if(method==='get'){
var params=paramsOf(op).filter(function(p){return !p.in||p.in==='query';});
html=params.map(function(p){return fieldHtml(p.name,p.schema||{},!!p.required);}).join('');
}else{
var info=propsOf(op);
html=Object.keys(info.properties).map(function(n){return fieldHtml(n,info.properties[n],info.required.indexOf(n)!==-1);}).join('');
}
return '<form class="try-form" data-path="'+escapeHtml(path)+'" data-method="'+escapeHtml(method)+'">'+html+'<button type="submit">Submit '+escapeHtml(upper(method))+' '+escapeHtml(path)+'</button></form><pre class="result" aria-live="polite"></pre>';
}
async function submitTryIt(form,resultEl){
var path=form.getAttribute('data-path'),method=(form.getAttribute('data-method')||'get').toLowerCase();
var data=new URLSearchParams(new FormData(form)).toString();
var url=path,opts={method:upper(method)};
if(method==='get'){if(data)url+=('?'+data);}
else{opts.headers={'Content-Type':'application/x-www-form-urlencoded'};opts.body=data;}
resultEl.textContent='Sending…';
try{
var res=await fetch(url,opts);
var text=await res.text();
resultEl.textContent=res.status+'\\n'+text;
}catch(e){resultEl.textContent='request failed: '+(e&&e.message?e.message:String(e));}
}
fetch('/openapi.json').then(function(res){
if(!res.ok)throw new Error('status '+res.status);
return res.json();
}).then(function(doc){
var paths=(doc&&doc.paths)||{};
var names=Object.keys(paths).sort();
if(names.length===0){status.textContent='No operations found.';return;}
status.textContent='';
for(var i=0;i<names.length;i++){
var path=names[i],item=paths[path];
Object.keys(item).filter(function(m){return ['get','post','put','delete','patch'].indexOf(m)!==-1;}).forEach(function(method){
var op=item[method]||{};
var sec=document.createElement('section');
sec.className='op';
sec.innerHTML='<h2><code>'+escapeHtml(upper(method))+' '+escapeHtml(path)+'</code></h2>'+
(op.summary?'<p class="summary">'+escapeHtml(op.summary)+'</p>':'')+
(op.description?'<p class="desc">'+escapeHtml(op.description)+'</p>':'')+
formHtml(path,method,op);
var form=sec.querySelector('form');
form.addEventListener('submit',function(ev){ev.preventDefault();submitTryIt(ev.currentTarget,ev.currentTarget.parentElement.querySelector('pre'));});
list.appendChild(sec);
});
}
}).catch(function(e){status.textContent='Could not load /openapi.json: '+(e&&e.message?e.message:String(e));});
})();
</script>
</body></html>`;
}

// Same chain shape as openapi.js handleOpenApi: exact pathname match, GET
// only, everything else falls through with false.
function handleSwagger(req, res) {
  let pathname = null;
  try {
    pathname = new URL(req.url || "/", "http://127.0.0.1").pathname;
  } catch {
    return false;
  }
  if (req.method !== "GET" || pathname !== "/docs") return false;
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  res.end(renderDocsPage());
  return true;
}

const swagger = { handle: handleSwagger };

module.exports = { handleSwagger, renderDocsPage, swagger };
