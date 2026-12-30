import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {webcrypto} from 'node:crypto';
import {environment,Element,Textarea,discordRow} from './dom-harness.mjs';
import {initialState, STORAGE_KEYS, VERSION} from '../extension/core.mjs';

const sourceUrl = 'https://discord.com/channels/123/456';
const targetUrl = 'https://muse.ai/thread/example';
const idAt = (at, seq = 0) => (((BigInt(at) - 1420070400000n) << 22n) + BigInt(seq)).toString();
const [workerCode, coreCode] = await Promise.all([
  readFile(new URL('../extension/background.js', import.meta.url),'utf8'),
  readFile(new URL('../extension/core.mjs', import.meta.url),'utf8')
]);

async function harness(seed = null, options = {}) {
  const storage = seed ? structuredClone(seed) : {};
  const messages = [], writes=[], badges=[], notifications=[];
  const scripts = new Map();
  const tabs = new Map([[1,{id:1,url:sourceUrl}],[2,{id:2,url:targetUrl}],[3,{id:3,url:'https://muse.ai/thread/other'}]]);
  const listeners = {};
  const receivers = new Map();
  let delivery = async () => ({status:'submitted', note:'Mock UI acknowledgment'});
  let baseline = [];
  let failNextSave = false;
  const event = name => ({addListener: fn => { listeners[name] = fn; }});
  const chrome = {
    runtime: {
      id:'test-extension', getURL:path => `chrome-extension://test-extension/${path}`,
      onMessage:event('message'), onInstalled:event('installed'), onStartup:event('startup')
    },
    storage:{local:{
      get:async key => Object.fromEntries((Array.isArray(key)?key:[key]).map(k=>[k,structuredClone(storage[k])])),
      remove:async key=>{delete storage[key];},
      set:async value => {
        if (failNextSave) { failNextSave = false; throw new Error('Storage quota exceeded'); }
        writes.push(Object.keys(value));Object.assign(storage,structuredClone(value));
      },
      setAccessLevel:async () => {}
    }},
    permissions:{contains:async () => true},
    action:{setBadgeText:async data=>{badges.push(data.text);},setBadgeBackgroundColor:async()=>{},setTitle:async()=>{}},
    notifications:{create:async(id,data)=>{notifications.push({id,...data});}},

    scripting:{
      getRegisteredContentScripts:async ({ids}) => ids.filter(id => scripts.has(id)).map(id => scripts.get(id)),
      registerContentScripts:async entries => { for (const script of entries) scripts.set(script.id,script); },
      unregisterContentScripts:async ({ids}) => { for (const id of ids) scripts.delete(id); },
      executeScript:async () => []
    },
    tabs:{
      onActivated:event('activated'),
      get:async id => { if (!tabs.has(id)) throw new Error('Tab closed'); return {...tabs.get(id)}; },
      sendMessage:async (tabId,message) => {
        messages.push({tabId,...structuredClone(message)});
        if (!tabs.has(tabId)) throw new Error('Tab closed');
        if (message.type === 'SOURCE_HEALTH' && options.healthProbe) return options.healthProbe(message);
        if (receivers.has(tabId)) return new Promise(resolve=>receivers.get(tabId)(message,{},resolve));
        if (message.type === 'SOURCE_BASELINE') return {ids:baseline,version:VERSION};
        if (['SOURCE_PING','TARGET_PING','SOURCE_APPLY'].includes(message.type)) return {version:VERSION};
        if (message.type === 'TARGET_INSPECT') return {ok:true, diagnostic:{composerFound:true, composerEmpty:true, sendFound:true, sendEnabled:true, busy:false, url:targetUrl, note:'Muse message box and Send button are ready.'}};
        if (message.type === 'DELIVER') return delivery(message);
        return {ok:true};
      }
    },
    alarms:{onAlarm:event('alarm'), create:async () => {}}
  };
  class Clock extends Date{static now(){return options.now ? options.now() : Date.now();}}
  const context = vm.createContext({chrome, crypto:webcrypto, URL, Date:Clock, setTimeout:(fn,ms)=>{const timer=setTimeout(fn,ms);if(ms>=2000)timer.unref();return timer;}, clearTimeout, structuredClone, console});
  const core = new vm.SourceTextModule(coreCode,{context});
  const worker = new vm.SourceTextModule(workerCode,{context});
  await worker.link(() => core); await worker.evaluate();
  const ui = {id:chrome.runtime.id,url:chrome.runtime.getURL('ui/popup.html')};
  const source = {id:chrome.runtime.id,url:sourceUrl,frameId:0,tab:{id:1}};
  async function request(message,sender=ui) {
    return new Promise(resolve => listeners.message(sender===source?{version:VERSION,...message}:message,sender,resolve));
  }
  async function command(message,sender=ui) {
    const result = await request(message,sender); assert.equal(result.ok,true,result.error); return result;
  }
  const state = async () => (await command({type:'GET_STATE'})).state;
  const settle = async () => {
    await new Promise(resolve => setTimeout(resolve,15));
    return state();
  };
  async function connect() {
    await command({type:'CONNECT',role:'source',tabId:1,url:sourceUrl});
    await command({type:'CONNECT',role:'target',tabId:2,url:targetUrl});
  }
  async function mode(value) {
    await command({type:'SET_CONFIG',mode:value,includeMetadata:false,inputSelector:'',sendSelector:''});
  }
  async function capture(text='Test message', seq=0) {
    const current=await state();
    const now=Date.now();
    const message={type:'CAPTURE',id:idAt(now,seq),text,author:'Test',epoch:current.session.epoch};
    const result=await command(message,source);
    await settle();
    return {result:result.result,id:message.id};
  }
  return {storage,writes,messages,badges,notifications,scripts,tabs,listeners,receivers,ui,source,request,command,state,settle,connect,mode,capture,
    setDelivery:fn=>{delivery=fn;},setBaseline:ids=>{baseline=ids;},failNextSave:()=>{failNextSave=true;}};
}

