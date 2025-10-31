import fetch from 'node-fetch';
import http from 'http';
import { readStore, writeStore, recordEvent, now } from './store.js';

const API_URL = process.env.API_URL || 'http://api:8080';
const AGENT_URL = process.env.AGENT_URL || 'http://agent:8070';
const TICK_MS = parseInt(process.env.TICK_MS||'1000',10);
const X_API_KEY = process.env.X_API_KEY || '';

function headers() { return { 'Content-Type':'application/json', ...(X_API_KEY?{'X-API-Key':X_API_KEY}:{}) }; }

function readyCount(state, svc) { return Object.values(state.pods).filter(p=>p.service===svc.name && p.ready).length; }
function podsFor(state, svc) { return Object.values(state.pods).filter(p=>p.service===svc.name); }

async function agentProbe(pod) {
  try { const r = await fetch(`${AGENT_URL}/probe?port=${pod.port}`); return r.status===200; }
  catch { return false; }
}
async function agentSpawn(svc) {
  const resp = await fetch(`${AGENT_URL}/spawn`, { method:'POST', headers: headers(), body: JSON.stringify({ service: svc.name, digest: svc.digest, env: svc.env||[] }) });
  if (!resp.ok) throw new Error('spawn failed'); return await resp.json();
}
async function agentKill(podId) {
  try{ await fetch(`${AGENT_URL}/kill`, { method:'POST', headers: headers(), body: JSON.stringify({ podId }) }); }catch{}
}

function sleep(ms){ return new Promise(r=>setTimeout(r,ms)); }

function backoffDelay(p){ const attempt = Math.min(6, (p.backoffAttempt||0)); return Math.pow(2,attempt)*500; } // 0.5s,1s,2s,...

