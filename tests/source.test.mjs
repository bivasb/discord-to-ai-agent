import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {Element,environment,discordRow,idAt} from './dom-harness.mjs';
import {VERSION} from '../extension/core.mjs';
const code=await readFile(new URL('../extension/source.js',import.meta.url),'utf8');
const domCode=await readFile(new URL('../extension/dom.js',import.meta.url),'utf8');
const url='https://discord.com/channels/123/456';
function harness(filter={}){
  let now=1800000000000, serial=0,listener,heartbeat,observer,scanCount=0;
  let captureGate=null,captureReply=null;
  const documentEvents=new Map();let beats=0;
  const timers=new Map(),captures=[],observed=[],diagnostics=[];
  const list=new Element('ol',{'aria-label':'Channel messages'});
  const state={config:{enabled:true,source:{url},...filter},session:{epoch:'session',startedAt:now,baseline:[]},seen:[],seenBefore:0,seenCursor:0,revision:1};
  class Clock extends Date{static now(){return now;}}
  class Observer{
    constructor(callback){this.callback=callback;}
    observe(root,options){observed.push({root,options});if(root===list)observer=this.callback;}
    disconnect(){}
  }
  const context=vm.createContext({...environment(list),location:{href:url},Date:Clock,MutationObserver:Observer,
    setTimeout:(fn,ms)=>{const id=++serial;timers.set(id,{fn,at:now+ms});return id;},
    clearTimeout:id=>timers.delete(id),setInterval:fn=>{heartbeat=fn;return 1;},clearInterval:()=>{},
    chrome:{runtime:{id:'test',sendMessage:async message=>{
      if(message.type==='SOURCE_HEARTBEAT'){beats++;return {ok:true,state};}
      if(message.type==='SOURCE_DIAGNOSTIC'){diagnostics.push(message);return {ok:true};}
      captures.push({at:now,...message});if(captureGate)await captureGate;
      return captureReply ? captureReply(message) : {ok:true,result:{accepted:true}};
    },onMessage:{addListener:fn=>{listener=fn;},removeListener(){}}}}});
  context.document.visibilityState='visible';
  context.document.addEventListener=(name,fn)=>documentEvents.set(name,fn);
  context.document.removeEventListener=(name,fn)=>{if(documentEvents.get(name)===fn)documentEvents.delete(name);};
  vm.runInContext(domCode,context);
  const original=context.__mdcDom.rows;context.__mdcDom.rows=(...args)=>{scanCount++;return original(...args);};
  vm.runInContext(code,context);
  async function advance(ms){
    // Complete real microtasks before advancing the fake timers. This models
    // an IPC acknowledgment scheduling a follow-up timer in the same turn.
    await new Promise(resolve=>setImmediate(resolve));
    const end=now+ms;
    for(;;){
      const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
      if(!next||next[1].at>end)break;
      now=next[1].at;timers.delete(next[0]);next[1].fn();await new Promise(resolve=>setImmediate(resolve));
    }
    now=end;await new Promise(resolve=>setImmediate(resolve));
  }
  const push=(text,author='AlertBot',id=idAt(now,++serial))=>{
    const row=discordRow(id,text,author);list.append(row);observer([{type:'childList',target:list,addedNodes:[row],removedNodes:[]}]);return row;
  };
  const change=(row,text)=>{
    const body=row.querySelector('[id^="message-content-"]');
    body.childNodes[0].nodeValue=text;
    observer([{type:'characterData',target:body.childNodes[0],addedNodes:[],removedNodes:[]}]);
  };
  return {gate:p=>{captureGate=p;},reply:fn=>{captureReply=fn;},advance,push,change,state,list,captures,observed,diagnostics,mutate:record=>observer([record]),dispose:()=>context.__mdcSource.dispose(),get scans(){return scanCount;},
    beat:async()=>{await heartbeat();await Promise.resolve();},ready:async()=>{await Promise.resolve();await Promise.resolve();},
    probe:()=>new Promise(resolve=>listener({type:'SOURCE_HEALTH'},{},resolve)),
    visibility:value=>{context.document.visibilityState=value;documentEvents.get('visibilitychange')?.();},
    get beats(){return beats;},get visibilityListening(){return documentEvents.has('visibilitychange');},
    sendState:()=>listener({type:'SOURCE_APPLY',state},{},()=>{})};
}
test('complete messages settle at 75 ms plus one 16 ms batch, without a 350 ms hold',async()=>{
  const h=harness();await h.ready();h.push('Complete text');
  await h.advance(90);assert.equal(h.captures.length,0);
  await h.advance(1);assert.equal(h.captures.length,1);assert.equal(h.captures[0].text,'Complete text');
  assert.equal(h.observed.some(x=>x.root===h.list&&x.options.subtree),true);
  h.dispose();
});
test('fragment mutation resets the 75 ms settle timer and preserves the complete text',async()=>{
  const h=harness();await h.ready();const row=h.push('Taking');
  await h.advance(45);h.change(row,'Taking a test position');await h.advance(90);
  assert.equal(h.captures.length,0);await h.advance(1);assert.equal(h.captures.length,1);
  assert.equal(h.captures[0].text,'Taking a test position');h.dispose();
});
test('continuous text fragments retain a finite 1.8 second cap',async()=>{
  const h=harness();await h.ready();const row=h.push('Start');
  for(let i=0;i<40;i++){await h.advance(50);h.change(row,'Fragment '+i);}
  assert.equal(h.captures.length,1);assert.ok(h.captures[0].at-1800000000000<=1816);h.dispose();
});
test('capture filters never drop a post at the source; the worker flags instead',async()=>{
  const h=harness({filterAuthors:'AlertBot',filterKeywords:'taking,trim'});await h.ready();
  h.push('taking test','Other');h.push('ordinary chat','AlertBot');h.push('Taking test','ALERTBOT');
  await h.advance(100);assert.deepEqual(h.captures.map(x=>x.text),['taking test','ordinary chat','Taking test']);h.dispose();
});
test('a late fragment for an already captured ID is handed over again for a queue update',async()=>{
  const h=harness();await h.ready();const row=h.push('Taking');
  await h.advance(100);assert.equal(h.captures.length,1);
  h.change(row,'Taking SPY 600C');await h.advance(100);
  assert.equal(h.captures.length,2);assert.equal(h.captures[1].text,'Taking SPY 600C');h.dispose();
});
test('heartbeat does not re-extract every row when the message list is stable',async()=>{
  const h=harness();await h.ready();h.push('One');await h.advance(100);
  const prior=h.scans;await h.beat();await h.beat();assert.equal(h.scans,prior);assert.equal(h.captures.length,1);h.dispose();
});