test('worker only accepts connection changes from its extension UI', async () => {
  const h=await harness();
  const result=await h.request({type:'CONNECT',role:'source',tabId:1,url:sourceUrl},h.source);
  assert.equal(result.ok,false); assert.match(result.error,/extension controls/);
});
test('worker binds two exact tabs and registers scripts for their sites', async () => {
  const h=await harness(); await h.connect(); const s=await h.state();
  assert.equal(s.config.enabled,false); assert.equal(s.config.source.url,sourceUrl); assert.equal(s.config.target.url,targetUrl);
  assert.equal(h.scripts.get('mdc-source').matches[0],'https://discord.com/*');
  assert.equal(h.scripts.get('mdc-target').matches[0],'https://muse.ai/*');
});
test('worker saves queue-only captures before any delivery attempt', async () => {
  const h=await harness(); await h.connect(); await h.command({type:'START'}); const {result,id}=await h.capture();
  assert.equal(result.accepted,true); assert.equal(h.storage[STORAGE_KEYS.queue][0].id,id);
  assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0);
});
test('a failed storage write does not mark an unsaved post as a duplicate', async () => {
  const h=await harness(); await h.connect(); await h.command({type:'START'}); const s=await h.state();
  const payload={type:'CAPTURE',id:idAt(Date.now()),text:'Must survive quota failure',author:'Test',epoch:s.session.epoch};
  h.failNextSave(); const failed=await h.request(payload,h.source);
  assert.equal(failed.ok,false); assert.match(failed.error,/quota/);
  assert.equal((await h.state()).queue.length,0);
  const retry=await h.command(payload,h.source); assert.equal(retry.result.accepted,true);
  assert.equal(h.storage[STORAGE_KEYS.queue][0].text,payload.text);
});
test('worker rejects captures from another tab or another channel', async () => {
  const h=await harness(); await h.connect(); await h.command({type:'START'}); const s=await h.state();
  const message={type:'CAPTURE',id:idAt(Date.now()),text:'Wrong source',epoch:s.session.epoch};
  const tab=await h.request(message,{...h.source,tab:{id:3}});
  const route=await h.request(message,{...h.source,url:'https://discord.com/channels/123/999'});
  assert.equal(tab.ok,false); assert.equal(route.ok,false); assert.equal((await h.state()).queue.length,0);
});
test('worker delivers only after the message is persisted as dispatching', async () => {
  const h=await harness(); await h.connect(); await h.mode('send'); await h.command({type:'START'});
  h.setDelivery(async message => {
    assert.equal(h.storage[STORAGE_KEYS.queue][0].status,'dispatching');
    assert.equal(message.text,'Text forwarded unchanged'); assert.equal(message.target.url,targetUrl);
    return {status:'submitted'};
  });
  await h.capture('Text forwarded unchanged');
  assert.equal((await h.state()).queue[0].status,'submitted');
});
test('a blocked composer keeps a pending queue item for a later attempt', async () => {
  const h=await harness(); await h.connect(); await h.mode('send'); await h.command({type:'START'});
  h.setDelivery(async()=>({status:'blocked',note:'The Muse composer already contains a draft.'}));
  await h.capture(); const s=await h.state();
  assert.equal(s.queue[0].status,'pending'); assert.match(s.queue[0].note,/draft/);
  const reply=await h.command({type:'DELIVER_NEXT',mode:'send'});
  assert.equal(reply.outcome.status,'pending'); assert.match(reply.outcome.note,/draft/);
});
test('changing the destination page prevents any delivery call', async () => {
  const h=await harness(); await h.connect(); await h.mode('send'); await h.command({type:'START'});
  h.tabs.get(2).url='https://muse.ai/thread/other'; await h.capture();
  assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0);
  assert.match((await h.state()).queue[0].note,/another page/);
});
test('missing, discarded, and frozen target tabs do not receive messages', async () => {
  for (const condition of ['discarded','frozen','missing']) {
    const h=await harness(); await h.connect(); await h.mode('send'); await h.command({type:'START'});
    if(condition==='missing') h.tabs.delete(2); else h.tabs.get(2)[condition]=true;
    await h.capture(); assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0,condition);
    assert.equal((await h.state()).queue[0].status,'pending');
  }
});
test('an uncertain delivery halts subsequent automatic and manual sends', async () => {
  const h=await harness(); await h.connect(); await h.mode('send'); await h.command({type:'START'});
  h.setDelivery(async message=>{
    const sender={id:'test-extension',url:targetUrl,frameId:0,tab:{id:2}};
    for(const phase of ['preparing','clicking'])await h.command({type:'DELIVERY_RECEIPT',version:VERSION,id:message.id,attemptId:message.attemptId,phase},sender);
    return {status:'review',note:'No confirmation after Send.'};
  });
  await h.capture('First'); await h.capture('Second',1);
  const reply=await h.command({type:'DELIVER_NEXT',mode:'send'});
  assert.equal(reply.outcome.status,'held'); assert.match(reply.outcome.note,/review/);
  assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,1);
  assert.deepEqual(Array.from((await h.state()).queue,x=>x.status),['review','pending']);
});
test('a staged fill can be submitted without refilling it or sending the next item',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  const first=await h.capture('First');await h.capture('Second',1);
  h.setDelivery(async()=>({status:'staged',note:'Filled.'}));
  await h.command({type:'DELIVER_NEXT',mode:'fill'});
  const filledText=(await h.state()).queue[0].stagedText;
  await h.command({type:'SET_CONFIG',includeMetadata:false});
  h.setDelivery(async message=>{assert.equal(message.id,first.id);assert.equal(message.resumeStaged,true);assert.equal(message.text,filledText);return {status:'submitted'};});
  const submitted=await h.command({type:'DELIVER_NEXT',mode:'send',expectedId:first.id});assert.equal(submitted.outcome.status,'submitted',submitted.outcome.note);
  assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,2);
  assert.deepEqual(Array.from((await h.state()).queue,x=>x.status),['submitted','pending']);
});
test('legacy staged text cannot be blindly sent',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});const first=await h.capture('Old fill');
  const seed=structuredClone(h.storage);seed[STORAGE_KEYS.queue][0].status='staged';
  const old=await harness(seed);const result=await old.command({type:'DELIVER_NEXT',mode:'send'});
  assert.equal(result.outcome.status,'held');assert.equal(old.messages.filter(x=>x.type==='DELIVER').length,0);
  await old.command({type:'ITEM_ACTION',id:first.id,action:'complete'});
});
test('worker reload recovers in-flight items as review, and retains pending text', async () => {
  const h=await harness(); await h.connect(); await h.command({type:'START'}); await h.capture('Keep me');
  const seed=structuredClone(h.storage); seed[STORAGE_KEYS.queue][0].status='dispatching';
  const resumed=await harness(seed); const s=await resumed.state();
  assert.equal(s.queue[0].status,'review'); assert.equal(s.queue[0].text,'Keep me');
});
test('full browser startup pauses capture without deleting its queue', async () => {
  const h=await harness(); await h.connect(); await h.command({type:'START'}); await h.capture('Retain this');
  h.listeners.startup(); await h.settle(); const s=await h.state();
  assert.equal(s.config.enabled,false); assert.equal(s.queue[0].text,'Retain this');
});
test('a manual send returns its visible result to the UI', async () => {
  const h=await harness(); await h.connect(); await h.command({type:'START'}); const {id}=await h.capture('One pending post');
  const reply=await h.command({type:'DELIVER_NEXT',mode:'send',expectedId:id});
  assert.equal(reply.outcome.id,id); assert.equal(reply.outcome.status,'submitted'); assert.match(reply.outcome.note,/acknowledgment/);
});
test('a stale per-message Send action cannot send a different queue item', async () => {
  const h=await harness(); await h.connect(); await h.command({type:'START'}); await h.capture('One pending post');
  const reply=await h.request({type:'DELIVER_NEXT',mode:'send',expectedId:'another-message'});
  assert.equal(reply.ok,false); assert.match(reply.error,/changed/);
  assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0);
});
test('checking Muse returns diagnostics without filling or sending a message', async () => {
  const h=await harness(); await h.connect(); const reply=await h.command({type:'CHECK_TARGET'});
  assert.equal(reply.diagnostic.composerFound,true);
  assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0);
});
test('manual Send on an empty queue explains that no message was sent', async () => {
  const h=await harness(); const reply=await h.command({type:'DELIVER_NEXT',mode:'send'});
  assert.equal(reply.outcome.status,'empty'); assert.match(reply.outcome.note,/no pending/i);
});