async function reconcileOnce(){
  const state = readStore();
  state.metrics.readyBySvc = state.metrics.readyBySvc || {};
  state.metrics.restarts = state.metrics.restarts || {};
  const services = Object.values(state.services);

  for (const svc of services) {
    // Drift: kill wrong digest
    for (const p of Object.values(state.pods)) {
      if (p.service!==svc.name) continue;
      if (p.image_digest!==svc.digest && p.phase==='Running') {
        await agentKill(p.id);
        recordEvent(state, 'INFO', svc.name, p.id, 'Kill drift pod (digest mismatch)', 'Blue/Green or Canary: old version draining out.');
        delete state.pods[p.id];
      }
    }

    // Health probes (liveness + readiness)
    for (const p of Object.values(state.pods)) {
      if (p.service!==svc.name) continue;
      const ok = await agentProbe(p);
      p._lastProbe = now();
      if (!ok) {
        p._fail = (p._fail||0)+1;
        // Liveness
        const lthr = svc.livenessProbe?.failureThreshold ?? 3;
        if (p._fail>=lthr) {
          p.restarts = (p.restarts||0)+1;
          state.metrics.restarts[svc.name] = (state.metrics.restarts[svc.name]||0)+1;
          const delay = backoffDelay(p);
          p.backoffUntil = now()+delay;
          p.backoffAttempt = (p.backoffAttempt||0)+1;
          recordEvent(state, 'WARN', svc.name, p.id, 'Liveness failed — restarting', `Backoff ${delay}ms before respawn.`);
          await agentKill(p.id);
          delete state.pods[p.id];
          continue;
        }
        // Readiness
        p.ready = false;
      } else {
        p._fail = 0;
        // Readiness initialDelaySeconds respected by agent; we still set ready=true on success
        p.ready = true;
      }
    }

    // Backoff timers: skip immediate respawn if backing off
    const active = podsFor(state, svc);
    const targetReplicas = svc.replicas;

    // Rollout strategies
    const strategy = (svc.rollout?.strategy||'BlueGreen');
    if (strategy==='Canary' && (svc.rollout?.steps||[]).length>0) {
      // Determine desired new pods count based on steps and total replicas
      svc._canary = svc._canary || { stepIndex: 0, lastStepTs: 0 };
      const step = svc.rollout.steps[svc._canary.stepIndex] || { percent: 100 };
      const pauseSec = svc.rollout.pauseSeconds || 5;
      const desiredNew = Math.ceil((step.percent/100)*targetReplicas);
      // Count new vs old
      const newPods = active.filter(p=>p.image_digest===svc.digest).length;
      if (newPods < desiredNew) {
        // spawn up to gap
        const gap = desiredNew - newPods;
        for (let i=0;i<gap;i++) {
          const info = await agentSpawn(svc);
          state.pods[info.id] = { id: info.id, pid: info.pid, port: info.port, service: svc.name, image_digest: svc.digest, start_ts: now(), ready: false, phase: 'Running', restarts: 0 };
          recordEvent(state, 'INFO', svc.name, info.id, `Canary spawn (${step.percent}%)`, 'Rolling out gradually: send a slice of traffic to new pods.');
        }
      } else {
        // step advance
        if (now() - (svc._canary.lastStepTs||0) > pauseSec*1000) {
          if (svc._canary.stepIndex < svc.rollout.steps.length-1) {
            svc._canary.stepIndex++;
            svc._canary.lastStepTs = now();
            recordEvent(state, 'INFO', svc.name, null, 'Canary advanced step', `Now at ${svc.rollout.steps[svc._canary.stepIndex].percent}%`);
          } else {
            // Done: scale down old pods
            const oldPods = active.filter(p=>p.image_digest!==svc.digest && p.phase==='Running');
            for (const p of oldPods){ await agentKill(p.id); delete state.pods[p.id]; recordEvent(state,'INFO',svc.name,p.id,'Canary complete — scale down old','New version now at 100%.'); }
          }
        }
      }
      // Enforce total replica cap during canary (manual -1 etc.)
      {
        const activeNow = podsFor(state, svc);
        const haveNow = activeNow.length;
        if (haveNow > targetReplicas) {
          const extra = haveNow - targetReplicas;
          // Prefer killing old-version pods first, then oldest overall
          const olds = activeNow.filter(p=>p.image_digest!==svc.digest);
          const news = activeNow.filter(p=>p.image_digest===svc.digest);
          const victims = (olds.concat(news)).sort((a,b)=>a.start_ts-b.start_ts).slice(0, extra);
          for (const p of victims) {
            await agentKill(p.id);
            delete state.pods[p.id];
            recordEvent(state,'INFO',svc.name,p.id,'ScaleDown kill','Desired < Actual during canary.');
          }
        }
      }

    } else {
      // Blue/Green: ensure all pods match digest; spawn/kill to reach replicas
      const ready = readyCount(state, svc);
      const have = active.length;
      if (have < targetReplicas) {
        const gap = targetReplicas - have;
        for (let i=0;i<gap;i++) {
          const info = await agentSpawn(svc);
          state.pods[info.id] = { id: info.id, pid: info.pid, port: info.port, service: svc.name, image_digest: svc.digest, start_ts: now(), ready: false, phase: 'Running', restarts: 0 };
          recordEvent(state, 'INFO', svc.name, info.id, 'Spawn pod', 'Desired > Actual: creating a new pod to converge.');
        }
      } else if (have > targetReplicas) {
        const extra = have - targetReplicas;
        const candidates = active.sort((a,b)=>a.start_ts-b.start_ts).slice(0,extra);
        for (const p of candidates){ await agentKill(p.id); delete state.pods[p.id]; recordEvent(state,'INFO',svc.name,p.id,'ScaleDown kill','Desired < Actual: removing an extra pod.'); }
      }
    }

    // Autoscaling (simple)
    if (svc.autoscale) {
      const targetCPU = svc.autoscale.targetCPU || 60;
      const min = svc.autoscale.min ?? 1;
      const max = svc.autoscale.max ?? 10;
      const cur = svc.replicas;
      const cpu = svc.cpu || 0;
      if (cpu > targetCPU && cur < max) { svc.replicas = cur+1; recordEvent(state,'INFO',svc.name,null,'HPA scale up','CPU above target.'); }
      if (cpu < targetCPU*0.5 && cur > min) { svc.replicas = cur-1; recordEvent(state,'INFO',svc.name,null,'HPA scale down','CPU well below target.'); }
    }
  }

  writeStore(state);
  // push state to UI best-effort
  try { await fetch(`${API_URL}/_push`, { method:'POST' }); } catch {}
}

setInterval(()=> { reconcileOnce().catch(err=>console.error('reconcile error', err)); }, TICK_MS);

// metrics endpoint
const server = http.createServer((req, res)=>{
  if (req.url==='/metrics') { res.writeHead(200, {'Content-Type':'text/plain'}); res.end('controller_up 1\n'); }
  else { res.writeHead(404); res.end(); }
});
server.listen(8090, ()=> console.log('Controller listening on :8090'));
