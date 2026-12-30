import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';

const code=await readFile(new URL('../extension/dom.js',import.meta.url),'utf8');
import {Element,Textarea,Input,environment,idAt,discordRow} from './dom-harness.mjs';
const editable=(children=[],attributes={})=>new Element('div',{id:'composer',contenteditable:'true',role:'textbox',...attributes},children);
function load(...roots){
  const context=vm.createContext(environment(...roots));
  vm.runInContext(code,context);return context.__mdcDom;
}
test('formatting sentinels in an otherwise empty editor are not draft text',()=>{
  const el=editable(['\u200B\u2060\uFEFF']);const dom=load(el);
  assert.equal(dom.readInput(el),'');assert.equal(dom.inputState(el).hasRichContent,false);
  assert.match(dom.describeInput(el).rawPreview,/\\u200b/);
});
test('Slate placeholder and zero-width nodes are excluded from draft text',()=>{
  const el=editable([new Element('span',{'data-slate-placeholder':'true',contenteditable:'false'},['Message Muse']),
    new Element('span',{'data-slate-zero-width':'z'},['\uFEFF',new Element('br')])]);
  const dom=load(el);assert.equal(dom.readInput(el),'');
  assert.equal(dom.inputState(el).ignoredMarkers.length,2);
});
test('Lexical placeholder markup is excluded while actual typed text is retained',()=>{
  const el=editable([new Element('span',{'data-lexical-placeholder':'true'},['Ask Muse']),new Element('p',{},['A real draft'])]);
  const dom=load(el);assert.equal(dom.readInput(el),'A real draft');
});
test('a data-placeholder attribute on a normal paragraph does not erase user text',()=>{
  const el=editable([new Element('p',{'data-placeholder':'Message Muse'},['Message Muse'])]);
  assert.equal(load(el).readInput(el),'Message Muse');
});
test('draft text identical to the placeholder remains a genuine draft',()=>{
  const el=new Textarea('Message Muse',{id:'composer',placeholder:'Message Muse'});
  assert.equal(load(el).readInput(el),'Message Muse');
});
test('empty form controls read their value rather than placeholder text',()=>{
  const el=new Textarea('',{id:'composer',placeholder:'Message Muse'});
  assert.equal(load(el).readInput(el),'');
});
test('hidden and decorative labels are omitted without removing a real message',()=>{
  const el=editable([new Element('span',{'aria-hidden':'true'},['Decorative label']),new Element('span',{hidden:''},['Hidden label']),'Actual text']);
  assert.equal(load(el).readInput(el),'Actual text');
});
test('paragraph boundaries and explicit line breaks are preserved',()=>{
  const el=editable([new Element('p',{},['First',new Element('br'),'second']),new Element('p',{},['Third'])]);
  assert.equal(load(el).readInput(el),'First\nsecond\nThird');
});
test('a leading text node followed by an editor block keeps its line break',()=>{
  const el=editable(['First',new Element('div',{},['Second'])]);assert.equal(load(el).readInput(el),'First\nSecond');
});
test('an empty editor paragraph represents one empty line',()=>{
  const el=editable([new Element('p',{},['First']),new Element('p',{},[new Element('br')]),new Element('p',{},['Third'])]);
  assert.equal(load(el).readInput(el),'First\n\nThird');
});
test('emoji joiners and language-significant joiners remain in real drafts',()=>{
  const text='👩\u200D💻 ক্\u200Dষ a\u200Cb';const el=editable([text]);
  assert.equal(load(el).readInput(el),text);
});
test('media-only and mention drafts remain distinguishable from an empty editor',()=>{
  const media=editable([new Element('img',{alt:''})]);assert.equal(load(media).inputState(media).hasRichContent,true);
  const mention=editable([new Element('span',{'data-mention':'user',contenteditable:'false'},['Alice'])]);
  const dom=load(mention);assert.equal(dom.readInput(mention),'Alice');assert.equal(dom.inputState(mention).hasRichContent,true);
});
test('selecting a wrapper resolves the actual editor, excluding unrelated wrapper text',()=>{
  const el=editable([]);const wrapper=new Element('div',{id:'wrapper'},['Earlier chat messages',el]);
  const dom=load(wrapper);assert.equal(dom.composer('#wrapper'),el);assert.equal(dom.readInput(dom.composer('#wrapper')),'');
});
test('selecting an inherited editable child resolves the editing root',()=>{
  const child=new Element('p',{id:'paragraph'},[]);const el=editable([child]);
  assert.equal(load(el).composer('#paragraph'),el);
});
test('ambiguous wrappers and non-editable elements are rejected',()=>{
  const wrapper=new Element('div',{id:'wrapper'},[editable([], {id:'one'}),editable([], {id:'two'})]);
  assert.throws(()=>load(wrapper).composer('#wrapper'),/2 possible/);
  const label=new Element('div',{id:'label'},['Message Muse']);assert.throws(()=>load(label).composer('#label'),/0 possible/);
});
test('plaintext-only editors are recognized',()=>{
  const el=editable([], {contenteditable:'plaintext-only'});assert.equal(load(el).composer(),el);
});
test('diagnostics distinguish raw display text from actual editable content',()=>{
  const el=editable([]);el.rawTextOverride='Message Muse';const dom=load(el);
  const info=dom.describeInput(el);assert.equal(info.rawCharacters,12);assert.equal(info.draftCharacters,0);
  assert.equal(info.rawPreview,'Message Muse');assert.equal(info.draftPreview,'');assert.equal(info.selector,'#composer');
});