test('simultaneous requests for one Discord ID produce exactly one durable item',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  const epoch=(await h.state()).session.epoch;
  const payload={type:'CAPTURE',id:idAt(Date.now()),text:'Unique',author:'Alice',epoch};
  const replies=await Promise.all(Array.from({length:50},()=>h.command(payload,h.source)));
  assert.equal(replies.filter(x=>x.result.accepted).length,1);
  assert.equal((await h.state()).queue.length,1);
});
test('upgrade repairs old pending aliases of submitted messages, preserving mode and distinct backlog',async()=>{
  const state=initialState();state.version=1;state.config.mode='send';state.config.enabled=true;
  const now=Date.now();const row=(seq,text,status,author='Unknown author')=>({id:idAt(now,seq),sourceUrl,createdAt:now,capturedAt:now,text,status,author,note:'',capture:{nodeKey:'legacy-node'},...(text==='Same text'&&status==='pending'?{aliasOf:idAt(now,2)}:{})});
  state.queue=[row(1,'Same text','pending'),row(2,'Same text','submitted','Alice'),row(3,'Same text','pending'),row(4,'New text','pending'),row(5,'Uncertain','dispatching')];
  const h=await harness({museDiscordComms:state});const upgraded=await h.state();
  assert.equal(upgraded.version,2);assert.equal(upgraded.config.mode,'send');assert.equal(upgraded.config.enabled,false);
  assert.equal(upgraded.duplicatesSuppressed,2);
  assert.deepEqual(Array.from(upgraded.queue,x=>x.status),['skipped','submitted','skipped','pending','review']);
  assert.equal((await h.command({type:'REPAIR_QUEUE'})).count,0);
});
test('capture remains responsive during an unresolved Muse send and drains the backlog without another post',async()=>{
  const h=await harness();await h.connect();await h.mode('send');await h.command({type:'START'});
  let release;const gate=new Promise(resolve=>{release=resolve;});
  let attempts=0;
  h.setDelivery(async()=>{if(++attempts===1)await gate;return {status:'submitted'};});
  try {
    await h.capture('First');
    const epoch=(await h.state()).session.epoch;
    const burst=await Promise.race([Promise.all(Array.from({length:25},(_,i)=>h.command({type:'CAPTURE',id:idAt(Date.now(),i+1),text:'Burst '+i,epoch,author:'Alice'},h.source))),new Promise((_,reject)=>setTimeout(()=>reject(new Error('Capture waited for Muse')),500))]);
    assert.equal(burst.filter(x=>x.result.accepted).length,25);
    const before=await h.state();assert.equal(before.queue.length,26);assert.equal(before.queue[0].status,'dispatching');
    assert.equal((await h.command({type:'DELIVER_NEXT',mode:'send'})).outcome.status,'held');
    await h.command({type:'SET_CONFIG',includeMetadata:true});assert.equal((await h.state()).config.mode,'send');
  } finally {release();}
  const deadline=Date.now()+2000;
  while(Date.now()<deadline&&(await h.state()).queue.some(x=>x.status!=='submitted'))await new Promise(resolve=>setTimeout(resolve,10));
  assert.equal(attempts,26);assert.equal((await h.state()).queue.filter(x=>x.status==='submitted').length,26);
});
test('skip backlog retires pending only, preserving submitted and uncertain records',async()=>{
  const s=initialState();s.queue=['pending','pending','submitted','review','staged'].map((status,i)=>({id:idAt(Date.now(),i),status,text:'Message '+i,createdAt:Date.now(),sourceUrl}));
  const h=await harness({museDiscordComms:s});assert.equal((await h.command({type:'SKIP_PENDING'})).count,2);
  assert.deepEqual(Array.from((await h.state()).queue,x=>x.status),['skipped','skipped','submitted','review','staged']);
});
test('failed setting writes do not change the stored or in-memory delivery mode',async()=>{
  const h=await harness();await h.state();h.failNextSave();
  assert.equal((await h.request({type:'SET_CONFIG',mode:'send'})).ok,false);
  assert.equal((await h.state()).config.mode,'queue');assert.equal(h.storage[STORAGE_KEYS.config].config.mode,'queue');
});
test('partial config updates cannot reset another setting from a stale window',async()=>{
  const h=await harness();await h.connect();
  await h.command({type:'SET_CONFIG',mode:'send'});
  await h.command({type:'SET_CONFIG',inputSelector:'#new'});
  await h.command({type:'SET_CONFIG',includeMetadata:false});
  const s=await h.state();assert.equal(s.config.mode,'send');assert.equal(s.config.target.inputSelector,'#new');assert.equal(s.config.includeMetadata,false);
});
test('old source script versions are rejected rather than allowed to reintroduce duplicate captures',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  const result=await h.request({type:'CAPTURE',version:'0.1.2',id:idAt(Date.now()),text:'Old',epoch:(await h.state()).session.epoch},h.source);
  assert.equal(result.ok,false);assert.equal((await h.state()).queue.length,0);
});
test('repeated start does not reset the active capture baseline',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});const old=(await h.state()).session.epoch;
  await h.command({type:'START'});assert.equal((await h.state()).session.epoch,old);
});
test('full relay: actual extractor, observer, worker, textarea adapter and target controller suppress nested and alternate IDs',async()=>{
  const h=await harness();await h.connect();await h.mode('send');
  const [domCode,sourceCode,targetCode]=await Promise.all(['dom.js','source.js','target.js'].map(name=>readFile(new URL('../extension/'+name,import.meta.url),'utf8')));
  const list=new Element('ol',{'aria-label':'Channel messages'});let notifyMutation;
  class Observer{constructor(callback){this.callback=callback;}observe(){notifyMutation=this.callback;}disconnect(){if(notifyMutation===this.callback)notifyMutation=null;}}
  const sourceContext=vm.createContext({...environment(list),location:{href:sourceUrl},MutationObserver:Observer,
    setTimeout,clearTimeout,setInterval:(fn,ms)=>{const handle=setInterval(fn,ms);handle.unref();return handle;},clearInterval,
    chrome:{runtime:{id:'test-extension',sendMessage:message=>h.request(message,h.source),onMessage:{addListener:fn=>h.receivers.set(1,fn),removeListener:()=>h.receivers.delete(1)}}}});
  vm.runInContext(domCode,sourceContext);
  vm.runInContext(sourceCode,sourceContext);
  const input=new Textarea('',{id:'composer'});
  const send=new Element('button',{'aria-label':'Start recording'});
  const received=[];let committed='',audioClicks=0;
  input.dispatchEvent=event=>{
    if(event.type!=='input')return;
    // Model application state separately from the native DOM value.
    const intended=input.value;
    setTimeout(()=>{committed=intended;send.attributes['aria-label']='Send message';},250);
  };
  send.click=()=>{
    if(!committed){audioClicks++;return;}
    received.push(committed);committed='';input.value='';send.attributes['aria-label']='Start recording';
  };
  const form=new Element('form',{},[input,send]);
  const targetContext=vm.createContext({...environment(form),location:{href:targetUrl},setTimeout,clearTimeout,
    chrome:{runtime:{sendMessage:message=>h.request(message,{id:'test-extension',url:targetUrl,frameId:0,tab:{id:2}}),onMessage:{addListener:fn=>h.receivers.set(2,fn)}}}});
  vm.runInContext(domCode,targetContext);vm.runInContext(targetCode,targetContext);
  try{
    await h.command({type:'START'});
    const now=Date.now();
    function mutate(...rows){for(const row of rows)list.append(row);notifyMutation([{target:list,addedNodes:rows,removedNodes:[]}]);}
    const real=discordRow(idAt(now,1),'Alert one','Alice');
    const wrapper=discordRow(idAt(now,2),null,'');wrapper.append(real);
    const clone=discordRow(idAt(now,1),'Alert one','Alice');
    const alias=discordRow(idAt(now,3),'Alert one','');alias.attributes.class='message isSending_test';
    const fresh=discordRow(idAt(now,4),'Alert two','Alice');
    mutate(wrapper,clone,alias,fresh);
    const deadline=Date.now()+3000;
    while(received.length<2&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
    assert.deepEqual(received,['Alert one','Alert two']);
    assert.equal(audioClicks,0);
    await new Promise(resolve=>setTimeout(resolve,150));
    const state=await h.state();
    assert.equal(state.queue.length,2);
    assert.equal(state.queue.every(x=>x.status==='submitted'),true);
    assert.equal(state.duplicatesSuppressed,0);
    // Re-render existing rows and mutate an already captured message.
    mutate(discordRow(idAt(now,1),'Edited alert','Alice'),discordRow(idAt(now,4),'Alert two','Alice'));
    await new Promise(resolve=>setTimeout(resolve,450));
    assert.deepEqual(received,['Alert one','Alert two']);
    assert.equal(audioClicks,0);
  } finally {sourceContext.__mdcSource.dispose();}
});

test('heartbeats write no storage and transmit seen IDs only as deltas after first sync',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});await h.capture('First');
  const ping={type:'SOURCE_HEARTBEAT',url:sourceUrl,hasMessageList:true,metrics:{listFound:true,visibleRows:1,identifiedRows:1,textRows:1}};
  let count=h.writes.length;
  const full=(await h.command(ping,h.source)).state;
  assert.equal(full.fullSeen,true);assert.equal(full.seen.length,1);assert.equal(h.writes.length,count);
  await h.capture('Second',2);count=h.writes.length;
  const next=(await h.command({...ping,epoch:full.session.epoch,seenCursor:full.seenCursor},h.source)).state;
  assert.equal(next.fullSeen,false);assert.equal(next.seen.length,1);assert.notEqual(next.seen[0],full.seen[0]);
  assert.equal(next.session.baseline.length,0);assert.equal(h.writes.length,count);
  const same=(await h.command({...ping,epoch:next.session.epoch,seenCursor:next.seenCursor},h.source)).state;
  assert.equal(same.seen.length,0);assert.equal(h.writes.length,count);
});
test('capture writes queue and seen keys but never rewrites unchanged config or journal',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});const n=h.writes.length;
  await h.capture('Small write');
  assert.equal(h.writes.length,n+1);
  assert.deepEqual(h.writes.at(-1).sort(),[STORAGE_KEYS.meta,STORAGE_KEYS.queue,STORAGE_KEYS.seen].sort());
  await h.command({type:'SET_CONFIG',includeMetadata:false});
  assert.deepEqual(h.writes.at(-1).sort(),[STORAGE_KEYS.meta,STORAGE_KEYS.config].sort());
});
test('worker flags filtered captures for review instead of discarding them',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  await h.command({type:'SET_CONFIG',filterAuthors:'ALERTBOT',filterKeywords:'taking'});
  const epoch=(await h.state()).session.epoch;
  const flagged=await h.command({type:'CAPTURE',id:idAt(Date.now(),1),text:'taking test',author:'Other',epoch},h.source);
  const good=await h.command({type:'CAPTURE',id:idAt(Date.now(),2),text:'taking test',author:'AlertBot',epoch},h.source);
  assert.equal(flagged.result.accepted,true);assert.equal(good.result.accepted,true);
  const queue=(await h.state()).queue;
  assert.equal(queue.length,2);assert.equal(queue[0].filteredOut,true);assert.equal(queue[1].filteredOut,undefined);
});
test('incomplete split storage recovers surviving sections instead of bricking the worker',async()=>{
  const seedState=initialState();seedState.version=2;seedState.extensionVersion=VERSION;
  const {config,session,queue,seen,journal,...meta}=seedState;
  const surviving={id:idAt(Date.now(),7),text:'Survives recovery',author:'Alice',createdAt:Date.now(),capturedAt:Date.now(),sourceUrl,status:'pending',note:'',nextAttemptAt:0};
  const seed={[STORAGE_KEYS.meta]:{...meta,storageSchema:1,revision:4,workerLoadedAt:0},
    [STORAGE_KEYS.queue]:[surviving],[STORAGE_KEYS.seen]:[surviving.id],[STORAGE_KEYS.journal]:{}};
  const h=await harness(seed);const s=await h.state();
  assert.equal(s.queue.length,1);assert.equal(s.queue[0].text,'Survives recovery');
  assert.match(s.sourceStatus,/incomplete/);
});
test('a late fragment updates a pending queue item through the worker',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  const epoch=(await h.state()).session.epoch;const id=idAt(Date.now(),3);
  const first=await h.command({type:'CAPTURE',id,text:'Taking',author:'Alice',epoch},h.source);
  const second=await h.command({type:'CAPTURE',id,text:'Taking SPY 600C',author:'Alice',epoch},h.source);
  assert.equal(first.result.accepted,true);assert.equal(second.result.updated,true);
  const queue=(await h.state()).queue;
  assert.equal(queue.length,1);assert.equal(queue[0].text,'Taking SPY 600C');
});
test('durable acknowledgment survives lost receiver reply and never blindly resends',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});await h.capture('Confirm receipt');
  h.setDelivery(async m=>{
    const sender={id:'test-extension',url:targetUrl,frameId:0,tab:{id:2}};
    for(const phase of ['preparing','clicking','submitted'])
      await h.command({type:'DELIVERY_RECEIPT',version:VERSION,id:m.id,attemptId:m.attemptId,phase},sender);
    throw new Error('Receiver disconnected after UI clear');
  });
  const result=await h.command({type:'DELIVER_NEXT',mode:'send'});
  assert.equal(result.outcome.status,'submitted');
  assert.match(result.outcome.note,/Recovered durable UI acknowledgment/);
  const reload=await harness(h.storage);assert.equal((await reload.state()).queue[0].status,'submitted');
  assert.equal(reload.messages.filter(m=>m.type==='DELIVER').length,0);
});
test('worker rejects receipts from an unselected tab, unknown attempt, or out-of-order phase',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});await h.capture('Guard receipt');
  h.setDelivery(async m=>{
    const sender={id:'test-extension',url:targetUrl,frameId:0,tab:{id:2}};
    const payload={type:'DELIVERY_RECEIPT',version:VERSION,id:m.id,attemptId:m.attemptId,phase:'preparing'};
    assert.equal((await h.request(payload,{...sender,tab:{id:3}})).ok,false);
    assert.equal((await h.request({...payload,attemptId:'wrong'},sender)).ok,false);
    assert.equal((await h.request({...payload,phase:'submitted'},sender)).ok,false);
    return {status:'blocked',note:'No edit'};
  });
  await h.command({type:'DELIVER_NEXT',mode:'send'});
  assert.equal((await h.state()).queue[0].status,'pending');
});

