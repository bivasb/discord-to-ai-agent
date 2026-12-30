import {STORAGE_KEY, STORAGE_KEYS, STORAGE_SCHEMA, initialState, canonicalUrl, samePage, isDiscordSource, acceptMessage,
  formatMessage, addActivity, migrateState, repairQueue, VERSION, pruneQueue, reconcileReceipt, healthStatus} from './core.mjs';

let chain = Promise.resolve();
let loaded;
const serialize = fn => {
  const result = chain.then(fn, fn);
  chain = result.catch(() => {});
  return result;
};
const sections = ['config','queue','seen','journal'];
async function state() {
  if (!loaded) {
    loaded = (async () => {
      await chrome.storage.local.setAccessLevel({accessLevel:'TRUSTED_CONTEXTS'});
      const values = await chrome.storage.local.get([STORAGE_KEY,...Object.values(STORAGE_KEYS)]);
      const object = x => x !== null && typeof x === 'object' && !Array.isArray(x);
      const meta = values[STORAGE_KEYS.meta];
      // Split data is evidence of migration even if its metadata was lost.
      const hasSplit = Object.values(STORAGE_KEYS).some(key => Object.hasOwn(values,key) && values[key] !== undefined);
      const validMeta = object(meta) && meta.storageSchema === STORAGE_SCHEMA
        && Number.isSafeInteger(meta.revision) && meta.revision >= 0;
      const savedConfig = values[STORAGE_KEYS.config];
      const validConfig = object(savedConfig) && object(savedConfig.config) && object(savedConfig.config.target)
        && object(savedConfig.session) && Array.isArray(savedConfig.session.baseline)
        && typeof savedConfig.session.epoch === 'string' && Number.isFinite(savedConfig.session.startedAt);
      const validQueue = Array.isArray(values[STORAGE_KEYS.queue]);
      const validSeen = Array.isArray(values[STORAGE_KEYS.seen]);
      const validJournal = object(values[STORAGE_KEYS.journal]);
      const incomplete = hasSplit && !(validMeta && validConfig && validQueue && validSeen && validJournal);
      let result;
      if (incomplete) {
        const defaults = initialState();
        const legacy = object(values[STORAGE_KEY]) ? structuredClone(values[STORAGE_KEY]) : {};
        // Preserve every surviving split section. The legacy snapshot is only
        // used for sections that have actually gone missing.
        const base = {...defaults,...legacy,...(object(meta) ? meta : {})};
        const config = object(savedConfig?.config) ? savedConfig.config
          : object(legacy.config) ? legacy.config : {};
        base.config = {...defaults.config,...config,
          target:{...defaults.config.target,...(object(config.target) ? config.target : {})},
          enabled:false};
        const session = object(savedConfig?.session) ? savedConfig.session : legacy.session;
        base.session = object(session) && Array.isArray(session.baseline) && typeof session.epoch === 'string'
          && Number.isFinite(session.startedAt) ? session : defaults.session;
        base.queue = structuredClone(validQueue ? values[STORAGE_KEYS.queue]
          : Array.isArray(legacy.queue) ? legacy.queue : []);
        base.seen = validSeen ? values[STORAGE_KEYS.seen] : Array.isArray(legacy.seen) ? legacy.seen : [];
        base.journal = validJournal ? values[STORAGE_KEYS.journal] : object(legacy.journal) ? legacy.journal : {};
        base.activity = Array.isArray(base.activity) ? base.activity : [];
        base.revision = Number.isSafeInteger(meta?.revision) && meta.revision >= 0 ? meta.revision : 0;
        base.seenSerial = Number.isSafeInteger(base.seenSerial) ? base.seenSerial : base.seen.length;
        // A stale pending snapshot must not overrule a surviving Send receipt.
        // Only an exact attempt/destination match proves completion. All other
        // unfinished records need review, including after capture is restarted.
        for (const item of base.queue) {
          if (['submitted','skipped'].includes(item.status)) continue;
          const receipt = base.journal[item.id];
          if (receipt?.phase === 'submitted' && typeof receipt.attemptId === 'string' && receipt.attemptId
            && typeof receipt.target === 'string' && receipt.target && reconcileReceipt(item,receipt)) continue;
          item.status = 'review';
          item.note = 'Storage recovery: delivery history is incomplete. Check Muse before retrying.';
          item.nextAttemptAt = 0;
        }
        result = migrateState(base);
        result.config.enabled = false;
        result.sourceStatus = 'Relay storage was incomplete. Capture paused; review the recovered queue before sending.';
        addActivity(result,'Storage recovery: surviving sections retained; uncertain items held for review.','warning');
      } else {
        result = migrateState(hasSplit ? {...meta,...savedConfig,
          queue:values[STORAGE_KEYS.queue],seen:values[STORAGE_KEYS.seen],
          journal:values[STORAGE_KEYS.journal]} : values[STORAGE_KEY]);
      }
      await save(result,sections);
      // The legacy key is kept as the migration snapshot. It is the fallback
      // above if a split section is ever lost, and it keeps a downgrade to
      // the previous release from coming up empty.
      return result;
    })().catch(error => { loaded = undefined; throw error; });
  }
  return loaded;
}
async function save(value, changed = []) {
  const revision = (value.revision || 0) + 1;
  const {config,session,queue,seen,journal,...meta} = value;
  const payload = {[STORAGE_KEYS.meta]:{...meta,revision,storageSchema:STORAGE_SCHEMA}};
  if (changed.includes('config')) payload[STORAGE_KEYS.config] = {config,session};
  if (changed.includes('queue')) payload[STORAGE_KEYS.queue] = queue;
  if (changed.includes('seen')) payload[STORAGE_KEYS.seen] = seen;
  if (changed.includes('journal')) payload[STORAGE_KEYS.journal] = journal;
  await chrome.storage.local.set(payload);
  value.revision = revision;
}
async function commit(value, candidate, changed = sections) {
  await save(candidate,changed);
  Object.assign(value,candidate);
}
function snapshot(value, cursor = {}) {
  const end = value.seenSerial, start = end - value.seen.length;
  const delta = cursor.epoch === value.session.epoch && Number.isSafeInteger(cursor.seenCursor)
    && cursor.seenCursor >= start && cursor.seenCursor <= end;
  return {config:value.config, session:{epoch:value.session.epoch,startedAt:value.session.startedAt,
    baseline:delta ? [] : value.session.baseline}, seen:delta ? value.seen.slice(cursor.seenCursor-start) : value.seen,
    seenCursor:end, fullSeen:!delta, seenBefore:value.seenBefore || 0, revision:value.revision};
}
function isUi(sender) {
  return sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL('ui/'));
}
function requireUi(sender) { if (!isUi(sender)) throw new Error('This action is available only from the extension controls.'); }
function sourceSender(sender, value) {
  return sender.id === chrome.runtime.id && sender.tab?.id === value.config.source?.tabId && sender.frameId === 0;
}
function targetSender(sender, value) {
  return sender.id === chrome.runtime.id && sender.tab?.id === value.config.target?.tabId && sender.frameId === 0
    && samePage(sender.url, value.config.target.url);
}
async function ensureRole(role, endpoint) {
  const id = `mdc-${role}`;
  const matches = [new URL(endpoint.url).origin + '/*'];
  if (!await chrome.permissions.contains({origins: matches})) throw new Error('Grant access to this site using Connect first.');
  const existing = await chrome.scripting.getRegisteredContentScripts({ids:[id]});
  if (existing.length) await chrome.scripting.unregisterContentScripts({ids:[id]});
  await chrome.scripting.registerContentScripts([{id, matches, js:['dom.js', `${role}.js`], runAt:'document_idle', persistAcrossSessions:true}]);
  await chrome.scripting.executeScript({target:{tabId:endpoint.tabId}, files:['dom.js', `${role}.js`]});
}
async function pushSource(value) {
  if (!value.config.source) return;
  try {
    const reply = await withTimeout(chrome.tabs.sendMessage(value.config.source.tabId,{type:'SOURCE_APPLY',state:snapshot(value)}),2500);
    if (reply?.version !== VERSION) throw new Error('Outdated capture script.');
  }
  catch { value.sourceStatus = 'Discord tab unavailable. Reconnect it.'; await save(value); }
}
async function withTimeout(promise, ms) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Delivery timed out. Check Muse before retrying.')), ms);
    })]);
  } finally { clearTimeout(timer); }
}
async function ensureReceiver(role, endpoint) {
  const type = role === 'target' ? 'TARGET_PING' : 'SOURCE_PING';
  let existing;
  try { existing = await withTimeout(chrome.tabs.sendMessage(endpoint.tabId,{type}),2500); } catch { /* No receiver. */ }
  if (existing?.version === VERSION) return;
  if (existing?.version) throw new Error('Refresh the connected tab to remove the outdated receiver.');
  await ensureRole(role, endpoint);
  const ping = await withTimeout(chrome.tabs.sendMessage(endpoint.tabId, {type}), 2500);
  if (ping?.version !== VERSION) throw new Error(`The ${role === 'source' ? 'Discord' : 'Muse'} receiver is outdated. Refresh that tab and reconnect it.`);
}
// Keep state transactions serialized, but never hold that lock while Muse
// generates, mounts its composer, or acknowledges a send. New captures and
// settings changes can be saved even during a slow delivery.
let deliveryRunning = false;
let pumpTimer = null;
let pumpAt = Infinity;
function kick(delay = 0) {
  const at = Date.now() + delay;
  if (pumpTimer && pumpAt <= at) return;
  clearTimeout(pumpTimer);
  pumpAt = at;
  pumpTimer = setTimeout(() => {
    pumpTimer = null; pumpAt = Infinity;
    deliverNext().catch(error => console.warn('Muse relay:', error.message));
  }, delay);
}
async function reserve(manualMode, expectedId) {
  const value = await state();
  const mode = manualMode || value.config.mode;
  if (!manualMode && (!value.config.enabled || mode === 'queue')) {
    return {outcome:{status:'held', note:mode === 'queue' ? 'Queue only: click Send next to send a saved message to Muse.' : 'Automatic delivery is paused.'}};
  }
  const blocker = value.queue.find(x => ['review','staged','dispatching'].includes(x.status));
  const staged = blocker?.status === 'staged' && mode === 'send' && blocker.stagedText
    && samePage(blocker.stagedTarget,value.config.target?.url);
  if (staged && !Array.isArray(blocker.emptySignatures)) return {outcome:{id:blocker.id,status:'held',note:'This message was filled by an older version. Verify Muse, then mark complete or clear its draft and retry.'}};
  if (blocker && !staged) return {outcome:{id:blocker.id,status:'held',note:`A message is ${blocker.status}. Resolve it before sending another message.`}};
  const item = staged ? blocker : value.queue.find(x => x.status === 'pending');
  if (expectedId && item?.id !== expectedId) throw new Error('The next queued message changed. Check the queue and try again.');
  if (!item) return {outcome:{status:'empty',note:'There are no pending messages to send.'}};
  if (!manualMode && item.nextAttemptAt > Date.now()) {
    kick(item.nextAttemptAt - Date.now());
    return {outcome:{id:item.id,status:item.status,note:item.note}};
  }
  if (!value.config.target?.tabId) {
    const note = 'Connect the Muse tab before delivering.';
    if (item.note !== note) {
      const candidate = structuredClone(value);
      candidate.queue.find(x => x.id === item.id).note = note;
      await commit(value,candidate,['queue']);
    }
    return {outcome:{id:item.id,status:item.status,note}};
  }
  const candidate = {...value,queue:value.queue.map(x=>x===item?{...x}:x),activity:[...value.activity],journal:{...value.journal}};
  const reserved = candidate.queue.find(x => x.id === item.id);
  reserved.status = 'dispatching';
  addActivity(candidate,'Dispatching '+item.id,'info',{code:'delivery_started',id:item.id,mode});
  reserved.note = 'Delivering to the selected Muse thread.';
  const attemptId = crypto.randomUUID(), target = structuredClone(value.config.target);
  const text = staged ? item.stagedText : formatMessage(item,value.config.includeMetadata);
  Object.assign(reserved,{attemptId,deliveryTarget:target.url,deliveryText:text,deliveryResume:Boolean(staged),deliveryManual:Boolean(manualMode),deliveryMode:mode});
  candidate.journal[item.id] = {attemptId,target:target.url,phase:'reserved',at:Date.now()};
  await commit(value,candidate,['queue','journal']);
  return {id:item.id,attemptId,mode,manual:Boolean(manualMode),target,text,resumeStaged:Boolean(staged),emptySignatures:staged ? blocker.emptySignatures : []};
}
async function attempt(job) {
  // Failures before a DELIVER call cannot have submitted anything.
  let tab;
  try { tab = await chrome.tabs.get(job.target.tabId); }
  catch { return {status:'blocked',note:'Muse tab is closed. Reconnect it.'}; }
  if (!samePage(tab.url,job.target.url) || tab.discarded || tab.frozen) {
    return {status:'blocked',note:'Muse is on another page, frozen, or unloaded. Open the selected thread.'};
  }
  try { await ensureReceiver('target',job.target); }
  catch (error) { return {status:'blocked',note:`Cannot reach Muse: ${error.message}`}; }
  if (!job.manual) {
    const allowed = await serialize(async () => { const value = await state(); return value.config.enabled && value.config.mode === job.mode; });
    if (!allowed) return {status:'blocked',note:'Automatic delivery settings changed before Send.'};
  }
  try {
    const result = await withTimeout(chrome.tabs.sendMessage(job.target.tabId,{
      type:'DELIVER',id:job.id,attemptId:job.attemptId,text:job.text,mode:job.mode,manual:job.manual,target:job.target,version:VERSION,resumeStaged:job.resumeStaged,emptySignatures:job.emptySignatures
    }),18000);
    if (!result || !['submitted','staged','review','blocked'].includes(result.status)) {
      throw new Error('No valid delivery acknowledgment. Check Muse before retrying.');
    }
    return result;
  } catch (error) { return {status:'review',note:error.message}; }
}
async function finish(job, result) {
  const value = await state();
  const candidate = {...value,queue:value.queue.map(x=>x.id===job.id?{...x}:x),activity:[...value.activity],journal:{...value.journal}};
  const item = candidate.queue.find(x => x.id === job.id);
  if (item?.status !== 'dispatching') throw new Error('Delivery reservation changed unexpectedly.');
  const receipt = candidate.journal[job.id];
  if (receipt?.phase === 'submitted' || (result.status === 'review' && ['reserved','staged'].includes(receipt?.phase))) {
    if (reconcileReceipt(item,receipt)) result = {status:item.status==='pending'?'blocked':item.status,note:item.note,emptySignatures:item.emptySignatures};
  }
  item.status = result.status === 'blocked' ? (job.resumeStaged ? 'staged' : 'pending') : result.status;
  item.note = result.note || '';
  item.nextAttemptAt = result.status === 'staged' && job.mode === 'send' ? Date.now() + 5000 : result.status === 'blocked' ? Date.now() + 2000 : 0;
  if (result.status === 'staged') {
    item.stagedText = job.text;
    item.stagedTarget = job.target.url;
    item.emptySignatures = Array.isArray(result.emptySignatures) ? result.emptySignatures.filter(x=>typeof x==='string'&&x.length<=8000).slice(0,32) : [];
  } else if (item.status !== 'staged') {
    delete item.stagedText;
    delete item.stagedTarget;
    delete item.emptySignatures;
  }
  const diagnosticKey=job.id+':'+item.status+':'+item.note;
  if(candidate.lastDeliveryDiagnostic!==diagnosticKey){
    addActivity(candidate,'Delivery '+item.status+': '+job.id,item.status==='review'?'warning':'info',
      {code:'delivery_result',id:job.id,status:item.status,attemptId:job.attemptId,reason:item.note,mode:job.mode,latencyMs:Date.now()-item.capturedAt});
    candidate.lastDeliveryDiagnostic=diagnosticKey;
  }
  pruneQueue(candidate);
  // Retain the latest receipts for current queue IDs. Never discard an active attempt.
  const retained = new Set(candidate.queue.map(x=>x.id));
  for (const id of Object.keys(candidate.journal)) if (!retained.has(id)) delete candidate.journal[id];
  if (item.status==='pending'||(result.status==='blocked'&&receipt?.phase==='reserved')) delete candidate.journal[job.id];
  else if(item.status==='staged'&&candidate.journal[job.id]?.phase==='staged'){
    const {emptySignatures:_,...compact}=candidate.journal[job.id];candidate.journal[job.id]=compact;
  }
  if (item.status !== 'dispatching') { delete item.deliveryText; }
  try { await commit(value,candidate,['queue','journal']); }
  catch (error) {
    // The durable reservation still prevents a resend on worker restart.
    const live = value.queue.find(x => x.id === job.id);
    live.status = 'review';
    live.note = 'Could not save delivery result. Check Muse before retrying.';
    return {id:job.id,status:'review',note:live.note};
  }
  return {id:job.id,status:item.status,note:item.note};
}
async function deliverNext(manualMode = null, expectedId = null) {
  if (deliveryRunning) return {status:'held',note:'A delivery is already running. New Discord posts are still being saved.'};
  deliveryRunning = true;
  let outcome;
  try {
    const job = await serialize(() => reserve(manualMode,expectedId));
    if (job.outcome) return job.outcome;
    const result = await attempt(job);
    outcome = await serialize(() => finish(job,result));
    return outcome;
  } finally {
    deliveryRunning = false;
    // Keep draining automatically without waiting for another Discord post.
    if (outcome?.status === 'submitted') kick();
    if (outcome?.status === 'pending' || outcome?.status === 'staged') kick(2000);
    void watchdog();
  }
}

