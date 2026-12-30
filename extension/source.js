(() => {
  const VERSION = '0.2.4';
  if (globalThis.__mdcSource?.version === VERSION) return;
  globalThis.__mdcSource?.dispose?.();
  const dom = globalThis.__mdcDom;
  const SETTLE_MS=75, MAX_FRAGMENT_MS=1800;
  let config=null,epoch='',startedAt=0,revision=-1,seenBefore=0,seenCursor=null;
  let observer,discovery,list,heartbeat,polling=false,disposed=false,watching=false,frameTimer=null,frameId=null;
  const seen=new Set(), pending=new Map(), dirtyRows=new Set(), extracted=new Set();
  // Text last handed to the worker per ID. Capture filters and classification
  // live in the worker, never here: this script must not discard a post, but
  // a changed text for a known ID is a late fragment or an edit and must be
  // handed over again so the queued copy can be updated.
  const sentText=new Map();
  const request=payload=>chrome.runtime.sendMessage(payload);
  const currentPage=()=>config?.source?.url===location.href;
  const idTime=id=>Number((BigInt(id)>>22n)+1420070400000n);
  function clearPending() {
    for(const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
  }
  async function flush(id) {
    const entry=pending.get(id);
    if(!entry||entry.sending||!config?.enabled||!currentPage()||disposed) return;
    const capturedEpoch=epoch;
    entry.sending=true;
    try {
      const reply=await request({type:'CAPTURE',...entry.item,epoch:capturedEpoch,version:VERSION});
      if(disposed||epoch!==capturedEpoch||pending.get(id)!==entry)return;
      if(!reply?.ok)throw new Error(reply?.error||'Could not save the message.');
      const reason=reply.result.reason;
      if(reason==='queue-full'){entry.sending=false;return;}
      pending.delete(id);
      if(reply.result.accepted||['duplicate','duplicate-content','text-too-long','invalid-id','outside-session'].includes(reason)){seen.add(id);sentText.set(id,entry.item.text);}
    } catch {if(pending.get(id)===entry)entry.sending=false;}
  }
  function remember(item,row) {
    if(item.text)extracted.add(item.id);
    if(!config?.enabled||!currentPage()||idTime(item.id)<startedAt-1000||idTime(item.id)<=seenBefore)return;
    // Known IDs are skipped only when the text is unchanged. An ID learned
    // from a baseline or a prior session has no recorded text, so its edits
    // stay skipped; an ID captured this session re-enters when its text
    // changes, and the worker decides whether the queue may still update.
    if(seen.has(item.id)&&(!sentText.has(item.id)||sentText.get(item.id)===item.text))return;
    const old=pending.get(item.id);
    if(old?.sending)return;
    if(!item.text){
      if(old&&old.row===row){clearTimeout(old.timer);pending.delete(item.id);}
      return;
    }
    if(old&&old.item.text===item.text&&old.item.author===item.author)return;
    if(old)clearTimeout(old.timer);
    const now=Date.now(),entry={item,row,firstAt:old?.firstAt||now,lastAt:now,sending:false};
    pending.set(item.id,entry);
    entry.timer=setTimeout(()=>flush(item.id),Math.min(SETTLE_MS,Math.max(0,MAX_FRAGMENT_MS-(now-entry.firstAt))));
  }
  function scan() {
    if(!list)return;
    for(const {item,row} of dom.rows(list))remember(item,row);
  }
  function drainRows(){
    if(frameId!==null&&typeof cancelAnimationFrame==='function')cancelAnimationFrame(frameId);
    clearTimeout(frameTimer);frameId=frameTimer=null;
    if(disposed||!config?.enabled||!currentPage()){dirtyRows.clear();return;}
    const batch=[...dirtyRows];dirtyRows.clear();
    const changed=new Map(),cache=new WeakMap();
    for(const row of batch){
      const id=dom.rowIdentity(row);
      if(!id)continue;
      const item=dom.extract(row,cache);
      if(!item)continue;
      // A seen ID is only done when its text is unchanged. A changed text is
      // a late fragment or an edit and goes back through remember(), which
      // hands it to the worker for a queue update.
      if(seen.has(id)&&(!sentText.has(id)||sentText.get(id)===item.text))continue;
      const prior=changed.get(id);
      if(!prior||(!prior.item.text&&item.text)||(item.text&&item.author&&!prior.item.author))changed.set(id,{item,row});
    }
    for(const {item,row} of changed.values())remember(item,row);
  }
  function queueRows(){
    if(frameTimer!==null||frameId!==null)return;
    // A background tab can suspend animation frames; the timer is the fallback.
    if(typeof requestAnimationFrame==='function')frameId=requestAnimationFrame(drainRows);
    frameTimer=setTimeout(drainRows,16);
  }
  function stopWatching(){
    observer?.disconnect();discovery?.disconnect();watching=false;list=null;
    if(frameId!==null&&typeof cancelAnimationFrame==='function')cancelAnimationFrame(frameId);
    clearTimeout(frameTimer);frameId=frameTimer=null;dirtyRows.clear();
  }
  function attach(){
    stopWatching();
    if(!config?.enabled||!currentPage()||disposed)return;
    list=dom.messageList();
    if(!list){
      if(document.body){
        discovery=new MutationObserver(()=>{if(dom.messageList())attach();});
        discovery.observe(document.body,{childList:true,subtree:true});
      }
      return;
    }
    if(list.parentElement){
      discovery=new MutationObserver(()=>{if(!list?.isConnected||dom.messageList()!==list)attach();});
      discovery.observe(list.parentElement,{childList:true});
    }
    observer=new MutationObserver(mutations=>{
      for(const mutation of mutations){
        const parent=mutation.target.nodeType===Node.ELEMENT_NODE?mutation.target:mutation.target.parentElement;
        // Keep characterData only inside actual message content (Discord can
        // complete a fragmented message by editing an existing text node).
        const relevant='[id^="message-content-"], [id^="message-username-"], [class*="embed"], [data-testid="message-content"], [class*="messageContent"]';
        const inContent=parent?.closest(relevant);
        if(mutation.type==='characterData'&&!inContent)continue;
        const row=dom.rowFor(parent);
        if(row&&(inContent||row===parent||mutation.type==='attributes'))dirtyRows.add(row);
        for(const node of [...(mutation.addedNodes||[]),...(mutation.removedNodes||[])]){
          if(!(node instanceof Element))continue;
          const semantic=node.matches(relevant)||node.querySelector(relevant);
          if(row&&semantic)dirtyRows.add(row);
          if(semantic||node.matches(dom.ROWS+', [data-message-id]')||node.querySelector(dom.ROWS+', [data-message-id]'))
            for(const candidate of dom.candidates(node))dirtyRows.add(candidate);
        }
      }
      if(dirtyRows.size)queueRows();
    });
    observer.observe(list,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['id','data-list-item-id','data-message-id']});
    watching=true;scan();
  }
  function apply(state){
    if(disposed||!state||state.revision<revision)return;
    const changed=epoch!==state.session.epoch;
    config=state.config;epoch=state.session.epoch;startedAt=state.session.startedAt;revision=state.revision;
    seenBefore=state.seenBefore||0;
    if(changed){seen.clear();sentText.clear();extracted.clear();clearPending();}
    if(seen.size>15000)for(const id of seen)if(idTime(id)<=seenBefore)seen.delete(id);
    while(extracted.size>15000)extracted.delete(extracted.values().next().value);
    for(const id of [...state.seen,...state.session.baseline]){
      seen.add(id);const entry=pending.get(id);
      if(entry){clearTimeout(entry.timer);pending.delete(id);}
    }
    seenCursor=state.seenCursor??null;
    if(!config.enabled||!currentPage()){stopWatching();clearPending();}
    else if(changed||!watching||!list?.isConnected||dom.messageList()!==list)attach();
    // Stable heartbeat: no full extraction or re-scan.
  }
  function listener(message,_sender,sendResponse){
    if(message.type==='SOURCE_PING')sendResponse({version:VERSION});
    else if(message.type==='SOURCE_BASELINE')sendResponse({ids:dom.rows(dom.messageList()||document).map(x=>x.item.id),version:VERSION});
    else if(message.type==='SOURCE_APPLY'){apply(message.state);sendResponse({ok:true,version:VERSION});}
  }
  chrome.runtime.onMessage.addListener(listener);
  async function tick(){
    if(polling||disposed)return;
    polling=true;
    try{
      const root=dom.messageList(),metrics=dom.messageMetrics(root,extracted);
      const reply=await request({type:'SOURCE_HEARTBEAT',version:VERSION,url:location.href,hasMessageList:metrics.listFound,metrics,epoch,seenCursor});
      if(reply?.ok&&reply.state){
        apply(reply.state);
        for(const [id,entry] of pending)if(Date.now()-entry.lastAt>=SETTLE_MS)flush(id);
      }else stopWatching();
    }catch{
      stopWatching();seenCursor=null;
      if(!chrome.runtime?.id)dispose();else config=null;
    }finally{polling=false;}
  }
  function dispose(){
    disposed=true;stopWatching();clearInterval(heartbeat);clearPending();
    chrome.runtime.onMessage.removeListener(listener);
  }
  globalThis.__mdcSource={version:VERSION,dispose};
  tick();heartbeat=setInterval(tick,5000);
})();
