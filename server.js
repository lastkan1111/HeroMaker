import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import express from "express";
import http from "http";
import { Server } from "socket.io";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SAVE_DIR = path.join(__dirname, "saves");
try{ if(!fs.existsSync(SAVE_DIR)) fs.mkdirSync(SAVE_DIR, {recursive:true}); }catch(_){ }

function sanitizeNick(n){
  const raw = (typeof n === 'string') ? n : '';
  const trimmed = raw.trim().slice(0, 24);
  // allow Korean/English/numbers/_- only; replace others
  const safe = trimmed.replace(/[^0-9A-Za-z_\-가-힣]/g,'');
  return safe.slice(0, 16);
}
function saveFilePath(nick){
  const sn = sanitizeNick(nick);
  return sn ? path.join(SAVE_DIR, sn + '.json') : null;
}

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  transports: ["websocket", "polling"],
});

const PORT = process.env.PORT || 3000;

// Serve client from ./public
app.use(express.static("public"));
// Also serve static assets from project root (so existing png/ogg files work even if not inside /public)
app.use(express.static("."));
// Avoid noisy favicon 404
app.get("/favicon.ico",(req,res)=>res.status(204).end());

/**
 * Phase-1:
 * - Server does presence + last known state (player positions/anim).
 * - Client remains authoritative for movement/combat/mobs for now.
 * - Map/room separation: only same-map players see each other.
 */
const players = new Map();

// Step13: downstream delta tracking
const lastSentByMap = new Map(); // mapId -> Map(id -> key)

// Step15: mob sync (host-authoritative per map)
const mapHost = new Map();

// ===================== PERSONAL TRADE (DEMO, client-authoritative inventories) =====================
const tradeSessions = new Map(); // key "a|b" -> { a,b, offerA, offerB, lockA, lockB, accA, accB, sessionId }

function tradeKey(a,b){
  a = String(a||""); b = String(b||"");
  return (a < b) ? (a+"|"+b) : (b+"|"+a);
}

function getSession(a,b){
  return tradeSessions.get(tradeKey(a,b));
}

function ensureSession(a,b){
  const key = tradeKey(a,b);
  let s = tradeSessions.get(key);
  if(!s){
    s = { a:String(a), b:String(b), offerA:[], offerB:[], goldA:0, goldB:0, lockA:false, lockB:false, accA:false, accB:false, sessionId: key + "|" + Date.now() };
    tradeSessions.set(key, s);
  }
  return s;
}

function clearSession(a,b){
  try{ tradeSessions.delete(tradeKey(a,b)); }catch(_){}
}
 // mapId -> socketId
const mobsByMap = new Map(); // mapId -> { t:number, rabbits:[], cats:[], zombies:[] }

// === Server-driven mobs (authoritative spawn + simple wander) ===
const SERVER_MAP_MOBS = {
  // ✅ 대표님 요청: 속삭임 숲속(forest)에 좀비 10마리(서버 스폰)
  forest: { rabbits: 0, cats: 0, zombies: 10 },
  // 고요한 들판(field)은 일단 좀비 없음
  field:  { rabbits: 0, cats: 0, zombies: 0 },
};

function rand(min, max){ return min + Math.random()*(max-min); }
function clamp(v,a,b){ return Math.max(a, Math.min(b, v)); }

let __mobIdSeq = 1;

// Map world bounds (must match client MAP_W/MAP_H for each map)
// NOTE: This build uses 700x700 for both maps.
const MAP_BOUNDS = {
  forest: { w: 700, h: 700 },
  field:  { w: 700, h: 700 },
};
function boundsOf(mapId){
  const b = MAP_BOUNDS[String(mapId||"forest")] || MAP_BOUNDS.forest;
  return { w: Math.max(200, b.w|0), h: Math.max(200, b.h|0) };
}
function newMob(kind, mapId){
  const id = `${kind}-${__mobIdSeq++}`;
  const hpMax = (kind === "cat") ? 26 : (kind === "zombie") ? 20 : 14;
  const atk = (kind === "cat") ? 3 : (kind === "zombie") ? 2 : 2;
  const def = (kind === "cat") ? 1 : 0;

  const { w, h } = boundsOf(mapId);
  return {
    id,
    kind,               // "rabbit" | "cat" | "zombie"
    mapId: String(mapId||"forest"),
    x: rand(20, w-20),
    y: rand(20, h-20),
    vx: 0,
    vy: 0,
    dir: 2,             // 0:UP 1:RIGHT 2:DOWN 3:LEFT
    frame: Math.floor(Math.random()*4),
    state: "wander",
    tWander: rand(0.6, 1.8),
    hpMax,
    hp: hpMax,
    atk,
    def,
    dmg: atk,
    expGive: (kind === "zombie") ? 10 : (kind === "cat") ? 10 : 6,
    lastHitBy: null,
    __expAwarded: false,
    alpha: 1,
    respawnT: 0
  };
}

function ensureServerMobs(mapId){
  mapId = String(mapId||"forest");
  const cfg = SERVER_MAP_MOBS[mapId] || SERVER_MAP_MOBS.forest;
  let st = mobsByMap.get(mapId);
  if(!st){
    st = { t: Date.now(), rabbits: [], cats: [], zombies: [] };
    mobsByMap.set(mapId, st);
  }

  const rNeed = Math.max(0, cfg.rabbits|0);
  const cNeed = Math.max(0, cfg.cats|0);
  const zNeed = Math.max(0, cfg.zombies|0);

  while(st.rabbits.length < rNeed) st.rabbits.push(newMob("rabbit", mapId));
  while(st.cats.length < cNeed) st.cats.push(newMob("cat", mapId));
  while(st.zombies.length < zNeed) st.zombies.push(newMob("zombie", mapId));
  if(st.rabbits.length > rNeed) st.rabbits.length = rNeed;
  if(st.cats.length > cNeed) st.cats.length = cNeed;
  if(st.zombies.length > zNeed) st.zombies.length = zNeed;
  return st;
}

