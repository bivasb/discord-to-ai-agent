import test from 'node:test';
import assert from 'node:assert/strict';
import {initialState,healthStatus} from '../extension/core.mjs';
const now=1800000000000;
function ready(){const s=initialState();s.config.enabled=true;s.config.mode='send';s.session.startedAt=now-1000;s.sourceHeartbeatAt=now-1000;s.sourceMetrics={listFound:true,visibleRows:2,identifiedRows:2};return s;}
test('watchdog warns on stale heartbeat after 10 seconds and discarded tab immediately',()=>{
  const s=ready();assert.equal(healthStatus(s,now).level,'ok');
  s.sourceHeartbeatAt=now-10001;s.session.startedAt=now-20000;
  assert.match(healthStatus(s,now).note,/heartbeat stale/);
  assert.match(healthStatus(ready(),now,{source:false}).note,/Discord tab/);
  assert.match(healthStatus(ready(),now,{target:false}).note,/Muse tab/);
});
test('watchdog identifies selector divergence, old queued items, and uncertain delivery',()=>{
  const s=ready();s.sourceMetrics.identifiedRows=1;assert.match(healthStatus(s,now).note,/extraction degraded/);
  s.sourceMetrics.identifiedRows=2;s.queue=[{status:'pending',capturedAt:now-10001}];assert.match(healthStatus(s,now).note,/waiting/);
  s.queue[0].status='review';assert.equal(healthStatus(s,now).level,'error');
  s.config.enabled=false;assert.equal(healthStatus(s,now).level,'paused');
});