test('watchdog visibly flags a stale source and sends an opt-in generic notification',async()=>{
  const s=initialState();s.config.enabled=true;s.config.mode='send';s.config.notifyHealth=true;
  s.config.source={tabId:1,url:sourceUrl};s.config.target={tabId:2,url:targetUrl};
  s.session.startedAt=Date.now()-20000;s.sourceHeartbeatAt=Date.now()-15000;
  const h=await harness({museDiscordComms:s});await h.state();h.listeners.alarm({name:'mdc-delivery'});
  await h.settle();
  assert.equal(h.badges.at(-1),'!');assert.equal(h.notifications.length,1);
  assert.match(h.notifications[0].message,/heartbeat stale/);assert.ok(!h.notifications[0].message.includes(sourceUrl));
});

test('P1 regression: failed pending update must remain retryable',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  const first=await h.capture('Partial message'),epoch=(await h.state()).session.epoch;
  const update={type:'CAPTURE',id:first.id,text:'Complete message',author:'Test',epoch};
  h.failNextSave();const failed=await h.request(update,h.source);
  const live=(await h.state()).queue[0].text,disk=h.storage[STORAGE_KEYS.queue][0].text;
  assert.equal(failed.ok,false);assert.match(failed.error,/quota/);
  assert.equal(live,'Partial message');assert.equal(disk,'Partial message');
  const retry=await h.command(update,h.source);assert.equal(retry.result.updated,true);
  assert.equal(h.storage[STORAGE_KEYS.queue][0].text,'Complete message');
});
test('P1 regression: storage recovery must not replay legacy pending over submitted receipt',async()=>{
  const s=initialState(),now=Date.now(),id=idAt(now,8);
  s.config.enabled=true;s.config.mode='send';s.config.includeMetadata=false;
  s.config.source={tabId:1,url:sourceUrl};s.config.target={tabId:2,url:targetUrl};
  s.session={epoch:'active',startedAt:now-1000,baseline:[]};
  const legacy=structuredClone(s);legacy.extensionVersion='0.2.2';
  legacy.queue=[{id,text:'Already submitted',author:'Test',createdAt:now,capturedAt:now,sourceUrl,status:'pending',note:''}];
  const {config,session,queue,seen,journal,...meta}=s;
  const h=await harness({museDiscordComms:legacy,[STORAGE_KEYS.meta]:{...meta,storageSchema:1},
    [STORAGE_KEYS.config]:{config,session},[STORAGE_KEYS.seen]:[id],
    [STORAGE_KEYS.journal]:{[id]:{phase:'submitted',attemptId:'completed',target:targetUrl,at:now}}});
  const before=await h.state();h.listeners.alarm({name:'mdc-delivery'});await h.settle();
  const sends=h.messages.filter(x=>x.type==='DELIVER');
  assert.equal(sends.length,0);
  assert.equal(before.config.enabled,false);assert.equal(before.queue[0].status,'review');
  await h.command({type:'START'});await h.settle();
  assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0);
  assert.equal((await h.command({type:'DELIVER_NEXT',mode:'send'})).outcome.status,'held');
});
test('P1 regression: missing meta must preserve surviving split queue',async()=>{
  const s=initialState(),now=Date.now();
  const item={id:idAt(now,9),text:'Keep this',author:'Test',status:'pending',createdAt:now,capturedAt:now,sourceUrl};
  const h=await harness({[STORAGE_KEYS.config]:{config:s.config,session:s.session},
    [STORAGE_KEYS.queue]:[item],[STORAGE_KEYS.seen]:[item.id],[STORAGE_KEYS.journal]:{}});
  const s2=await h.state();
  assert.equal(s2.queue.length,1);
});