function tickMobAI(m, dt, mapPlayers){
  const { w, h } = boundsOf(m.mapId);

  // --- death freeze (2s) then fade-out ---
  // Keep the corpse in-place, no movement/animation, then fade alpha.
  // (patched) Zombie reward/loot is handled in socket.on('mob_damage') at the exact kill moment.



  if(m && (m.state === 'deadHold' || m.state === 'deadFade')){
    m.vx = 0; m.vy = 0;

    m.x = clamp(m.x, 20, w-20);
    m.y = clamp(m.y, 20, h-20);

    if(m.state === 'deadHold'){
      m.deadHoldT = Math.max(0, (m.deadHoldT||0) - dt);
      m.alpha = (m.alpha == null) ? 1 : m.alpha;
      if(m.deadHoldT <= 0){
        m.state = 'deadFade';
        m.fadeT = (m.fadeT && m.fadeT > 0) ? m.fadeT : 1.2;
      }
    }else{
      // deadFade
      m.fadeT = (m.fadeT && m.fadeT > 0) ? m.fadeT : 1.2;
      const spd = 1 / Math.max(0.2, m.fadeT);
      m.alpha = Math.max(0, (m.alpha == null ? 1 : m.alpha) - spd * dt);
      if(m.alpha <= 0){
        m.alpha = 0;
        // respawn starts after the fade completes
        m.respawnT = (m.kind === 'zombie') ? 6 : 10;
        m.state = 'wander';
        m.hp = 0;
      }
    }
    return;
  }

  // --- respawn handling ---
  if(m.respawnT && m.respawnT > 0){
    m.respawnT = Math.max(0, m.respawnT - dt);
    if(m.respawnT === 0){
      m.hp = m.hpMax;
      m.dead = false;
      m.alpha = 1;

// ✅ (patched) reset one-time death/loot flags on respawn
m.__dropGiven = false;
m.__dropDone = false;
m.__deadProcessed = false;
m.lastHitBy = null;
m.dead = false;
      m.x = rand(20, w-20);
      m.y = rand(20, h-20);
      m.state = "wander";
      m.tWander = rand(0.6, 1.8);
      m.vx = 0; m.vy = 0;
      m.targetId = null;
      m.atkCd = 0;
        m.__expAwarded = false;
      }
    return;
  }

  // --- zombie aggro / chase ---
  const isZombie = (m.kind === "zombie");
  const DETECT_R = isZombie ? 120 : 0; // ✅ 추적 시작: 근처에서만
  const GIVEUP_R = isZombie ? 200 : 0; // ✅ 추적 포기: 너무 멀면 해제
  const MOB_R = 15, TARGET_R = 15; // match ~50x50 sprites (center-radius)
  const CONTACT_R = (MOB_R + TARGET_R) - 0.3;
  const ATK_PAD  = 6; // extra forgiveness so mobs attack without pixel-perfect contact
  const ATK_R    = isZombie ? (CONTACT_R + ATK_PAD) : 0;
  const WANDER_SPD = isZombie ? 24 : (m.kind === "cat" ? 52 : 42); // ✅ 좀비 속도 낮춤
  const CHASE_SPD  = isZombie ? 42 : WANDER_SPD;

  // cooldown tick
  if(isZombie){
    m.atkCd = Math.max(0, (m.atkCd||0) - dt);
  }

  // pick/keep target
  if(isZombie){
    const playersArr = Array.isArray(mapPlayers) ? mapPlayers : [];
    const nowMs = Date.now();
    const giveupR = (m.aggroUntil && nowMs < (m.aggroUntil|0)) ? 99999 : GIVEUP_R;

    // unify target selection across player/pet
    // targetType: 'player' | 'pet'
    let tgt = null; // { type, ownerId, x, y, hp, hpMax, _player? }
    let bestD2 = Infinity;

    const getPlayer = (id) => playersArr.find(p => p && String(p.id) === String(id)) || null;
    const getPet = (ownerId) => {
      const p = getPlayer(ownerId);
      const pet = p && p.pet;
      if(!pet) return null;
      if(pet.deadForever) return null;
      if((pet.hp||0) <= 0) return null;
      const st = (typeof pet.state === 'string') ? pet.state : 'alive';
      if(st !== 'alive') return null;
      return { type:'pet', ownerId:String(ownerId), x:+pet.x||0, y:+pet.y||0, hp:+pet.hp||0, hpMax:+pet.hpMax||1, _player:p };
    };

    // keep current target if still valid
    if(m.targetType && m.targetOwnerId){
      if(m.targetType === 'pet'){
        const cur = getPet(m.targetOwnerId);
        if(cur){
          const dx = cur.x - m.x, dy = cur.y - m.y;
          const d2 = dx*dx + dy*dy;
          if(d2 <= giveupR*giveupR){ tgt = cur; bestD2 = d2; }
        }
      }else{
        const curP = getPlayer(m.targetOwnerId);
        if(curP && (curP.hp||0) > 0){
          const dx = (+curP.x||0) - m.x, dy = (+curP.y||0) - m.y;
          const d2 = dx*dx + dy*dy;
          if(d2 <= giveupR*giveupR){ tgt = { type:'player', ownerId:String(curP.id), x:+curP.x||0, y:+curP.y||0, hp:+curP.hp||0, hpMax:+curP.hpMax||1, _player:curP }; bestD2 = d2; }
        }
      }
      if(!tgt){ m.targetType = null; m.targetOwnerId = null; }
    }

    // acquire nearest target (player or pet)
    if(!tgt){
      for(const p of playersArr){
        if(!p) continue;
        if((p.hp||0) > 0){
          const dx = (+p.x||0) - m.x, dy = (+p.y||0) - m.y;
          const d2 = dx*dx + dy*dy;
          if(d2 < bestD2){
            bestD2 = d2;
            tgt = { type:'player', ownerId:String(p.id), x:+p.x||0, y:+p.y||0, hp:+p.hp||0, hpMax:+p.hpMax||1, _player:p };
          }
        }
        const pt = getPet(p.id);
        if(pt){
          const dx = pt.x - m.x, dy = pt.y - m.y;
          const d2 = dx*dx + dy*dy;
          if(d2 < bestD2){ bestD2 = d2; tgt = pt; }
        }
      }
      if(tgt && bestD2 <= DETECT_R*DETECT_R){
        m.targetType = tgt.type;
        m.targetOwnerId = tgt.ownerId;
      }else{
        tgt = null;
        m.targetType = null;
        m.targetOwnerId = null;
      }
    }

    if(tgt){
      // chase
      const dx = (tgt.x||0) - m.x, dy = (tgt.y||0) - m.y;
      const d = Math.hypot(dx, dy) || 1;
      const ux = dx / d, uy = dy / d;

      // ✅ 항상 타겟(플레이어) 방향을 바라보게 (공격/추격 공통)
      if(Math.abs(dx) > Math.abs(dy)) m.dir = (dx >= 0) ? 1 : 3; else m.dir = (dy >= 0) ? 2 : 0;
      m.__forceDir = 1;

      // if in melee range -> attack (no knockback; just hp reduction)
      if(d <= ATK_R){
        m.vx = 0; m.vy = 0;
        m.state = "attack";
        if(m.atkCd <= 0){
          m.atkCd = 0.9; // seconds
          try{
            // apply damage server-side so ALL clients see same HP
            const dealt = Math.max(1, (m.dmg|0) || 2);
            // apply damage to either player or pet, then broadcast
            if(tgt.type === 'pet'){
              const owner = getPlayer(tgt.ownerId);
              if(owner && owner.pet){
                owner.pet.hp = Math.max(0, (owner.pet.hp||0) - dealt);
                owner.pet.t = Date.now();
                owner.t = Date.now();
                players.set(String(owner.id), owner);
                try{
                  io.to(roomOf(m.mapId)).volatile.emit('pet_hit', {
                    mapId: m.mapId,
                    ownerId: String(owner.id),
                    dmg: dealt,
                    hp: owner.pet.hp,
                    hpMax: owner.pet.hpMax,
                    x: owner.pet.x,
                    y: owner.pet.y,
                    srcMobId: m.id,
                    mobKind: m.kind
                  });
                }catch(_){ }
              }
            }else{
              const owner = getPlayer(tgt.ownerId);
              if(owner){
                owner.hp = Math.max(0, (owner.hp||0) - dealt);
                owner.t = Date.now();
                players.set(String(owner.id), owner);
                try{
                  io.to(roomOf(m.mapId)).volatile.emit('player_hit', {
                    mapId: m.mapId,
                    targetId: String(owner.id),
                    dmg: dealt,
                    hp: owner.hp,
                    hpMax: owner.hpMax,
                    x: owner.x,
                    y: owner.y,
                    srcMobId: m.id,
                    mobKind: m.kind
                  });
                }catch(_){ }
              }
            }

          }catch(_){}
        }
      }else{
        // ✅ chase movement but STOP on contact (prevents mob "pushing" player)
        // Treat target as a solid body: if next step would overlap, don't advance and switch to attack.
        // (uses CONTACT_R defined above)
        // desired next position
        const step = CHASE_SPD * dt;
        const nx = m.x + ux * step;
        const ny = m.y + uy * step;

        const ndx = (tgt.x||0) - nx, ndy = (tgt.y||0) - ny;
        const nd = Math.hypot(ndx, ndy);

        // If we'd overlap after the move, stop and attack instead of sliding into the player.
        if(nd <= CONTACT_R){
          m.vx = 0; m.vy = 0;
          m.state = "attack";
          // keep position (no penetration)
        }else{
          m.vx = ux; m.vy = uy;
          m.state = "chase";
          m.x = clamp(nx, 20, w-20);
          m.y = clamp(ny, 20, h-20);
        }
      }
    }else{
      // fall back to wander
      m.state = "wander";
      m.tWander -= dt;
      if(m.tWander <= 0){
        const a = Math.random()*Math.PI*2;
        m.vx = Math.cos(a);
        m.vy = Math.sin(a);
        m.tWander = rand(0.6, 1.8);
      }
      m.x = clamp(m.x + m.vx * WANDER_SPD * dt, 20, w-20);
      m.y = clamp(m.y + m.vy * WANDER_SPD * dt, 20, h-20);
    }
  }else{
    // non-zombie: simple wander unchanged
    m.tWander -= dt;
    if(m.tWander <= 0){
      const a = Math.random()*Math.PI*2;
      m.vx = Math.cos(a);
      m.vy = Math.sin(a);
      m.tWander = rand(0.6, 1.8);
    }
    m.x = clamp(m.x + m.vx * WANDER_SPD * dt, 20, w-20);
    m.y = clamp(m.y + m.vy * WANDER_SPD * dt, 20, h-20);
  }

  // dir + anim
  if(!m.__forceDir){
    if(Math.abs(m.vx) > Math.abs(m.vy)){
      m.dir = (m.vx >= 0) ? 1 : 3;
    }else{
      m.dir = (m.vy >= 0) ? 2 : 0;
    }
  }else{
    // keep forced dir for this tick (attack facing)
    m.__forceDir = 0;
  }

  m.__animT = (m.__animT || 0) + dt;
  if(m.__animT >= 0.12){
    m.__animT = 0;
    m.frame = (m.kind === "zombie") ? ((m.frame + 1) % 3) : ((m.frame + 1) & 3);
  }
}


