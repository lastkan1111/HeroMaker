(() => {
  // Lightweight realtime presence: sync only other players (NOT mobs/combat yet)
  if (typeof io === "undefined") {
    console.warn("[NET] socket.io client not found. Did you include /socket.io/socket.io.js ?");
    return;
  }

  const __NET_STATS = { tx:0, rx:0, ping:0, lastPong:0, reconnects:0 };
  // Server-driven mobs: always render mobs from server snapshots
  try{ window.__MOBS_REMOTE = true; window.__IS_HOST = false; }catch(_){ }
const socket = io({ transports: ["websocket", "polling"] });

  // expose socket + net helpers so index.html can emit combat events safely
  try{ window.socket = socket; }catch(_){ }
  try{ window.__NET = window.__NET || {}; window.__NET.socket = socket; window.__NET.stats = __NET_STATS; }catch(_){ }


  const others = new Map(); // id -> state
  try{ window.__NET = window.__NET || {}; window.__NET.others = others; }catch(_){ }
  
  // === Step5: normalized remote state ===
  function upsertOther(p){
    if(!p || !p.id) return;
    const id = String(p.id);
    // Step13-FIX3: never create/update 'other' entry for myself
    try{ if(id === String(myId) || id === String(socket.id)) return; }catch(_){ }

    const prev = others.get(id);
    const nx = Number.isFinite(+p.x) ? +p.x : (prev ? (+prev.targetX||+prev.x||0) : 0);
    const ny = Number.isFinite(+p.y) ? +p.y : (prev ? (+prev.targetY||+prev.y||0) : 0);
    const now = Date.now();
    
    if(prev){
      // copy all incoming fields first (keeps animation fields like attacking/walkFrame/atkFrame)
      try{ Object.assign(prev, p); }catch(_){}
      // normalize position into target
      prev.x = nx; prev.y = ny;
      prev.targetX = nx; prev.targetY = ny;
      prev.lastNetAt = now;
      // do NOT overwrite renderX/renderY here (smoothing loop will move it)
      if(!Number.isFinite(prev.renderX)) prev.renderX = nx;
      if(!Number.isFinite(prev.renderY)) prev.renderY = ny;
    }else{

      const o = Object.assign({}, p);
      o.x = nx; o.y = ny;
      o.targetX = nx; o.targetY = ny;
      o.renderX = nx; o.renderY = ny;
      o.lastNetAt = now;
      others.set(id, o);
    }
  }

  let myId = null;
  let myMapId = "forest";

  function getPlayer(){
    try{ return (typeof player !== "undefined" ? player : (window.player || null)); }catch(_){ return window.player || null; }
  }
  function getMapId(){
    // ✅ mapId는 반드시 '논리 맵ID'여야 합니다.
    // index.html에서 currentMapId가 let으로 선언돼도, window.currentMapId는 항상 접근 가능하게 맞춰둡니다.
    try{
      if (window.currentMapId) return String(window.currentMapId);
    }catch(_){}
    return "forest";
  }

  function setMapId(next){
    const m = (next ? String(next) : getMapId());
    if (!m || m === myMapId) return;
    myMapId = m;
    try{
      socket.emit("join_map", { mapId: myMapId });
      socket.emit("req_snapshot");
    }catch(_){}
    // clear stale players from other room
    others.clear();
  }

  // expose for debugging + index.html hooks
  
  // === Step5: internal smoothing loop (decoupled) ===
  let _smoothLast = performance.now();
  function _netSmoothingLoop(t){
    try{
      const now = Date.now();
      const dt = Math.min(0.05, Math.max(0, (t - _smoothLast) / 1000));
      _smoothLast = t;
      // cleanup stale to prevent ghost players
      const STALE_MS = 12000; // safer than too aggressive
      for(const [id, op] of others.entries()){
        if(!op){ others.delete(id); continue; }
        const last = op.lastNetAt || 0;
        if(last && (now - last) > STALE_MS){ others.delete(id); }
      }
      // smoothing
      const base = 0.16; // 0.12~0.22
      const disconnected = (typeof __DISCONNECTED !== 'undefined') ? __DISCONNECTED : false;
      const k = 1 - Math.pow(1-base, (dt/0.016));
      for(const op of others.values()){
        if(disconnected) continue;
        if(!op) continue;
        const tx = Number.isFinite(+op.targetX) ? +op.targetX : (+op.x||0);
        const ty = Number.isFinite(+op.targetY) ? +op.targetY : (+op.y||0);
        if(!Number.isFinite(op.renderX)) op.renderX = tx;
        if(!Number.isFinite(op.renderY)) op.renderY = ty;
        // snap if huge jump (teleport / map change)
        const dx = tx - op.renderX, dy = ty - op.renderY;
        if((dx*dx + dy*dy) > (240*240)){
          op.renderX = tx; op.renderY = ty;
        }else{
          op.renderX += dx * k;
          op.renderY += dy * k;
        }
      }
    }catch(_){}
    requestAnimationFrame(_netSmoothingLoop);
  }
  requestAnimationFrame(_netSmoothingLoop);

window.__NET = {
    stats: __NET_STATS,
    socket,
    others,
    get myId(){ return myId; },
    get mapId(){ return myMapId; },
    setMapId,
    sendChat(text){ try{ socket.emit('chat_send', { text: String(text||'') }); }catch(_){} },
  };

  
  // Step10: ping measurement (1s)
  socket.on("net_pong", (t0) => {
    try{
      const rtt = Date.now() - (t0||Date.now());
      __NET_STATS.ping = Math.max(0, Math.min(999, rtt));
      __NET_STATS.lastPong = Date.now();
    }catch(_){}
  });
  setInterval(()=>{
    try{
      const t0 = Date.now();
      __NET_STATS.tx++;
      socket.emit("net_ping", t0);
    }catch(_){}
  }, 1000);

socket.on("hello", (payload) => {
    myId = (payload && payload.id) ? String(payload.id) : String(socket.id);
    // Step13-FIX3: purge any accidental self-ghost
    try{ others.delete(String(myId)); }catch(_){ }
    try{ others.delete(String(socket.id)); }catch(_){ }
    myMapId = getMapId();
    socket.emit("join_map", { mapId: myMapId });
    socket.emit("req_snapshot");
  });

  
// ✅ EXP 지급(서버 -> 클라): 서버몹 킬 보상 경험치 반영
socket.on("exp_gain", (payload) => {
  try{
    const gain = (payload && payload.gain) ? (payload.gain|0) : 0;
    if(gain > 0){
      if(typeof window.awardExp === "function") window.awardExp(gain);
      else if(typeof awardExp === "function") awardExp(gain);
      try{ if(typeof window.updateHud === "function") window.updateHud(); }catch(_){}
    }
  }catch(_){}
});

socket.on("snapshot", (list) => {
    others.clear();
    if (!Array.isArray(list)) return;
    for (const p of list){
      if (!p || !p.id) continue;
      try{ if (String(p.id) === String(myId) || String(p.id) === String(socket.id)) continue; }catch(_){ if (p.id === myId) continue; }
upsertOther(p);
    }
  });

  socket.on("player_join", (p) => {
    if (!p || !p.id) return;
    if (p.id === myId) return;
    if (p.mapId && String(p.mapId) !== String(myMapId)) return;
    upsertOther(p);
  });

  socket.on("player_leave", ({id}) => {
    if (!id) return;
    others.delete(id);
  });

  
  // Step11: disconnect handling (avoid weird drift)
  let __DISCONNECTED = false;
  socket.on("disconnect", () => {
    __DISCONNECTED = true;
    try{ __NET_STATS.reconnects++; }catch(_){}
  });
  socket.on("connect", () => {
    // Step13-FIX3: ensure myId is available immediately
    try{ if(!myId) myId = String(socket.id); }catch(_){ }
    // Step11: force full sync after reconnect
    try{ lastFullSent = null; lastSentKey = ""; lastSentAt = 0; }catch(_){ }

    __DISCONNECTED = false;
  });


  // Step13: downstream delta updates (smaller snapshots)
  socket.on("players_delta", (list) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){ }
    try{ if(!Array.isArray(list)) return; }catch(_){ return; }
    // Step13-FIX3: ignore my own id
try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      if(!Array.isArray(list)) return;
      for(const p of list){
        if(!p || !p.id) continue;
        try{ if(String(p.id)===String(myId) || String(p.id)===String(socket.id)) continue; }catch(_){ }
        upsertOther(p);
      }
    }catch(_){}
  });

  socket.on("players_remove", (ids) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      if(!Array.isArray(ids)) return;
      for(const id of ids){
        try{ if(typeof myId !== 'undefined' && myId && String(id) === String(myId)) continue; }catch(_){ }
        try{ others.delete(String(id)); }catch(_){ }
      }
    }catch(_){}
  });


  // Step15: mob sync client
  window.__IS_HOST = false;
  window.__MOBS_REMOTE = true; // non-host uses remote mobs rendering

  socket.on("map_host", (msg) => {
    try{
      // Server-driven mobs: clients never simulate mobs locally.
      window.__IS_HOST = false;
      window.__MOBS_REMOTE = true;
    }catch(_){ }
  });

  // full mobs state
  socket.on("mobs_state", (st) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{ window.__MOBS_STATE = st; }catch(_){}
  });

  // delta mobs state
  socket.on("mobs_delta", (st) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      if(!window.__MOBS_STATE || window.__MOBS_STATE.mapId !== st.mapId){
        window.__MOBS_STATE = Object.assign({ rabbits:[], cats:[], zombies:[] }, st);
        return;
      }
      if(Array.isArray(st.rabbits)) window.__MOBS_STATE.rabbits = st.rabbits;
      if(Array.isArray(st.cats)) window.__MOBS_STATE.cats = st.cats;
      if(Array.isArray(st.zombies)) window.__MOBS_STATE.zombies = st.zombies;
      window.__MOBS_STATE.t = st.t || Date.now();
    }catch(_){}
  });


  // ===== Combat/FX sync hooks =====

  // EXP gain from server (authoritative mob kill)
  socket.on("exp_gain", (ev) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      const gain = Math.max(0, (ev && ev.gain)|0);
      if(gain <= 0) return;
      if(typeof window.__awardExp === "function") window.__awardExp(gain);
      else if(typeof window.awardExp === "function") window.awardExp(gain);
    }catch(_){}
  });

  // Optional absolute EXP update (compat)
  socket.on("exp_update", (ev) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      if(!ev) return;
      // if index has setter, use it, otherwise just patch player fields
      const p = (typeof window.player !== "undefined") ? window.player : (window.player||null);
      if(p){
        if(typeof ev.exp === "number") p.exp = ev.exp;
        if(typeof ev.expMax === "number") p.expMax = ev.expMax;
      }
    }catch(_){}
  });

  // Pet arrow visuals broadcast (other players)
  socket.on("pet_arrow", (ev) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      if(!ev) return;
      // Let index.html handle remote arrow rendering if available
      if(typeof window.__onRemotePetArrow === "function") window.__onRemotePetArrow(ev);
    }catch(_){}
  });

  // When player is hit by mob (show red floating dmg)
  socket.on("player_hit", (ev) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      if(!ev) return;
      const dmg = Math.max(0, (ev.dmg|0));
      const x = +ev.x || 0, y = +ev.y || 0;
      if(dmg > 0 && typeof window.spawnDmgText === "function"){
        window.spawnDmgText(x, y, dmg, "rgba(255,70,70,0.98)", false);
      }
    }catch(_){}
  });



  // === Server -> clients: player hit by mob (zombie) ===
  socket.on("player_hit", (ev) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){}
    try{
      if(!ev) return;
      const tid = (ev.targetId!=null) ? String(ev.targetId) : null;
      if(!tid) return;
      const dmg = Math.max(0, Math.min(999999, +ev.dmg || 0));
      const hp = (ev.hp!=null) ? (+ev.hp||0) : null;

      // local player
      try{
        if(tid === String(myId) || tid === String(socket.id)){
          const pl = getPlayer();
          if(pl){
            if(hp != null) pl.hp = Math.max(0, hp);
            else pl.hp = Math.max(0, (pl.hp||0) - dmg);
            // ✅ 데미지 파티클
            if(typeof window.spawnDmgText === "function"){
              window.spawnDmgText(pl.x, pl.y - 18, dmg, "rgba(255, 70, 70, 0.98)", true);
            }
            if(typeof window.spawnBlood === "function"){
              window.spawnBlood(pl.x, pl.y, 1.2);
            }
	            // ✅ 서버 피격으로 HP가 0이 되면 즉시 사망 처리 (respawn은 index.html 로직)
	            try{
	              if((pl.hp||0) <= 0){
	                pl.hp = 0;
	                if(pl.state !== 'dead' && pl.state !== 'respawn'){
	                  pl.state = 'dead';
	                  pl.attacking = false;
	                  pl.atkFrame = 0;
	                  pl.walkFrame = 0;
	                  try{ if(window.deathSfx){ window.deathSfx.currentTime = 0; window.deathSfx.play().catch(()=>{}); } }catch(_){ }
	                }
	              }
	            }catch(_){ }
          }
          return;
        }
      }catch(_){}

      // other player
      const op = others.get(tid);
      if(op){
        if(hp != null) op.hp = Math.max(0, hp);
        else op.hp = Math.max(0, (+op.hp||0) - dmg);
        try{ op.lastNetAt = Date.now(); }catch(_){}
        if(typeof window.spawnDmgText === "function"){
          const x = (op.renderX!=null)?op.renderX:(+op.x||0);
          const y = (op.renderY!=null)?op.renderY:(+op.y||0);
          window.spawnDmgText(x, y - 18, dmg, "rgba(255, 70, 70, 0.98)", true);
        }
      }
    }catch(_){}
  });

  // === Server -> clients: pet hit by mob (zombie) ===
  socket.on("pet_hit", (ev) => {
    try{ if(window.__NET && window.__NET.stats) window.__NET.stats.rx++; }catch(_){ }
    try{
      if(!ev) return;
      const ownerId = (ev.ownerId!=null) ? String(ev.ownerId) : null;
      if(!ownerId) return;
      const dmg = Math.max(0, Math.min(999999, +ev.dmg || 0));
      const hp = (ev.hp!=null) ? (+ev.hp||0) : null;

      // my pet
      try{
        if(ownerId === String(myId) || ownerId === String(socket.id)){
          if(typeof pet !== 'undefined' && pet){
            if(hp != null) pet.hp = Math.max(0, hp);
            else pet.hp = Math.max(0, (pet.hp||0) - dmg);
            if(typeof window.spawnDmgText === 'function'){
              window.spawnDmgText(pet.x, pet.y - 18, dmg, "rgba(255, 70, 70, 0.98)", true);
            }
            if(typeof window.spawnBlood === 'function'){
              window.spawnBlood(pet.x, pet.y, 1.1);
            }
            try{ if((pet.hp||0) <= 0){ pet.hp = 0; if(typeof window.petDie === 'function') window.petDie(); } }catch(_){ }
          }
          return;
        }
      }catch(_){ }

      // other player's pet
      const op = others.get(ownerId);
      if(op && op.pet){
        if(hp != null) op.pet.hp = Math.max(0, hp);
        else op.pet.hp = Math.max(0, (+op.pet.hp||0) - dmg);
        try{ op.lastNetAt = Date.now(); }catch(_){ }
        if(typeof window.spawnDmgText === 'function'){
          const x = (op.pet.renderX!=null)?op.pet.renderX:(+op.pet.x||0);
          const y = (op.pet.renderY!=null)?op.pet.renderY:(+op.pet.y||0);
          window.spawnDmgText(x, y - 18, dmg, "rgba(255, 70, 70, 0.98)", true);
        }
      }
    }catch(_){ }
  });

  // publish helpers (host only)
  window.__publishMobsFull = function(mapId, rabbits, cats, zombies){
    try{
      if(!window.__IS_HOST) return;
      __NET.stats && (__NET.stats.tx++);
      socket.volatile.emit("mobs_state_full", { mapId, rabbits, cats });
    }catch(_){}
  };
  window.__publishMobsDelta = function(mapId, rabbits, cats, zombies){
    try{
      if(!window.__IS_HOST) return;
      __NET.stats && (__NET.stats.tx++);
      socket.volatile.emit("mobs_state_delta", { mapId, rabbits, cats });
    }catch(_){}
  };