function recoverySeed(){
  const s=initialState(),now=Date.now();
  s.config.enabled=true;s.config.mode='send';s.config.includeMetadata=false;
  s.config.source={tabId:1,url:sourceUrl};s.config.target={tabId:2,url:targetUrl};
  s.session={epoch:'same-session',startedAt:now-1000,baseline:[]};
  s.revision=20;s.seenSerial=3;
  s.queue=['pending','dispatching','submitted'].map((status,i)=>({
    id:idAt(now,i),text:'Retained record '+i,author:'Test',createdAt:now,capturedAt:now,
    sourceUrl,status,note:'',attemptId:'attempt-'+i,deliveryTarget:targetUrl
  }));
  s.seen=s.queue.map(x=>x.id);
  s.journal[s.queue[1].id]={phase:'submitted',attemptId:'attempt-1',target:targetUrl,at:now};
  const {config,session,queue,seen,journal,...meta}=s;
  const legacy=structuredClone(s);
  legacy.extensionVersion='0.2.2';
  legacy.queue=legacy.queue.map(x=>({...x,text:'Old migration snapshot',status:'pending'}));
  return {s,values:{museDiscordComms:legacy,[STORAGE_KEYS.meta]:{...meta,storageSchema:1},
    [STORAGE_KEYS.config]:{config,session},[STORAGE_KEYS.queue]:queue,
    [STORAGE_KEYS.seen]:seen,[STORAGE_KEYS.journal]:journal}};
}
test('every missing split section pauses delivery, preserves surviving data, and survives another reload',async()=>{
  for(const missing of Object.values(STORAGE_KEYS)){
    const {s,values}=recoverySeed();delete values[missing];
    const h=await harness(values),recovered=await h.state();
    assert.equal(recovered.config.enabled,false,missing);
    assert.equal(recovered.queue.length,3,missing);
    if(missing!==STORAGE_KEYS.queue)assert.equal(recovered.queue[0].text,s.queue[0].text,missing);
    if(missing!==STORAGE_KEYS.seen)assert.deepEqual(Array.from(recovered.seen),s.seen,missing);
    assert.equal(recovered.queue[0].status,'review',missing);
    assert.equal(recovered.queue[1].status,'submitted',missing);
    const queueBefore=structuredClone(recovered.queue);
    h.listeners.alarm({name:'mdc-delivery'});await h.settle();
    assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0,missing);
    const again=await harness(h.storage);
    assert.deepEqual(Array.from((await again.state()).queue),Array.from(queueBefore),missing);
  }
});
test('missing metadata without a legacy snapshot retains config, queue, seen, and journal',async()=>{
  const {s,values}=recoverySeed();delete values.museDiscordComms;delete values[STORAGE_KEYS.meta];
  const h=await harness(values),recovered=await h.state();
  assert.equal(recovered.config.source.url,s.config.source.url);
  assert.equal(recovered.config.target.url,s.config.target.url);
  assert.equal(recovered.config.enabled,false);
  assert.deepEqual(Array.from(recovered.seen),s.seen);
  assert.equal(recovered.journal[s.queue[1].id].phase,'submitted');
  assert.equal(recovered.queue[1].status,'submitted');
  assert.equal(h.storage[STORAGE_KEYS.queue][0].text,s.queue[0].text);
});
test('malformed split sections use recovery without discarding a valid queue',async()=>{
  for(const [key,bad] of [[STORAGE_KEYS.meta,{}],[STORAGE_KEYS.meta,null],[STORAGE_KEYS.config,{}],[STORAGE_KEYS.seen,null],[STORAGE_KEYS.journal,[]]]){
    const {s,values}=recoverySeed();values[key]=bad;
    const h=await harness(values),recovered=await h.state();
    assert.equal(recovered.config.enabled,false,key);
    assert.equal(recovered.queue.length,3,key);
    assert.equal(recovered.queue[0].text,s.queue[0].text,key);
    assert.equal(recovered.queue[0].status,'review',key);
  }
});
test('recovery preserves uncertain clicks for review instead of resurrecting pending items',async()=>{
  for(const phase of ['reserved','preparing','clicking','staged']){
    const {s,values}=recoverySeed();delete values[STORAGE_KEYS.meta];
    values[STORAGE_KEYS.journal][s.queue[1].id].phase=phase;
    const h=await harness(values),recovered=await h.state();
    assert.equal(recovered.config.enabled,false,phase);
    assert.equal(recovered.queue[1].status,'review',phase);
    await h.command({type:'START'});await h.settle();
    assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,0,phase);
  }
});
test('recovery rejects submitted receipts whose attempt or destination does not match',async()=>{
  for(const change of [{attemptId:'wrong'},{target:'https://muse.ai/thread/other'},{attemptId:undefined,target:undefined}]){
    const {s,values}=recoverySeed();delete values[STORAGE_KEYS.meta];
    Object.assign(values[STORAGE_KEYS.journal][s.queue[1].id],change);
    if(change.attemptId===undefined){delete values[STORAGE_KEYS.queue][1].attemptId;delete values[STORAGE_KEYS.queue][1].deliveryTarget;}
    const h=await harness(values);
    assert.equal((await h.state()).queue[1].status,'review');
  }
});
test('failed recovery write does not erase the surviving stored queue or legacy snapshot',async()=>{
  const {s,values}=recoverySeed();delete values[STORAGE_KEYS.meta];
  const h=await harness(values);h.failNextSave();
  const failed=await h.request({type:'GET_STATE'});
  assert.equal(failed.ok,false);
  assert.deepEqual(h.storage[STORAGE_KEYS.queue],s.queue);
  assert.deepEqual(h.storage.museDiscordComms,values.museDiscordComms);
  const retry=await h.state();assert.equal(retry.queue[0].text,s.queue[0].text);
  assert.equal(retry.config.enabled,false);
});
test('healthy same-version split state does not unnecessarily pause capture or hold pending messages',async()=>{
  const {s,values}=recoverySeed();
  const h=await harness(values),loaded=await h.state();
  assert.equal(loaded.config.enabled,true);
  assert.equal(loaded.queue[0].status,'pending');
  assert.equal(loaded.queue[1].status,'submitted');
  assert.equal(loaded.queue[0].text,s.queue[0].text);
});