test('P1 regression: retain text changed while capture awaits storage',async()=>{
  const h=harness();await h.ready();let release;h.gate(new Promise(resolve=>release=resolve));
  const row=h.push('Partial');await h.advance(100);
  h.change(row,'Completed while storage was slow');await h.advance(100);
  release();h.gate(null);await Promise.resolve();await Promise.resolve();
  await h.advance(6000);await h.beat();await h.advance(200);

  assert.equal(h.captures.at(-1).text,'Completed while storage was slow');h.dispose();
});
test('P1 regression: acknowledging original ID must not delete pending updated text',async()=>{
  const h=harness();await h.ready();const row=h.push('First fragment');await h.advance(100);
  h.change(row,'Second fragment complete');await h.advance(16);
  h.state.seen=[h.captures[0].id];h.state.seenCursor=1;h.state.revision++;
  h.sendState();await h.advance(1000);await h.beat();await h.advance(100);

  assert.equal(h.captures.at(-1).text,'Second fragment complete');h.dispose();
});

test('multiple edits during an in-flight capture coalesce to the latest version across an ID sync',async()=>{
  const h=harness();await h.ready();
  let release;h.gate(new Promise(resolve=>release=resolve));
  const row=h.push('Original');await h.advance(100);
  h.change(row,'Intermediate');await h.advance(100);
  h.change(row,'Newest');await h.advance(100);
  h.state.seen=[h.captures[0].id];h.state.seenCursor=1;h.state.revision++;
  h.sendState();
  h.gate(null);release();await Promise.resolve();await Promise.resolve();
  await h.advance(1000);
  assert.deepEqual(h.captures.map(x=>x.text),['Original','Newest']);
  await h.beat();await h.advance(100);
  assert.equal(h.captures.length,2);h.dispose();
});
test('failed in-flight capture retries the newest observed text on the next heartbeat',async()=>{
  const h=harness();await h.ready();
  let release;h.gate(new Promise(resolve=>release=resolve));
  h.reply(()=>({ok:false,error:'Storage temporarily unavailable'}));
  const row=h.push('Original');await h.advance(100);
  h.change(row,'Newest after failed save');await h.advance(100);
  h.gate(null);release();await Promise.resolve();await Promise.resolve();
  await h.advance(100);assert.equal(h.captures.length,1);
  h.reply(()=>({ok:true,result:{accepted:true}}));
  await h.beat();await h.advance(100);
  assert.deepEqual(h.captures.map(x=>x.text),['Original','Newest after failed save']);h.dispose();
});
test('a queued reversion to the original text is not lost while an intermediate version awaits acknowledgment',async()=>{
  const h=harness();await h.ready();const row=h.push('Original');await h.advance(100);
  let release;h.gate(new Promise(resolve=>release=resolve));
  h.change(row,'Intermediate');await h.advance(100);
  h.change(row,'Original');await h.advance(100);
  h.gate(null);release();await Promise.resolve();await Promise.resolve();
  await h.advance(100);
  assert.deepEqual(h.captures.map(x=>x.text),['Original','Intermediate','Original']);h.dispose();
});
test('an old capture acknowledgment cannot revive pending updates after a session change',async()=>{
  const h=harness();await h.ready();
  let release;h.gate(new Promise(resolve=>release=resolve));
  const row=h.push('Old session');await h.advance(100);
  h.change(row,'Old session update');await h.advance(16);
  h.state.session={epoch:'new-session',startedAt:1800000000116,baseline:[h.captures[0].id]};
  h.state.revision++;h.sendState();
  h.gate(null);release();await Promise.resolve();await Promise.resolve();
  await h.advance(1000);assert.equal(h.captures.length,1);
  h.push('New session text');await h.advance(100);
  assert.equal(h.captures.at(-1).text,'New session text');
  assert.equal(h.captures.at(-1).epoch,'new-session');h.dispose();
});
test('repeated heartbeat ID syncs do not erase an update awaiting storage retry',async()=>{
  const h=harness();await h.ready();const row=h.push('Original');await h.advance(100);
  h.reply(()=>({ok:false,error:'Quota'}));h.change(row,'Updated');await h.advance(100);
  h.state.seen=[h.captures[0].id];h.state.seenCursor=1;h.state.revision++;
  h.sendState();h.sendState();h.reply(()=>({ok:true,result:{accepted:true,updated:true}}));
  await h.beat();await h.advance(100);
  assert.equal(h.captures.at(-1).text,'Updated');assert.equal(h.captures.length,3);h.dispose();
});