socket.on("players_state", (list) => {
    __NET_STATS.rx++;
    if (!Array.isArray(list)) return;

    // keep only same-map players (extra safety vs map ghosts)
    const alive = new Set();
    for (const p of list){
      if (!p || !p.id) continue;
      try{ if (String(p.id) === String(myId) || String(p.id) === String(socket.id)) continue; }catch(_){ if (p.id === myId) continue; }
upsertOther(p);
      alive.add(p.id);
    }
    for (const id of Array.from(others.keys())){
      if (!alive.has(id)) others.delete(id);
    }
  });


  // ✅ 여기 붙이세요 (정확한 위치)
socket.on("mob_drop", (ev) => {
  // ✅ 다른 맵에서 온 드랍이면 무시 (서버가 mapId를 같이 보냄)
  try{
    const myMap = (typeof window.currentMapId === "string" ? window.currentMapId : null) || (typeof currentMapId === "string" ? currentMapId : null);
    if (ev && ev.mapId && myMap && String(ev.mapId) !== String(myMap)) return;
  }catch(_){}

  // 골드
  if (ev.kind === "gold") {
    // 프로젝트별 함수명 호환
    if (typeof window.addGoldEarn === "function") window.addGoldEarn(ev.amount);
    else if (typeof window.addGold === "function") window.addGold(ev.amount);

    if (typeof showItemToast === "function") showItemToast(`골드 ${ev.amount} 획득`);
    return;
  }

  // 아이템 드롭 (바닥 드랍)
  if (ev.kind === "item") {
    const id = ev.itemId;

    // ✅ 기존 바닥 드랍 시스템(groundDrops)과 연결
    if (id === "hp_potion_s") {
      if (typeof window.spawnGroundHpPotionS === "function") window.spawnGroundHpPotionS(ev.x, ev.y);
      else if (typeof spawnGroundHpPotionS === "function") spawnGroundHpPotionS(ev.x, ev.y);
      return;
    }
    if (id === "mp_potion_s") {
      if (typeof window.spawnGroundMpPotionS === "function") window.spawnGroundMpPotionS(ev.x, ev.y);
      else if (typeof spawnGroundMpPotionS === "function") spawnGroundMpPotionS(ev.x, ev.y);
      return;
    }

    // fallback: generic ground item (if you later add renderer)
    if (typeof window.spawnGroundItem === "function") {
      window.spawnGroundItem({ id, x: ev.x, y: ev.y });
    }
  }
});