test('capture diagnostics identify the tab, row, body, decision and exact message ID without chat text',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  const epoch=(await h.state()).session.epoch,id=idAt(Date.now(),11);
  await h.command({type:'CAPTURE',id,text:'Private message text',author:'Test',epoch,
    capture:{rowId:'chat-messages-'+id,bodyIds:['message-content-'+id],nodeKey:'node',state:'settled'}},h.source);
  const entry=(await h.state()).activity.find(x=>x.code==='capture_saved');
  assert.equal(entry.details.id,id);assert.equal(entry.details.tabId,1);
  assert.equal(entry.details.capture.rowId,'chat-messages-'+id);
  assert.equal(entry.details.decision,'new-id');assert.ok(!JSON.stringify(entry).includes('Private message text'));
});
test('diagnostic events are accepted only from the connected source and use the allowed event schema',async()=>{
  const h=await harness();await h.connect();
  const event={type:'SOURCE_DIAGNOSTIC',code:'row_id_changed',id:'123',otherId:'456',text:'Secret',
    capture:{nodeKey:'n',text:'Secret',rowId:'row'}};
  assert.equal((await h.request(event)).ok,false);
  await h.command(event,h.source);
  const entry=(await h.state()).activity.find(x=>x.code==='row_id_changed');
  assert.ok(entry);assert.equal(entry.details.otherId,'456');assert.ok(!JSON.stringify(entry).includes('Secret'));
});

