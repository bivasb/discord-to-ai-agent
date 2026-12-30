import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {VERSION} from '../extension/core.mjs';

const code=await readFile(new URL('../extension/target.js',import.meta.url),'utf8');
const url='https://muse.ai/thread/test';
async function harness(options={}) {
  let now=1800000000000;
  let listener;
  let fills=0;
  let clicks=0;
  let failInput=Boolean(options.failInput);
  const input={value:options.initialValue||'',isConnected:true};
  let filledAt=0;
  const button={disabled:false,getAttribute:()=>null,click:()=>{clicks++;input.value='';}};
  const dom={
    clean:value=>String(value).trim(),
    normalizeInputText:value=>String(value).trim(),
    composer:()=>input,
    readInput:()=>input.value.trim(),
    inputState:()=>({text:input.value.trim(),hasRichContent:Boolean(options.richContent)}),
    describeInput:()=>({element:'div',draftCharacters:input.value.trim().length,draftPreview:input.value}),
    busy:()=>Boolean(options.busy),
    setInput:(_input,text)=>{
      if(failInput){failInput=false;throw new Error('Input temporarily unavailable');}
      fills++;input.value=text;filledAt=now;
    },
    emptySendSignatures:()=>[],
    controlInfo:()=>({signature:'send'}),
    describeControl:()=>({state:input.value?'send':'unidentified',enabled:!!input.value}),
    sendButton:()=>{
      if(!input.value)throw new Error('Send appears only after typing');
      button.disabled=now-filledAt<(options.enableDelay||0);
      return button;
    }
  };
  class Clock extends Date { static now(){return now;} }
  const location={href:url};
  const handlers=new Map(), timers=new Map();
  let sequence=0;
  const document={
    createElement:()=>({style:{},remove(){}}),
    documentElement:{append(){}},
    addEventListener:(type,fn)=>{if(!handlers.has(type))handlers.set(type,new Set());handlers.get(type).add(fn);},
    removeEventListener:(type,fn)=>handlers.get(type)?.delete(fn)
  };
  const context=vm.createContext({__mdcDom:dom,Date:Clock,location,document,clearTimeout:id=>timers.delete(id),chrome:{runtime:{sendMessage:async m=>options.journal?options.journal(m):({ok:true}),onMessage:{addListener:fn=>{listener=fn;}}}},
    setTimeout:(fn,ms)=>{if(ms===60000){const id=++sequence;timers.set(id,fn);return id;}now+=ms;return setImmediate(fn);}});
  vm.runInContext(code,context);
  const request=message=>new Promise(resolve=>listener(message,{},resolve));
  const deliver=(id='one',mode='send',resumeStaged=false,manual=false)=>request({type:'DELIVER',version:VERSION,id,attemptId:'test-attempt',mode,resumeStaged,manual,text:'Text from Discord',target:{url,inputSelector:'',sendSelector:''}});
  return {input,location,request,deliver,handlers,expire(){for(const fn of [...timers.values()])fn();},get fills(){return fills;},get clicks(){return clicks;}};
}
test('Send can appear only after composer text is inserted',async()=>{
  const h=await harness();const result=await h.deliver();
  assert.equal(result.status,'submitted');assert.equal(h.fills,1);assert.equal(h.clicks,1);
});
test('a delayed Send control is given time to enable after input',async()=>{
  const h=await harness({enableDelay:500});const result=await h.deliver();
  assert.equal(result.status,'submitted');assert.equal(h.clicks,1);
});
test('fill mode inserts text without clicking Send',async()=>{
  const h=await harness();const result=await h.deliver('one','fill');
  assert.equal(result.status,'staged');assert.equal(h.input.value,'Text from Discord');assert.equal(h.clicks,0);
});
test('a pre-insertion failure does not permanently cache a blocked receipt',async()=>{
  const h=await harness({failInput:true});const failed=await h.deliver();
  assert.equal(failed.status,'blocked');assert.equal(h.clicks,0);
  const retry=await h.deliver();assert.equal(retry.status,'submitted');assert.equal(h.clicks,1);
});
test('connection inspection finds the composer without typing or sending',async()=>{
  const h=await harness();const reply=await h.request({type:'TARGET_INSPECT',target:{url,inputSelector:'',sendSelector:''}});
  assert.equal(reply.ok,true);assert.equal(reply.diagnostic.composerFound,true);assert.equal(reply.diagnostic.sendFound,false);
  assert.equal(h.fills,0);assert.equal(h.clicks,0);
});
test('wrong-thread and busy checks prevent insertion',async()=>{
  const h=await harness();h.location.href='https://muse.ai/thread/other';assert.equal((await h.deliver()).status,'blocked');assert.equal(h.fills,0);
  const busy=await harness({busy:true});assert.equal((await busy.deliver()).status,'blocked');assert.equal(busy.fills,0);
});
test('real text and media drafts still prevent automatic insertion',async()=>{
  const text=await harness({initialValue:'My unsent draft'});const result=await text.deliver();
  assert.equal(result.status,'blocked');assert.match(result.note,/15 characters/);assert.equal(text.fills,0);assert.equal(text.clicks,0);
  const media=await harness({richContent:true});assert.equal((await media.deliver()).status,'blocked');assert.equal(media.fills,0);
});

