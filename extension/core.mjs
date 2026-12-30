export const STORAGE_KEY = "museDiscordComms";
export const DEFAULT_THREAD = "";
export const MAX_TEXT = 16000;
export const MAX_QUEUE = 500;
export const MAX_SEEN = 10000;
export const VERSION = "0.3.6";
export const DUPLICATE_WINDOW_MS = 2000;
export const DISCORD_EPOCH = 1420070400000n;

export function initialState() {
  return {
    version: 2,
    extensionVersion: VERSION,
    revision: 0,
    duplicatesSuppressed: 0,
    seenBefore: 0,
    config: {
      enabled: false,
      mode: "queue",
      source: null,
      target: {url: DEFAULT_THREAD, provider: null, tabId: null, inputSelector: "", sendSelector: "", sendSignature: ""},
      includeMetadata: true
    },
    session: {startedAt: 0, epoch: "", baseline: []},
    queue: [],
    seen: [],
    activity: [],
    sourceStatus: "Not connected",
    lastCaptureAt: 0,
    sourceHeartbeatAt: 0
  };
}

export function canonicalUrl(value) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error("Use an HTTPS page or a localhost test page.");
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(url.hostname)) {
    throw new Error("HTTP is supported only for localhost tests.");
  }
  if (url.username || url.password) throw new Error("URLs containing credentials are not supported.");
  return url.href;
}

export function samePage(a, b) {
  try { return canonicalUrl(a) === canonicalUrl(b); } catch { return false; }
}

export function isDiscordSource(value) {
  try {
    const u = new URL(value);
    return (u.protocol === "https:" && ['discord.com', 'ptb.discord.com', 'canary.discord.com'].includes(u.hostname)
      && /^\/channels\/(?:\d+|@me)\/\d+\/?$/.test(u.pathname))
      || (['localhost', '127.0.0.1'].includes(u.hostname) && u.pathname.endsWith('/fixtures/discord.html'));
  } catch { return false; }
}

// Only explicit, existing conversations may receive forwarded messages.
export function targetProvider(value) {
  try {
    const u = new URL(canonicalUrl(value));
    if (['localhost','127.0.0.1'].includes(u.hostname)) {
      const fixture = u.pathname.match(/^\/fixtures\/(muse|chatgpt|claude|grok)\.html$/);
      return fixture?.[1] || null;
    }
    if (u.protocol !== 'https:' || u.port) return null;
    if (u.hostname === 'muse.ai' && /^\/thread\/[^/]+\/?$/.test(u.pathname)) return 'muse';
    if (['chatgpt.com','chat.openai.com'].includes(u.hostname) &&
        /^\/(?:g\/[^/]+\/)?c\/[A-Za-z0-9_-]+\/?$/.test(u.pathname)) return 'chatgpt';
    if (u.hostname === 'claude.ai' && /^\/chat\/[A-Za-z0-9_-]+\/?$/.test(u.pathname)) return 'claude';
    if (u.hostname === 'grok.com' && /^\/(?:chat|c)\/[A-Za-z0-9_-]+\/?$/.test(u.pathname)) return 'grok';
    return null;
  } catch { return null; }
}
export const providerName = provider => ({muse:'Muse',chatgpt:'ChatGPT',claude:'Claude',grok:'Grok'}[provider] || 'AI chat');

export function snowflakeTime(id) {
  if (!/^\d{15,22}$/.test(String(id))) return NaN;
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

export function cleanText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{4,}/g, '\n\n\n').trim();
}