let __mobsLastTickAt = Date.now();
setInterval(() => {
  const now = Date.now();
  const dt = Math.min(0.2, Math.max(0.01, (now - __mobsLastTickAt) / 1000));
  __mobsLastTickAt = now;

  const activeMaps = new Set();
  for(const p of players.values()){
    if(p && p.mapId) activeMaps.add(String(p.mapId));
  }
  if(activeMaps.size === 0) return;

  for(const mapId of activeMaps){
    const st = ensureServerMobs(mapId);
    const mapPlayers = [];
    for(const p of players.values()){
      try{ if(p && String(p.mapId||'forest') === String(mapId)) mapPlayers.push(p); }catch(_){}
    }
    for(const m of st.rabbits) tickMobAI(m, dt, mapPlayers);
    for(const m of st.cats) tickMobAI(m, dt, mapPlayers);
    for(const m of st.zombies) tickMobAI(m, dt, mapPlayers);
    st.t = now;

    io.to(roomOf(mapId)).volatile.emit("mobs_state", {
      mapId,
      t: st.t,
      rabbits: st.rabbits,
      cats: st.cats,
      zombies: st.zombies
    });
  }
}, 120);
let __lastFullSnapAt = 0;
 // socket.id -> state

const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
const str = (v, d = "forest") =>
  typeof v === "string" && v.trim().length ? v.trim() : d;