test('a failed pending text update remains durable-retryable after capture provenance is added',async()=>{
  const h=await harness();await h.connect();await h.command({type:'START'});
  const first=await h.capture('Fragment');const epoch=(await h.state()).session.epoch;
  const payload={type:'CAPTURE',id:first.id,text:'Complete text',author:'Test',epoch,capture:{nodeKey:'same'}};
  h.failNextSave();assert.equal((await h.request(payload,h.source)).ok,false);
  assert.equal((await h.state()).queue[0].text,'Fragment');
  assert.equal((await h.command(payload,h.source)).result.updated,true);
  assert.equal((await h.state()).queue[0].text,'Complete text');
});

test('one typed post with two settled DOM IDs yields exactly one delivery without waiting for confirmation',async()=>{
  const h=await harness();await h.connect();await h.mode('send');
  const [domCode,sourceCode]=await Promise.all(['dom.js','source.js'].map(name=>readFile(new URL('../extension/'+name,import.meta.url),'utf8')));
  const list=new Element('ol',{'aria-label':'Channel messages'});let notify;
  class Observer{constructor(callback){this.callback=callback;}observe(root){if(root===list)notify=this.callback;}disconnect(){}}
  const context=vm.createContext({...environment(list),location:{href:sourceUrl},MutationObserver:Observer,
    setTimeout,clearTimeout,setInterval:fn=>{const t=setInterval(fn,5000);t.unref();return t;},clearInterval,
    chrome:{runtime:{id:'test-extension',sendMessage:m=>h.request(m,h.source),
      onMessage:{addListener:fn=>h.receivers.set(1,fn),removeListener:()=>h.receivers.delete(1)}}}});
  vm.runInContext(domCode,context);vm.runInContext(sourceCode,context);
  const delivered=[];h.setDelivery(async m=>{delivered.push(m.text);return {status:'submitted'};});
  try{
    await h.command({type:'START'});const now=Date.now(),nonce=idAt(now,0),server=idAt(now+281,4207);
    const temporary=discordRow(nonce,'One typed message','AlertBot');
    temporary.tagName='DIV';temporary.id='';delete temporary.attributes.id;
    list.append(temporary);notify([{type:'childList',target:list,addedNodes:[temporary],removedNodes:[]}]);
    const deadline=Date.now()+1200;
    while(!delivered.length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,10));
    assert.deepEqual(delivered,['One typed message'],'first delivery must not await a server confirmation');
    temporary.remove();const confirmed=discordRow(server,'One typed message','AlertBot');
    confirmed.tagName='DIV';confirmed.id='';delete confirmed.attributes.id;list.append(confirmed);
    notify([{type:'childList',target:list,addedNodes:[confirmed],removedNodes:[temporary]}]);
    await new Promise(resolve=>setTimeout(resolve,250));
    const state=await h.state();
    assert.deepEqual(delivered,['One typed message']);
    assert.equal(state.queue.length,1);assert.equal(state.duplicatesSuppressed,1);
    const event=state.activity.find(x=>x.code==='identity_alias_coalesced');
    assert.ok(event);assert.equal(event.details.decision,'provisional-confirmation');
    assert.ok(state.activity.some(x=>x.code==='confirmation_correlated'));
  }finally{context.__mdcSource.dispose();}
});