function replaceIdentity(h,row,id){
  const old=h.captures[0]?.id || row.id.split('-').at(-1);
  const original=row.id.split('-').at(-1);
  row.id=row.id.replace(original,id);row.attributes.id=row.id;
  row.attributes['data-list-item-id']=row.attributes['data-list-item-id'].replace(original,id);
  for(const child of row.children)if(child.id){child.id=child.id.replace(original,id);child.attributes.id=child.id;}
  h.mutate({type:'attributes',target:row,addedNodes:[],removedNodes:[]});
}
test('sending row becomes a confirmed ID: one capture and detailed identity-transition diagnostics',async()=>{
  const h=harness();await h.ready();const row=h.push('Only one typed post');row.attributes.class='message isSending_test';
  await h.advance(120);assert.equal(h.captures.length,0);
  const id=idAt(1800000000120,9);replaceIdentity(h,row,id);row.attributes.class='message';
  await h.advance(100);
  assert.equal(h.captures.length,1);assert.equal(h.captures[0].id,id);
  assert.equal(h.captures[0].capture.state,'settled');
  const transition=h.diagnostics.find(x=>x.code==='row_id_changed');assert.ok(transition);
  assert.notEqual(transition.id,transition.otherId);assert.equal(transition.capture.nodeKey,transition.otherCapture.nodeKey);
  h.dispose();
});
test('a temporary row replaced by a confirmed row is never captured twice',async()=>{
  const h=harness();await h.ready();const row=h.push('One post');row.attributes.class='isSending_test';
  await h.advance(120);row.remove();
  h.push('One post');await h.advance(700);
  assert.equal(h.captures.length,1);
  assert.ok(h.diagnostics.some(x=>x.code==='transient_candidate_dropped'));h.dispose();
});
test('an unmarked row rekeyed before capture cancels the old pending identity',async()=>{
  const h=harness();await h.ready();const row=h.push('One post');await h.advance(40);
  const id=idAt(1800000000040,7);replaceIdentity(h,row,id);await h.advance(200);
  assert.equal(h.captures.length,1);assert.equal(h.captures[0].id,id);h.dispose();
});
test('two real equal-text posts carry independent provenance and both reach the worker',async()=>{
  const h=harness();await h.ready();h.push('Repeated deliberately');await h.advance(100);
  h.push('Repeated deliberately');await h.advance(100);
  assert.equal(h.captures.length,2);assert.notEqual(h.captures[0].capture.nodeKey,h.captures[1].capture.nodeKey);
  assert.notEqual(h.captures[0].id,h.captures[1].id);h.dispose();
});
test('a same-ID rerender remains one capture without generating fake duplicate warnings',async()=>{
  const h=harness();await h.ready();const row=h.push('One post');await h.advance(100);
  h.push('One post','AlertBot',h.captures[0].id);await h.advance(100);
  assert.equal(h.captures.length,1);assert.equal(h.diagnostics.length,0);h.dispose();
});
test('a failed outgoing post is excluded and records why it was excluded',async()=>{
  const h=harness();await h.ready();const row=h.push('Not actually sent');row.attributes.class='isFailed_test';
  await h.advance(100);assert.equal(h.captures.length,0);
  assert.equal(h.diagnostics[0].code,'transient_candidate_dropped');assert.equal(h.diagnostics[0].reason,'failed');h.dispose();
});