export function captureEvidence(value) {
  if(!value||typeof value!=='object')return null;
  const out={};
  for(const key of ['rowId','listItemId','nodeKey','state','tag','strategy','authorMethod','idShape','confirmationOf','replacedNodeKey'])
    if(typeof value[key]==='string')out[key]=value[key].slice(0,180);
  out.bodyIds=Array.isArray(value.bodyIds)?value.bodyIds.filter(x=>typeof x==='string').slice(0,4).map(x=>x.slice(0,180)):[];
  out.detached=value.detached===true;
  out.replacementObserved=value.replacementObserved===true;
  if(Number.isInteger(value.textLength))out.textLength=Math.max(0,Math.min(MAX_TEXT+1,value.textLength));
  return out;
}
export function addActivity(state, text, level = 'info', event={}) {
  const details={};
  for(const key of ['id','otherId','reason','decision','attemptId','status','mode','error'])
    if(typeof event[key]==='string')details[key]=event[key].slice(0,240);
  for(const key of ['deltaMs','tabId','textLength','latencyMs'])
    if(Number.isFinite(event[key]))details[key]=event[key];
  for(const key of ['capture','otherCapture'])if(event[key])details[key]=captureEvidence(event[key]);
  state.eventSerial=(state.eventSerial||0)+1;
  state.activity.unshift({at:Date.now(),seq:state.eventSerial,text,level,
    code:typeof event.code==='string'?event.code.slice(0,80):'activity',details});
  state.activity=state.activity.slice(0,200);
}
function provenAlias(a,b) {
  if(b.aliasOf!==a.id)return false;
  if(a.capture?.nodeKey&&b.capture?.nodeKey===a.capture.nodeKey&&duplicateContent(a,b))return true;
  const aa=knownAuthor(a.author),ba=knownAuthor(b.author),delta=b.createdAt-a.createdAt;
  return Boolean(a.capture?.idShape==='timestamp-only'&&b.capture?.idShape==='snowflake'
    && b.capture.confirmationOf===a.id&&b.capture.replacedNodeKey===a.capture.nodeKey&&b.capture.replacementObserved
    && a.capture.nodeKey&&aa&&aa===ba&&cleanText(a.text)===cleanText(b.text)
    && channelKey(a.sourceUrl)===channelKey(b.sourceUrl)&&delta>=0&&delta<=30000);
}
function independentRows(a,b) {
  const stable=x=>x.capture?.state==='settled'&&x.capture.idShape!=='timestamp-only'&&!x.capture.detached
    && x.capture.bodyIds?.includes('message-content-'+x.id);
  return stable(a)&&stable(b)&&a.capture.nodeKey&&b.capture.nodeKey&&a.capture.nodeKey!==b.capture.nodeKey;
}

// The snowflake is authoritative. A short secondary text check catches
// optimistic/alternate DOM identities and legacy captures. Distinct known
// authors and messages outside the two-second window remain independent.
function channelKey(value) {
  try {
    const url = new URL(value);
    return /^(discord\.com|ptb\.discord\.com|canary\.discord\.com)$/.test(url.hostname)
      ? url.pathname.replace(/\/$/, '') : url.href;
  } catch { return String(value ?? ''); }
}
function knownAuthor(value) {
  const author = cleanText(value);
  return author && author !== 'Unknown author' ? author : '';
}
export function duplicateContent(a, b) {
  const aa = knownAuthor(a.author), ba = knownAuthor(b.author);
  return Boolean(a.text && b.text && cleanText(a.text) === cleanText(b.text)
    && channelKey(a.sourceUrl) === channelKey(b.sourceUrl)
    && Math.abs(a.createdAt - b.createdAt) <= DUPLICATE_WINDOW_MS
    && (!aa || !ba || aa === ba));
}
function rememberId(state, id) {
  if (!state.seen.includes(id)) state.seen.push(id);
  if (state.seen.length > MAX_SEEN) {
    const removed = state.seen.splice(0,state.seen.length-MAX_SEEN);
    for (const old of removed) {
      const time = snowflakeTime(old);
      if (Number.isFinite(time)) state.seenBefore = Math.max(state.seenBefore || 0,time);
    }
  }
}
export function pruneQueue(state) {
  const completed = state.queue.filter(x => ['submitted', 'skipped'].includes(x.status));
  const keep = new Set(completed.slice(-100).map(x => x.id));
  state.queue = state.queue.filter(x => !['submitted', 'skipped'].includes(x.status) || keep.has(x.id));
}
// Repair existing queues before any delivery. Preserve every distinct
// submitted/uncertain item and never turn a possible send into a retry.
// Pending aliases of one another or of an already sent item are retired.
export function repairQueue(state) {
  let repaired = 0;
  const priority = {review:5, dispatching:5, staged:4, submitted:3, pending:2, skipped:1};
  const exact = new Map();
  for (const item of state.queue) {
    const prior = exact.get(item.id);
    if (prior) repaired++;
    if (!prior || priority[item.status] > priority[prior.status]) exact.set(item.id, item);
  }
  state.queue = [...exact.values()];
  const retained = state.queue.filter(x => ['submitted','staged','review','dispatching'].includes(x.status));
  for (const item of state.queue) {
    rememberId(state, item.id);
    if (item.status !== 'pending') continue;
    const prior = retained.find(x => provenAlias(x,item));
    if (prior) {
      item.status = 'skipped';
      item.note = `Duplicate of ${prior.id}; suppressed during queue repair.`;
      item.nextAttemptAt = 0;
      repaired++;
    } else retained.push(item);
  }
  state.duplicatesSuppressed = (state.duplicatesSuppressed || 0) + repaired;
  return repaired;
}
export function migrateState(value) {
  const state = value || initialState();
  recoverInterrupted(state);
  if (state.version !== 2) {
    state.version = 2;
    state.revision = 0;
    state.duplicatesSuppressed = 0;
    state.seenBefore = 0;
    const count = repairQueue(state);
    state.config.enabled = false; // Do not replay a legacy backlog on upgrade.
    state.sourceStatus = 'Updated. Reconnect both tabs and start capture.';
    addActivity(state, `Queue audit: ${count} duplicate(s) retired. Delivery mode preserved; capture paused for upgrade.`);
  }
  // Preserve the queue, mode, and Muse calibration on a version upgrade.
  // Do not automatically resume sending until the user reconnects.
  if (state.extensionVersion !== VERSION) {
    state.extensionVersion = VERSION;
    state.config.enabled = false;
    state.config.target.provider = targetProvider(state.config.target.url);
    state.sourceStatus = 'Updated. Refresh and reconnect both tabs, then start capture.';
    addActivity(state,'Extension updated; automatic delivery paused.');
  }
  return state;
}