function staleHealthState(){
  const s=initialState();s.config.enabled=true;s.config.source={tabId:1,url:sourceUrl};
  s.config.target={tabId:2,url:targetUrl};s.session.epoch='health-session';
  s.session.startedAt=Date.now()-30000;s.sourceHeartbeatAt=Date.now()-20000;
  s.sourceMetrics={listFound:true,visibleRows:1,identifiedRows:1,unidentifiedMessageRows:0,oldestPendingMs:0};
  return s;
}
const liveHealthReply=()=>({version:VERSION,url:sourceUrl,epoch:'health-session',enabled:true,watching:true,visibility:'hidden'});

test('stale background heartbeat verifies the active source watcher without altering heartbeat or storage',async()=>{
  const seed=staleHealthState(),h=await harness({museDiscordComms:seed},{healthProbe:liveHealthReply});
  await h.state();const before=JSON.stringify(h.storage);h.listeners.activated({tabId:2});
  let s=await h.settle();assert.equal(s.health.level,'ok');assert.equal(h.badges.at(-1),'ON');
  assert.equal(s.sourceHeartbeatAt,seed.sourceHeartbeatAt);assert.ok(s.health.sourceProbeAt>seed.sourceHeartbeatAt);
  assert.equal(s.health.sourceVisibility,'hidden');assert.equal(s.health.sourceTabState,'available');
  assert.equal(JSON.stringify(h.storage),before);assert.equal(s.healthHistory.length,1);
  h.listeners.activated({tabId:1});s=await h.settle();
  assert.equal(h.messages.filter(x=>x.type==='SOURCE_HEALTH').length,1);assert.equal(s.healthHistory.length,1);
});
test('stale-source probe rejects missing, mismatched or inactive watcher evidence',async()=>{
  for(const patch of [{version:'outdated'},{url:sourceUrl+'/other'},{epoch:'old-session'},{enabled:false},{watching:false},null]){
    const seed=staleHealthState();
    const h=await harness({museDiscordComms:seed},{healthProbe:()=>patch===null?Promise.reject(new Error('No receiver')):{...liveHealthReply(),...patch}});
    await h.state();h.listeners.activated({tabId:2});const s=await h.settle();
    assert.equal(s.health.level,'error');assert.match(s.health.note,/heartbeat stale/);
    assert.ok(s.health.sourceProbeError);assert.equal(s.health.sourceProbeAt,0);assert.equal(h.badges.at(-1),'!');
  }
});
test('fresh heartbeats require no source probe when switching tabs',async()=>{
  const seed=staleHealthState();seed.sourceHeartbeatAt=Date.now();
  const h=await harness({museDiscordComms:seed},{healthProbe:()=>{throw new Error('Unexpected probe');}});
  await h.state();h.listeners.activated({tabId:2});const s=await h.settle();
  assert.equal(s.health.level,'ok');assert.equal(h.messages.filter(x=>x.type==='SOURCE_HEALTH').length,0);
});
test('cached source probes cannot conceal a frozen, discarded, closed or navigated source tab',async()=>{
  for(const condition of ['frozen','discarded','closed','wrong-page']){
    const h=await harness({museDiscordComms:staleHealthState()},{healthProbe:liveHealthReply});
    await h.state();h.listeners.activated({tabId:2});await h.settle();
    if(condition==='closed')h.tabs.delete(1);
    else if(condition==='wrong-page')h.tabs.get(1).url=sourceUrl+'/other';
    else h.tabs.get(1)[condition]=true;
    h.listeners.activated({tabId:2});const s=await h.settle();
    assert.equal(s.health.level,'error');assert.equal(s.health.sourceAvailable,false);
    assert.equal(s.health.sourceTabState,condition);assert.equal(s.health.sourceProbeAt,0);
    assert.equal(s.healthHistory[0].sourceTabState,condition);
    assert.equal(s.healthHistory.length,2);assert.equal(s.healthHistory[1].level,'ok');
  }
});
test('an outstanding health probe does not hold capture or delivery behind it',async()=>{
  const seed=staleHealthState();seed.config.mode='send';let finish;
  const h=await harness({museDiscordComms:seed},{healthProbe:()=>new Promise(resolve=>{finish=resolve;})});
  await h.state();h.listeners.activated({tabId:2});await h.settle();assert.ok(finish);
  await h.capture('Arrives while a health probe is pending',1);
  assert.equal((await h.state()).queue[0].status,'submitted');assert.equal(h.messages.filter(x=>x.type==='DELIVER').length,1);
  finish(liveHealthReply());await h.settle();
});
test('a responding watcher does not suppress real extraction warnings',async()=>{
  const seed=staleHealthState();seed.sourceMetrics.unidentifiedMessageRows=1;
  const h=await harness({museDiscordComms:seed},{healthProbe:liveHealthReply});
  await h.state();h.listeners.activated({tabId:2});const s=await h.settle();
  assert.equal(s.health.level,'warning');assert.match(s.health.note,/identity row/);assert.equal(h.badges.at(-1),'!');
});


test('a successful source probe expires and a later missing response restores the stale warning',async()=>{
  let now=Date.now(),live=true;
  const h=await harness({museDiscordComms:staleHealthState()},{now:()=>now,healthProbe:()=>live?liveHealthReply():Promise.reject(new Error('Receiver gone'))});
  await h.state();h.listeners.activated({tabId:2});await h.settle();
  now+=10001;live=false;h.listeners.activated({tabId:2});const s=await h.settle();
  assert.equal(h.messages.filter(x=>x.type==='SOURCE_HEALTH').length,2);
  assert.equal(s.health.sourceProbeAt,0);assert.equal(s.health.level,'error');assert.match(s.health.note,/heartbeat stale/);
  assert.equal(s.healthHistory[0].level,'error');assert.equal(s.healthHistory[1].level,'ok');
});
