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
  const timers=new Map(),captures=[],observed=[];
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
      if(message.type==='SOURCE_HEARTBEAT')return {ok:true,state};
      captures.push({at:now,...message});if(captureGate)await captureGate;
      return captureReply ? captureReply(message) : {ok:true,result:{accepted:true}};
    },onMessage:{addListener:fn=>{listener=fn;},removeListener(){}}}}});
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
  return {gate:p=>{captureGate=p;},reply:fn=>{captureReply=fn;},advance,push,change,state,list,captures,observed,dispose:()=>context.__mdcSource.dispose(),get scans(){return scanCount;},
    beat:async()=>{await heartbeat();await Promise.resolve();},ready:async()=>{await Promise.resolve();await Promise.resolve();},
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