test('an unmarked timestamp-only ID is captured immediately and its later confirmation carries dedupe proof',async()=>{
  const h=harness();await h.ready();
  const original=idAt(1800000000000,0),confirmed=idAt(1800000000281,4207);
  const row=h.push('One typed message','AlertBot',original);
  // Real-world shape: div with data-list-item-id, but no row id or sending class.
  row.tagName='DIV';row.id='';delete row.attributes.id;
  await h.advance(281);assert.equal(h.captures.length,1);assert.ok(h.captures[0].at-1800000000000<=100);
  row.remove();h.push('One typed message','AlertBot',confirmed);
  await h.advance(2500);
  assert.equal(h.captures.length,2);assert.equal(h.captures[1].id,confirmed);
  assert.equal(h.captures[1].capture.confirmationOf,original);
  assert.equal(h.captures[1].capture.replacementObserved,true);
  assert.ok(h.diagnostics.some(x=>x.code==='confirmation_correlated'));h.dispose();
});
test('ID shape alone never merges two still-mounted legitimate posts',async()=>{
  const h=harness();await h.ready();
  h.push('Same text','AlertBot',idAt(1800000000000,0));await h.advance(281);
  h.push('Same text','AlertBot',idAt(1800000000281,11));await h.advance(2000);
  assert.equal(h.captures.length,2);
  assert.equal(h.diagnostics.some(x=>x.code==='confirmation_correlated'),false);h.dispose();
});
test('late confirmed replacement carries alias evidence when the provisional record was already captured',async()=>{
  const h=harness();await h.ready();const original=idAt(1800000000000,0);
  const row=h.push('One post','AlertBot',original);await h.advance(2000);
  assert.equal(h.captures.length,1);row.remove();
  h.push('One post','AlertBot',idAt(1800000002000,12));await h.advance(100);
  assert.equal(h.captures.length,2);assert.equal(h.captures[1].aliasOf,original);
  assert.equal(h.captures[1].capture.replacementObserved,true);h.dispose();
});
test('an unknown author cannot establish a cross-row provisional identity',async()=>{
  const h=harness();await h.ready();const row=h.push('Same text','',idAt(1800000000000,0));
  await h.advance(281);row.remove();h.push('Same text','',idAt(1800000000281,11));await h.advance(100);
  assert.equal(h.captures[0].capture.confirmationOf,undefined);
  assert.equal(h.diagnostics.some(x=>x.code==='confirmation_correlated'),false);h.dispose();
});
test('timestamp-only IDs do not add a confirmation wait to the delivery path',async()=>{
  const h=harness();await h.ready();h.push('One post','AlertBot',idAt(1800000000000,0));
  await h.advance(90);assert.equal(h.captures.length,0);
  await h.advance(1);assert.equal(h.captures.length,1);assert.equal(h.captures[0].at-1800000000000,91);h.dispose();
});


test('source health probe verifies the watcher and route without scanning or capturing messages',async()=>{
  const h=harness();await h.ready();const scans=h.scans,beats=h.beats;
  const reply=await h.probe();assert.equal(reply.version,VERSION);assert.equal(reply.url,url);
  assert.equal(reply.epoch,'session');assert.equal(reply.enabled,true);assert.equal(reply.watching,true);
  assert.equal(reply.visibility,'visible');assert.equal(h.scans,scans);assert.equal(h.beats,beats);assert.equal(h.captures.length,0);
  h.list.isConnected=false;assert.equal((await h.probe()).watching,false);h.dispose();
});
test('visibility changes refresh health immediately and dispose removes that listener',async()=>{
  const h=harness();await h.ready();const beats=h.beats;
  h.visibility('hidden');await h.ready();assert.ok(h.beats>beats);assert.equal((await h.probe()).visibility,'hidden');
  h.state.config.enabled=false;h.sendState();assert.equal((await h.probe()).watching,false);
  assert.equal(h.visibilityListening,true);h.dispose();assert.equal(h.visibilityListening,false);
});