function sanitizeState(s, id, fallbackMap = "forest") {
  return {
    id,
    mapId: str(s?.mapId, fallbackMap),
    x: num(s?.x, 0),
    y: num(s?.y, 0),
    dir: Math.max(0, Math.min(3, Math.floor(num(s?.dir, 0)))),
    level: Math.max(1, Math.floor(num(s?.level, 1))),
    hp: Math.max(0, num(s?.hp, 1)),
    hpMax: Math.max(1, num(s?.hpMax, 1)),
    alpha: Math.max(0, Math.min(1, num(s?.alpha, 1))),
    attacking: !!s?.attacking,
    walkFrame: Math.max(0, Math.floor(num(s?.walkFrame, 0))),
    atkFrame: Math.max(0, Math.floor(num(s?.atkFrame, 0))),
    // ✅ pet sync (client-authoritative for now, server relays)
    pet: (s?.pet && typeof s.pet === "object") ? {
      state: (typeof s.pet.state === "string" ? s.pet.state : null),
      deadForever: !!s.pet.deadForever,
      x: num(s.pet.x, 0),
      y: num(s.pet.y, 0),
      dir: Math.max(0, Math.min(3, Math.floor(num(s.pet.dir, 0)))),
      hp: Math.max(0, num(s.pet.hp, 0)),
      hpMax: Math.max(1, num(s.pet.hpMax, 1)),
      alpha: Math.max(0, Math.min(1, num(s.pet.alpha, 1))),
      attacking: !!s.pet.attacking,
      walkFrame: Math.max(0, Math.floor(num(s.pet.walkFrame, 0))),
      atkFrame: Math.max(0, Math.floor(num(s.pet.atkFrame, 0))),
      t: num(s.pet.t, Date.now()),
    } : null,

    name:
      typeof s?.name === "string" && s.name.trim().length
        ? s.name.trim().slice(0, 12)
        : null,
    t: num(s?.t, Date.now()),
  };
}

function roomOf(mapId) {
  return `map:${mapId}`;
}

function getRoomPlayers(mapId) {
  const list = [];
  for (const p of players.values()) {
    if (p && p.mapId === mapId) list.push(p);
  }
  return list;
}

function moveSocketToMap(socket, nextMap) {
  const prev = players.get(socket.id);
  const prevMap = prev?.mapId || "forest";
  if (nextMap === prevMap) return prevMap;

  // ✅ Leave ALL map:* rooms (prevents being in multiple maps at once)
  try{
    for (const r of socket.rooms){
      if (typeof r === "string" && r.startsWith("map:") && r !== roomOf(nextMap)){
        try{ socket.to(r).emit("player_leave", { id: socket.id }); }catch(_){}
        try{ socket.leave(r); }catch(_){}
      }
    }
  }catch(_){}

  // notify old room as well (prevents "ghost" players lingering)
  try { socket.to(roomOf(prevMap)).emit("player_leave", { id: socket.id }); } catch (_) {}

  try { socket.leave(roomOf(prevMap)); } catch (_) {}
  socket.join(roomOf(nextMap));

  if (prev) players.set(socket.id, { ...prev, mapId: nextMap });

  // let the new room know I exist
  try { socket.to(roomOf(nextMap)).emit("player_join", players.get(socket.id)); } catch (_) {}

  return prevMap;
}

