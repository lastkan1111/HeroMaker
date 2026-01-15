/* opt_runtime.js (OPT30 - Scale complete: superset runtime, Option B)
   Includes:
   - RAF dt clamp (OPT24+)
   - FPS meter (no UI)
   - Net message burst queue + budget drain (OPT27 idea)
   - Host periodic mobs publish + remote rabbits mirror (OPT28 fix)
   - Large-horde per-entity slicing (OPT29)
   - Apply-stage throttling for common net apply functions (new in OPT30)
   External-only: no inline edits.
*/
(() => {
  'use strict';

  const CFG = window.__OPT_CFG = window.__OPT_CFG || {};
  Object.assign(CFG, {
    // dt clamp
    maxDtMs: CFG.maxDtMs ?? 50,

    // FPS thresholds
    lowFps: CFG.lowFps ?? 45,
    veryLowFps: CFG.veryLowFps ?? 30,

    // budgets (ms per frame)
    schedBudgetMs: CFG.schedBudgetMs ?? 4.5,
    lowFpsSchedBudgetMs: CFG.lowFpsSchedBudgetMs ?? 2.5,

    netBudgetMs: CFG.netBudgetMs ?? 1.2,
    lowFpsNetBudgetMs: CFG.lowFpsNetBudgetMs ?? 0.7,
    maxQueuedNetMessages: CFG.maxQueuedNetMessages ?? 320,

    // host publish
    hostPublishEveryMs: CFG.hostPublishEveryMs ?? 200, // 5Hz
    maxRemoteMobs: CFG.maxRemoteMobs ?? 220,

    // per-entity slicing
    slicesNormal: CFG.slicesNormal ?? 3,
    slicesLowFps: CFG.slicesLowFps ?? 4,
    slicesVeryLowFps: CFG.slicesVeryLowFps ?? 6,
    maxSliceLen: CFG.maxSliceLen ?? 220,

    // apply throttling (net snapshot apply)
    applyMaxPerFrame: CFG.applyMaxPerFrame ?? 2,      // max apply calls per frame
    applyLowFpsMaxPerFrame: CFG.applyLowFpsMaxPerFrame ?? 1,
  });

  const now = () => (performance && performance.now ? performance.now() : Date.now());
  window.__OPT = window.__OPT || {};
  window.__OPT.cfg = CFG;

  // === FPS meter (no UI) ===
  let fps = 60, _last = now(), frames = 0, acc = 0;
  function fpsLoop(){
    const t = now();
    const dt = t - _last; _last = t;
    frames++; acc += dt;
    if (acc >= 1000){
      fps = Math.round((frames * 1000) / acc);
      frames = 0; acc = 0;
      window.__OPT.fps = fps;
    }
    requestAnimationFrame(fpsLoop);
  }
  requestAnimationFrame(fpsLoop);

  // === RAF dt clamp ===
  const _raf = window.requestAnimationFrame ? window.requestAnimationFrame.bind(window) : null;
  if (_raf){
    let lastDelivered = 0;
    window.requestAnimationFrame = function(cb){
      return _raf(function(ts){
        if (!Number.isFinite(ts)) ts = now();
        if (lastDelivered === 0) lastDelivered = ts;
        const maxStep = Math.max(1, +CFG.maxDtMs || 50);
        const safeTs = Math.min(ts, lastDelivered + maxStep);
        window.__OPT.dtMs = safeTs - lastDelivered;
        lastDelivered = safeTs;
        return cb(safeTs);
      });
    };
  }

  // === Cooperative Scheduler ===
  const Scheduler = window.__OPT.scheduler || {
    tasks: [],
    add(name, fn){
      const t = { name, fn, enabled:true };
      this.tasks.push(t);
      return t;
    },
    run(budgetMs){
      const start = now();
      for (const t of this.tasks){
        if (!t.enabled) continue;
        if ((now() - start) >= budgetMs) return;
        try{ t.fn(); }catch(_){}
      }
    }
  };
  window.__OPT.scheduler = Scheduler;

  // === Net message burst queue + budget drain ===
  const netQ = [];
  window.__OPT.netQ = netQ;

  function wrapWs(ws){
    if (!ws || ws.__optNetWrapped) return false;

    const origOnMessage = ws.onmessage;
    ws.onmessage = function(ev){
      try{
        if (netQ.length < (CFG.maxQueuedNetMessages|0)){
          netQ.push({ ev, t: now() });
        }
      }catch(_){}
    };

    const origAdd = ws.addEventListener ? ws.addEventListener.bind(ws) : null;
    if (origAdd){
      ws.addEventListener = function(type, listener, opts){
        if (type === 'message' && typeof listener === 'function'){
          const wrapped = function(ev){
            try{
              if (netQ.length < (CFG.maxQueuedNetMessages|0)){
                netQ.push({ ev, fn: listener, t: now() });
              }
            }catch(_){}
          };
          wrapped.__optOrig = listener;
          return origAdd(type, wrapped, opts);
        }
        return origAdd(type, listener, opts);
      };
    }

    ws.__optNetWrapped = true;
    ws.__optOrigOnMessage = origOnMessage || null;
    return true;
  }

  function findAndWrapWs(){
    const candidates = [
      window.ws,
      window.__ws,
      window.__NET && (window.__NET.ws || window.__NET.socket || window.__NET._ws),
    ];
    for (const c of candidates){
      try{ if (wrapWs(c)) return true; }catch(_){}
    }
    return false;
  }

  Scheduler.add('drainNet', () => {
    const start = now();
    const low = (fps && fps < (CFG.lowFps||45));
    const budget = low ? (CFG.lowFpsNetBudgetMs||0.7) : (CFG.netBudgetMs||1.2);

    while (netQ.length && (now() - start) < budget){
      const item = netQ.shift();
      const ev = item.ev;
      if (item.fn){
        try{ item.fn(ev); }catch(_){}
      } else {
        const ws = (window.__NET && (window.__NET.ws || window.__NET.socket)) || window.ws || null;
        const fn = ws && ws.__optOrigOnMessage ? ws.__optOrigOnMessage : null;
        if (typeof fn === 'function'){
          try{ fn.call(ws, ev); }catch(_){}
        }
      }
    }
  });

  let wsTries = 0;
  (function wsHookLoop(){
    wsTries++;
    if (findAndWrapWs()) return;
    if (wsTries > 360) return;
    requestAnimationFrame(wsHookLoop);
  })();

  // === OPT28: Host periodic publish + remote rabbits mirror ===
  let lastPub = 0;
  function hostPublishTick(){
    try{
      if (window.__IS_HOST && typeof window.__publishMobsFull === 'function'){
        const t = now();
        if ((t - lastPub) >= (CFG.hostPublishEveryMs|0)){
          lastPub = t;
          const mapId = (window.currentMapId || (window.player && window.player.mapId) || 'forest');
          const rabbits = window.rabbits;
          const cats = window.cats;
          window.__publishMobsFull(String(mapId||'forest'), Array.isArray(rabbits)?rabbits:[], Array.isArray(cats)?cats:[]);
        }
      }
    }catch(_){}
    requestAnimationFrame(hostPublishTick);
  }
  requestAnimationFrame(hostPublishTick);

  function mirrorRemote(){
    try{
      if (window.__MOBS_REMOTE && window.__MOBS_STATE && typeof window.__MOBS_STATE === 'object'){
        const st = window.__MOBS_STATE;
        if (Array.isArray(st.rabbits) && Array.isArray(window.rabbits)){
          const maxN = CFG.maxRemoteMobs|0;
          const src = (maxN>0) ? st.rabbits.slice(0, maxN) : st.rabbits;
          window.rabbits.length = 0;
          for (let i=0;i<src.length;i++) window.rabbits.push(src[i]);
        }
      }
    }catch(_){}
    requestAnimationFrame(mirrorRemote);
  }
  requestAnimationFrame(mirrorRemote);

  // === OPT29: Large-horde per-entity slicing wrappers ===
  function getSlices(){
    if (fps && fps < (CFG.veryLowFps||30)) return Math.max(2, CFG.slicesVeryLowFps|0);
    if (fps && fps < (CFG.lowFps||45)) return Math.max(2, CFG.slicesLowFps|0);
    return Math.max(2, CFG.slicesNormal|0);
  }
  function buildSubset(master, start, take){
    const n = master.length;
    if (!n || take <= 0) return [];
    const cap = CFG.maxSliceLen|0;
    const want = cap > 0 ? Math.min(take, cap) : take;
    const out = new Array(want);
    for (let i=0;i<want;i++) out[i] = master[(start + i) % n];
    return out;
  }
  function wrapUpdateWithSlices(fnName, arrName){
    let cursor = 0;
    const tryWrap = () => {
      const fn = window[fnName];
      if (typeof fn !== 'function') return false;
      if (fn.__optSliced) return true;
      const orig = fn.__optOrig && typeof fn.__optOrig === 'function' ? fn.__optOrig : fn;

      window[fnName] = function(...args){
        const master = window[arrName];
        if (!Array.isArray(master) || master.length <= 8){
          return orig.apply(this, args);
        }
        const slices = getSlices();
        const n = master.length;
        const take = Math.ceil(n / slices);
        cursor = (cursor + take) % n;
        const subset = buildSubset(master, cursor, take);
        const saved = master;
        window[arrName] = subset;
        try{ return orig.apply(this, args); }
        finally{ window[arrName] = saved; }
      };
      window[fnName].__optSliced = true;
      window[fnName].__optOrig = orig;
      return true;
    };
    return tryWrap;
  }

  const sliceHooks = [
    wrapUpdateWithSlices('updateRabbits', 'rabbits'),
    wrapUpdateWithSlices('updateCats', 'cats'),
    wrapUpdateWithSlices('updateMonsters', 'monsters'),
    wrapUpdateWithSlices('updateMobs', 'mobs'),
    wrapUpdateWithSlices('updateEnemies', 'enemies'),
  ];

  // === OPT30: Apply-stage throttling for common net apply functions ===
  // Many codebases apply snapshots via functions like applyPlayers/applyMapMobs/applyRemoteState...
  // We'll throttle them to run limited times per frame when FPS drops.
  function wrapApply(fnName){
    let frameNo = 0;
    let usedThisFrame = 0;
    let lastFrameStamp = 0;

    const tryWrap = () => {
      const fn = window[fnName];
      if (typeof fn !== 'function' || fn.__optApplyWrapped) return false;

      window[fnName] = function(...args){
        // detect new frame by dtMs change (best effort)
        const stamp = window.__OPT.dtMs;
        if (stamp !== lastFrameStamp){
          lastFrameStamp = stamp;
          usedThisFrame = 0;
        }

        const low = (fps && fps < (CFG.lowFps||45));
        const maxN = low ? (CFG.applyLowFpsMaxPerFrame||1) : (CFG.applyMaxPerFrame||2);

        if (usedThisFrame >= maxN) return; // skip extra applies this frame
        usedThisFrame++;
        return fn.apply(this, args);
      };
      window[fnName].__optApplyWrapped = true;
      window[fnName].__optOrig = fn;
      return true;
    };
    return tryWrap;
  }

  const applyHooks = [
    wrapApply('applyMapMobs'),
    wrapApply('applyPlayers'),
    wrapApply('applyRemoteState'),
    wrapApply('applySnapshot'),
    wrapApply('applyNetState'),
    wrapApply('applyWorldState'),
  ];

  // Hook loop
  let tries = 0;
  (function hookLoop(){
    tries++;
    let ok = 0;

    for (const h of sliceHooks){ try{ if (h()) ok++; }catch(_){ } }
    for (const a of applyHooks){ try{ if (a()) ok++; }catch(_){ } }

    if (ok >= 1 || tries > 420) return; // up to ~7s
    requestAnimationFrame(hookLoop);
  })();

  // Scheduler driver
  function schedLoop(){
    const low = (fps && fps < (CFG.lowFps||45));
    const budget = low ? (CFG.lowFpsSchedBudgetMs||2.5) : (CFG.schedBudgetMs||4.5);
    try{ Scheduler.run(budget); }catch(_){}
    requestAnimationFrame(schedLoop);
  }
  requestAnimationFrame(schedLoop);

})();