async function handle(message, sender) {
  const value = await state();
  switch (message.type) {
    case 'GET_STATE':
      requireUi(sender);
      return {state:{...structuredClone(value),health:healthDetail(value),healthHistory:[...healthHistory]}};
    case 'CONNECT': {
      requireUi(sender);
      const role = message.role;
      if (!['source', 'target'].includes(role)) throw new Error('Unknown tab role.');
      const tab = await chrome.tabs.get(message.tabId);
      const url = canonicalUrl(tab.url);
      if (!samePage(url, message.url)) throw new Error('The selected tab changed. Try connecting again.');
      if (role === 'source' && !isDiscordSource(url)) throw new Error('Open a specific Discord channel, then connect this tab.');
      const targetUrl = new URL(url);
      if (role === 'target' && !((targetUrl.hostname === 'muse.ai' && /^\/thread\/[^/]+\/?$/.test(targetUrl.pathname))
        || (['localhost', '127.0.0.1'].includes(targetUrl.hostname) && targetUrl.pathname.endsWith('/fixtures/muse.html')))) {
        throw new Error('Open the Muse thread you want to receive messages, then connect this tab.');
      }
      const other = role === 'source' ? value.config.target : value.config.source;
      if (other?.tabId === tab.id) throw new Error('Discord and Muse need separate tabs.');
      if (deliveryRunning) throw new Error('Wait for the current Muse delivery to finish before reconnecting.');
      const candidate = structuredClone(value);
      candidate.config.enabled = false;
      const endpoint = {tabId:tab.id, url, inputSelector:'', sendSelector:'', sendSignature:''};
      if (role === 'target' && samePage(value.config.target.url, url)) {
        endpoint.inputSelector = value.config.target.inputSelector;
        endpoint.sendSelector = value.config.target.sendSelector;
        endpoint.sendSignature = value.config.target.sendSignature || '';
      }
      await ensureReceiver(role,endpoint);
      // Register even if an already injected receiver responded, so reloads work.
      await ensureRole(role,endpoint);
      candidate.config[role] = endpoint;
      await commit(value,candidate,['config']);
      await pushSource(value);
      addActivity(value, `Connected ${role === 'source' ? 'Discord channel' : 'Muse thread'}. Capture is paused.`);
      await save(value);
      return {};
    }
    case 'SET_CONFIG': {
      requireUi(sender);
      const candidate = structuredClone(value);
      if ('mode' in message) {
        if (!['queue','fill','send'].includes(message.mode)) throw new Error('Invalid delivery mode.');
        candidate.config.mode = message.mode;
      }
      if ('includeMetadata' in message) candidate.config.includeMetadata = Boolean(message.includeMetadata);
      for (const key of ['filterAuthors','filterKeywords']) {
        if (!(key in message)) continue;
        const value = String(message[key] || '').trim();
        if (value.length > 2000) throw new Error('Filter is too long.');
        candidate.config[key]=value;
      }
      if ('notifyHealth' in message) candidate.config.notifyHealth=Boolean(message.notifyHealth);
      for (const key of ['inputSelector','sendSelector']) {
        if (!(key in message)) continue;
        const selector = String(message[key] || '').trim();
        if (selector.length > 2000) throw new Error('The selector is too long.');
        if (selector !== candidate.config.target[key]) candidate.config.target.sendSignature = '';
        candidate.config.target[key] = selector;
      }
      await commit(value,candidate,['config']);
      if ('filterAuthors' in message || 'filterKeywords' in message) await pushSource(value);
      // Neither a mode change nor a target selector needs to restart the source.
      return {};
    }
    case 'START': {
      requireUi(sender);
      if (!value.config.source?.tabId) throw new Error('Connect a Discord channel first.');
      const tab = await chrome.tabs.get(value.config.source.tabId);
      if (!samePage(tab.url, value.config.source.url)) throw new Error('Return to the connected Discord channel first.');
      await ensureReceiver('source',value.config.source);
      if (value.config.enabled) return {};
      const startedAt = Date.now();
      const baseline = await withTimeout(chrome.tabs.sendMessage(tab.id,{type:'SOURCE_BASELINE'}),2500);
      if (baseline?.version !== VERSION || !Array.isArray(baseline.ids)) throw new Error('Refresh Discord and reconnect the channel.');
      const candidate = structuredClone(value);
      candidate.session = {startedAt,epoch:crypto.randomUUID(),baseline:baseline.ids.slice(-5000)};
      candidate.config.enabled = true;
      candidate.sourceStatus = 'Watching new message text';
      candidate.sourceHeartbeatAt=0; candidate.sourceMetrics=null; candidate.sourceError='';
      addActivity(candidate,'Capture started. Existing messages were excluded.');
      await commit(value,candidate,['config']);
      await pushSource(value);
      return {};
    }
    case 'PAUSE': {
      requireUi(sender);
      const candidate = structuredClone(value);
      candidate.config.enabled = false;
      candidate.sourceStatus = 'Paused';
      addActivity(candidate,'Capture and automatic delivery paused.');
      await commit(value,candidate,['config']);
      await pushSource(value);
      return {};
    }
    case 'SOURCE_HEARTBEAT': {
      if (!sourceSender(sender, value)) throw new Error('Unconnected source tab.');
      if (message.version !== VERSION) throw new Error('Refresh Discord to update the capture script.');
      value.sourceHeartbeatAt = Date.now();
      value.sourceMetrics = message.metrics || null;
      value.sourceStatus = !samePage(message.url, value.config.source.url) ? 'Wrong channel: capture suspended'
        : !value.config.enabled ? 'Paused'
        : !message.hasMessageList ? 'Waiting for Discord message elements'
        : 'Watching new message text';
      return {state:snapshot(value,message)};
    }
    case 'SOURCE_DIAGNOSTIC': {
      if(!sourceSender(sender,value)||!samePage(sender.url,value.config.source.url)||message.version!==VERSION)
        throw new Error('Unconnected diagnostic source.');
      if(!['row_id_changed','transient_candidate_waiting','transient_candidate_dropped','provisional_id_waiting','confirmation_correlated'].includes(message.code))
        throw new Error('Unknown diagnostic event.');
      const candidate={...value,activity:[...value.activity]};
      addActivity(candidate,'Capture lifecycle: '+message.code,'info',{
        ...message,tabId:sender.tab.id});
      await save(candidate);
      Object.assign(value,candidate);
      return {};
    }
    case 'CAPTURE': {
      if (!sourceSender(sender, value) || !samePage(sender.url, value.config.source.url)) throw new Error('Message came from an unconnected channel.');
      if (message.version !== VERSION) throw new Error('Refresh Discord to update the capture script.');
      // Only publish accepted IDs to in-memory state after the durable write succeeds.
      // Otherwise a quota error could turn a retry into a false duplicate.
      const candidate = {...value,queue:[...value.queue],seen:[...value.seen],activity:[...value.activity]};
      const result = acceptMessage(candidate, message);
      const context={id:message.id,otherId:result.duplicateOf||result.similarTo,capture:message.capture,
        otherCapture:result.otherCapture,tabId:sender.tab.id,textLength:String(message.text||'').length,
        reason:result.reason,decision:result.decision,deltaMs:result.deltaMs};
      if(result.accepted)addActivity(candidate,result.updated?'Updated pending message '+message.id
        : result.message.status==='review'?'Possible repeated text held for review: '+message.id:'Captured '+message.id,
        result.message.status==='review'?'warning':'info',
        {...context,code:result.updated?'capture_updated':result.message.status==='review'?'ambiguous_repeat_held':'capture_saved',status:result.message.status});
      if(result.reason==='duplicate-content')addActivity(candidate,'Confirmed identity transition coalesced: '+message.id,
        'info',{...context,code:'identity_alias_coalesced'});
      if(result.reason==='duplicate')addActivity(candidate,'Known message ID ignored: '+message.id,
        'info',{...context,code:'same_id_ignored'});
      if (['text-too-long', 'queue-full', 'invalid-id'].includes(result.reason)) {
        addActivity(candidate, `Message rejected: ${result.reason}.`, 'warning');
      }
      if (!result.accepted && !['duplicate','duplicate-content','text-too-long','queue-full','invalid-id'].includes(result.reason)) return {result};
      candidate.sourceError = '';
      try { await save(candidate,result.accepted?['queue','seen']:result.reason==='duplicate-content'?['seen']:[]); value.sourceError=''; }
      catch (error) {
        value.sourceError = 'Local storage write failed';
        value.sourceStatus = 'Cannot save new messages: local storage is full or unavailable.';
        throw error;
      }
      Object.assign(value, candidate);
      return {result};
    }
    case 'DELIVERY_RECEIPT': {
      if (!targetSender(sender,value) || message.version !== VERSION) throw new Error('Unconnected or outdated destination.');
      const item = value.queue.find(x=>x.id===message.id);
      const receipt = value.journal[message.id];
      if (!item || item.status!=='dispatching' || !receipt || receipt.attemptId!==message.attemptId
        || item.attemptId!==message.attemptId || receipt.target!==sender.url) throw new Error('Delivery reservation is no longer active.');
      const valid = {reserved:['preparing'],preparing:['clicking','staged'],clicking:['submitted']};
      if (message.phase==='clicking' && !item.deliveryManual && (!value.config.enabled || value.config.mode!==item.deliveryMode)) throw new Error('Automatic delivery paused or changed before Send.');
      if (!valid[receipt.phase]?.includes(message.phase)) throw new Error('Invalid delivery journal transition.');
      const next = {...receipt,phase:message.phase,at:Date.now()};
      if (message.phase==='staged') next.emptySignatures=(Array.isArray(message.emptySignatures)?message.emptySignatures:[]).filter(x=>typeof x==='string'&&x.length<=8000).slice(0,32);
      const candidate={...value,journal:{...value.journal,[item.id]:next}};
      await commit(value,candidate,['journal']);
      return {};
    }
    case 'PICK': {
      requireUi(sender);
      if (deliveryRunning) throw new Error('Wait for the current delivery before selecting a control.');
      if (!['input', 'send'].includes(message.kind)) throw new Error('Unknown picker.');
      const target = value.config.target;
      if (!target.tabId) throw new Error('Connect Muse first.');
      const tab = await chrome.tabs.get(target.tabId);
      if (!samePage(tab.url, target.url)) throw new Error('Return to the connected Muse thread.');
      await ensureReceiver('target',target);
      const selection = await chrome.tabs.sendMessage(target.tabId, {type:'PICK', kind:message.kind,target});
      if (!selection?.ok) throw new Error(selection?.error || 'Could not start control selection. Refresh the destination tab.');
      await chrome.tabs.update(target.tabId, {active:true});
      if (Number.isInteger(tab.windowId)) await chrome.windows.update(tab.windowId, {focused:true});
      return {};
    }
    case 'CHECK_TARGET': {
      requireUi(sender);
      const target = value.config.target;
      if (!target?.tabId) throw new Error('Connect the Muse tab first.');
      const tab = await chrome.tabs.get(target.tabId);
      if (!samePage(tab.url, target.url)) throw new Error('Muse is on a different thread. Return to the connected thread or reconnect it.');
      if (tab.discarded || tab.frozen) throw new Error('Muse is frozen or unloaded. Open its tab, then check again.');
      await ensureReceiver('target',target);
      const result = await withTimeout(chrome.tabs.sendMessage(target.tabId, {type:'TARGET_INSPECT', target}), 2500);
      if (!result?.ok || !result.diagnostic) throw new Error(result?.error || 'Muse did not return connection details. Refresh its tab and reconnect.');
      return {diagnostic:result.diagnostic};
    }
    case 'PICK_RESULT': {
      if (!targetSender(sender, value)) throw new Error('Picker result came from another page.');
      if (!['input', 'send'].includes(message.kind) || typeof message.selector !== 'string' || message.selector.length > 2000) throw new Error('Invalid picker result.');
      const candidate = structuredClone(value);
      if (message.kind === 'send' && (typeof message.sendSignature !== 'string' || !message.sendSignature || message.sendSignature.length > 8000)) throw new Error('Select the actual Send control with text in the composer.');
      candidate.config.target[message.kind === 'input' ? 'inputSelector' : 'sendSelector'] = message.selector;
      candidate.config.target.sendSignature = message.kind === 'send' ? message.sendSignature : '';
      addActivity(candidate, `Selected Muse ${message.kind === 'input' ? 'message box' : 'Send button'}.`);
      await commit(value,candidate,['config']);
      return {};
    }
    case 'REPAIR_QUEUE': {
      requireUi(sender);
      const candidate = structuredClone(value);
      const count = repairQueue(candidate);
      addActivity(candidate,`Queue repair: ${count} duplicate(s) retired.`);
      await commit(value,candidate,['queue','seen']);
      return {count};
    }
    case 'SKIP_PENDING': {
      requireUi(sender);
      const candidate = structuredClone(value);
      let count = 0;
      for (const item of candidate.queue) {
        if (item.status !== 'pending') continue;
        item.status = 'skipped'; item.note = 'Pending backlog skipped by user.'; count++;
      }
      addActivity(candidate,`Skipped ${count} pending message(s).`);
      await commit(value,candidate,['queue']);
      return {count};
    }
    case 'ITEM_ACTION': {
      requireUi(sender);
      const candidate = structuredClone(value);
      const item = candidate.queue.find(x => x.id === message.id);
      if (!item) throw new Error('Message is no longer in the queue.');
      if (item.status === 'dispatching') throw new Error('Wait for the current delivery result.');
      if (['submitted','skipped'].includes(item.status)) throw new Error('This item is already complete.');
      if (message.action === 'complete') {
        if (!['review','staged'].includes(item.status)) throw new Error('Only staged or uncertain items can be marked complete.');
        item.status = 'submitted';
        item.note = 'Manually marked complete after checking Muse.';
      } else if (message.action === 'skip') {
        item.status = 'skipped'; item.note = 'Skipped by user.';
      } else if (message.action === 'retry') {
        if (!['review', 'staged'].includes(item.status)) throw new Error('Only staged or uncertain deliveries need a manual retry.');
        try { await withTimeout(chrome.tabs.sendMessage(value.config.target.tabId,{type:'FORGET_RECEIPT',id:item.id}),2500); } catch { /* Page may have reloaded. */ }
        item.status = 'pending'; item.nextAttemptAt = 0;
        item.note = 'Retry requested after user checked Muse.';
      } else throw new Error('Unknown action.');
      delete item.stagedText; delete item.stagedTarget; delete item.emptySignatures;
      delete candidate.journal[item.id];
      await commit(value,candidate,['queue','journal']);
      return {};
    }
    default: throw new Error('Unknown extension message.');
  }
}