const stamp=1800000000000;
test('a nested canonical message is never captured under its enclosing row ID',()=>{
  const real=discordRow(idAt(stamp,1),'Alert','Alice');
  const wrapper=discordRow(idAt(stamp,2),null,'');
  wrapper.append(real);
  const dom=load(wrapper);
  assert.equal(dom.extract(wrapper).text,'');
  assert.equal(dom.extract(real).text,'Alert');
  assert.deepEqual(Array.from(dom.rows().filter(x=>x.item.text),x=>x.item.id),[idAt(stamp,1)]);
});
test('mismatched message-content IDs cannot be borrowed by unrelated rows',()=>{
  const row=discordRow(idAt(stamp,1),null,'');
  row.append(new Element('div',{id:'message-content-'+idAt(stamp,2)},['Wrong content']));
  assert.equal(load(row).extract(row).text,'');
});
test('a conflicting data-list ID and element ID cause rejection',()=>{
  const row=discordRow(idAt(stamp,1),'Message');
  row.attributes['data-list-item-id']='chat-messages___'+idAt(stamp,2);
  assert.equal(load(row).extract(row),null);
});
test('arbitrary message-row suffixes do not create a canonical identity',()=>{
  const row=new Element('div',{id:'chat-messages-arbitrary-'+idAt(stamp)},[new Element('div',{id:'message-content-'+idAt(stamp)},['Message'])]);
  assert.equal(load(row).extract(row),null);
});
test('canonical list ID works without a DOM element ID',()=>{
  const id=idAt(stamp);
  const row=new Element('li',{'data-list-item-id':'chat-messages___chat-messages-100000000000000000-'+id},[
    new Element('div',{id:'message-content-'+id},['Caption'])
  ]);
  assert.equal(load(row).extract(row).text,'Caption');
});
test('duplicate DOM clones share one identity and an empty clone cannot erase a caption',()=>{
  const id=idAt(stamp);const full=discordRow(id,'Caption','Alice');const empty=discordRow(id,'','');
  const dom=load(full,empty);
  assert.equal(dom.rows().length,1);assert.equal(dom.rows()[0].item.text,'Caption');
});
test('an embedded message contributes text to only its owning message',()=>{
  const parent=discordRow(idAt(stamp,1),null,'');
  const child=discordRow(idAt(stamp,2),null,'Bob',{embed:'Embed title and alert'});
  parent.append(child);
  const dom=load(parent);assert.equal(dom.extract(parent).text,'');assert.equal(dom.extract(child).text,'Embed title and alert');
});
test('snapshot includes a removed row root instead of requiring it in the live document',()=>{
  const row=discordRow(idAt(stamp),'Removed immediately');
  assert.equal(load().rows(row)[0].item.text,'Removed immediately');
});
test('caption and image extraction exclude attachments and use grouped author',()=>{
  const row1=discordRow(idAt(stamp,1),'First','Alice');
  const row2=discordRow(idAt(stamp,2),'Caption','',{image:true});
  const list=new Element('ol',{},[row1,row2]);
  const dom=load(list);assert.equal(dom.extract(row2).author,'Alice');assert.equal(dom.extract(row2).text,'Caption');
});