io.on("connection", (socket) => {
  // Step15: host election helpers
  function ensureHost(mapId){
    mapId = String(mapId || "forest");
    const cur = mapHost.get(mapId);
    if(cur && players.has(cur)) return cur;
    // choose any player currently in that map
    for(const [id,p] of players.entries()){
      if(String(p.mapId||"forest") === mapId){
        mapHost.set(mapId, id);
        io.to(id).emit("map_host", { mapId, isHost:true });
        // notify others
        io.to(roomOf(mapId)).volatile.emit("map_host_announce", { mapId, hostId:id });
        return id;
      }
    }
    mapHost.delete(mapId);
    return null;
  }

  function notifyHostStatus(id, mapId){
    try{
      const hostId = ensureHost(mapId);
      io.to(id).emit("map_host", { mapId:String(mapId||"forest"), isHost: (hostId===id) });
    }catch(_){}
  }

  // Step15: accept mobs state only from host, relay to room
  socket.on("mobs_state_delta", (payload) => { /* server-driven mobs: ignore client */ });

  socket.on("mobs_state_full", (payload) => { /* server-driven mobs: ignore client */ });


  // Step10: latency probe
  socket.on("net_ping", (t0) => {
    try{ socket.emit("net_pong", t0); }catch(_){}
  });


  // placeholder default state
  players.set(socket.id, {
    id: socket.id,
    mapId: "forest",
    x: 0,
    y: 0,
    dir: 0,
    level: 1,
    hp: 1,
    hpMax: 1,
    alpha: 1,
    attacking: false,
    walkFrame: 0,
    atkFrame: 0,
    pet: null,
    name: null,
    t: Date.now(),
  });

  socket.join(roomOf("forest"));
  socket.emit("hello", { id: socket.id });

  // ===================== PERSONAL TRADE relay =====================
  socket.on("trade_open_req", (ev) => {
    try{
      const toId = ev && ev.toId ? String(ev.toId) : "";
      if(!toId) return;
      const peer = io.sockets.sockets.get(toId);
      if(!peer) return;

      const s = ensureSession(socket.id, toId);

      // notify both to open UI (names are best-effort)
      socket.emit("trade_open", { sessionId: s.sessionId, withId: toId, withName: (ev && ev.toName) ? String(ev.toName) : "상대" });
      peer.emit("trade_open",   { sessionId: s.sessionId, withId: socket.id, withName: "상대" });
    }catch(_){}
  });

  // ✅ 거래 제안 안전화(중복 uid / 과도한 qty / 이상한 값 정리)
  function sanitizeOfferItems(items){
    try{
      if(!Array.isArray(items)) return [];
      const out = [];
      const seenUid = new Set();
      const MAX = 12; // UI 슬롯 수에 맞춰 제한
      for(const raw of items){
        if(!raw || typeof raw !== "object") continue;

        const uid = raw.uid ? String(raw.uid) : "";
        if(uid){
          if(seenUid.has(uid)) continue;
          seenUid.add(uid);
        }

        const safe = {
          uid: uid || undefined,
          id: (raw.id!=null) ? String(raw.id) : (raw.name!=null ? String(raw.name) : "item"),
          name: (raw.name!=null) ? String(raw.name) : ((raw.id!=null) ? String(raw.id) : "아이템"),
          icon: (raw.icon!=null) ? String(raw.icon) : undefined,
          qty: 1
        };

        // optional stats (equipment)
        const copyNum = (k)=>{
          const v = raw[k];
          if(v==null) return;
          const n = Number(v);
          if(Number.isFinite(n)) safe[k] = n;
        };
        ["atk","baseAtk","def","hit","eva","critChance","critMult","enhance"].forEach(copyNum);
        if(raw.equipSlot!=null) safe.equipSlot = String(raw.equipSlot);
        if(raw.fixedAtk!=null) safe.fixedAtk = !!raw.fixedAtk;

        out.push(safe);
        if(out.length>=MAX) break;
      }
      return out;
    }catch(_){
      return [];
    }
  }



    socket.on("trade_offer", (ev) => {
    try{
      const toId = ev && ev.toId ? String(ev.toId) : "";
      if(!toId) return;

      // offer can be legacy array or {items,gold}
      let items = [];
      let gold = 0;
      const off = ev && ev.offer;
      if(Array.isArray(off)){
        items = off;
        gold = 0;
      }else if(off && typeof off === "object"){
        items = Array.isArray(off.items) ? off.items : [];
        gold = Math.max(0, (off.gold|0) || 0);
      }

      // ✅ sanitize items to prevent dup/copy exploits
      items = sanitizeOfferItems(items);

      const s = ensureSession(socket.id, toId);
      if(String(s.a) === String(socket.id)){
        s.offerA = items;
        s.goldA = gold;
      }else{
        s.offerB = items;
        s.goldB = gold;
      }

      // any offer change resets locks/accepts
      s.lockA = s.lockB = false;
      s.accA = s.accB = false;

      // tell both sides to reset local lock/accept UI (server resets on any offer change)
      io.to(s.a).emit("trade_reset", { reason:"offer_changed" });
      io.to(s.b).emit("trade_reset", { reason:"offer_changed" });

      // send to peer
      io.to(toId).emit("trade_offer", { fromId: socket.id, offer: { items, gold } });
      socket.emit("trade_offer_ack", { ok:true });

      // also tell peer locks reset
      io.to(s.a).emit("trade_lock", { fromId: s.b, locked:false });
      io.to(s.b).emit("trade_lock", { fromId: s.a, locked:false });
    }catch(_){}
  });

socket.on("trade_lock", (ev) => {
    try{
      const toId = ev && ev.toId ? String(ev.toId) : "";
      if(!toId) return;
      const locked = !!(ev && ev.locked);
      const s = ensureSession(socket.id, toId);
      if(String(s.a) === String(socket.id)) s.lockA = locked; else s.lockB = locked;
      // changing lock resets accepts
      s.accA = s.accB = false;

      io.to(toId).emit("trade_lock", { fromId: socket.id, locked });
    }catch(_){}
  });

  socket.on("trade_accept", (ev) => {
    try{
      const toId = ev && ev.toId ? String(ev.toId) : "";
      if(!toId) return;
      const s = getSession(socket.id, toId) || ensureSession(socket.id, toId);

      // ✅ 수락을 누르면 '내 쪽 잠금'도 같이 걸어줌 (서버-클라 잠금 상태 어긋남 방지)
      if(String(s.a) === String(socket.id)){
        s.accA = true;
        s.lockA = true;
      }else{
        s.accB = true;
        s.lockB = true;
      }

      // peer에도 내 잠금 상태를 전달
      try{ io.to(toId).emit("trade_lock", { fromId: socket.id, locked:true }); }catch(_){}

      // commit if both locked + accepted
      const lockedOk = !!(s.lockA && s.lockB);
      const accOk = !!(s.accA && s.accB);
      if(lockedOk && accOk){
        // A sends offerA, receives offerB
        io.to(s.a).emit("trade_commit", { sessionId:s.sessionId, withId:s.b, mySend:s.offerA||[], myRecv:s.offerB||[], myGoldSend:(s.goldA|0)||0, myGoldRecv:(s.goldB|0)||0 });
        io.to(s.b).emit("trade_commit", { sessionId:s.sessionId, withId:s.a, mySend:s.offerB||[], myRecv:s.offerA||[], myGoldSend:(s.goldB|0)||0, myGoldRecv:(s.goldA|0)||0 });
        clearSession(s.a, s.b);
      }else{
        // let peer know accept state (optional)
        io.to(toId).emit("trade_accept", { fromId: socket.id, accepted:true });
      }
    }catch(_){}
  });

  socket.on("trade_cancel", (ev) => {
    try{
      // cancel all sessions involving this socket
      for(const [k,s] of tradeSessions.entries()){
        if(!s) continue;
        if(String(s.a)===String(socket.id) || String(s.b)===String(socket.id)){
          io.to(s.a).emit("trade_cancel", { fromId: socket.id });
          io.to(s.b).emit("trade_cancel", { fromId: socket.id });
          tradeSessions.delete(k);
        }
      }
    }catch(_){}
  });

  // === Account-lite: nickname-based permanent save (file DB) ===
  socket.on("set_name", (payload) => {
    try{
      const nick = sanitizeNick(payload?.name);
      if(!nick) return;
      const prev = players.get(socket.id) || {};
      players.set(socket.id, { ...prev, name: nick, t: Date.now() });
    }catch(_){}
  });

  socket.on("save_data", (payload) => {
    try{
      const nick = sanitizeNick(payload?.nick);
      const data = payload?.data;
      if(!nick || !data || typeof data !== "object") {
        socket.emit("save_data_result", { ok:false, reason:"bad_payload" });
        return;
      }
      const fp = saveFilePath(nick);
      const out = {
        nick,
        t: Date.now(),
        data
      };
      fs.writeFile(fp, JSON.stringify(out), "utf-8", (err) => {
        if(err){
          socket.emit("save_data_result", { ok:false, reason:"write_fail" });
        }else{
          // also apply name immediately server-side
          try{
            const prev = players.get(socket.id) || {};
            players.set(socket.id, { ...prev, name: nick, t: Date.now() });
          }catch(_){}
          socket.emit("save_data_result", { ok:true, nick, t: Date.now() });
        }
      });
    }catch(_){
      try{ socket.emit("save_data_result", { ok:false, reason:"exception" }); }catch(_){}
    }
  });

  socket.on("load_data", (payload) => {
    try{
      const nick = sanitizeNick(payload?.nick);
      if(!nick){
        socket.emit("load_data_result", { ok:false, reason:"bad_nick" });
        return;
      }
      const fp = saveFilePath(nick);
      fs.readFile(fp, "utf-8", (err, raw) => {
        if(err || !raw){
          socket.emit("load_data_result", { ok:false, reason:"not_found", nick });
          return;
        }
        try{
          const obj = JSON.parse(raw);
          socket.emit("load_data_result", { ok:true, nick, t: obj?.t||0, data: obj?.data||null });
          // apply name
          try{
            const prev = players.get(socket.id) || {};
            players.set(socket.id, { ...prev, name: nick, t: Date.now() });
          }catch(_){}
        }catch(_e){
          socket.emit("load_data_result", { ok:false, reason:"parse_fail", nick });
        }
      });
    }catch(_){
      try{ socket.emit("load_data_result", { ok:false, reason:"exception" }); }catch(_){}
    }
  });


  socket.on("join_map", ({ mapId }) => {
    const nextMap = str(mapId, "forest");
    moveSocketToMap(socket, nextMap);
    try{ const st = ensureServerMobs(String(nextMap)); socket.emit("mobs_state", { mapId:String(nextMap), t: st.t, rabbits: st.rabbits, cats: st.cats, zombies: st.zombies }); }catch(_){ }
  });

  socket.on("req_snapshot", () => {
    const me = players.get(socket.id);
    const mapId = me?.mapId || "forest";
    socket.emit("snapshot", getRoomPlayers(mapId));
    try{ const st = ensureServerMobs(String(mapId)); socket.emit("mobs_state", { mapId:String(mapId), t: st.t, rabbits: st.rabbits, cats: st.cats, zombies: st.zombies }); }catch(_){ }
  });

  // === Server-authoritative mob damage (fix A/B hp desync + ghost mobs) ===
  socket.on("mob_damage", (payload) => {
    try{
      const me = players.get(socket.id);
      const mapId = str(payload?.mapId, me?.mapId || "forest");
      // only allow damaging mobs in the same map as attacker
      if(me && String(me.mapId||"forest") !== String(mapId)) return;

      const mobId = (payload && typeof payload.mobId === "string") ? payload.mobId : null;
      const dmg = Math.max(0, Math.min(999999, num(payload?.dmg, 0)));
      if(!mobId || dmg <= 0) return;

      const st = ensureServerMobs(String(mapId));
      const all = [...st.rabbits, ...st.cats, ...st.zombies];
      const m = all.find(x => x && String(x.id) === String(mobId));
      if(!m) return;

      const fromPet = !!payload?.fromPet;
      if(m && m.kind === 'zombie'){
        try{
          // when pet attacks: 30% chance zombie switches to that pet
          if(fromPet && Math.random() < 0.30){
            m.targetType = 'pet';
            m.targetOwnerId = String(me?.id || socket.id);
          }else{
            m.targetType = 'player';
            m.targetOwnerId = String(me?.id || socket.id);
          }
          m.aggroUntil = Date.now() + 12000;
        }catch(_){ }
      }

      // ignore if already dead/respawning
      if((m.respawnT||0) > 0) return;
      if((m.hp||0) <= 0) return;

      m.lastHitBy = String(socket.id);
      m.hp = Math.max(0, (m.hp||0) - dmg);
    if (m.hp <= 0 && !m.dead) {
  m.dead = true;           // ✅ 중복 지급 방지
  m.hp = 0;

  // ===== EXP 지급 (죽는 순간 1회) =====
  const gain = (m.kind === "zombie") ? 5 : ((m.expGive | 0) || 0);
  if (gain > 0) {
  io.to(String(socket.id)).emit("exp_gain", {
    gain,
    kind: m.kind,
    mobId: m.id
  });
}

  // ===================================

  // ✅ 좀비 사망 보상 (한 번만)
if (m.kind === "zombie" && m.hp <= 0 && !m.__dropGiven) {
  m.__dropGiven = true;

  const killerId = m.lastHitBy;
  if (killerId) {

    // 1️⃣ 골드 100% 지급
    io.to(String(killerId)).emit("mob_drop", {
      kind: "gold",
      amount: 5,
      x: m.x,
      y: m.y
    });

    // ✅ compatibility: some clients listen for 'gold_gain' instead of mob_drop(kind:'gold')
    io.to(String(killerId)).emit("gold_gain", { amount: 5 });

    // ✅ server-side trace (check terminal)
    try{ console.log("[loot] zombie gold +5 to", String(killerId), "mob", m.id); }catch(_){}

    // 2️⃣ 물약 3% 확률 드랍 (토끼몹 방식 그대로)
    if (Math.random() < 0.03) {
      const itemId = Math.random() < 0.5 ? "hp_potion_s" : "mp_potion_s";

      io.emit("mob_drop", {
        kind: "item",
        itemId,
        x: m.x,
        y: m.y,
        mapId: String(mapId)
      });
      try{ console.log("[loot] zombie item", itemId, "at", m.x, m.y, "map", String(mapId)); }catch(_){}
    }
  }
}


  // 기존 죽음 연출 로직 (그대로 유지)
  m.state = 'deadHold';
  m.deadHoldT = 2.0;
  m.fadeT = 1.2;
  m.alpha = 1;
  m.vx = 0;
  m.vy = 0;
}
      st.t = Date.now();
      // mobs_state will be sent on the next tick anyway; this makes it feel instant
      io.to(roomOf(mapId)).volatile.emit("mobs_state", {
        mapId,
        t: st.t,
        rabbits: st.rabbits,
        cats: st.cats,
        zombies: st.zombies,
      });
    }catch(_){ }
  });

    // Sync pet arrow visuals between players
  socket.on("pet_arrow", (ev) => {
    try{
      const me = players.get(socket.id);
      const mapId = str(ev?.mapId, me?.mapId || "forest");
      if(me && String(me.mapId||"forest") !== String(mapId)) return;
      io.to(roomOf(mapId)).emit("pet_arrow", {
        ...ev,
        mapId,
        ownerId: String(ev?.ownerId || socket.id),
        t: Date.now(),
      });
    }catch(_){ }
  });

// === Step8: delta updates (smaller upstream payloads) ===
  socket.on("me_state_delta", (patch) => {
    try{
      if(!patch || typeof patch !== "object") return;
      const prev = players.get(socket.id);
      const prevMap = prev?.mapId || "forest";
      // reuse sanitizeState: merge patch over previous known fields
      const merged = Object.assign({}, prev || {}, patch);
      const st = sanitizeState(merged, socket.id, prevMap);

      // If client changed map, move them room-side too
      if (String(st.mapId) !== String(prevMap)) {
        socket.leave(roomOf(prevMap));
        socket.join(roomOf(st.mapId));
      }

      players.set(socket.id, st);
      try{ notifyHostStatus(socket.id, st.mapId); }catch(_){ }

    }catch(_){}
  });



  socket.on("me_state", (s) => {
    const prev = players.get(socket.id);
    const prevMap = prev?.mapId || "forest";
    const st = sanitizeState(s, socket.id, prevMap);

    // If client changed map, move them room-side too (even if join_map missed)
    if (st.mapId !== prevMap) {
      moveSocketToMap(socket, st.mapId);
    }

    players.set(socket.id, { ...(players.get(socket.id) || {}), ...st });
    // Step7: avoid per-update broadcast; snapshots handle sync
  });

  // Simple room chat
  socket.on("chat_send", (payload) => {
    const me = players.get(socket.id);
    const mapId = me?.mapId || "forest";
    const raw = typeof payload?.text === "string" ? payload.text : "";
    const text = raw.replace(/[\r\n\t]/g, " ").trim().slice(0, 120);
    if (!text) return;
    io.to(roomOf(mapId)).emit("chat_msg", {
      id: socket.id,
      name: me?.name || null,
      text,
      t: Date.now(),
      mapId,
    });
  });

  socket.on("disconnect", () => {
    try{ socket.emit("trade_cancel", {}); }catch(_){ }

    const me = players.get(socket.id);
    const mapId = me?.mapId || "forest";
    try {
      socket.to(roomOf(mapId)).emit("player_leave", { id: socket.id });
    } catch (_) {}
    players.delete(socket.id);
      // Step15: host reelect if needed
      try{
        for(const [mapId, hostId] of mapHost.entries()){
          if(hostId === socket.id){ mapHost.delete(mapId); ensureHost(mapId); }
        }
      }catch(_){ }

  });
});