test('resuming an exact staged message sends it once without inserting text a second time',async()=>{
  const h=await harness();assert.equal((await h.deliver('one','fill')).status,'staged');
  assert.equal((await h.deliver('one','send',true)).status,'submitted');
  assert.equal((await h.deliver('one','send',true)).status,'submitted');
  assert.equal(h.fills,1);assert.equal(h.clicks,1);
});
test('a changed or manually cleared staged message requires review without clicking Send',async()=>{
  for(const value of ['User edited the draft','']){
    const h=await harness();await h.deliver('one','fill');h.input.value=value;
    assert.equal((await h.deliver('one','send',true)).status,'review');
    assert.equal(h.clicks,0);assert.equal(h.input.value,value);
  }
});
test('staged text may be safely sent after receiver reload only if the composer still matches exactly',async()=>{
  const h=await harness({initialValue:'Text from Discord'});
  assert.equal((await h.deliver('one','send',true)).status,'submitted');
  assert.equal(h.fills,0);assert.equal(h.clicks,1);
});
test('identical concurrent target requests cannot click Send twice',async()=>{
  const h=await harness();const results=await Promise.all([h.deliver(),h.deliver()]);
  assert.equal(h.clicks,1);assert.equal(results.filter(x=>x.status==='submitted').length,1);
});

test('idle picker blocks automatic delivery but a manual Send next cancels and delivers once',async()=>{
  const h=await harness();
  assert.equal((await h.request({type:'PICK',kind:'send',target:{url}})).ok,true);
  const blocked=await h.deliver();assert.equal(blocked.status,'blocked');assert.match(blocked.note,/Control selection is open/);
  assert.equal(h.fills,0);assert.equal(h.clicks,0);
  assert.equal((await h.deliver('one','send',false,true)).status,'submitted');
  assert.equal(h.clicks,1);assert.equal(h.handlers.get('click').size,0);
});
test('abandoned picker expires and automatic delivery resumes with no extra clicks',async()=>{
  const h=await harness();await h.request({type:'PICK',kind:'input',target:{url}});
  assert.equal((await h.deliver()).status,'blocked');
  h.expire();assert.equal(h.handlers.get('click').size,0);
  assert.equal((await h.deliver()).status,'submitted');assert.equal(h.clicks,1);
});
test('starting a picker during active delivery is rejected',async()=>{
  const h=await harness({enableDelay:500});const pending=h.deliver();
  const picker=await h.request({type:'PICK',kind:'send',target:{url}});
  assert.equal(picker.ok,false);assert.match(picker.error,/active delivery/);
  assert.equal((await pending).status,'submitted');assert.equal(h.clicks,1);
});

test('journal failure before insertion prevents any fill or Send',async()=>{
  const h=await harness({journal:m=>({ok:false,error:'Storage unavailable'})});
  const result=await h.deliver();assert.equal(result.status,'blocked');assert.equal(h.fills,0);assert.equal(h.clicks,0);
});
test('journal failure at click boundary preserves text and never activates Send',async()=>{
  const h=await harness({journal:m=>m.phase==='clicking'?{ok:false,error:'Storage unavailable'}:{ok:true}});
  const result=await h.deliver();assert.equal(result.status,'review');assert.equal(h.fills,1);assert.equal(h.clicks,0);
});
test('target does not report submitted until the durable UI acknowledgment is saved',async()=>{
  const phases=[];const h=await harness({journal:m=>{phases.push(m.phase);return {ok:true};}});
  assert.equal((await h.deliver()).status,'submitted');
  assert.deepEqual(phases,['preparing','clicking','submitted']);assert.equal(h.clicks,1);
});