test('fallback uses the independent message-content snowflake when the row ID changes',()=>{
  const id=idAt(stamp);
  const row=new Element('li',{id:'new-layout'},[new Element('div',{id:'message-content-'+id},['Fallback text'])]);
  const list=new Element('ol',{'aria-label':'Channel messages'},[row]);const dom=load(list);
  assert.equal(dom.messageList(),list);
  assert.equal(dom.extract(row).id,id);assert.equal(dom.rows(list)[0].item.text,'Fallback text');
  const metrics=dom.messageMetrics(list,new Set([id]));
  assert.equal(metrics.visibleRows,1);assert.equal(metrics.identifiedRows,1);assert.equal(metrics.extractedTextRows,1);
});
test('fallback accepts a single semantic body only when the row has a matching independent ID',()=>{
  const id=idAt(stamp);
  const row=new Element('li',{'data-message-id':id},[new Element('div',{'data-testid':'message-content'},['Text'])]);
  const bad=new Element('li',{'data-message-id':idAt(stamp,2)},[new Element('div',{'data-testid':'message-content'},['One']),new Element('div',{'data-testid':'message-content'},['Two'])]);
  const dom=load(row,bad);assert.equal(dom.extract(row).text,'Text');assert.equal(dom.extract(bad),null);
});
test('health detects a content anchor whose enclosing row has conflicting identity',()=>{
  const row=discordRow(idAt(stamp,1),null);row.append(new Element('div',{id:'message-content-'+idAt(stamp,2)},['Wrong']));
  const list=new Element('ol',{'aria-label':'Channel messages'},[row]);const dom=load(list),metrics=dom.messageMetrics(list);
  assert.ok(metrics.visibleRows>metrics.identifiedRows);
});

function editorHarness({command,handleBefore=false,paste=false,partial=false}={}){
  const el=editable([]),handlers=new Map(),events=[];
  el.addEventListener=(type,fn)=>handlers.set(type,fn);
  el.removeEventListener=(type)=>handlers.delete(type);
  el.dispatchEvent=event=>{
    events.push(event.type);
    if(event.type==='beforeinput'&&handleBefore){el.append('Synthetic message');handlers.get('input')?.();return false;}
    if(event.type==='paste'&&paste){el.append('Synthetic message');handlers.get('input')?.();return false;}
    handlers.get(event.type)?.();return true;
  };
  const env=environment(el);
  const range={selectNodeContents(){},deleteContents(){el.childNodes=[];},insertNode(node){el.append(node);},setStartAfter(){},collapse(){}};
  env.document.createRange=()=>range;
  env.document.createTextNode=text=>({nodeType:3,nodeValue:text});
  env.document.execCommand=()=>{
    if(partial)el.append('Partial');
    if(command){el.append('Synthetic message');handlers.get('input')?.();return true;}
    return false;
  };
  env.window={getSelection:()=>({removeAllRanges(){},addRange(){}})};
  if(paste){
    env.ClipboardEvent=class{constructor(type){this.type=type;}};
    env.DataTransfer=class{setData(){}};
  }
  const context=vm.createContext(env);vm.runInContext(code,context);
  return {el,events,dom:context.__mdcDom};
}
test('synthetic paste or beforeinput can populate the editor without legacy editing',()=>{
  for(const options of [{paste:true},{handleBefore:true}]){
    const h=editorHarness(options);h.dom.setInput(h.el,'Synthetic message');
    assert.equal(h.dom.readInput(h.el),'Synthetic message');
    assert.equal(h.events.filter(x=>x==='input').length,0);
  }
});
test('unhandled modern events fall back to native or Range insertion without duplicate text',()=>{
  for(const options of [{command:true},{}]){
    const h=editorHarness(options);h.dom.setInput(h.el,'Synthetic message');
    assert.equal(h.dom.readInput(h.el),'Synthetic message');
    assert.ok(h.events.filter(x=>x==='input').length<=1);
  }
});
test('partially inserted editor text is never overwritten by another fallback',()=>{
  const h=editorHarness({partial:true});
  assert.throws(()=>h.dom.setInput(h.el,'Synthetic message'),/did not retain/);
  assert.equal(h.dom.readInput(h.el),'Partial');
});