let healthTimer=null,healthRunning=false,healthTabs={},lastHealth='';
let healthCheckedAt=0,badgeHealth=null,lastSourceProbe=null;
const healthHistory=[];
function healthDetail(value){
  return {...healthStatus(value,Date.now(),healthTabs),checkedAt:healthCheckedAt,
    heartbeatAgeMs:value.sourceHeartbeatAt?Date.now()-value.sourceHeartbeatAt:null,
    sourceProbeAt:healthTabs.sourceProbeAt||0,sourceProbeError:healthTabs.sourceProbeError||'',
    sourceAvailable:healthTabs.source??null,targetAvailable:healthTabs.target??null,
    sourceTabState:healthTabs.sourceTabState||'unchecked',targetTabState:healthTabs.targetTabState||'unchecked',
    sourceVisibility:healthTabs.sourceVisibility||value.sourceMetrics?.visibility||'unknown',
    lastBadge:badgeHealth};
}
const healthIcon='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAPklEQVR4nO3SMQoAIAwEwfzFxv/j/7S3DgmBOdh+iouz9u0sAADGAv4BAAAAAAAAlAOyApj7AYB2QFYA7YAHnZyP4QQ8UjAAAAAASUVORK5CYII=';
async function watchdog() {
  if(healthRunning)return;
  healthRunning=true;
  try {
    const value=await state(), conf=value.config;
    async function tabState(endpoint){
      if(!endpoint?.tabId)return 'not-connected';
      try{
        const tab=await chrome.tabs.get(endpoint.tabId);
        if(!samePage(tab.url,endpoint.url))return 'wrong-page';
        if(tab.discarded)return 'discarded';
        if(tab.frozen)return 'frozen';
        return 'available';
      }catch{return 'closed';}
    }
    if(conf.enabled){
      const [sourceTabState,targetTabState]=await Promise.all([
        tabState(conf.source),conf.mode==='send'?tabState(conf.target):'not-required']);
      healthTabs={source:sourceTabState==='available',target:targetTabState==='available'||targetTabState==='not-required',sourceTabState,targetTabState};
    }else healthTabs={};
    const current=value.config,now=Date.now();
    const cached=lastSourceProbe;
    if(current.enabled&&healthTabs.source&&cached&&cached.tabId===current.source.tabId
      &&cached.url===current.source.url&&cached.epoch===value.session.epoch&&now-cached.at<=10000)
      {healthTabs.sourceProbeAt=cached.at;healthTabs.sourceVisibility=cached.visibility;}
    if(current.enabled&&healthTabs.source&&now-Math.max(value.session.startedAt||0,value.sourceHeartbeatAt||0,healthTabs.sourceProbeAt||0)>10000){
      const endpoint={...current.source},sourceEpoch=value.session.epoch;
      try{
        const reply=await withTimeout(chrome.tabs.sendMessage(endpoint.tabId,{type:'SOURCE_HEALTH'}),1500);
        if(reply?.version===VERSION&&reply.url===endpoint.url&&reply.epoch===sourceEpoch&&reply.enabled&&reply.watching
          &&value.config.enabled&&value.config.source?.tabId===endpoint.tabId&&value.config.source?.url===endpoint.url&&value.session.epoch===sourceEpoch){
          lastSourceProbe={tabId:endpoint.tabId,url:endpoint.url,epoch:sourceEpoch,at:Date.now(),visibility:['visible','hidden'].includes(reply.visibility)?reply.visibility:'unknown'};
          healthTabs.sourceProbeAt=lastSourceProbe.at;healthTabs.sourceVisibility=lastSourceProbe.visibility;
        }else healthTabs.sourceProbeError='Receiver did not verify the connected active watcher.';
      }catch{healthTabs.sourceProbeError='Source receiver did not respond to a health probe.';}
    }
    healthCheckedAt=Date.now();
    const health=healthStatus(value,healthCheckedAt,healthTabs);
    const key=health.level+':'+health.label+':'+health.note;
    if(key!==lastHealth){
      await chrome.action?.setBadgeText({text:health.label});
      await chrome.action?.setBadgeBackgroundColor({color:{paused:'#64748b',ok:'#146f68',warning:'#d97706',error:'#b91c1c'}[health.level]});
      await chrome.action?.setTitle({title:'Discord to AI Agent · '+health.note});
      const was=lastHealth;
      lastHealth=key;
      badgeHealth={at:healthCheckedAt,level:health.level,label:health.label,note:health.note,
        heartbeatAgeMs:value.sourceHeartbeatAt?healthCheckedAt-value.sourceHeartbeatAt:null,
        sourceProbeAt:healthTabs.sourceProbeAt||0,sourceProbeError:healthTabs.sourceProbeError||'',
        sourceAvailable:healthTabs.source??null,targetAvailable:healthTabs.target??null,
        sourceTabState:healthTabs.sourceTabState||'unchecked',targetTabState:healthTabs.targetTabState||'unchecked',
        sourceVisibility:healthTabs.sourceVisibility||value.sourceMetrics?.visibility||'unknown'};
      healthHistory.unshift(badgeHealth);if(healthHistory.length>30)healthHistory.length=30;
      if(conf.notifyHealth&&['error','warning'].includes(health.level)&&!was.startsWith(health.level+':'+health.label+':'+health.note)
        && chrome.notifications && await chrome.permissions.contains({permissions:['notifications']})){
        await chrome.notifications.create('mdc-health',{type:'basic',iconUrl:healthIcon,title:'Discord relay needs attention',message:health.note});
      }
    }
  } catch(error){console.warn('Relay watchdog:',error.message);}
  finally{
    healthRunning=false;
    clearTimeout(healthTimer);
    healthTimer=setTimeout(watchdog,5000);
  }
}
chrome.runtime.onMessage.addListener((message,sender,sendResponse) => {
  const operation = message.type === 'DELIVER_NEXT'
    ? Promise.resolve().then(async () => {
      requireUi(sender);
      if (!['fill','send'].includes(message.mode)) throw new Error('Choose fill or send.');
      return {outcome:await deliverNext(message.mode,message.expectedId)};
    })
    : serialize(() => handle(message,sender));
  operation.then(result => {
    if (['CAPTURE','SET_CONFIG','START','ITEM_ACTION','SOURCE_HEARTBEAT','REPAIR_QUEUE','SKIP_PENDING'].includes(message.type)) {
      kick();
    }
    if(['CAPTURE','SET_CONFIG','START','PAUSE','ITEM_ACTION','SOURCE_HEARTBEAT','CONNECT','DELIVER_NEXT'].includes(message.type)) void watchdog();
    try { sendResponse({ok:true,...result}); } catch { /* The popup can close while saving. */ }
  }).catch(error => {
    try { sendResponse({ok:false,error:error.message}); } catch { /* Requesting page closed. */ }
  });
  return true;
});
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === 'mdc-delivery') { kick(); void watchdog(); }
});
async function setup() {
  await state();
  await chrome.alarms.create('mdc-delivery', {periodInMinutes:0.5});
  void watchdog();
}
chrome.runtime.onInstalled.addListener(() => serialize(setup).catch(() => {}));
chrome.runtime.onStartup.addListener(() => serialize(async () => {
  const value = await state();
  value.config.enabled = false;
  value.sourceStatus = 'Browser restarted. Reconnect tabs and start a new session.';
  await save(value,['config']);
  await setup();
}).catch(() => {}));

chrome.tabs.onUpdated?.addListener((_id,change)=>{if('discarded' in change || 'frozen' in change || 'url' in change)void watchdog();});
chrome.tabs.onRemoved?.addListener(()=>void watchdog());

chrome.tabs.onActivated?.addListener(()=>void watchdog());