export function acceptMessage(state, raw, now = Date.now()) {
  if (!state.config.enabled) return {accepted: false, reason: 'paused'};
  if (raw.epoch !== state.session.epoch) return {accepted: false, reason: 'old-session'};
  const id = String(raw.id ?? '');
  const createdAt = snowflakeTime(id);
  if (!Number.isFinite(createdAt)) return {accepted: false, reason: 'invalid-id'};
  if (createdAt < state.session.startedAt - 1000 || createdAt > now + 30000) {
    return {accepted: false, reason: 'outside-session'};
  }
  const text = cleanText(raw.text);
  if (!text) return {accepted: false, reason: 'no-text'};
  if (text.length > MAX_TEXT) return {accepted: false, reason: 'text-too-long'};
  // A message still waiting in the queue has not been delivered anywhere.
  // If Discord finishes rendering it (a late embed, a second fragment) or the
  // author edits it, update the saved copy instead of discarding the complete
  // text as a duplicate. Anything already dispatching, staged, submitted or
  // skipped is final and stays a duplicate.
  const waitingIndex = state.queue.findIndex(x => x.id === id && x.status === 'pending');
  if (waitingIndex !== -1) {
    const waiting = {...state.queue[waitingIndex]};
    const author = cleanText(raw.author).slice(0, 200) || 'Unknown author';
    if (waiting.text === text && waiting.author === author) return {accepted: false, reason: 'duplicate'};
    waiting.text = text;
    waiting.author = author;
    waiting.capturedAt = now;
    if(raw.capture)waiting.capture=captureEvidence(raw.capture);
    state.queue[waitingIndex] = waiting;
    return {accepted: true, updated: true, message: waiting};
  }
  if (createdAt <= (state.seenBefore || 0) || state.session.baseline.includes(id) || state.seen.includes(id) || state.queue.some(x => x.id === id)) return {accepted: false, reason: 'duplicate'};
  const message = {
    id, text, author: cleanText(raw.author).slice(0, 200) || 'Unknown author',
    createdAt, capturedAt: now, sourceUrl: state.config.source.url,
    status: 'pending', note: '', nextAttemptAt: 0
  };
  if(raw.capture)message.capture=captureEvidence(raw.capture);
  if(typeof raw.aliasOf==='string')message.aliasOf=raw.aliasOf;
  const similar=state.queue.find(item=>!item.note?.startsWith('Duplicate of ')&&duplicateContent(item,message));
  const alias=state.queue.find(item=>provenAlias(item,message));
  if(alias){
    rememberId(state,id);
    state.duplicatesSuppressed++;
    return {accepted:false,reason:'duplicate-content',duplicateOf:alias.id,
      decision:alias.capture?.nodeKey===message.capture?.nodeKey?'same-row-id-transition':'provisional-confirmation',otherCapture:alias.capture,deltaMs:createdAt-alias.createdAt};
  }
  if(similar&&!independentRows(similar,message)){
    // Text similarity alone cannot prove identity. Keep the candidate visible
    // instead of silently losing a real repeated post or risking a second send.
    message.status='review';
    message.note='Same text under a different ID; identity is unverified. Check Discord and the destination before retrying.';
    message.similarTo=similar.id;
  }
  const unfinished = state.queue.filter(x => !['submitted', 'skipped'].includes(x.status));
  if (unfinished.length >= MAX_QUEUE) return {accepted:false, reason:'queue-full'};
  state.queue.push(message);
  rememberId(state, id);
  if(message.aliasOf&&message.capture?.confirmationOf===message.aliasOf&&message.capture.replacementObserved
    && message.capture.replacedNodeKey&&message.capture.idShape==='snowflake'
    && /^\d{15,22}$/.test(message.aliasOf)&&(BigInt(message.aliasOf)&4194303n)===0n
    && (BigInt(id)&4194303n)!==0n && knownAuthor(message.author)
    && createdAt>=snowflakeTime(message.aliasOf)&&createdAt-snowflakeTime(message.aliasOf)<=30000)
    rememberId(state,message.aliasOf);
  pruneQueue(state);
  state.lastCaptureAt = now;
  return {accepted: true, message,similarTo:similar?.id,otherCapture:similar?.capture,deltaMs:similar?createdAt-similar.createdAt:undefined,decision:similar?(message.status==='review'?'ambiguous-repeat-held':'distinct-rows-preserved'):'new-id'};
}