test('a canonical row outranks a structural fallback row resolving to the same ID',()=>{
  const id=idAt(stamp);
  const structural=new Element('li',{id:'new-layout'},[
    new Element('span',{id:'message-username-'+id},['Alice']),
    new Element('div',{id:'message-content-'+id},['Same text'])]);
  const real=discordRow(id,'Same text','Alice');
  const list=new Element('ol',{'aria-label':'Channel messages'},[structural,real]);
  const dom=load(list);const found=dom.rows(list);
  assert.equal(found.length,1);assert.equal(found[0].row,real);assert.equal(found[0].item.text,'Same text');
});
test('health flags structural message rows even if Discord changes every ID selector',()=>{
  const row=new Element('li',{id:'new-unknown-layout'},['Unrecognized text']);
  const list=new Element('ol',{'aria-label':'Channel messages'},[row]);
  const metrics=load(list).messageMetrics(list);assert.equal(metrics.visibleRows,1);assert.equal(metrics.identifiedRows,0);
});
test('missing author at a new message-group boundary does not inherit the previous author',()=>{
  const first=discordRow(idAt(stamp,1),'Prior','AlertBot');
  const next=discordRow(idAt(stamp,2),'Unknown group','');next.attributes.class='message groupStart_abcd';
  const list=new Element('ol',{'aria-label':'Channel messages'},[first,next]);
  assert.equal(load(list).extract(next).author,'');
});

test('layout rows are reported separately from unreadable message anchors without exporting text',()=>{
  const list=new Element('ol',{'aria-label':'Channel messages'},[
    discordRow(idAt(stamp,1),'Text','Alice'),
    new Element('li',{class:'divider_test'},['Private date header']),
    new Element('li',{class:'spacer_test'},['Private layout text'])]);
  const dom=load(list),m=dom.messageMetrics(list);
  assert.equal(m.visibleRows,3);assert.equal(m.identifiedRows,1);
  assert.equal(m.unidentifiedMessageRows,0);assert.equal(m.unclassifiedLayoutRows,2);
  assert.equal(m.unidentifiedSamples.length,2);
  assert.ok(!JSON.stringify(m).includes('Private'));
});
test('a malformed canonical message row still triggers a specific health metric',()=>{
  const row=discordRow(idAt(stamp,1),'Text');row.attributes['data-list-item-id']='chat-messages___'+idAt(stamp,2);
  const list=new Element('ol',{'aria-label':'Channel messages'},[row]),m=load(list).messageMetrics(list);
  assert.ok(m.unidentifiedMessageRows>0);
  assert.ok(m.unidentifiedSamples.some(x=>x.messageEvidence));
});

test('Discord div date separator with chat-messages list prefix is excluded from message health counts',()=>{
  const divider=new Element('div',{role:'separator','data-list-item-id':'chat-messages___divider-example',class:'divider_example hasContent_example'},['Private divider label']);
  const row=discordRow(idAt(stamp,1),'Message','Alice');
  const list=new Element('ol',{'aria-label':'Channel messages'},[divider,row]);
  const dom=load(list),metrics=dom.messageMetrics(list);
  assert.equal(metrics.visibleRows,1);assert.equal(metrics.identifiedRows,1);
  assert.equal(metrics.unidentifiedMessageRows,0);assert.equal(metrics.excludedLayoutRows,1);
  assert.equal(dom.candidates(list).includes(divider),false);
  assert.ok(!JSON.stringify(metrics).includes('Private divider label'));
});
test('explicit divider identity is ignored even when its role attribute is absent',()=>{
  const divider=new Element('div',{'data-list-item-id':'chat-messages___divider-example'},['Date label']);
  const malformed=new Element('div',{'data-list-item-id':'chat-messages___chat-messages-broken'},['Unidentified message']);
  const list=new Element('ol',{'aria-label':'Channel messages'},[divider,malformed]);
  const dom=load(list),metrics=dom.messageMetrics(list);
  assert.equal(metrics.excludedLayoutRows,1);assert.ok(metrics.unidentifiedMessageRows>0);
  assert.equal(dom.candidates(list).includes(malformed),true);
});