socket.on("gold_gain", (ev) => {
  const amt = (ev && ev.amount) || 0;
  if (typeof window.addGoldEarn === "function") window.addGoldEarn(amt);
  else if (typeof window.addGold === "function") window.addGold(amt);
  if (typeof showItemToast === "function") showItemToast(`골드 ${amt} 획득`);
});


  // Chat messages (server already rooms it by map)
  socket.on("chat_msg", (msg) => {
    __NET_STATS.rx++;
    try{ window.dispatchEvent(new CustomEvent("net_chat_msg", { detail: msg })); }catch(_){}
  });

  // Send my state ~10 times/sec (client-authoritative for now)
  let lastSentKey = "";
  let lastFullSent = null;
  let lastSentAt = 0;

  setInterval(() => {
    const pl = getPlayer();
    if (!pl) return;
    const mapId = getMapId();
    if (mapId !== myMapId) setMapId(mapId);

    // Basic state + anim frames so remote looks alive
    const qx = Math.round(pl.x * 10) / 10;
    const qy = Math.round(pl.y * 10) / 10;
    const st = {
      mapId,
      x: qx,
      y: qy,
      dir: pl.dir,
      level: pl.level,
      hp: pl.hp,
      hpMax: pl.hpMax,
      alpha: pl.alpha,
      attacking: pl.attacking,
      walkFrame: pl.walkFrame,
      atkFrame: pl.atkFrame,
      pet: (function(){
        try{
          const p = window.pet;
          if(!p || p.deadForever) return null;
          return {
            state: (p.state||"alive"),
            deadForever: !!p.deadForever,
            x: +p.x||0,
            y: +p.y||0,
            dir: (p.dir|0),
            hp: +p.hp||0,
            hpMax: +p.hpMax||1,
            alpha: (p.alpha==null?1: +p.alpha),
            attacking: !!p.attacking,
            walkFrame: (p.walkFrame|0),
            atkFrame: (p.atkFrame|0),
            t: Date.now(),
          };
        }catch(e){ return null; }
      })(),
      name: (pl.name || pl.nick || pl.nickname || null),
      t: Date.now(),
    };

    // Step8: build delta patch compared to lastFullSent
    let patch = null;
    try{
      if(!lastFullSent){ patch = st; }
      else{
        patch = {};
        for(const k in st){
          if(k === "pet"){
            const a = st.pet ? JSON.stringify(st.pet) : "null";
            const b = lastFullSent.pet ? JSON.stringify(lastFullSent.pet) : "null";
            if(a !== b) patch.pet = st.pet;
          }else{
            if(st[k] !== lastFullSent[k]) patch[k] = st[k];
          }
        }
        const keys = Object.keys(patch);
        if(keys.length === 0) patch = null;
        if(keys.length === 1 && keys[0] === "t") patch = null;
      }
    }catch(_){ patch = st; }


    // Step7: delta suppression (skip if nothing meaningful changed)
    const key = [
      mapId, qx, qy, st.dir,
      st.attacking ? 1 : 0,
      st.walkFrame|0, st.atkFrame|0,
      st.hp|0, st.hpMax|0,
      (st.pet?1:0),
      (st.pet?(st.pet.x|0):0), (st.pet?(st.pet.y|0):0),
      (st.pet?(st.pet.dir|0):0),
      (st.pet?(st.pet.attacking?1:0):0), (st.pet?(st.pet.walkFrame|0):0), (st.pet?(st.pet.atkFrame|0):0),
      (st.pet?(st.pet.hp|0):0), (st.pet?(st.pet.hpMax|0):0)
    ].join("|");

    const nowMs = Date.now();
    // allow heartbeat every 500ms even if idle (keeps presence fresh)
    const heartbeat = (nowMs - lastSentAt) > 500;

    if (heartbeat || key !== lastSentKey) {
      // Step14: heartbeat bump even when idle
      if(heartbeat && (!patch || Object.keys(patch||{}).length===0)) patch = { t: st.t };
      lastSentKey = key;
      lastSentAt = nowMs;
      try{ if(patch) lastFullSent = st; }catch(_){ }
      try{ if(patch) __NET_STATS.tx++; socket.volatile.emit("me_state_delta", patch); }catch(_){}
    }
  }, 100);
})();

// === LOOT EVENTS (AUTO) ===
try{
  if(window.__NET && window.__NET.socket){
    const s = window.__NET.socket;
    s.on("loot_gold",(ev)=>{
      try{
        if(typeof window.addGold==="function") window.addGold(ev.amount|0);
        window.dispatchEvent(new CustomEvent("ui_loot_msg",{detail:`💰 골드 +${ev.amount|0}`}));
      }catch(_){}
    });
    s.on("loot_drop",(ev)=>{
      try{ window.spawnGroundItem && window.spawnGroundItem(ev); }catch(_){}
    });
  }
}catch(_){}

// send gold offer
function sendTradeGold(val){ socket.emit('trade_gold',{ gold:val|0 }); }