export function formatMessage(item, includeMetadata) {
  if (!includeMetadata) return item.text;
  return [
    'Discord message',
    `Author: ${item.author}`,
    `Posted: ${new Date(item.createdAt).toISOString()}`,
    `Source: ${item.sourceUrl}/${item.id}`,
    '', item.text
  ].join('\n');
}

export function recoverInterrupted(state) {
  for (const item of state.queue) {
    if (item.status === 'dispatching') {
      item.status = 'review';
      item.note = 'Browser worker restarted during delivery. Check the destination chat before retrying.';
    }
  }
  return state;
}

export function healthStatus(state, now=Date.now(), tabs={}) {
  if(!state.config.enabled)return {level:'paused',label:'OFF',note:'Capture paused'};
  const since=Math.max(state.session.startedAt||0,state.sourceHeartbeatAt||0,tabs.sourceProbeAt||0);
  if(state.sourceError)return {level:'error',label:'!',note:'Local storage write failed; capture may be delayed.'};
  if(tabs.source===false)return {level:'error',label:'!',note:'Discord tab is closed, discarded, frozen, or on another channel.'};
  if(now-since>10000)return {level:'error',label:'!',note:'Discord heartbeat stale (>10 seconds). Open the selected channel.'};
  const metrics=state.sourceMetrics;
  if(metrics?.oldestPendingMs>10000)return {level:'warning',label:'!',note:'A capture candidate has been waiting over 10 seconds; inspect capture diagnostics.'};
  if(metrics&&!metrics.listFound)return {level:'warning',label:'!',note:'Discord message list not found. Open the connected channel.'};
  const unreadable=metrics?(metrics.unidentifiedMessageRows??Math.max(0,metrics.visibleRows-metrics.identifiedRows)):0;
  if(unreadable>0)return {level:'warning',label:'!',note:'Discord extraction degraded: '+unreadable+' message identity row(s) unreadable. Export diagnostics.'};
  if(state.config.mode==='send'){
    const item=state.queue.find(x=>!['submitted','skipped'].includes(x.status));
    if(item?.status==='review')return {level:'error',label:'!',note:'A delivery needs review; later messages are held.'};
    if(tabs.target===false)return {level:'error',label:'!',note:'Muse tab is closed, discarded, frozen, or on another thread.'};
    if(item && now-(item.capturedAt||item.createdAt||now)>10000)return {level:'warning',label:'!',note:'A queued message has been waiting over 10 seconds.'};
  }
  const pending=state.queue.filter(x=>!['submitted','skipped'].includes(x.status)).length;
  return {level:'ok',label:pending?String(Math.min(99,pending)):'ON',note:pending?pending+' queued message(s)':'Capture healthy'};
}
