// Admin panel served by the worker at /admin. The page itself holds no data:
// everything comes from /admin/api/* and needs the ADMIN_TOKEN secret.
// The client script must not contain backticks or "${" (it lives in a template literal).

export const ADMIN_HTML = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1.0"/>
<meta name="robots" content="noindex, nofollow"/>
<title>Brew &amp; Focus — PRO codes</title>
<style>
*{box-sizing:border-box;margin:0;padding:0;}
body{background:#f0ece4;color:#3b1a1a;font-family:'Courier New',monospace;font-size:13px;padding:2rem 1.5rem;}
main{max-width:1100px;margin:0 auto;}
h1{font-size:20px;letter-spacing:.5px;margin-bottom:1.25rem;}
h2{font-size:12px;letter-spacing:1.2px;text-transform:uppercase;color:#6b2f2f;margin-bottom:.6rem;}
.card{background:#f5f0e8;border:1px solid #6b2f2f;border-radius:4px;padding:1rem 1.25rem;margin-bottom:1.25rem;}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;}
input[type=text],input[type=password],input[type=search]{font:inherit;padding:8px 10px;border:1px solid #6b2f2f;border-radius:2px;background:#fdf8f0;color:#3b1a1a;outline:none;flex:1;min-width:180px;}
input:focus-visible,button:focus-visible{outline:2px solid #3b1a1a;outline-offset:1px;}
button{font:inherit;font-size:12px;letter-spacing:.8px;text-transform:uppercase;padding:8px 14px;border-radius:2px;border:1px solid #6b2f2f;background:transparent;color:#6b2f2f;cursor:pointer;}
button.primary{background:#3b1a1a;border-color:#3b1a1a;color:#f5f0e8;}
button:hover{background:#6b2f2f;border-color:#6b2f2f;color:#f5f0e8;}
button.small{padding:4px 8px;font-size:11px;}
.msg{margin-top:.6rem;font-size:12px;min-height:16px;}
.msg.err{color:#c0392b;}
.hidden{display:none;}
.table-wrap{overflow-x:auto;}
table{width:100%;border-collapse:collapse;}
th,td{text-align:left;padding:7px 8px;border-bottom:1px solid #e0d2c0;vertical-align:middle;white-space:nowrap;}
th{font-size:11px;letter-spacing:1px;text-transform:uppercase;color:#6b2f2f;}
td.name{white-space:normal;word-break:break-word;min-width:140px;}
td.code{font-weight:bold;letter-spacing:.5px;}
tr.revoked td{opacity:.5;}
tr.revoked td.code{text-decoration:line-through;}
.empty{padding:1rem 0;color:#6b2f2f;}
.count{font-size:12px;color:#6b2f2f;margin-left:auto;}
</style>
</head>
<body>
<main>
  <h1>Brew &amp; Focus — PRO codes</h1>

  <section class="card" id="loginCard">
    <h2>Sign in</h2>
    <div class="row">
      <input type="password" id="tokenInput" placeholder="Admin token" autocomplete="off" aria-label="Admin token"/>
      <button class="primary" id="loginBtn">Sign in</button>
    </div>
    <div class="msg err" id="loginMsg" role="alert"></div>
  </section>

  <div id="panel" class="hidden">
    <section class="card">
      <h2>Add a code</h2>
      <div class="row">
        <input type="text" id="newName" maxlength="50" placeholder="Name to file the code under" aria-label="Name to file the code under"/>
        <input type="text" id="newDisplay" maxlength="50" placeholder="Display name (optional)" aria-label="Display name"/>
        <button class="primary" id="addBtn">Create code</button>
      </div>
      <div class="msg" id="addMsg" role="status"></div>
    </section>

    <section class="card">
      <div class="row" style="margin-bottom:.75rem;">
        <input type="search" id="search" placeholder="Search by name or code" aria-label="Search by name or code"/>
        <button id="refreshBtn">Refresh</button>
        <button id="logoutBtn">Sign out</button>
        <span class="count" id="count"></span>
      </div>
      <div class="msg err" id="listMsg" role="alert"></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Date</th><th>Name (recovery)</th><th>Display name</th><th>Code</th><th>Paid</th><th>Source</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody id="rows"></tbody>
        </table>
      </div>
      <div class="empty hidden" id="empty">No codes yet.</div>
    </section>
  </div>
</main>
<script src="/admin/app.js"></script>
</body>
</html>
`;

export const ADMIN_JS = String.raw`(function(){
  'use strict';
  var KEY='bf_admin_token';
  var token=sessionStorage.getItem(KEY)||'';
  var codes=[];
  function $(id){return document.getElementById(id);}
  function show(el,on){el.classList.toggle('hidden',!on);}

  async function api(method,path,body){
    var res=await fetch('/admin/api'+path,{
      method:method,
      headers:Object.assign({'Authorization':'Bearer '+token},body?{'Content-Type':'application/json'}:{}),
      body:body?JSON.stringify(body):undefined
    });
    var data={};
    try{data=await res.json();}catch(e){}
    if(!res.ok){var err=new Error(data.error||('Request failed ('+res.status+')'));err.status=res.status;throw err;}
    return data;
  }

  function cell(tr,text,cls){var td=document.createElement('td');td.textContent=text;if(cls)td.className=cls;tr.appendChild(td);return td;}
  function button(label,fn){var b=document.createElement('button');b.className='small';b.textContent=label;b.addEventListener('click',fn);return b;}

  function render(){
    var q=$('search').value.trim().toLowerCase();
    var list=codes.filter(function(c){
      return !q||[c.recoveryName,c.displayName,c.code].join(' ').toLowerCase().indexOf(q)>=0;
    });
    var tbody=$('rows');
    tbody.textContent='';
    list.forEach(function(c){
      var tr=document.createElement('tr');
      if(c.revoked)tr.className='revoked';
      cell(tr,c.ts?new Date(c.ts).toLocaleDateString():'');
      cell(tr,c.recoveryName||'—','name');
      cell(tr,c.displayName||'—','name');
      cell(tr,c.code,'code');
      cell(tr,c.amount?(c.amount+' '+(c.currency||'')):'—');
      cell(tr,c.source||'');
      cell(tr,c.revoked?'Revoked':'Active');
      var td=document.createElement('td');
      var row=document.createElement('div');row.className='row';
      row.appendChild(button('Copy',function(){navigator.clipboard&&navigator.clipboard.writeText(c.code);}));
      row.appendChild(button('Edit names',function(){editNames(c);}));
      row.appendChild(button(c.revoked?'Restore':'Revoke',function(){setRevoked(c,!c.revoked);}));
      td.appendChild(row);tr.appendChild(td);
      tbody.appendChild(tr);
    });
    show($('empty'),list.length===0);
    $('count').textContent=list.length+' of '+codes.length;
  }

  async function load(){
    $('listMsg').textContent='';
    try{
      var data=await api('GET','/codes');
      codes=data.codes||[];
      show($('loginCard'),false);show($('panel'),true);
      render();
    }catch(e){
      if(e.status===401||e.status===503){signOut(e.message);}
      else{$('listMsg').textContent=e.message;}
    }
  }

  async function update(c,patch){
    try{
      var data=await api('POST','/codes/'+encodeURIComponent(c.code),patch);
      codes=codes.map(function(x){return x.code===c.code?data.code:x;});
      render();
    }catch(e){$('listMsg').textContent=e.message;}
  }
  function editNames(c){
    var name=prompt('Name to file the code under',c.recoveryName||'');
    if(name===null)return;
    var display=prompt('Display name (shown on the site)',c.displayName||'');
    if(display===null)return;
    update(c,{recoveryName:name,displayName:display});
  }
  function setRevoked(c,revoked){
    if(revoked&&!confirm('Revoke '+c.code+'? It will stop unlocking PRO.'))return;
    update(c,{revoked:revoked});
  }

  async function add(){
    var name=$('newName').value.trim();
    var msg=$('addMsg');
    msg.className='msg';
    if(!name){msg.className='msg err';msg.textContent='Enter a name to file the code under.';return;}
    try{
      var data=await api('POST','/codes',{recoveryName:name,displayName:$('newDisplay').value.trim()});
      codes.unshift(data.code);
      $('newName').value='';$('newDisplay').value='';
      msg.textContent='Created '+data.code.code+' for '+data.code.recoveryName+'.';
      render();
    }catch(e){msg.className='msg err';msg.textContent=e.message;}
  }

  function signOut(message){
    token='';sessionStorage.removeItem(KEY);codes=[];
    show($('panel'),false);show($('loginCard'),true);
    $('loginMsg').textContent=message||'';
    $('tokenInput').value='';
  }
  function signIn(){
    token=$('tokenInput').value.trim();
    if(!token){$('loginMsg').textContent='Enter the admin token.';return;}
    sessionStorage.setItem(KEY,token);
    $('loginMsg').textContent='';
    load();
  }

  $('loginBtn').addEventListener('click',signIn);
  $('tokenInput').addEventListener('keydown',function(e){if(e.key==='Enter')signIn();});
  $('addBtn').addEventListener('click',add);
  $('refreshBtn').addEventListener('click',load);
  $('logoutBtn').addEventListener('click',function(){signOut('');});
  $('search').addEventListener('input',render);
  if(token)load();
})();
`;
