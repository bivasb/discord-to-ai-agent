(() => {
  const VERSION = '0.3.6';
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
  const sentText=new Map(),inFlight=new Map(),provisional=new Map();
  const fingerprint=item=>JSON.stringify([item.text,item.author||'']);
  const nodes=new WeakMap(),run=Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8);
  let nodeSequence=0;
  const notices=new Set();
  function emit(code,id,details={}){
    const key=code+':'+id+':'+(details.otherId||'')+':'+(details.reason||'');
    if(notices.has(key))return;
    notices.add(key);if(notices.size>2000)notices.delete(notices.values().next().value);
    request({type:'SOURCE_DIAGNOSTIC',version:VERSION,code,id,...details}).catch(()=>{});
  }
  function annotate(item,row){
    let previous=nodes.get(row);
    const capture={...dom.captureInfo(row),nodeKey:previous?.nodeKey||run+':'+(++nodeSequence),textLength:item.text.length};
    if(previous&&previous.id!==item.id){
      const old=pending.get(previous.id);
      if(old?.row===row){clearTimeout(old.timer);pending.delete(previous.id);}
      emit('row_id_changed',item.id,{otherId:previous.id,capture,otherCapture:previous.capture});
      if(previous.capture.state==='sending'&&previous.key===fingerprint(item)&&Math.abs(idTime(previous.id)-idTime(item.id))<=2000)
        item.aliasOf=previous.id;
    }else if(previous?.aliasOf)item.aliasOf=previous.aliasOf;
    item.capture=capture;
    nodes.set(row,{id:item.id,key:fingerprint(item),nodeKey:capture.nodeKey,capture,aliasOf:item.aliasOf});
    return item;
  }
  const request=payload=>chrome.runtime.sendMessage(payload);
  const currentPage=()=>config?.source?.url===location.href;
  const idTime=id=>Number((BigInt(id)>>22n)+1420070400000n);
  function correlateConfirmation(item,row){
    const now=Date.now();
    for(const [id,old] of provisional)if(now-old.at>30000)provisional.delete(id);
    if(item.capture.idShape==='timestamp-only'){
      if(!provisional.has(item.id))provisional.set(item.id,{item,row,at:now,confirmedId:null});
      return;
    }
    const author=dom.clean(item.author);
    if(!author||author==='Unknown author')return;
    for(const [id,old] of provisional){
      const delta=idTime(item.id)-idTime(id);
      if(old.confirmedId&&old.confirmedId!==item.id)continue;
      if(delta<0||delta>30000||old.item.text!==item.text||dom.clean(old.item.author)!==author)continue;
      // ID shape is only a suspicion. Require observed replacement/removal
      // of the old DOM representation as well as text+known author matching.
      if(old.row.isConnected&&old.row!==row)continue;
      old.confirmedId=item.id;
      item.aliasOf=id;
      Object.assign(item.capture,{confirmationOf:id,replacedNodeKey:old.item.capture.nodeKey,replacementObserved:true});
      const entry=pending.get(id);
      if(entry){clearTimeout(entry.timer);pending.delete(id);}
      seen.add(id);sentText.set(id,fingerprint(old.item));
      emit('confirmation_correlated',item.id,{otherId:id,capture:item.capture,otherCapture:old.item.capture,deltaMs:delta});
      break;
    }
  }
  function clearPending() {
    for(const entry of pending.values()) clearTimeout(entry.timer);
    pending.clear();
  }
  function schedule(id,entry) {
    clearTimeout(entry.timer);
    const now=Date.now();
    entry.timer=setTimeout(()=>flush(id),Math.min(
      Math.max(0,SETTLE_MS-(now-entry.lastAt)),Math.max(0,MAX_FRAGMENT_MS-(now-entry.firstAt))));
  }
  async function flush(id) {
    const entry=pending.get(id);
    if(!entry||inFlight.has(id)||!config?.enabled||!currentPage()||disposed)return;
    if(entry.row?.isConnected){
      const liveId=dom.rowIdentity(entry.row);
      if(!liveId){entry.timer=setTimeout(()=>flush(id),500);return;}
      if(liveId!==entry.item.id){
        pending.delete(id);
        const live=dom.extract(entry.row);
        if(live)remember(live,entry.row);
        return;
      }
    }
    if(entry.row?.isConnected)correlateConfirmation(entry.item,entry.row);
    const liveCapture=entry.row?.isConnected?dom.captureInfo(entry.row):entry.item.capture;
    if(liveCapture?.state==='sending'||liveCapture?.state==='failed'){
      if(!entry.row?.isConnected||liveCapture.state==='failed'){
        pending.delete(id);emit('transient_candidate_dropped',id,{capture:entry.item.capture,reason:liveCapture.state});
      }else{
        emit('transient_candidate_waiting',id,{capture:entry.item.capture,reason:'sending'});
        entry.timer=setTimeout(()=>flush(id),500);
      }
      return;
    }
    entry.item.capture={...entry.item.capture,...liveCapture,detached:!entry.row?.isConnected};
    const capturedEpoch=epoch;
    // Keep the acknowledged version separate from the latest observed version.
    // DOM changes during an await can replace pending without touching this request.
    pending.delete(id);
    const flight={item:entry.item,entry,epoch:capturedEpoch};
    inFlight.set(id,flight);
    let acknowledged=false;
    try {
      const reply=await request({type:'CAPTURE',...flight.item,epoch:capturedEpoch,version:VERSION});
      if(disposed||epoch!==capturedEpoch||inFlight.get(id)!==flight)return;
      if(!reply?.ok)throw new Error(reply?.error||'Could not save the message.');
      const reason=reply.result.reason;
      acknowledged=reply.result.accepted||['duplicate','duplicate-content','text-too-long','invalid-id','outside-session'].includes(reason);
      if(acknowledged){
        seen.add(id);sentText.set(id,fingerprint(flight.item));
        const latest=pending.get(id);
        if(latest&&fingerprint(latest.item)===fingerprint(flight.item)){
          clearTimeout(latest.timer);pending.delete(id);
        }
      }
    } catch { /* Keep the newest version for the heartbeat retry. */ }
    finally {
      if(inFlight.get(id)===flight){
        inFlight.delete(id);
        if(!disposed&&epoch===capturedEpoch&&(config===null||config.enabled&&currentPage())){
          if(!acknowledged&&!pending.has(id))pending.set(id,entry);
          const latest=pending.get(id);
          // Queue-full/storage failures use the existing heartbeat backoff.
          // Only a successful acknowledgment releases an immediate follow-up.
          if(acknowledged&&latest)schedule(id,latest);
        }
      }
    }
  }
  function remember(item,row) {
    item=annotate(item,row);
    correlateConfirmation(item,row);
    if(item.text)extracted.add(item.id);
    if(!config?.enabled||!currentPage()||idTime(item.id)<startedAt-1000||idTime(item.id)<=seenBefore)return;
    const old=pending.get(item.id),flight=inFlight.get(item.id),key=fingerprint(item);
    // Baseline IDs remain excluded, but an ID alone cannot acknowledge the
    // text/author version of a pending update.
    if(!old&&!flight&&seen.has(item.id)&&(!sentText.has(item.id)||sentText.get(item.id)===key))return;
    if(!item.text){
      if(old&&old.row===row){clearTimeout(old.timer);pending.delete(item.id);}
      return;
    }
    if(old&&fingerprint(old.item)===key)return;
    if(!old&&flight&&fingerprint(flight.item)===key)return;
    if(old)clearTimeout(old.timer);
    const now=Date.now(),entry={item,row,firstAt:old?.firstAt||now,lastAt:now};
    pending.set(item.id,entry);
    schedule(item.id,entry);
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
    observer.observe(list,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['id','data-list-item-id','data-message-id','class','aria-busy']});
    watching=true;scan();
  }
  function apply(state){
    if(disposed||!state||state.revision<revision)return;
    const changed=epoch!==state.session.epoch;
    config=state.config;epoch=state.session.epoch;startedAt=state.session.startedAt;revision=state.revision;
    seenBefore=state.seenBefore||0;
    if(changed){notices.clear();seen.clear();sentText.clear();inFlight.clear();provisional.clear();extracted.clear();clearPending();}
    if(seen.size>15000)for(const id of seen)if(idTime(id)<=seenBefore)seen.delete(id);
    while(extracted.size>15000)extracted.delete(extracted.values().next().value);
    // This sync acknowledges identity only. flush() owns version acknowledgments.
    for(const id of [...state.seen,...state.session.baseline])seen.add(id);
    seenCursor=state.seenCursor??null;
    if(!config.enabled||!currentPage()){stopWatching();clearPending();}
    else if(changed||!watching||!list?.isConnected||dom.messageList()!==list)attach();
    // Stable heartbeat: no full extraction or re-scan.
  }
  function listener(message,_sender,sendResponse){
    if(message.type==='SOURCE_PING')sendResponse({version:VERSION});
    else if(message.type==='SOURCE_HEALTH')sendResponse({version:VERSION,url:location.href,epoch,
      enabled:Boolean(config?.enabled),watching:Boolean(watching&&list?.isConnected&&dom.messageList()===list&&currentPage()),
      visibility:document.visibilityState||'unknown'});
    else if(message.type==='SOURCE_BASELINE')sendResponse({ids:dom.rows(dom.messageList()||document).map(x=>x.item.id),version:VERSION});
    else if(message.type==='SOURCE_APPLY'){apply(message.state);sendResponse({ok:true,version:VERSION});}
  }
  chrome.runtime.onMessage.addListener(listener);
  async function tick(){
    if(polling||disposed)return;
    polling=true;
    try{
      const root=dom.messageList(),metrics=dom.messageMetrics(root,extracted);
      const waiting=[...pending.values(),...[...inFlight.values()].map(x=>x.entry)];
      metrics.visibility=document.visibilityState||'unknown';
      metrics.pendingCandidates=waiting.length;
      metrics.oldestPendingMs=waiting.length?Date.now()-Math.min(...waiting.map(x=>x.firstAt)):0;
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
    disposed=true;stopWatching();clearInterval(heartbeat);clearPending();inFlight.clear();
    chrome.runtime.onMessage.removeListener(listener);
    document.removeEventListener?.('visibilitychange',visibleChanged);
  }
  const visibleChanged=()=>{void tick();};
  document.addEventListener?.('visibilitychange',visibleChanged);
  globalThis.__mdcSource={version:VERSION,dispose};
  tick();heartbeat=setInterval(tick,5000);
})();