// Periodic room snapshots
setInterval(() => {
  const now = Date.now();
  const byMap = new Map();
  for (const p of players.values()){
    const mapId = String(p.mapId || "forest");
    if(!byMap.has(mapId)) byMap.set(mapId, []);
    byMap.get(mapId).push(p);
  }

  const doFull = (now - __lastFullSnapAt) > 3000; // full snapshot every 3s for safety
  if(doFull) __lastFullSnapAt = now;

  for (const [mapId, list] of byMap.entries()) {
    // pack
    const packed = list.map(p => ({
      id: p.id,
      x: p.x, y: p.y,
      dir: p.dir,
      level: p.level,
      hp: p.hp, hpMax: p.hpMax,
      alpha: p.alpha,
      attacking: p.attacking,
      walkFrame: p.walkFrame,
      atkFrame: p.atkFrame,
      pet: p.pet || null,
      name: p.name || null,
      t: p.t || now,
    }));

    // Full snapshot periodically (keeps client resilient)
    if(doFull){
      io.to(roomOf(mapId)).volatile.emit("players_state", packed);
      const m = new Map();
      for(const p of packed){
        const key = [
          p.x, p.y, p.dir,
          p.attacking?1:0, (p.walkFrame|0), (p.atkFrame|0),
          (p.hp|0), (p.hpMax|0), (p.alpha||1),
          (p.pet?1:0),
          (p.pet?(p.pet.x||0):0), (p.pet?(p.pet.y||0):0),
          (p.pet?(p.pet.dir|0):0),
          (p.pet?(p.pet.attacking?1:0):0), (p.pet?(p.pet.walkFrame|0):0), (p.pet?(p.pet.atkFrame|0):0),
          (p.pet?(p.pet.hp|0):0), (p.pet?(p.pet.hpMax|0):0), (p.pet?(p.pet.alpha||1):0)
        ].join("|");
        m.set(p.id, key);
      }
      lastSentByMap.set(mapId, m);
      continue;
    }

    // Delta mode
    let prevMap = lastSentByMap.get(mapId);
    if(!prevMap) prevMap = new Map();

    const changed = [];
    const cur = new Map();
    for(const p of packed){
      const key = [
        p.x, p.y, p.dir,
        p.attacking?1:0, (p.walkFrame|0), (p.atkFrame|0),
          (p.hp|0), (p.hpMax|0), (p.alpha||1),
          (p.pet?1:0),
          (p.pet?(p.pet.x||0):0), (p.pet?(p.pet.y||0):0),
          (p.pet?(p.pet.dir|0):0),
          (p.pet?(p.pet.attacking?1:0):0), (p.pet?(p.pet.walkFrame|0):0), (p.pet?(p.pet.atkFrame|0):0),
          (p.pet?(p.pet.hp|0):0), (p.pet?(p.pet.hpMax|0):0), (p.pet?(p.pet.alpha||1):0)
      ].join("|");
      cur.set(p.id, key);
      if(prevMap.get(p.id) !== key){
        changed.push(p);
      }
    }

    // removals
    const removed = [];
    for(const id of prevMap.keys()){
      if(!cur.has(id)) removed.push(id);
    }

    // emit only if needed
    if(changed.length){
      io.to(roomOf(mapId)).volatile.emit("players_delta", changed);
    }
    if(removed.length){
      io.to(roomOf(mapId)).volatile.emit("players_remove", removed);
    }

    lastSentByMap.set(mapId, cur);
  }
}, 120);

// === Step14: stale cleanup (ghost prevention) ===
// If a client disappears without clean disconnect, remove after TTL and notify room.
setInterval(() => {
  try{
    const now = Date.now();
    const ttl = 6000; // 6s no updates => stale
    const removedByMap = new Map(); // mapId -> [id]
    for(const [id, p] of players.entries()){
      const t = Number(p.t || 0);
      if(now - t > ttl){
        const mapId = String(p.mapId || "forest");
        players.delete(id);
        if(!removedByMap.has(mapId)) removedByMap.set(mapId, []);
        removedByMap.get(mapId).push(id);
      }
    }
    for(const [mapId, ids] of removedByMap.entries()){
      try{ io.to(roomOf(mapId)).volatile.emit("players_remove", ids); }catch(_){}
    }
  }catch(_){}
}, 1500);



server.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
});


// === ZOMBIE LOOT PATCH (AUTO) ===
io.on("connection",(socket)=>{
  socket.on("_zombie_loot_test",()=>{});
});
// NOTE: Actual loot emit happens where zombie dies; ensured by server build.

io.on('connection',socket=>{
 });