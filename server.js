// One malformed packet or a momentary network fault must not take the whole
// service down: every player on this box loses their match when it does, and a
// crash loop is what gets the deployment marked failed. Installed before the
// requires below so even a load-time failure is reported instead of exiting 1.
process.on('uncaughtException', (err) => {
    console.error('[PROCESS] uncaught exception:', err);
});
process.on('unhandledRejection', (reason) => {
    console.error('[PROCESS] unhandled rejection:', reason);
});

// On Render an exit-1 with no visible reason is almost always a missing
// dependency, which happens when the service's Root Directory is not the folder
// that holds package.json, so `npm install` installed nothing. Say so plainly.
function load(name) {
    try {
        return require(name);
    } catch (err) {
        console.error(
            `[BOOT] Cannot load "${name}": ${err.message}\n` +
            `[BOOT] Fix on Render -> Settings:\n` +
            `[BOOT]   Root Directory = the folder that contains package.json\n` +
            `[BOOT]   Build Command  = npm install\n` +
            `[BOOT]   Start Command  = node server.js\n` +
            `[BOOT]   Node Version   = 18 or newer`
        );
        process.exitCode = 1;
        throw err;
    }
}

const http = require('http');
const crypto = require('crypto');
const wsLib = load('ws');
const WebSocketServer = wsLib.WebSocketServer || wsLib.Server;
const WebSocket = wsLib.WebSocket;

const PORT = process.env.PORT || 3000;

// ==========================================
// 1. OAUTH TOKEN MEMORY STORE
// ==========================================
const oauthTokens = new Map(); // state -> { access_token, refresh_token, expires_at, user }

// ---- the handful of things express was doing ----
// Written against node's own http so the only package this service needs to boot
// is ws. Every response stays permissive exactly as cors() left it, and a body is
// capped because a POST to this port can come from anywhere.
const MAX_BODY_BYTES = 64 * 1024;

function respond(res, status, type, body) {
    res.writeHead(status, {
        'Content-Type': type,
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end(body);
}

function respondJson(res, status, obj) {
    respond(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));
}

function readBody(req, res, done) {
    let raw = '';
    let failed = false;
    req.on('data', (chunk) => {
        if (failed) return;
        raw += chunk;
        if (raw.length > MAX_BODY_BYTES) {
            failed = true;
            respondJson(res, 413, { error: "Body too large" });
            req.destroy();
        }
    });
    req.on('end', () => { if (!failed) done(raw); });
    req.on('error', () => {});
}

// Health check endpoint
function handleHealth(req, res) {
    respondJson(res, 200, {
        status: "online",
        service: "Flame Strike Game Server",
        voice: !!(process.env.LIVEKIT_API_KEY && process.env.LIVEKIT_API_SECRET),
        timestamp: new Date().toISOString()
    });
}

// OAuth Callback from Supabase / Google
// Supabase OAuth redirects with hash fragment (#access_token=...&refresh_token=...&state=...)
// This page reads the hash and submits it back to the server
function handleCallback(req, res) {
    respond(res, 200, 'text/html; charset=utf-8', `
<!DOCTYPE html>
<html>
<head>
    <title>Logging in...</title>
    <style>
        body { background: #0b0f19; color: #38bdf8; font-family: sans-serif; display: flex; align-items: center; justify-content: center; height: 100vh; margin: 0; }
        .box { text-align: center; background: #131d31; padding: 30px; border-radius: 12px; border: 1px solid #1e293b; }
    </style>
</head>
<body>
    <div class="box">
        <h2>Flame Strike Authentication</h2>
        <p>Logging in, please return to your game...</p>
        <p id="debug" style="font-size: 12px; color: #666;"></p>
    </div>
    <script>
        // Check both hash and query string for tokens
        const hash = window.location.hash.substring(1);
        const search = window.location.search.substring(1);
        const params = new URLSearchParams(hash || search);
        
        const accessToken = params.get('access_token');
        const refreshToken = params.get('refresh_token');
        const state = params.get('state');
        
        document.getElementById('debug').innerText = 'State: ' + (state || 'none') + ' | Token: ' + (accessToken ? 'found' : 'missing');
        
        if (accessToken) {
            // If no state, use a fallback global state
            const finalState = state || 'global_fallback';
            
            fetch('/auth/save-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ state: finalState, access_token: accessToken, refresh_token: refreshToken })
            }).then(() => {
                document.querySelector('p').innerText = "Logged in successfully! You can switch back to the game.";
                setTimeout(() => window.close(), 1500);
            }).catch(err => {
                document.querySelector('p').innerText = "Error: " + err.message;
            });
        } else {
            document.querySelector('p').innerText = "No token found. Please try again.";
        }
    </script>
</body>
</html>
    `);
}

// Internal endpoint to store extracted token
function handleSaveToken(req, res) {
    readBody(req, res, (raw) => {
        let body = {};
        try { body = JSON.parse(raw || '{}'); } catch (err) { body = {}; }
        const { state, access_token, refresh_token } = body;
        console.log('[AUTH] Save-token called. State:', state, 'Token present:', !!access_token);

        if (access_token) {
            const finalState = state || 'global_fallback';
            oauthTokens.set(finalState, {
                access_token,
                refresh_token,
                created_at: Date.now()
            });
            // Also store under global_fallback for Zero-State bridge
            oauthTokens.set('global_fallback', {
                access_token,
                refresh_token,
                created_at: Date.now()
            });
            // Auto cleanup after 5 minutes
            setTimeout(() => {
                oauthTokens.delete(finalState);
                oauthTokens.delete('global_fallback');
            }, 5 * 60 * 1000);
            console.log('[AUTH] Token saved successfully for state:', finalState);
            respondJson(res, 200, { success: true });
            return;
        }
        respondJson(res, 400, { error: "Missing token" });
    });
}

// Godot polls this endpoint during login
function handlePoll(req, res, state) {
    if (!state) {
        return respondJson(res, 400, { error: "Missing state query param" });
    }

    // Try exact state match first
    if (oauthTokens.has(state)) {
        const tokenData = oauthTokens.get(state);
        oauthTokens.delete(state); // One-time use
        return respondJson(res, 200, {
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token,
            pending: false
        });
    }

    // Zero-State fallback: if global_fallback exists, use it
    if (oauthTokens.has('global_fallback')) {
        const tokenData = oauthTokens.get('global_fallback');
        oauthTokens.delete('global_fallback'); // One-time use
        return respondJson(res, 200, {
            access_token: tokenData.access_token,
            refresh_token: tokenData.refresh_token,
            pending: false
        });
    }

    respondJson(res, 200, { pending: true });
}

// ==========================================
// VOICE (LiveKit) ACCESS TOKENS
// ==========================================
// The lobby voice chat runs on a LiveKit server. A client cannot be trusted
// with the signing secret, so it asks this endpoint for a short-lived access
// token instead. The token is a plain HS256 JWT, which node's own crypto can
// sign - that keeps this service's only dependency at ws.
//
// The LiveKit server URL and its key/secret come from the environment, so the
// same build works for LiveKit Cloud or a self-hosted box:
//   LIVEKIT_URL         wss://xxxxx.livekit.cloud
//   LIVEKIT_API_KEY     the project's API key
//   LIVEKIT_API_SECRET  the project's API secret
// Until those are set, /voice/token answers 503 and the game keeps voice off.
const VOICE_TOKEN_TTL_SECONDS = 6 * 60 * 60;

function base64url(input) {
    return Buffer.from(input).toString('base64')
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Keeps an identity/room name to safe characters so it cannot smuggle
// separators or grow without bound.
function sanitizeId(value) {
    return String(value || '').replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64);
}

function makeLiveKitToken(apiKey, apiSecret, identity, room) {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'HS256', typ: 'JWT' };
    const payload = {
        iss: apiKey,
        sub: identity,
        name: identity,
        nbf: now - 5,
        exp: now + VOICE_TOKEN_TTL_SECONDS,
        video: {
            room: room,
            roomJoin: true,
            canPublish: true,
            canSubscribe: true,
            canPublishData: true
        }
    };
    const body = base64url(JSON.stringify(header)) + '.' + base64url(JSON.stringify(payload));
    const sig = crypto.createHmac('sha256', apiSecret).update(body).digest();
    return body + '.' + base64url(sig);
}

function handleVoiceToken(req, res) {
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    if (!apiKey || !apiSecret) {
        return respondJson(res, 503, { error: "Voice not configured" });
    }
    const params = new URL(req.url, 'http://localhost').searchParams;
    const identity = sanitizeId(params.get('identity'))
        || ('guest-' + Math.random().toString(36).slice(2, 10));
    const room = sanitizeId(params.get('room')) || 'lobby';
    const token = makeLiveKitToken(apiKey, apiSecret, identity, room);
    console.log('[VOICE] token issued for', identity, 'in room', room);
    respondJson(res, 200, {
        token: token,
        url: process.env.LIVEKIT_URL || '',
        room: room,
        identity: identity
    });
}

// Everything that is not a websocket upgrade lands here: the routes above,
// and a plain 404 for the rest.
function routeHttp(req, res) {
    const path = String(req.url || '').split('?')[0];
    if (req.method === 'OPTIONS') {
        respond(res, 204, 'text/plain; charset=utf-8', '');
        return;
    }
    if (req.method === 'GET' && path === '/') { handleHealth(req, res); return; }
    if (req.method === 'GET' && path === '/auth/callback') { handleCallback(req, res); return; }
    if (req.method === 'POST' && path === '/auth/save-token') { handleSaveToken(req, res); return; }
    if (req.method === 'GET' && path === '/voice/token') { handleVoiceToken(req, res); return; }
    if (req.method === 'GET' && path === '/auth/poll') {
        handlePoll(req, res, new URL(req.url, 'http://localhost').searchParams.get('state'));
        return;
    }
    respondJson(res, 404, { error: "Not found" });
}

// ==========================================
// 2. WEBSOCKET REAL-TIME MATCHMAKING
// ==========================================
const server = http.createServer(routeHttp);
const wss = new WebSocketServer({ server });

// Mode queues: array of { ws, uid, team_size, character_id, username, player_uid }
const queues = {
    "MUMMY_VS_HUMAN": [],
    "ZOMBIE_ECLIPSE": [],
    "PVP4": []
};

// Team queues: mode -> array of { teamId, slot, teamSize, members: [same shape as above] }
const teamQueues = {
    "MUMMY_VS_HUMAN": [],
    "ZOMBIE_ECLIPSE": [],
    "PVP4": []
};

// The team slots a search can ask for. A queue is a separate pool per
// (mode, slot), so Solo can only ever meet Solo and Squad only Squad.
const TEAM_SLOTS = [1, 2, 3, 4];

// Active match rooms: match_id -> { players: [ws1, ws2], mode }
const matches = new Map();
let matchCounter = 1000;

// A phone that drops mid-match gets this long to come back before the match is
// forfeited: mobile nets flap for seconds at a time, so an instant loss on the
// first closed socket was punishing a wobble like a rage-quit. The harness
// shortens it via RECONNECT_GRACE_MS so forfeit tests do not wait 15 real seconds.
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 15000;

// ---- Authoritative team (party) state ----
const clientsByUid = new Map();   // player_uid -> ws (last connection wins)
const teams = new Map();          // team_id -> { id, leaderUid, maxSize, members: [{ws, uid, username, characterId, bundleId}] }
let teamCounter = 5000;

// Supabase hands UIDs back as floats, so the same player can arrive as
// "667336" or "667336.0". Everything is keyed on the integer form.
function uidKey(value) {
    const raw = String(value === undefined || value === null ? "" : value).trim();
    if (raw === "") return "";
    const asInt = parseInt(raw, 10);
    return isNaN(asInt) || asInt <= 0 ? "" : String(asInt);
}

function sendJson(ws, payload) {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
}

function bindUid(ws, data) {
    const key = uidKey(data && data.player_uid);
    if (key && key !== ws.playerUid) {
        if (ws.playerUid && clientsByUid.get(ws.playerUid) === ws) clientsByUid.delete(ws.playerUid);
        ws.playerUid = key;
        clientsByUid.set(key, ws);
    }
    return ws.playerUid || "";
}

function teamOf(ws) {
    return ws.teamId && teams.has(ws.teamId) ? teams.get(ws.teamId) : null;
}

function bundleOf(row) {
    // -1 means "wearing the character's own default look". The client maps any
    // slot it does not have to the same fallback, so an unknown number is only
    // ever cosmetic, never a crash.
    return row.bundleId === undefined || row.bundleId === null ? -1 : row.bundleId;
}

function bundleIdOf(data) {
    const v = parseInt(data && data.bundle_id, 10);
    return isNaN(v) || v < -1 ? -1 : v;
}

function memberInfo(m) {
    return {
        player_uid: m.uid,
        username: m.username,
        character_id: m.characterId,
        bundle_id: bundleOf(m)
    };
}

// Clients attach their identity (UID, name, equipped character) to every team
// message, so a player who equips or buys a character while already in a party —
// or while queued — is carried with their new model instead of the one they
// registered with.
function refreshIdentity(uid, data) {
    if (!uid) return;
    const name = String(data.username || "").trim();
    const charId = parseInt(data.character_id, 10);
    const bundleId = parseInt(data.bundle_id, 10);
    const patch = (row) => {
        if (name !== "") row.username = name;
        if (!isNaN(charId) && charId > 0) row.characterId = charId;
        if (!isNaN(bundleId) && bundleId >= -1) row.bundleId = bundleId;
    };
    for (const team of teams.values()) {
        const member = team.members.find(m => m.uid === uid);
        if (member) patch(member);
    }
    for (const room of customRooms.values()) {
        const member = room.players.find(m => m.uid === uid) || room.spectators.find(m => m.uid === uid);
        if (member) patch(member);
    }
    for (const mode of Object.keys(queues)) {
        for (const entry of queues[mode]) {
            // Queue rows can carry the raw Supabase float UID ("948290.0")
            // while `uid` here is already int-normalized — compare both
            // through uidKey or a solo player's late lobby equip never
            // patches the queued snapshot and the opponent dresses robot.
            if (uidKey(entry.playerUid) === uid) patch(entry);
        }
    }
    for (const mode of Object.keys(teamQueues)) {
        for (const group of teamQueues[mode]) {
            for (const entry of group.members) {
                if (uidKey(entry.playerUid) === uid) patch(entry);
            }
        }
    }
    // Live match rooms too: a mid-match re-ready (equip poll resend) or a
    // party member whose ready handshake never lands must still repaint
    // every other screen. Without this, refreshIdentity patched the
    // queue/team rows but the room entries PvP4 state is built from
    // kept the queue-time robot — the "second player is a robot" bug.
    for (const room of matches.values()) {
        let patched = false;
        for (const entry of (room.entries || [])) {
            // entry.uid can be the raw number/float form — normalize both
            // sides or the live patch silently misses (robot stays).
            if (uidKey(entry.uid) === uid) { patch(entry); patched = true; }
        }
        // The room was built from the queue snapshot and match_found was
        // already delivered with it. If this refresh landed after pairing
        // (late lobby equip / profile sync finishing), every seat must get
        // a fresh roster NOW, or opponent screens keep dressing the old
        // robot from their cached match_data. match_state alone is a
        // second chance, but a refresh before ready must not be lost.
        if (patched && typeof room.matchFoundPayloadFor === "function") {
            console.log(`[IDENTITY] uid ${uid} refreshed in live room ${room.matchId || "?"} -> re-sent match_found roster to all seats`);
            for (const entry of (room.entries || [])) {
                if (entry.ws && entry.ws.readyState === WebSocket.OPEN) {
                    sendJson(entry.ws, room.matchFoundPayloadFor(entry));
                }
            }
            if (room.watchers) {
                for (const w of room.watchers) {
                    if (w.ws && w.ws.readyState === WebSocket.OPEN) {
                        sendJson(w.ws, room.matchFoundPayloadFor(room.entries[0] || {}));
                    }
                }
            }
        }
    }
}

function teamPayload(team) {
    return {
        type: "team_update",
        team_id: team.id,
        leader_uid: team.leaderUid,
        max_size: team.maxSize,
        members: team.members.map(memberInfo),
        chat_history: teamChatHistory.get(team.id) || []
    };
}

function openTeamPayload() {
    return Array.from(teams.values())
        .filter(team => team.members.length >= 2 && team.members.length < team.maxSize && !teamIsQueued(team.id))
        .map(team => {
            const leader = team.members.find(member => member.uid === team.leaderUid) || team.members[0];
            return {
                team_id: team.id,
                leader_uid: team.leaderUid,
                leader_name: leader ? leader.username : "Player",
                player_count: team.members.length,
                max_size: team.maxSize
            };
        });
}

function cleanTeamChatMessage(raw) {
    const text = String(raw || '')
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 40);
    // Keep team chat readable while masking common English and Romanized Nepali slurs.
    return text.replace(/\b(?:fuck|fuk|lado|laudo|puti|pudi|mugi|madarchut|madarchod|maderchod)\b/gi, '****');
}

function teamIsQueued(teamId) {
    return Object.values(teamQueues).some(queue => queue.some(group => group.teamId === teamId));
}

function broadcastOpenTeams() {
    const payload = JSON.stringify({ type: "open_teams", teams: openTeamPayload() });
    for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
}

// The "you have no team" message doubles as the lobby-clear signal client-side.
const NO_TEAM = { type: "team_update", team_id: "", leader_uid: "", max_size: 1, members: [] };

function teamError(ws, reason) {
    sendJson(ws, { type: "team_error", reason: String(reason || "") });
}

function broadcastTeam(team) {
    const payload = teamPayload(team);
    for (const m of team.members) sendJson(m.ws, payload);
    broadcastOpenTeams();
}

function createTeam(ws, uid, username, characterId, bundleId, maxSize) {
    const id = "team_" + (teamCounter++);
    const team = {
        id: id,
        leaderUid: uid,
        maxSize: maxSize,
        inviters: {},
        inviteTimes: {},
        joinRequests: {},
        members: [{ ws: ws, uid: uid, username: username, characterId: characterId, bundleId: bundleId }]
    };
    teams.set(id, team);
    ws.teamId = id;
    return team;
}

function removeFromTeamQueue(teamId) {
    for (const mode of Object.keys(teamQueues)) {
        teamQueues[mode] = teamQueues[mode].filter(g => g.teamId !== teamId);
    }
}

function forgetTeam(team) {
    for (const request of Object.values(team.joinRequests || {})) {
        if (request && request.ws && request.ws.readyState === WebSocket.OPEN) {
            sendJson(request.ws, { type: "group_join_result", team_id: team.id, success: false, reason: "That group is no longer available." });
        }
    }
    teams.delete(team.id);
    removeFromTeamQueue(team.id);
    for (const m of team.members) {
        if (m.ws.teamId === team.id) m.ws.teamId = null;
    }
    broadcastOpenTeams();
}

function disbandTeam(team) {
    const members = team.members.slice();
    forgetTeam(team);
    for (const m of members) {
        sendJson(m.ws, NO_TEAM);
        sendJson(m.ws, { type: "match_cancelled" });
    }
}

// A party of one is not a party: as soon as a team drops below two members the
// remaining player is released and may pick Solo/Duo/Squad again.
function shrinkTeam(team, leavingWs, kickedMessage) {
    const members = team.members.slice();
    team.members = team.members.filter(m => m.ws !== leavingWs);
    if (leavingWs) {
        leavingWs.teamId = null;
        if (kickedMessage) sendJson(leavingWs, kickedMessage);
        sendJson(leavingWs, NO_TEAM);
        sendJson(leavingWs, { type: "match_cancelled" });
    }

    if (team.members.length < 2) {
        forgetTeam(team);
        for (const m of team.members) {
            m.ws.teamId = null;
            sendJson(m.ws, NO_TEAM);
            sendJson(m.ws, { type: "match_cancelled" });
        }
        return;
    }

    // A queue entry must never hold a departed member, and the rest have to stop
    // searching: the roster they queued with no longer exists.
    removeFromTeamQueue(team.id);
    for (const m of team.members) sendJson(m.ws, { type: "match_cancelled" });
    broadcastTeam(team);
}

function leaveTeam(ws) {
    const team = teamOf(ws);
    if (!team) {
        sendJson(ws, NO_TEAM);
        return;
    }
    if (team.leaderUid === ws.playerUid) {
        // The leader owns the party: everyone is released, leader included.
        team.members = team.members.filter(m => m.ws !== ws);
        ws.teamId = null;
        sendJson(ws, NO_TEAM);
        disbandTeam(team);
        return;
    }
    shrinkTeam(team, ws);
}

const KICKED_MESSAGE = "The leader has removed you from the team.";

function kickMember(leaderWs, targetUid) {
    const team = teamOf(leaderWs);
    if (!team) { teamError(leaderWs, "You are not in a team"); return; }
    if (team.leaderUid !== leaderWs.playerUid) { teamError(leaderWs, "Only the team leader can remove players"); return; }
    if (targetUid === team.leaderUid) { teamError(leaderWs, "The leader cannot be removed"); return; }

    const target = team.members.find(m => m.uid === targetUid);
    if (!target) { teamError(leaderWs, "That player is not in your team"); return; }

    shrinkTeam(team, target.ws, {
        type: "team_kicked",
        team_id: team.id,
        reason: KICKED_MESSAGE
    });
    console.log(`[TEAM] leader ${leaderWs.playerUid} removed ${targetUid} from ${team.id}`);
}

function removeFromAllQueues(ws) {
    for (const mode of Object.keys(queues)) {
        const idx = queues[mode].findIndex(p => p.ws === ws);
        if (idx !== -1) {
            queues[mode].splice(idx, 1);
            console.log(`[QUEUE] Player removed from ${mode}. Queue size: ${queues[mode].length}`);
        }
    }
    for (const mode of Object.keys(teamQueues)) {
        for (const group of teamQueues[mode]) {
            group.members = group.members.filter(m => m.ws !== ws);
        }
        teamQueues[mode] = teamQueues[mode].filter(g => g.members.length > 0);
    }
}

// ==========================================
// 0. CROSS-SERVER: HUB AND RELAY
// ==========================================
// One deployment is the hub (Asia 1) and owns every team, queue and room. The
// other seven forward every player packet to it, so a player on Europe meets a
// player on Oceania exactly like two players on the same server. On the hub a
// relayed player is a plain object that mimics a socket (send/readyState), which
// is why the whole game engine below works on both without knowing which one it
// holds.
// The fleet runs this one file with no per-service configuration: each
// deployment reads its own RENDER_EXTERNAL_URL, and the service whose address is
// HUB_HOST becomes the hub while every other one links itself to it. An explicit
// HUB_URL still wins, which is how the local test harness runs eight processes
// on one machine.
const HUB_HOST = String(process.env.HUB_HOST || "dark-ward-sever.onrender.com").trim().toLowerCase();
const HUB_RECONNECT_MS = 3000;

function hostOf(url) {
    return String(url || "").trim().toLowerCase()
        .replace(/^wss?:\/\//, "").replace(/^https?:\/\//, "")
        .split("/")[0].split("@").pop();
}

// A scheme the ws client can dial, or "" - never a throw, because a typo in one
// dashboard field was enough to crash-loop a deployment out of existence.
function asWsUrl(url) {
    const raw = String(url || "").trim();
    if (raw === "") return "";
    if (/^(wss|ws):\/\//i.test(raw)) return raw;
    if (/^https?:\/\//i.test(raw)) return raw.replace(/^http/i, "ws");
    return "";
}

const selfHost = hostOf(process.env.RENDER_EXTERNAL_URL || process.env.SERVICE_URL || "");
const autoHubUrl = (selfHost !== "" && selfHost !== HUB_HOST) ? "wss://" + HUB_HOST : "";

let HUB_URL = autoHubUrl;
if (process.env.HUB_URL !== undefined) {
    const clean = asWsUrl(process.env.HUB_URL);
    if (clean === "" && String(process.env.HUB_URL).trim() !== "") {
        // A typo in the dashboard must not split the fleet: fall back to what this
        // service's own address says its role is instead of quietly going private.
        console.warn(`[CONFIG] HUB_URL="${process.env.HUB_URL}" is not a ws(s):// address. ` +
            (autoHubUrl === "" ? "Running as the hub." : `Relaying to ${autoHubUrl} instead.`));
    } else {
        HUB_URL = clean;
    }
}
// The hub pointing at itself is a loop, not a link: a relayed packet would leave
// this process and come straight back to it.
if (HUB_URL !== "" && hostOf(HUB_URL) === selfHost) HUB_URL = "";

const REGION_ID = String(process.env.REGION_ID || selfHost ||
    ("region_" + PORT + "_" + Math.random().toString(36).slice(2, 8)));

// ---- relay mode (this process forwards its players to the hub) ----
const connsById = new Map(); // connId -> local player socket
let relayConnCounter = 0;
let hubWs = null;
let hubTimer = null;

function connectToHub() {
    if (HUB_URL === "") return;
    if (hubWs && (hubWs.readyState === WebSocket.OPEN || hubWs.readyState === WebSocket.CONNECTING)) return;
    try {
        hubWs = new WebSocket(HUB_URL);
    } catch (err) {
        console.error('[RELAY] cannot dial hub URL:', err.message);
        hubWs = null;
        clearTimeout(hubTimer);
        hubTimer = setTimeout(connectToHub, HUB_RECONNECT_MS);
        return;
    }
    hubWs.on('open', () => {
        console.log(`[RELAY] linked to hub ${HUB_URL} as ${REGION_ID}`);
        if (hubWs._socket) hubWs._socket.setNoDelay(true);
        hubWs.send(JSON.stringify({ type: "hub_register", region_id: REGION_ID }));
        // Players who joined while the link was down are announced again.
        for (const ws of wss.clients) {
            if (!ws.isRegion && ws.connId) {
                hubWs.send(JSON.stringify({ type: "relay_open", conn: ws.connId }));
            }
        }
    });
    hubWs.on('message', (message, isBinary) => {
        if (isBinary) {
            // Voice relay from the hub: [0x59][1-byte len][connId][voice frame].
            if (message.length > 3 && message[0] === 0x59) {
                const len = message[1];
                if (2 + len <= message.length) {
                    const target = connsById.get(message.subarray(2, 2 + len).toString("utf8"));
                    if (target && target.readyState === WebSocket.OPEN) {
                        target.send(message.subarray(2 + len));
                    }
                }
            }
            return;
        }
        let data;
        try { data = JSON.parse(message.toString()); } catch (e) { return; }
        if (data.type === "hub_to") {
            const target = connsById.get(String(data.conn));
            if (target && target.readyState === WebSocket.OPEN) target.send(String(data.data));
        }
    });
    hubWs.on('close', () => {
        console.log('[RELAY] hub link dropped, retrying...');
        hubWs = null;
        wakeHub();
        clearTimeout(hubTimer);
        hubTimer = setTimeout(connectToHub, HUB_RECONNECT_MS);
    });
    hubWs.on('error', () => {});
}

// The hub is the one service every region depends on, and a free instance sleeps
// when nobody is knocking. A relay's own socket attempt does not wake it, so this
// plain HTTP GET to its health root does - at most once a minute.
let lastWakeAt = 0;

function wakeHub() {
    if (HUB_URL === "") return;
    const now = Date.now();
    if (now - lastWakeAt < 60000) return;
    lastWakeAt = now;
    try {
        const host = hostOf(HUB_URL);
        const req = http.get({ host: host, path: "/", timeout: 5000 }, (res) => res.resume());
        req.on('error', () => {});
        req.on('timeout', () => req.destroy());
    } catch (err) {
        console.error('[RELAY] hub wake-up failed:', err.message);
    }
}

function relayToHub(ws, data) {
    if (!hubWs || hubWs.readyState !== WebSocket.OPEN) return;
    hubWs.send(JSON.stringify({ type: "relay_msg", conn: ws.connId, data: data }));
}

// ---- hub mode (this process owns the game and hears every region) ----
const regionLinks = new Map(); // regionId -> { ws, peers: Map(connId -> peer) }
let regionCounter = 0;

function makePeer(regionId, connId) {
    const link = regionLinks.get(regionId);
    const peer = {
        __peer: true,
        regionId: regionId,
        connId: connId,
        readyState: 1, // WebSocket.OPEN
        isAlive: true,
        send: (text) => {
            const l = regionLinks.get(regionId);
            if (l && l.ws.readyState === WebSocket.OPEN) {
                l.ws.send(JSON.stringify({ type: "hub_to", conn: connId, data: text }));
            }
        },
        sendBinary: (buf) => {
            const l = regionLinks.get(regionId);
            if (l && l.ws.readyState === WebSocket.OPEN) {
                l.ws.send(makeVoiceRelay(connId, buf));
            }
        }
    };
    if (link) {
        if (link.peers.has(connId)) return link.peers.get(connId);
        link.peers.set(connId, peer);
    }
    return peer;
}

function registerRegion(ws, data) {
    const regionId = String(data.region_id || ("region_" + (++regionCounter)));
    ws.isRegion = true;
    ws.regionId = regionId;
    if (regionLinks.has(regionId)) {
        // The same id linking twice means the old socket is a zombie of a
        // half-dropped link: retire it so its close handler frees nothing twice.
        try { regionLinks.get(regionId).ws.close(); } catch (e) {}
    }
    regionLinks.set(regionId, { ws: ws, peers: new Map() });
    console.log(`[HUB] region ${regionId} linked`);
}

function handleRegionControl(ws, data) {
    const link = regionLinks.get(ws.regionId);
    if (!link) return;
    if (data.type === "relay_open") {
        makePeer(ws.regionId, String(data.conn));
        console.log(`[HUB] player ${data.conn} opened on ${ws.regionId}`);
    } else if (data.type === "relay_msg") {
        const peer = link.peers.get(String(data.conn));
        if (!peer) return;
        try {
            handleClientMessage(peer, data.data);
        } catch (err) {
            console.error('[HUB] relayed message error:', err);
        }
    } else if (data.type === "relay_close") {
        const peer = link.peers.get(String(data.conn));
        if (peer) {
            link.peers.delete(String(data.conn));
            dropPeer(peer);
        }
    }
}

function dropRegionLink(ws) {
    const link = regionLinks.get(ws.regionId);
    if (!link) return;
    regionLinks.delete(ws.regionId);
    for (const peer of link.peers.values()) dropPeer(peer);
    console.log(`[HUB] region ${ws.regionId} dropped (${link.peers.size} players released)`);
}

// ---- voice relay ------------------------------------------------------------
// Android phones run voice over the game socket instead of the LiveKit plugin
// (its native layer SIGSEGVs there). A voice room is just a sanitized key the
// hub groups sockets under: every 0x56 PCM frame a member sends is relayed to
// the other members only. Regions never see the key, they only ferry frames.

const voiceGroups = new Map(); // voiceKey -> Set of member bodies (socket or peer)
const VOICE_FRAME_MAX = 4096;
const teamChatHistory = new Map(); // team id -> last 40 messages for active/rejoining teammates

// Lobby and match keys are short ids, so a whitelist is the whole sanitizer.
function sanitizeVoiceKey(raw) {
    return String(raw || "").replace(/[^A-Za-z0-9_\-]/g, "").slice(0, 64);
}

function leaveVoice(ws) {
    const key = ws.voiceKey;
    if (!key) return;
    ws.voiceKey = "";
    const set = voiceGroups.get(key);
    if (set && set.delete(ws)) {
        if (set.size === 0) voiceGroups.delete(key);
        else sendVoiceList(key);
    }
}

function sendVoiceList(key) {
    const set = voiceGroups.get(key);
    if (!set) return;
    const uids = [];
    for (const body of set) {
        if (body.playerUid && body.readyState === WebSocket.OPEN) uids.push(body.playerUid);
    }
    const txt = JSON.stringify({ type: "voice_list", voice_key: key, uids: uids });
    for (const body of set) body.send(txt);
}

// A player's own frame: [0x56][16-byte uid][int16 LE PCM]. The uid rides along
// so clients can mute per player without trusting the relay's routing.
function relayVoice(ws, frame) {
    const set = ws.voiceKey ? voiceGroups.get(ws.voiceKey) : null;
    if (!set) return;
    for (const body of set) {
        if (body === ws) continue;
        if (body.sendBinary) body.sendBinary(frame);
        else body.send(frame);
    }
}

// Region -> hub voice framing: [0x59][1-byte len][connId][voice frame]. The
// connId is variable length, hence the length byte.
function makeVoiceRelay(connId, frame) {
    const id = Buffer.from(String(connId), "utf8");
    const out = Buffer.alloc(2 + id.length + frame.length);
    out[0] = 0x59;
    out[1] = id.length;
    id.copy(out, 2);
    frame.copy(out, 2 + id.length);
    return out;
}

wss.on('connection', (ws) => {
    console.log('[WS] New connection');
    // Voice frames are tiny and leave every 50 ms. Nagle would hold a frame back
    // waiting for the previous ACK, so it lands late and bunched with the next
    // one — it is the delay heard as "not at the same time" and the jitter the
    // receiver then has to smooth. Every socket here is latency-bound, so off.
    if (ws._socket) ws._socket.setNoDelay(true);
    ws.isAlive = true;
    ws.isRegion = false;
    ws.regionId = "";
    if (HUB_URL !== "") {
        ws.connId = "c" + (++relayConnCounter);
        connsById.set(ws.connId, ws);
    }
    let firstMsg = true;

    ws.on('pong', () => {
        ws.isAlive = true;
    });

    ws.on('message', (message, isBinary) => {
        if (isBinary) {
            // 0x59 from a linked region is a member's voice frame; 0x56 from a
            // player socket is the member itself. Anything else is ignored.
            if (message.length > 3 && message[0] === 0x59) {
                if (ws.isRegion) {
                    const link = regionLinks.get(ws.regionId);
                    const len = message[1];
                    if (link && 2 + len <= message.length) {
                        const peer = link.peers.get(message.subarray(2, 2 + len).toString("utf8"));
                        if (peer) relayVoice(peer, message.subarray(2 + len));
                    }
                }
                return;
            }
            if (message[0] === 0x56 && message.length >= 19 && message.length <= VOICE_FRAME_MAX) {
                if (HUB_URL !== "") {
                    if (hubWs && hubWs.readyState === WebSocket.OPEN) {
                        hubWs.send(makeVoiceRelay(ws.connId, message));
                    }
                } else {
                    relayVoice(ws, message);
                }
            }
            return;
        }
        let data;
        try {
            data = JSON.parse(message.toString());
        } catch (err) {
            console.error('[WS ERROR] Failed to parse message:', err);
            return;
        }
        // A relay's first frame is its handshake; anything else is a player.
        if (firstMsg) {
            firstMsg = false;
            if (HUB_URL === "" && data.type === "hub_register") {
                registerRegion(ws, data);
                return;
            }
        }
        if (ws.isRegion) { handleRegionControl(ws, data); return; }
        if (HUB_URL !== "") { relayToHub(ws, data); return; }
        handleClientMessage(ws, data);
    });

    ws.on('close', () => {
        if (ws.isRegion) { dropRegionLink(ws); return; }
        if (HUB_URL !== "") {
            connsById.delete(ws.connId);
            if (hubWs && hubWs.readyState === WebSocket.OPEN) {
                hubWs.send(JSON.stringify({ type: "relay_close", conn: ws.connId }));
            }
            return;
        }
        dropPeer(ws);
    });

    if (HUB_URL !== "" && hubWs && hubWs.readyState === WebSocket.OPEN) {
        hubWs.send(JSON.stringify({ type: "relay_open", conn: ws.connId }));
    }
});

// A player left, on a real socket or through a dropped region link: every
// queue, team and room this body was part of hears about it exactly once.
function dropPeer(ws) {
    console.log('[WS] Player disconnected');
    leaveVoice(ws);
    if (ws.playerUid && clientsByUid.get(ws.playerUid) === ws) {
        clientsByUid.delete(ws.playerUid);
    }
    removeFromAllQueues(ws);
    leaveTeam(ws);
    leaveCustomRoom(ws);
    // Everyone still waiting sees their pool shrink instead of counting a
    // closed socket toward the required body count.
    broadcastAllPools();

    if (ws.matchId && matches.has(ws.matchId)) {
        const room = matches.get(ws.matchId);
        const gone = room.entries.find(e => e.ws === ws);
        // A watcher leaving is not a player leaving: no disconnect is announced
        // and the round keeps its bodies.
        if (!gone && (room.watchers || []).some(w => w.ws === ws)) {
            room.watchers = room.watchers.filter(w => w.ws !== ws);
            if (room.players.length === 0 && room.watchers.length === 0) matches.delete(ws.matchId);
            return;
        }

        if (room.game && room.game.phase !== "finished") {
            // Loaded arenas are the only way a match starts, so a player who
            // drops out beforehand releases the rest instead of freezing them.
            if (room.game.phase === "waiting") {
                cancelMummyWaiting(room);
                return;
            }
            // Walking out of a live match is a forfeit, whatever the round was
            // doing: the side still in the arena takes the match outright, so
            // nobody is left fighting a ghost until the clock runs out. But a
            // dropped phone is not necessarily a walk-out - mobile nets flap -
            // so the entry stays seated, marked gone, for RECONNECT_GRACE_MS.
            // The room forfeits only if the player never comes back.
            if (gone) {
                gone.gone = true;
                room.players = room.players.filter(other => other !== ws);
                const txt = JSON.stringify({
                    type: "player_disconnected",
                    player_uid: gone.uid,
                    spawn_index: gone.spawnIndex
                });
                for (const otherWs of room.players) {
                    if (otherWs.readyState === WebSocket.OPEN) otherWs.send(txt);
                }
                armGraceTimer(room);
                return;
            }
        }

        room.players = room.players.filter(other => other !== ws);
        room.entries = room.entries.filter(e => e.ws !== ws);
        const txt = JSON.stringify({
            type: "player_disconnected",
            player_uid: gone ? gone.uid : "",
            spawn_index: gone ? gone.spawnIndex : -1
        });
        for (const otherWs of room.players) {
            if (otherWs.readyState === WebSocket.OPEN) otherWs.send(txt);
        }
        // A shared room only closes once nobody is left in it.
        if (room.players.length === 0) matches.delete(ws.matchId);
    }
}

function spawnIndexForSeat(mode, sideIndex, seatIndex, slotSize) {
    // Team spawn layout (Spawn 1..8 markers in Godot, 0-based indices here):
    // 1v1: A=Spawn1, B=Spawn5
    // 2v2: A=Spawn1,2, B=Spawn5,6
    // 3v3: A=Spawn1,2,3, B=Spawn5,6,7
    // 4v4: A=Spawn1,2,3,4, B=Spawn5,6,7,8
    // Zombie Eclipse is authored/ring-mapped as 4v4 using contiguous 0..7.
    if (mode === ZOMBIE_MODE) {
        return sideIndex * slotSize + seatIndex;
    }
    const teamABase = 0; // Spawn 1
    const teamBBase = 4; // Spawn 5
    const base = sideIndex === 0 ? teamABase : teamBBase;
    return base + seatIndex;
}

function makeRoom(mode, sides, watchers) {
    // One shared room for the whole opposing set: 1v1 = 2 players, 2v2 = 4,
    // 3v3 = 6, 4v4 = 8. Each side keeps a contiguous block of spawn indexes so
    // teams start on opposite sides of the arena, never stacked.
    //
    // Last line of defence: an uneven pair of sides, a closed socket or a player
    // already seated elsewhere never turns into a room, whatever the queue did.
    const sizeA = sides[0] ? sides[0].members.length : 0;
    const sizeB = sides[1] ? sides[1].members.length : 0;
    if (sizeA === 0 || sizeB === 0 || sizeA !== sizeB) {
        console.warn(`[MATCH REJECTED] uneven sides ${sizeA}v${sizeB} for ${mode}`);
        return false;
    }
    // The infection mode is written for full squads: an 8-body room is what the
    // rules, the counters and the arena's two team halves are all built on.
    if (mode === ZOMBIE_MODE && sizeA !== ZOMBIE_TEAM_SIZE) {
        console.warn(`[MATCH REJECTED] zombie rooms are ${ZOMBIE_TEAM_SIZE}v${ZOMBIE_TEAM_SIZE}, not ${sizeA}v${sizeB}`);
        return false;
    }
    const seats = sides.reduce((all, g) => all.concat(g.members), []);
    if (seats.some(m => !m.ws || m.ws.readyState !== WebSocket.OPEN)) {
        console.warn(`[MATCH REJECTED] a socket closed before the room opened for ${mode}`);
        return false;
    }
    if (new Set(seats.map(m => m.ws)).size !== seats.length) {
        console.warn(`[MATCH REJECTED] the same player was seated twice for ${mode}`);
        return false;
    }

    const slotSize = sizeA;
    const usedSpawns = new Set();
    const matchId = `match_${matchCounter++}`;
    const entries = [];

    sides.forEach((group, sideIndex) => {
        group.members.forEach((m, i) => {
            // The queue snapshot is a few seconds old by pairing time, while the
            // live party roster is not — so a member who equipped a different
            // character after the leader queued enters with the new one.
            const team = m.ws && m.ws.teamId ? teams.get(m.ws.teamId) : null;
            const live = team ? team.members.find(x => x.uid === m.playerUid) : null;
            const spawnIndex = spawnIndexForSeat(mode, sideIndex, i, slotSize);
            if (usedSpawns.has(spawnIndex)) {
                console.warn(`[MATCH REJECTED] duplicate spawn ${spawnIndex} in ${mode}`);
                return;
            }
            usedSpawns.add(spawnIndex);
            entries.push({
                ws: m.ws,
                uid: m.playerUid || "",
                username: (live && live.username) || m.username || "Player",
                characterId: (live && live.characterId) || m.characterId || 1,
                bundleId: live && live.bundleId !== undefined ? live.bundleId : (m.bundleId !== undefined ? m.bundleId : -1),
                weaponPath: m.weaponPath || m.weapon_path || "",
                teamId: group.teamId || "",
                side: sideIndex,
                team: sideIndex === 0 ? "A" : "B",
                teamName: MUMMY_TEAM_NAMES[sideIndex] || (sideIndex === 0 ? "TEAM A" : "TEAM B"),
                spawnIndex: spawnIndex,
                spawnId: spawnIndex + 1
            });
        });
    });

    if (entries.length !== seats.length || entries.length !== slotSize * 2) {
        console.warn(`[MATCH REJECTED] seat/spawn assignment incomplete for ${mode} (${entries.length}/${slotSize * 2})`);
        return false;
    }

    const room = {
        players: entries.map(e => e.ws),
        watchers: (watchers || []).filter(w => w.ws && w.ws.readyState === WebSocket.OPEN),
        mode: mode,
        matchId: matchId,
        slotSize: slotSize,
        entries: entries
    };
    matches.set(matchId, room);
    console.log(`[MATCH FOUND] ${entries.length} bodies in ${matchId} for ${mode} ${slotSize}v${slotSize} (${sides.map(s => s.teamId || 'solo').join(' vs ')})`);

    const roomPayloadFor = (self) => {
        const rosterNow = entries.map(e => ({
            id: mummyIdOf(e),
            player_uid: e.uid,
            username: e.username,
            character_id: e.characterId,
            bundle_id: bundleOf(e),
            spawn_index: e.spawnIndex,
            spawn_id: e.spawnId,
            side: e.side,
            team: e.team,
            team_name: e.teamName,
            team_id: e.teamId
        }));
        const enemy = entries.find(e => e.side !== self.side) || null;
        return {
            type: "match_found",
            mode: mode,
            match_id: matchId,
            // Top-level UID of THIS seat: clients read match_data.player_uid
            // to attach identity to match_ready. Without it the ready
            // handshake went out UID-less, refreshIdentity missed the row,
            // and remote screens kept the queue-time robot outfit.
            player_uid: self.uid,
            spawn_index: self.spawnIndex,
            spawn_id: self.spawnId,
            side: self.side,
            team: self.team,
            team_name: self.teamName,
            total_players: entries.length,
            team_size: slotSize,
            team_id: self.teamId,
            players: rosterNow,
            // Kept for the arena client, which still labels the first enemy it sees.
            opponent: enemy ? {
                character_id: enemy.characterId,
                username: enemy.username,
                player_uid: enemy.uid,
                spawn_index: enemy.spawnIndex,
                spawn_id: enemy.spawnId,
                side: enemy.side,
                team: enemy.team
            } : {}
        };
    };
    room.matchFoundPayloadFor = roomPayloadFor;

    for (const self of entries) {
        self.ws.matchId = matchId;
        self.ws.matchSpawnIndex = self.spawnIndex;
        self.ws.matchUid = self.uid;
        self.ws.matchSide = self.side;
        self.ws.matchTeam = self.team;
        sendJson(self.ws, roomPayloadFor(self));
    }

    // Watchers ride the same match without a body: the same arena, the same
    // roster and the same state frames, but no seat, spawn or role.
    for (const w of room.watchers) {
        w.ws.matchId = matchId;
        sendJson(w.ws, {
            type: "match_found",
            mode: mode,
            match_id: matchId,
            spectator: true,
            total_players: entries.length,
            team_size: slotSize,
            spectator_count: room.watchers.length,
            players: roster
        });
    }

    if (mode === MUMMY_MODE) initMummyMatch(room);
    else if (mode === ZOMBIE_MODE) initZombieMatch(room);
    else if (mode === PVP4_MODE) initPvp4Match(room);
    return true;
}

// ---- One queue, both pools ----
// A search is keyed on (mode, slot) and nothing else: a party keeps its own
// roster and seats a whole side, and the seats it left open are filled by the
// players who searched that exact slot alone. Nothing is invented and nothing
// is resized - a room opens only when every side is exactly the slot the players
// themselves picked, so a pool that cannot reach slot * 2 real bodies just keeps
// waiting. Fewest strangers first, so two parties that are already full meet
// each other before a single one of their seats is handed to someone off the
// street.
function processMatchQueue(mode) {
    if (!queues[mode] || !teamQueues[mode]) return;
    for (const slot of TEAM_SLOTS) {
        dropRepeatSoloEntries(mode, slot);
        for (let guard = 0; guard < 16; guard++) {
            const plan = planRoom(mode, slot);
            if (!plan) break;
            // makeRoom re-checks every socket, seat and side size one last time;
            // a refusal leaves the whole pool exactly as it was.
            if (!makeRoom(mode, plan.sides)) break;
            for (const g of plan.groups) {
                const idx = teamQueues[mode].indexOf(g);
                if (idx !== -1) teamQueues[mode].splice(idx, 1);
            }
            for (const e of plan.solos) {
                const idx = queues[mode].indexOf(e);
                if (idx !== -1) queues[mode].splice(idx, 1);
            }
        }
    }
    broadcastAllPools();
}

// The same body must never hold two seats in one pool: the newest search wins.
function dropRepeatSoloEntries(mode, slot) {
    const seen = new Set();
    queues[mode] = queues[mode].filter(e => {
        if (e.slot !== slot) return true;
        if (seen.has(e.ws)) return false;
        seen.add(e.ws);
        return true;
    });
}

function usableGroups(mode, slot) {
    return teamQueues[mode].filter(g => g.slot === slot
        && g.members.length <= slot
        && g.members.every(m => queueEntryUsable(m, mode, slot)));
}

// Every way of filling one side out of whole parties, with the lone seats each
// leaves. A slot is at most 4, so enumerating the subsets costs nothing and it
// is the only honest way to find that a 3-party plus one searcher is a team.
function sidePacks(groups, slot) {
    const packs = [{ groups: [], openSeats: slot }];
    for (const g of groups) {
        const added = [];
        for (const p of packs) {
            const open = p.openSeats - g.members.length;
            if (open < 0) continue;
            added.push({ groups: p.groups.concat([g]), openSeats: open });
        }
        packs.push(...added);
    }
    packs.sort((a, b) => a.openSeats - b.openSeats || b.groups.length - a.groups.length);
    return packs;
}

function planRoom(mode, slot) {
    const groups = usableGroups(mode, slot);
    const solos = queues[mode].filter(e => e.slot === slot && queueEntryUsable(e, mode, slot));
    const packs = sidePacks(groups, slot);
    for (const a of packs) {
        for (const b of packs) {
            if (a.groups.some(g => b.groups.includes(g))) continue;
            if (a.openSeats + b.openSeats > solos.length) continue;
            const mine = solos.slice(0, a.openSeats);
            const theirs = solos.slice(a.openSeats, a.openSeats + b.openSeats);
            return {
                sides: [mixSide(a, mine), mixSide(b, theirs)],
                groups: a.groups.concat(b.groups),
                solos: mine.concat(theirs)
            };
        }
    }
    return null;
}

function mixSide(pack, soloSlice) {
    const members = [];
    for (const g of pack.groups) {
        for (const m of g.members) members.push(m);
    }
    return {
        // A side made of more than one source belongs to nobody's party.
        teamId: pack.groups.length === 1 && soloSlice.length === 0 ? pack.groups[0].teamId : "",
        members: members.concat(soloSlice)
    };
}

function squadTargetSlot(mode, requestedSlot) {
    // Match at the slot the player picked (1v1/2v2/3v3/4v4).
    // Solo/party fillers are combined only within that same slot.
    if (mode === MUMMY_MODE) return requestedSlot;
    return requestedSlot;
}

function queueTeam(mode, team, requestedSlot) {
    const slot = squadTargetSlot(mode, requestedSlot);
    const allyUidsOf = (uid) => team.members.filter(m => m.uid !== uid).map(m => m.uid);
    const group = {
        teamId: team.id,
        mode: mode,
        slot: slot,
        requestedSlot: requestedSlot,
        teamSize: slot,
        queuedAt: Date.now(),
        members: team.members.map(m => ({
            ws: m.ws,
            mode: mode,
            slot: slot,
            requestedSlot: requestedSlot,
            characterId: m.characterId,
            bundleId: bundleOf(m),
            weaponPath: m.weaponPath || (m.ws && m.ws.weaponPath) || "",
            username: m.username,
            playerUid: m.uid,
            teamId: team.id,
            allyUids: allyUidsOf(m.uid)
        }))
    };
    teamQueues[mode].push(group);
    for (const member of group.members) {
        sendJson(member.ws, {
            type: "team_searching",
            team_id: team.id,
            mode: mode,
            team_size: slot,
            preferred_team_size: requestedSlot,
            player_count: group.members.length,
            required_players: slot * 2
        });
    }
    processMatchQueue(mode);
}

// A queued body is only usable while its socket is open, it is still asking for
// this exact mode and slot, and it has not meanwhile been placed in a room.
function queueEntryUsable(entry, mode, slot) {
    return !!entry && !!entry.ws
        && entry.ws.readyState === WebSocket.OPEN
        && entry.mode === mode
        && entry.slot === slot
        && !(entry.ws.matchId && matches.has(entry.ws.matchId));
}

// Everyone searching one (mode, slot) is competing for the same seats, so the
// number a waiting phone is shown counts every body already sitting in that
// pool: the lone searchers plus the members of any party short of the slot.
function broadcastPoolStatus(mode, slot) {
    if (!queues[mode]) return;
    const pool = queues[mode].filter(e => e.slot === slot);
    const required = slot * 2;
    let bodies = pool.filter(e => queueEntryUsable(e, mode, slot)).length;
    for (const g of usableGroups(mode, slot)) bodies += g.members.length;
    for (const e of pool) {
        sendJson(e.ws, {
            type: "player_joined",
            mode: mode,
            team_size: slot,
            player_count: Math.min(bodies, required),
            required_players: required
        });
    }
}

function broadcastAllPools() {
    for (const mode of Object.keys(queues)) {
        for (const slot of TEAM_SLOTS) broadcastPoolStatus(mode, slot);
    }
}

// ---- Mummy vs Human: server-authoritative 1v1 / 2v2 / 3v3 / 4v4 match ----
// The clients only report proximity; every role, timer tick, knockdown, revive,
// elimination, point and the final result is decided here so all screens agree.
const MUMMY_MODE = "MUMMY_VS_HUMAN";
const PVP4_MODE = "PVP4";
const PVP4_TEAM_NAMES = ["TEAM TIGER", "TEAM LION"];
const PVP4_WIN_POINTS = { 1: 20, 2: 30, 4: 50 };
const PVP4_HP = 400;
const PVP4_RESPAWN_MS = 3000;
const PVP4_SHOT_MAX_RANGE = 120;
const PVP4_SHOT_MIN_INTERVAL_MS = 60;
const PVP4_ZONE_LEG_MAX = 1.0;
// (Leg proposals are accepted below the head band; the window
// constant documents the measured thigh/hip span ~1.25 m.)
// Rendered bodies are ~2.8 m tall now: head centre ~2.62 m, neck
// ~2.25 m, so the strict headshot line is 2.41 m (face/head passes,
// neck stays BODY). Mirrors the client's PVP4_ZONE_HEADSHOT_MIN.
const PVP4_ZONE_HEAD_MIN = 2.25;
const PVP4_ZONE_HEADSHOT_MIN = 2.41;
const PVP4_WEAPON_DAMAGE = {
    // AK47 is zone-based in PvP4: head 395, body 50-55, legs 35-40.
    "res://Weapon/ak47.glb": { head: [395, 395], body: [50, 55], leg: [35, 40] },
    "res://Weapon/p90_final.glb": { body: [30, 40], head: [60, 80], leg: [30, 40] },
    "res://Weapon/awm.glb": { body: [360, 360], head: [400, 400], leg: [360, 360] }
};
// Every gun a PvP4 client may legitimately hold (client WEAPON_PATHS).
// Anything outside this set is cosmetic-forged and normalized to AK47.
const PVP4_KNOWN_WEAPONS = new Set([
    "res://Weapon/ak47.glb", "res://Weapon/p90_final.glb", "res://Weapon/awm.glb",
    "res://Weapon/ump.45.glb", "res://Weapon/shotgun-_benelli_m90_xm1014.glb",
    "res://Weapon/scar_heavy_mk17.glb", "res://Weapon/svd_dragunov.glb",
    "res://Weapon/sks.glb", "res://Weapon/mp40.glb", "res://Weapon/mp5.glb",
    "res://Weapon/low-poly_ots-14_groza_1.glb",
    "res://Weapon/high-poly_clean_topology_m1887_shotgun.glb", "res://Weapon/bizon.glb"
]);

function pvp4IdOf(entry) {
    return entry.uid !== "" && entry.uid !== undefined && entry.uid !== null
        ? String(entry.uid) : `slot_${entry.spawnIndex}`;
}

function pvp4WeaponOf(entry) {
    const path = String(entry.weaponPath || entry.weapon_path || "");
    // Any known gun is carried/shown; only the three store guns have
    // PvP4 damage rows, everything else falls back to AK47 damage.
    return PVP4_KNOWN_WEAPONS.has(path) ? path : "res://Weapon/ak47.glb";
}

function pvp4WinPoints(slotSize) {
    return PVP4_WIN_POINTS[slotSize] || 50;
}

function pvp4ZoneFor(victimPos, hitY, headshotFlag, proposedZone) {
    // Server-authoritative zone decision. The victim's latest relayed
    // feet position is the frame of reference; the shooter's bone
    // classifier only PROPOSES a zone (head/body incl. arms+hands,
    // leg), and the proposal is accepted only inside the measured
    // height window for that body part, so a forged "head" claim at
    // knee height degrades by band instead of stealing 395 damage.
    // Measured across every PvP4 dress: neck 2.00-2.73 m, head
    // 2.08-2.66 m above the feet; hands hang at 0.8-2.2 m and are
    // BODY. HEADSHOT only on the actual face/head (strict line):
    // a neck/throat proposal is BODY by spec, however tall the dress.
    // Windows: head >= 1.55 m (strict), leg < 1.45 m.
    const vy = victimPos && victimPos.y !== undefined && victimPos.y !== null
        && Number.isFinite(Number(victimPos.y)) ? Number(victimPos.y) : null;
    if (vy === null || !Number.isFinite(Number(hitY))) return "body";
    const rel = Number(hitY) - vy;
    const proposal = proposedZone === "head" || proposedZone === "leg" || proposedZone === "body"
        ? proposedZone : (headshotFlag === true ? "head" : null);
    if (proposal === "head" && rel >= PVP4_ZONE_HEADSHOT_MIN) return "head";
    if (proposal === "head") return "body";
    if (proposal === "leg" && rel < PVP4_ZONE_HEAD_MIN) return "leg";
    if (proposal === "body") {
        // The bone classifier is authoritative for the low-value
        // zones: a hand beside the hip (rel ~0.9) or raised beside
        // the head (rel ~2.1) is BODY, and the plain height bands
        // must not re-zone it into leg/head. Only the generous
        // sanity window applies — a "body" claim far below the feet
        // or absurdly above the head is forged and falls through.
        if (rel >= -0.5 && rel < 3.2) return "body";
    }
    // No (plausible) bone proposal: the plain feet-relative bands
    // decide — only the strict AK47 headshot line (face/head band)
    // counts, with or without the legacy flag; the 1.85-1.95 neck
    // band is BODY. Then legs, then body.
    if (rel >= PVP4_ZONE_HEADSHOT_MIN) return "head";
    if (rel < PVP4_ZONE_LEG_MAX) return "leg";
    return "body";
}

function pvp4DamageFor(weaponPath, zone) {
    const weapon = PVP4_WEAPON_DAMAGE[weaponPath] || PVP4_WEAPON_DAMAGE["res://Weapon/ak47.glb"];
    const key = zone === "head" || zone === "leg" ? zone : "body";
    const range = weapon[key] || weapon.body;
    return range[0] + Math.floor(Math.random() * (range[1] - range[0] + 1));
}

function initPvp4Match(room) {
    const sideSize = room.entries.filter(e => e.side === 0).length;
    room.game = {
        kind: "pvp4",
        phase: "waiting",
        ready: new Set(),
        sideSize: sideSize,
        winPoints: pvp4WinPoints(sideSize),
        sideScore: [0, 0],
        winnerSide: -1,
        combat: {},
        killEvents: [],
        settled: false
    };
    for (const e of room.entries) {
        room.game.combat[pvp4IdOf(e)] = {
            hp: PVP4_HP,
            alive: true,
            respawnAt: 0,
            lastAttacker: null,
            lastShotAt: 0,
            lastShotIds: [],
            shots: 0,
            kills: 0
        };
        e.lastStateSent = "";
    }
    broadcastPvp4State(room, true);
}

function pvp4StatePayload(room, self) {
    const g = room.game;
    const selfId = pvp4IdOf(self);
    const selfCombat = g.combat[selfId] || { hp: PVP4_HP, alive: true, respawnAt: 0 };
    return {
        type: "match_state",
        match_id: room.matchId,
        mode: room.mode,
        phase: g.phase,
        side_size: g.sideSize,
        team_names: PVP4_TEAM_NAMES,
        side_score: g.sideScore.slice(),
        win_points: g.winPoints,
        winner_side: g.winnerSide,
        hp_max: PVP4_HP,
        respawn_seconds: 3,
        ready_count: g.ready.size,
        required_players: room.entries.length,
        self_id: selfId,
        self_hp: selfCombat.hp,
        self_alive: selfCombat.alive,
        self_respawn_ms: selfCombat.alive ? 0 : Math.max(0, (selfCombat.respawnAt || 0) - Date.now()),
        players: room.entries.map(e => {
            const id = pvp4IdOf(e);
            const c = g.combat[id] || { hp: PVP4_HP, alive: true, respawnAt: 0, kills: 0, shots: 0 };
            return {
                id: id,
                player_uid: e.uid,
                username: e.username,
                character_id: e.characterId,
                bundle_id: bundleOf(e),
                weapon_path: pvp4WeaponOf(e),
                spawn_index: e.spawnIndex,
                side: e.side,
                hp: c.hp,
                alive: c.alive,
                respawn_ms: c.alive ? 0 : Math.max(0, (c.respawnAt || 0) - Date.now()),
                kills: c.kills || 0,
                shots: c.shots || 0
            };
        }),
        kill_events: (g.killEvents || []).map(k => ({
            killer_id: k.killerId,
            killer_name: k.killerName,
            victim_id: k.victimId,
            victim_name: k.victimName,
            time: k.time,
            type: k.type,
            headshot: !!k.headshot
        }))
    };
}

function broadcastPvp4State(room, force) {
    if (!room || !room.game || room.game.kind !== "pvp4") return;
    for (const e of room.entries) {
        const payload = JSON.stringify(pvp4StatePayload(room, e));
        if (!force && payload === e.lastStateSent) continue;
        e.lastStateSent = payload;
        if (e.ws.readyState === WebSocket.OPEN) e.ws.send(payload);
    }
    for (const w of room.watchers || []) {
        if (w.ws.readyState !== WebSocket.OPEN) continue;
        const payload = JSON.stringify(pvp4StatePayload(room, { uid: "", spawnIndex: -1, characterId: 0 }));
        if (!force && payload === w.lastStateSent) continue;
        w.lastStateSent = payload;
        w.ws.send(payload);
    }
}

function endPvp4Match(room, winningSide) {
    const g = room.game;
    if (!g || g.phase === "finished") return;
    g.phase = "finished";
    g.settled = true;
    g.winnerSide = winningSide;
    console.log(`[PVP4] match over in ${room.matchId}: ${PVP4_TEAM_NAMES[winningSide]} wins ${g.sideScore[0]}-${g.sideScore[1]}`);
    broadcastPvp4State(room, true);
    releaseMatchSockets(room);
    matches.delete(room.matchId);
}

function tickPvp4Matches() {
    const now = Date.now();
    for (const room of matches.values()) {
        const g = room.game;
        if (!g || g.kind !== "pvp4" || g.phase !== "playing") continue;
        let changed = false;
        for (const id of Object.keys(g.combat)) {
            const c = g.combat[id];
            if (!c.alive && c.respawnAt > 0 && now >= c.respawnAt) {
                c.hp = PVP4_HP;
                c.alive = true;
                c.respawnAt = 0;
                changed = true;
            }
        }
        if (changed) broadcastPvp4State(room, true);
    }
}

function handlePvp4Shot(room, shooter, data) {
    const g = room.game;
    if (!g || g.phase !== "playing" || g.settled) return;
    const shooterId = pvp4IdOf(shooter);
    const shooterState = g.combat[shooterId];
    if (!shooterState || !shooterState.alive) return;
    const now = Date.now();
    if (now - (shooterState.lastShotAt || 0) < PVP4_SHOT_MIN_INTERVAL_MS) return;

    // One physical bullet = one damage registration. A repeated shot_id
    // (retry, duplicate packet, double emission) is dropped before any
    // state changes; the 60 ms floor above only throttles spam, it is
    // not a substitute for per-shot identity.
    const shotId = String(data.shot_id || "");
    if (!Array.isArray(shooterState.lastShotIds)) shooterState.lastShotIds = [];
    if (shotId !== "" && shooterState.lastShotIds.includes(shotId)) return;
    shooterState.lastShotAt = now;
    shooterState.shots = (shooterState.shots || 0) + 1;
    if (shotId !== "") {
        shooterState.lastShotIds.push(shotId);
        if (shooterState.lastShotIds.length > 256) {
            shooterState.lastShotIds = shooterState.lastShotIds.slice(-256);
        }
    }

    const targetId = String(data.target_id || "");
    const victim = room.entries.find(e => pvp4IdOf(e) === targetId);
    if (!victim || victim === shooter || victim.side === shooter.side) return;
    const victimState = g.combat[targetId];
    if (!victimState || !victimState.alive) return;

    const hitX = Number(data.hit_x);
    const hitY = Number(data.hit_y);
    const hitZ = Number(data.hit_z);
    if (!Number.isFinite(hitX) || !Number.isFinite(hitY) || !Number.isFinite(hitZ)) return;
    const to = { x: hitX, y: hitY, z: hitZ };
    const from = shooter.pos && Number.isFinite(Number(shooter.pos.x)) && Number.isFinite(Number(shooter.pos.z))
        ? shooter.pos : to;
    const dx = to.x - Number(from.x || 0);
    const dy = to.y - Number(from.y || 0);
    const dz = to.z - Number(from.z || 0);
    if (Math.sqrt(dx * dx + dy * dy + dz * dz) > PVP4_SHOT_MAX_RANGE) return;

    // Server decides the zone. The client only proposes it: the hit
    // height is re-measured against the victim's last relayed feet
    // position, and AK47 gets its strict headshot line. A forged
    // "headshot" flag away from the victim's head therefore degrades
    // to body/leg instead of stealing 395 damage.
    const weaponPath = pvp4WeaponOf(shooter);
    const zone = pvp4ZoneFor(victim.pos, hitY, data.headshot === true, data.hit_zone);
    const headshot = zone === "head";
    const damage = pvp4DamageFor(weaponPath, zone);
    victimState.hp = Math.max(0, victimState.hp - damage);
    victimState.lastAttacker = shooterId;

    // The damage receipt goes to the shooter (hitmarker + floating
    // number) AND to the victim so their own HP bar updates immediately.
    // Everyone else still learns the resulting HP from the authoritative
    // match_state broadcast below — one source of HP.
    sendJson(shooter.ws, {
        type: "pvp4_hit_result",
        match_id: room.matchId,
        target_id: targetId,
        target_name: victim.username || "Player",
        damage: damage,
        hit_zone: zone,
        headshot: headshot,
        shot_id: shotId,
        hit_x: to.x,
        hit_y: to.y,
        hit_z: to.z,
        killed: victimState.hp <= 0,
        target_hp: victimState.hp
    });
    if (victim !== shooter && victim.ws) {
        sendJson(victim.ws, {
            type: "pvp4_hit_result",
            match_id: room.matchId,
            target_id: targetId,
            target_name: victim.username || "Player",
            damage: damage,
            hit_zone: zone,
            headshot: headshot,
            shot_id: shotId,
            hit_x: to.x,
            hit_y: to.y,
            hit_z: to.z,
            killed: victimState.hp <= 0,
            target_hp: victimState.hp
        });
    }

    if (victimState.hp > 0) {
        broadcastPvp4State(room, true);
        return;
    }

    victimState.alive = false;
    victimState.respawnAt = now + PVP4_RESPAWN_MS;
    shooterState.kills = (shooterState.kills || 0) + 1;
    g.sideScore[shooter.side] += 1;
    g.killEvents.push({
        killerId: shooterId,
        killerName: shooter.username || "Player",
        victimId: targetId,
        victimName: victim.username || "Player",
        time: now,
        type: "kill",
        headshot: headshot
    });
    if (g.killEvents.length > 12) g.killEvents = g.killEvents.slice(-12);
    console.log(`[PVP4] ${shooter.username} eliminated ${victim.username} (${headshot ? "HEADSHOT " : ""}${damage} dmg) score ${g.sideScore[0]}-${g.sideScore[1]} in ${room.matchId}`);
    if (g.sideScore[shooter.side] >= g.winPoints) {
        endPvp4Match(room, shooter.side);
        return;
    }
    broadcastPvp4State(room, true);
}
// The two teams are the two sides of the arena. Clash Squad rules: every round
// is worth exactly one point, and the first team to reach the win line takes the
// match. Because no round can end without a winner, the score can never tie, and
// the match is over by round 2 * MUMMY_WIN_POINTS - 1 at the latest (4-3).
const MUMMY_TEAM_NAMES = ["TEAM TIGER", "TEAM LION"];
const MUMMY_WIN_POINTS = parseInt(process.env.MUMMY_WIN_POINTS, 10) || 4;
// The knockdown bar: once downed, a Human bleeds this whole HP away over
// MUMMY_DOWN_SECONDS and is eliminated when it empties.
const MUMMY_HP = 400;
const MUMMY_DAMAGE_PER_HIT = 67;  // 6 hits to defeat (6 * 67 = 402, capped at 400)
const MUMMY_DOWN_SECONDS = parseInt(process.env.MUMMY_DOWN_SECONDS, 10) || 30;
const MUMMY_REVIVE_SECONDS = parseInt(process.env.MUMMY_REVIVE_SECONDS, 10) || 5;
const MUMMY_DOWN_MS = MUMMY_DOWN_SECONDS * 1000;
const MUMMY_REVIVE_MS = MUMMY_REVIVE_SECONDS * 1000;
// A reviver stops counting the moment its heartbeats go silent (dropped socket,
// run away, scene quit) instead of leaving a channel frozen at 4/5 seconds.
const MUMMY_REVIVE_HEARTBEAT_MS = 2000;
// The gap that lets a fully-eliminated side be confirmed before the next round.
const MUMMY_BREAK_MS = (parseInt(process.env.MUMMY_BREAK_SECONDS, 10) || 3) * 1000;

// ---- Zombie Infection mode (ZOMBIE_ECLIPSE) ----
// Strictly 4v4. Every round one player on each team wakes as a zombie; one touch
// from a zombie turns any enemy human on the spot, and every turn is +1 on the
// catcher's team counter. A round is exactly two minutes and the higher counter
// takes it; the match is eight rounds and the higher round tally takes the match.
const ZOMBIE_MODE = "ZOMBIE_ECLIPSE";
const ZOMBIE_TEAM_SIZE = 4;
const ZOMBIE_ROUNDS = parseInt(process.env.ZOMBIE_ROUNDS, 10) || 8;
const ZOMBIE_ROUND_MS = (parseInt(process.env.ZOMBIE_ROUND_SECONDS, 10) || 120) * 1000;
const ZOMBIE_BREAK_MS = (parseInt(process.env.ZOMBIE_BREAK_SECONDS, 10) || 5) * 1000;
// Mirrors ATTACK_RANGE in zombie_match.gd: the reach a zombie actually swings.
const ZOMBIE_ATTACK_RANGE = parseFloat(process.env.ZOMBIE_ATTACK_RANGE) || 2.6;
const ZOMBIE_TEAM_NAMES = ["TEAM TIGER", "TEAM LION"];

// ==========================================
// 3. CUSTOM ROOMS (Free Fire style room browser)
// ==========================================
// A custom room is neither a party nor a match: the host publishes it to the
// room list, up to 8 players take the eight seats, and watchers sit outside the
// seats up to the host's spectator limit. The password never leaves this
// process - the list only says whether one is set.
const CUSTOM_ROOM_MAX_PLAYERS = 8;
const CUSTOM_ROOM_MAX_SPECTATORS = 6;
const CUSTOM_ROOM_NAME_MAX = 20;
// Numbers only: a lobby password is typed on a phone keypad, so digits are what
// players actually remember.
const CUSTOM_ROOM_PASSWORD_RE = /^\d{0,12}$/;
const CUSTOM_ROOM_CHAT_MAX = 40;
const CUSTOM_ROOM_CHAT_KEEP = 30;   // history sent with each room_update
// Phones drop sockets without warning, so a room whose every seat is closed is
// swept instead of sitting on the browser forever.
const CUSTOM_ROOM_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const customRooms = new Map();      // room_id -> room
let customRoomCounter = 9000;

function cleanRoomName(raw, fallback) {
    const text = String(raw === undefined || raw === null ? '' : raw)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, CUSTOM_ROOM_NAME_MAX);
    // A room is named after the player who made it until they rename it.
    return text === '' ? cleanRoomUsername(fallback) : text;
}

function cleanRoomUsername(raw) {
    const text = String(raw === undefined || raw === null ? '' : raw)
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, 20);
    return text === '' ? 'Player' : text;
}

function cleanRoomPassword(raw) {
    const text = String(raw === undefined || raw === null ? '' : raw).trim();
    return CUSTOM_ROOM_PASSWORD_RE.test(text) ? text : null;
}

function roomPasswordHash(roomId, password) {
    return crypto.createHash('sha256').update(roomId + '|' + password).digest('hex');
}

function roomModeOf(raw) {
    return raw === ZOMBIE_MODE ? ZOMBIE_MODE : MUMMY_MODE;
}

function clampNumber(raw, lo, hi, fallback) {
    const n = parseFloat(raw);
    if (isNaN(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
}

function clampWhole(raw, lo, hi, fallback) {
    const n = parseInt(raw, 10);
    if (isNaN(n)) return fallback;
    return Math.min(hi, Math.max(lo, n));
}

function roomOf(ws) {
    return ws.customRoomId && customRooms.has(ws.customRoomId)
        ? customRooms.get(ws.customRoomId)
        : null;
}

function roomSeatOf(room, ws) {
    return room.players.find(p => p.ws === ws) || null;
}

function roomSpectatorOf(room, ws) {
    return room.spectators.find(p => p.ws === ws) || null;
}

// Seats fill one per team in turn, so the first two players already sit on
// opposite sides and the room can start without anyone moving seats.
function firstFreeRoomSlot(room) {
    const taken = new Set(room.players.map(p => p.slot));
    const half = CUSTOM_ROOM_MAX_PLAYERS / 2;
    for (let i = 0; i < half; i++) {
        for (const slot of [i, i + half]) {
            if (!taken.has(slot)) return slot;
        }
    }
    return -1;
}

function roomMemberInfo(member) {
    return {
        player_uid: member.uid,
        username: member.username,
        character_id: member.characterId,
        bundle_id: bundleOf(member)
    };
}

function customRoomPayload(room, selfWs) {
    let you = { player_uid: '', role: 'none', slot: -1 };
    if (selfWs) {
        const seat = roomSeatOf(room, selfWs);
        const watcher = roomSpectatorOf(room, selfWs);
        if (seat) you = { player_uid: seat.uid, role: seat.uid === room.hostUid ? 'host' : 'player', slot: seat.slot };
        else if (watcher) you = { player_uid: watcher.uid, role: 'spectator', slot: -1 };
    }
    const host = room.players.find(p => p.uid === room.hostUid) || room.players[0] || null;
    return {
        type: "room_update",
        room: {
            room_id: room.id,
            name: room.name,
            host_uid: room.hostUid,
            host_name: host ? host.username : 'Player',
            mode: room.mode,
            max_players: CUSTOM_ROOM_MAX_PLAYERS,
            player_count: room.players.length,
            spectator_count: room.spectators.length,
            has_password: room.passwordHash !== '',
            settings: {
                jump: room.settings.jump,
                player_speed: room.settings.player_speed,
                mummy_speed: room.settings.mummy_speed,
                spectator_max: room.settings.spectator_max,
                voice_chat: room.settings.voice_chat
            },
            players: room.players
                .slice()
                .sort((a, b) => a.slot - b.slot)
                .map(p => Object.assign({ slot: p.slot, host: p.uid === room.hostUid }, roomMemberInfo(p))),
            spectators: room.spectators.map(s => roomMemberInfo(s)),
            chat: room.chat.slice(-CUSTOM_ROOM_CHAT_KEEP)
        },
        you: you
    };
}

function roomListEntry(room) {
    const host = room.players.find(p => p.uid === room.hostUid) || room.players[0] || null;
    return {
        room_id: room.id,
        name: room.name,
        host_name: host ? host.username : 'Player',
        mode: room.mode,
        player_count: room.players.length,
        max_players: CUSTOM_ROOM_MAX_PLAYERS,
        spectator_count: room.spectators.length,
        spectator_max: room.settings.spectator_max,
        has_password: room.passwordHash !== '',
        full: room.players.length >= CUSTOM_ROOM_MAX_PLAYERS
    };
}

function customRoomListPayload() {
    return {
        type: "room_list",
        rooms: Array.from(customRooms.values())
            .sort((a, b) => b.createdAt - a.createdAt)
            .map(roomListEntry)
    };
}

function broadcastCustomRoomList() {
    const payload = JSON.stringify(customRoomListPayload());
    for (const client of wss.clients) {
        if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
}

function sendCustomRoom(room, ws) {
    sendJson(ws, customRoomPayload(room, ws));
}

function broadcastCustomRoom(room) {
    for (const member of room.players.concat(room.spectators)) {
        sendJson(member.ws, customRoomPayload(room, member.ws));
    }
    broadcastCustomRoomList();
}

function closeCustomRoom(room, reason, exceptWs) {
    customRooms.delete(room.id);
    for (const member of room.players.concat(room.spectators)) {
        if (member.ws.customRoomId === room.id) member.ws.customRoomId = null;
        if (member.ws !== exceptWs) sendJson(member.ws, { type: "room_closed", room_id: room.id, reason: reason });
    }
    broadcastCustomRoomList();
    console.log(`[ROOM] ${room.id} closed (${reason})`);
}

function createCustomRoom(ws, uid, data) {
    // One live room per socket: rejoining the browser while already seated must
    // not leave a ghost room behind.
    if (roomOf(ws)) {
        sendJson(ws, { type: "room_error", reason: "Leave your current room first." });
        return null;
    }
    const password = cleanRoomPassword(data.password);
    if (password === null) {
        sendJson(ws, { type: "room_error", reason: "Password must be numbers only (max 12)." });
        return null;
    }
    const id = "room_" + (customRoomCounter++);
    const room = {
        id: id,
        name: cleanRoomName(data.room_name, data.username),
        hostUid: uid,
        passwordHash: password === '' ? '' : roomPasswordHash(id, password),
        mode: roomModeOf(data.mode),
        settings: {
            jump: data.jump === undefined ? true : !!data.jump,
            player_speed: clampNumber(data.player_speed, 0.7, 1.6, 1.0),
            mummy_speed: clampWhole(data.mummy_speed, 1, 5, 2),
            spectator_max: clampWhole(data.spectator_max, 0, CUSTOM_ROOM_MAX_SPECTATORS, CUSTOM_ROOM_MAX_SPECTATORS),
            voice_chat: data.voice_chat === undefined ? true : !!data.voice_chat
        },
        players: [],
        spectators: [],
        chat: [],
        createdAt: Date.now(),
        lastActivity: Date.now()
    };
    room.players.push({
        ws: ws,
        uid: uid,
        username: cleanRoomUsername(data.username),
        characterId: parseInt(data.character_id, 10) || 1,
        bundleId: bundleIdOf(data),
        slot: 0
    });
    ws.customRoomId = id;
    customRooms.set(id, room);
    console.log(`[ROOM] ${uid} created ${id} "${room.name}" (${room.mode})`);
    sendJson(ws, { type: "room_joined", room_id: id });
    broadcastCustomRoom(room);
    return room;
}

function joinCustomRoom(ws, uid, data) {
    const room = customRooms.get(String(data.room_id || ''));
    if (!room) {
        sendJson(ws, { type: "room_join_failed", room_id: String(data.room_id || ''), reason: "That room no longer exists." });
        return;
    }
    if (roomOf(ws) === room) {
        // A watcher who taps a free seat steps up into it instead of being
        // told they are already in the room.
        const watcher = roomSpectatorOf(room, ws);
        if (watcher && data.as_spectator === false) {
            const free = firstFreeRoomSlot(room);
            if (free < 0) {
                sendJson(ws, { type: "room_join_failed", room_id: room.id, reason: "That room is full.", full: true });
                return;
            }
            room.spectators = room.spectators.filter(s => s !== watcher);
            room.players.push({
                ws: ws,
                uid: watcher.uid,
                username: watcher.username,
                characterId: watcher.characterId,
                bundleId: watcher.bundleId,
                slot: free
            });
            room.lastActivity = Date.now();
            console.log(`[ROOM] ${watcher.uid} took seat ${free} in ${room.id}`);
            sendJson(ws, { type: "room_joined", room_id: room.id, as_spectator: false });
            broadcastCustomRoom(room);
            return;
        }
        sendCustomRoom(room, ws);
        return;
    }
    if (roomOf(ws)) {
        sendJson(ws, { type: "room_join_failed", room_id: room.id, reason: "Leave your current room first." });
        return;
    }
    const password = String(data.password === undefined || data.password === null ? '' : data.password);
    if (room.passwordHash !== '' && roomPasswordHash(room.id, password) !== room.passwordHash) {
        sendJson(ws, { type: "room_password_required", room_id: room.id, wrong: password !== '' });
        return;
    }
    const asSpectator = !!data.as_spectator;
    const slot = firstFreeRoomSlot(room);
    if (!asSpectator && slot < 0) {
        sendJson(ws, { type: "room_join_failed", room_id: room.id, reason: "That room is full.", full: true });
        return;
    }
    if (asSpectator && room.spectators.length >= room.settings.spectator_max) {
        sendJson(ws, { type: "room_join_failed", room_id: room.id, reason: "The spectator box is full." });
        return;
    }
    const member = {
        ws: ws,
        uid: uid,
        username: cleanRoomUsername(data.username),
        characterId: parseInt(data.character_id, 10) || 1,
        bundleId: bundleIdOf(data)
    };
    if (asSpectator) room.spectators.push(member);
    else room.players.push(Object.assign({ slot: slot }, member));
    ws.customRoomId = room.id;
    room.lastActivity = Date.now();
    console.log(`[ROOM] ${uid} joined ${room.id} as ${asSpectator ? 'spectator' : 'player ' + slot}`);
    sendJson(ws, { type: "room_joined", room_id: room.id, as_spectator: asSpectator });
    broadcastCustomRoom(room);
}

function leaveCustomRoom(ws) {
    const room = roomOf(ws);
    if (!room) return;
    const wasHost = room.hostUid === ws.playerUid;
    room.players = room.players.filter(p => p.ws !== ws);
    room.spectators = room.spectators.filter(s => s.ws !== ws);
    ws.customRoomId = null;
    // The host is the room: closing it releases every seat and every spectator.
    if (wasHost || room.players.length === 0) {
        closeCustomRoom(room, wasHost ? "The host closed the room." : "Room closed.", ws);
        sendJson(ws, { type: "room_closed", room_id: room.id, reason: wasHost ? "Room closed." : "You left the room." });
        return;
    }
    sendJson(ws, { type: "room_closed", room_id: room.id, reason: "You left the room." });
    broadcastCustomRoom(room);
}

function updateCustomRoomSettings(ws, data) {
    const room = roomOf(ws);
    if (!room) {
        sendJson(ws, { type: "room_error", reason: "You are not in a room." });
        return;
    }
    if (room.hostUid !== ws.playerUid) {
        sendJson(ws, { type: "room_error", reason: "Only the creator can change the room." });
        return;
    }
    if (data.password !== undefined && data.password !== null && String(data.password) !== "") {
        const password = cleanRoomPassword(data.password);
        if (password === null) {
            sendJson(ws, { type: "room_error", reason: "Password must be numbers only (max 12)." });
            return;
        }
        room.passwordHash = roomPasswordHash(room.id, password);
    } else if (data.clear_password) {
        room.passwordHash = '';
    }
    // The room carries the host's name by default, but the host can rename it
    // whenever the lobby has moved on.
    if (data.room_name !== undefined && data.room_name !== null) {
        room.name = cleanRoomName(data.room_name, room.name);
    }
    const nextSpectatorMax = clampWhole(data.spectator_max, 0, CUSTOM_ROOM_MAX_SPECTATORS, room.settings.spectator_max);
    if (room.spectators.length > nextSpectatorMax) {
        sendJson(ws, { type: "room_error", reason: "Remove spectators before lowering that limit." });
        return;
    }
    if (data.mode !== undefined) room.mode = roomModeOf(data.mode);
    if (data.jump !== undefined) room.settings.jump = !!data.jump;
    if (data.voice_chat !== undefined) room.settings.voice_chat = !!data.voice_chat;
    room.settings.player_speed = clampNumber(data.player_speed, 0.7, 1.6, room.settings.player_speed);
    room.settings.mummy_speed = clampWhole(data.mummy_speed, 1, 5, room.settings.mummy_speed);
    room.settings.spectator_max = nextSpectatorMax;
    room.lastActivity = Date.now();
    broadcastCustomRoom(room);
}

function kickFromCustomRoom(ws, targetUid) {
    const room = roomOf(ws);
    if (!room) return;
    if (room.hostUid !== ws.playerUid) {
        sendJson(ws, { type: "room_error", reason: "Only the creator can remove players." });
        return;
    }
    const key = uidKey(targetUid);
    if (!key || key === room.hostUid) return;
    const member = room.players.find(p => p.uid === key) || room.spectators.find(p => p.uid === key);
    if (!member) return;
    room.players = room.players.filter(p => p !== member);
    room.spectators = room.spectators.filter(p => p !== member);
    if (member.ws.customRoomId === room.id) member.ws.customRoomId = null;
    sendJson(member.ws, { type: "room_closed", room_id: room.id, reason: "The host removed you from the room." });
    room.lastActivity = Date.now();
    broadcastCustomRoom(room);
}

// The host turns the room into a live match: every seated player enters as a
// body on their team, and everybody in the spectator box follows along without
// one. Teams must be even and non-empty, because a match has two equal sides.
function startCustomRoom(ws) {
    const room = roomOf(ws);
    if (!room) {
        sendJson(ws, { type: "room_error", reason: "You are not in a room." });
        return;
    }
    if (room.hostUid !== ws.playerUid) {
        sendJson(ws, { type: "room_error", reason: "Only the creator can start the match." });
        return;
    }
    if (room.mode !== MUMMY_MODE) {
        sendJson(ws, { type: "room_error", reason: "START is for Mummy vs Human rooms." });
        return;
    }
    // Seats alternate between the two teams, so a sorted roster splits cleanly
    // into the two halves the room's own TEAM 1 / TEAM 2 panels show.
    const seated = room.players.slice().sort((a, b) => a.slot - b.slot);
    if (seated.length < 2) {
        sendJson(ws, { type: "room_error", reason: "At least 2 players are needed to start." });
        return;
    }
    if (seated.length % 2 !== 0) {
        sendJson(ws, { type: "room_error", reason: "Both teams need the same number of players." });
        return;
    }
    const size = seated.length / 2;
    const members = seated.map(p => ({
        ws: p.ws,
        playerUid: p.uid,
        username: p.username,
        characterId: p.characterId,
        bundleId: p.bundleId
    }));
    const sides = [
        { teamId: "", members: members.slice(0, size) },
        { teamId: "", members: members.slice(size) }
    ];
    const watchers = room.spectators.map(s => ({ ws: s.ws, uid: s.uid, username: s.username }));
    if (!makeRoom(room.mode, sides, watchers)) {
        sendJson(ws, { type: "room_error", reason: "The match could not start." });
        return;
    }
    console.log(`[ROOM] ${room.id} started ${size}v${size} (${watchers.length} watching)`);
    closeCustomRoom(room, "The match has started.");
}

function handleCustomRoom(ws, type, data) {
    const uid = bindUid(ws, data);
    if (uid) refreshIdentity(uid, data);
    switch (type) {
        case 'room_list_get':
            sendJson(ws, customRoomListPayload());
            break;
        case 'room_create':
            if (!uid) { sendJson(ws, { type: "room_error", reason: "Profile is still syncing." }); break; }
            createCustomRoom(ws, uid, data);
            break;
        case 'room_join':
            if (!uid) { sendJson(ws, { type: "room_join_failed", reason: "Profile is still syncing." }); break; }
            joinCustomRoom(ws, uid, data);
            break;
        case 'room_leave':
            leaveCustomRoom(ws);
            break;
        case 'room_settings':
            updateCustomRoomSettings(ws, data);
            break;
        case 'room_kick':
            kickFromCustomRoom(ws, data.target_uid);
            break;
        case 'room_start':
            startCustomRoom(ws);
            break;
        case 'room_chat': {
            const room = roomOf(ws);
            if (!room) break;
            const sender = roomSeatOf(room, ws) || roomSpectatorOf(room, ws);
            if (!sender) break;
            const message = cleanTeamChatMessage(data.message);
            if (!message) break;
            const now = Date.now();
            // One line per 400 ms: a held Send button must not flush the history.
            if (now - (ws.lastRoomChatAt || 0) < 400) break;
            ws.lastRoomChatAt = now;
            room.chat.push({ player_uid: sender.uid, username: sender.username, message: message });
            if (room.chat.length > CUSTOM_ROOM_CHAT_MAX) {
                room.chat.splice(0, room.chat.length - CUSTOM_ROOM_CHAT_MAX);
            }
            room.lastActivity = now;
            const payload = {
                type: 'room_chat',
                room_id: room.id,
                player_uid: sender.uid,
                username: sender.username,
                message: message
            };
            // Room chat stays inside the room: seats and spectator box only.
            for (const member of room.players.concat(room.spectators)) sendJson(member.ws, payload);
            break;
        }
        default:
            break;
    }
}

function sweepCustomRooms() {
    let changed = false;
    for (const room of Array.from(customRooms.values())) {
        const live = room.players.concat(room.spectators)
            .filter(m => m.ws && m.ws.readyState === WebSocket.OPEN);
        if (live.length === 0 || Date.now() - room.createdAt > CUSTOM_ROOM_MAX_AGE_MS) {
            closeCustomRoom(room, "Room closed.");
            continue;
        }
        if (live.length !== room.players.length + room.spectators.length) {
            room.players = room.players.filter(m => m.ws && m.ws.readyState === WebSocket.OPEN);
            room.spectators = room.spectators.filter(m => m.ws && m.ws.readyState === WebSocket.OPEN);
            changed = true;
        }
    }
    if (changed) broadcastCustomRoomList();
}

// ---- Human side ability: Holographic Clones ----
// Which character owns which ability is decided here, not in the client's CATALOG,
// so a tampered message cannot hand a player an ability they never equipped. Keep
// this table and character_manager.gd's CATALOG "ability" rows in step.
const CHARACTER_ABILITIES = { 2: "clone", 3: "aura", 4: "shield", 5: "hp_shield" };
const CLONE_COUNT = 2;
const CLONE_LIFETIME_MS = 10000;   // then it fades out on its own
const CLONE_MAX_HITS = 3;          // or a Mummy lands three swings first
const ABILITY_COOLDOWN_MS = 70000;
// Mirrors ATTACK_RANGE in mummy_match.gd: the reach a catcher actually swings.
const MUMMY_ATTACK_RANGE = parseFloat(process.env.MUMMY_ATTACK_RANGE) || 2.6;
// The decoys step out ahead of the Human, so they lead the caster instead of
// appearing at their shoulder. A small side offset keeps the two of them apart.
const CLONE_FRONT_METRES = 1.8;
const CLONE_SPREAD_METRES = 0.55;
// Clones move like bots (wander around) to distract.
// Both ends keep movement in sync conceptually; client may do extra local wall avoidance.
const CLONE_WALK_SPEED = 4.8;      // metres per second, bot-like wandering
const CLONE_WALK_LIMIT = 30.0;     // total distance it can travel over its lifetime
const CLONE_TURN_MIN_MS = 500;     // wander: change direction every 0.5-1.8s
const CLONE_TURN_MAX_MS = 1800;
// A hologram can only be knocked once this often, however many reports arrive. A
// Mummy standing in a crowd of four Humans used to be able to spend a whole swing
// on one clone per target it reached.
const CLONE_HIT_GAP_MS = 300;
// The green aura heals over the same 20 seconds the client draws it for. The server
// owns HP, so every player sees the same 40 point maximum gain.
const AURA_HEAL_MS = 20000;
const AURA_HEAL_TOTAL = 40;
// Mirrors aura_radius in green_aura.gd: a teammate standing inside the drawn
// circle gains the same HP trickle (HP only - the speed buff stays on the caster).
const AURA_RADIUS = 4.0;

// ---- Character 4: the green shield ----
// The dome is planted at the point it was cast and never follows its caster. Only the
// caster's own side may stand inside it; anybody else is held on the shell by the
// client, and a swing at a teammate who is inside spends itself on the dome.
// Keep SHIELD_RADIUS in step with `radius` in character4_ability.gd.
const SHIELD_LIFETIME_MS = 15000;
const SHIELD_RADIUS = 3.5;
const SHIELD_CRACK_AT = 8;      // first split opens
const SHIELD_BREAK_AT = 12;     // and the wider one
const SHIELD_DESTROY_AT = 18;   // the dome gives out
// One swing lands on one shell, however many bodies it reached: a catcher standing
// in a crowd of four used to be able to spend a single press on four hits.
const SHIELD_HIT_GAP_MS = 300;

// ---- Character 5: Shadow Ranger personal shield ----
// Extra HP layered over the normal bar. Damage spends this first; whatever is
// left after 20 seconds disappears. The green body shell is drawn by every client.
const HP_SHIELD_AMOUNT = 100;
const HP_SHIELD_LIFETIME_MS = 20000;
const HP_SHIELD_COOLDOWN_MS = 80000;

function abilityCooldownMs(kind) {
    return kind === "hp_shield" ? HP_SHIELD_COOLDOWN_MS : ABILITY_COOLDOWN_MS;
}

// 1v1 runs two minutes, every team size (2v2/3v3/4v4) runs three minutes.
function mummyRoundMs(sideSize) {
    const forced = parseInt(process.env.MUMMY_ROUND_SECONDS, 10) || 0;
    if (forced > 0) return forced * 1000;
    const fromEnv = parseInt(sideSize <= 1 ? process.env.MUMMY_SOLO_ROUND_SECONDS : process.env.MUMMY_TEAM_ROUND_SECONDS, 10) || 0;
    return (fromEnv > 0 ? fromEnv : sideSize <= 1 ? 120 : 180) * 1000;
}

// Rooms are keyed on the profile UID, but a player whose profile has not bound
// yet still occupies exactly one slot, so the spawn index doubles as identity.
function mummyIdOf(entry) {
    return entry.uid !== "" ? String(entry.uid) : `slot_${entry.spawnIndex}`;
}

function initMummyMatch(room) {
    const sideSize = room.entries.filter(e => e.side === 0).length;
    room.game = {
        phase: "waiting",          // waiting -> playing -> round_break -> playing ... -> finished
        ready: new Set(),
        round: 0,
        sideSize: sideSize,
        roundMs: mummyRoundMs(sideSize),
        // One score per team, indexed by side: 0 = TEAM TIGER, 1 = TEAM LION.
        // It counts rounds taken, never kills: one point, and only one, per round.
        sideScore: [0, 0],
        hunterSide: 0,             // the team hunting this round; it flips every round
        winnerSide: -1,            // -1 while the match is still live
        roles: {},                 // id -> "mummy" | "human"
        combat: {},                // id -> { hp, downed, downedSince, eliminated, reviveMs, revivers, lastAttacker }
        killEvents: [],            // { killerId, killerName, victimId, victimName, time, type }
        settled: false,            // one result per round, however it ends
        roundOutcome: "",
        abilities: {},             // id -> { cooldownUntil } for the equipped character's ability
        swingSeq: {},              // mummy id -> swings so far, so sword/jab alternate on every screen
        lastSwingAt: {},           // mummy id -> ms of the last attack_anim, so a hit does not draw twice
        clones: {},                // clone id -> { owner, x, y, z, hits, expiresAt }
        cloneSeq: 0,
        shields: {},               // owner id -> { hits, x, y, z, expiresAt, lastHitAt }
        endsAt: 0
    };
    resetMummyCombat(room);
    resetMummyAbilities(room);
    room.game.killEvents = [];
    broadcastMummyState(room, true);
}

// A fresh round, and the 1v1 respawn, both start from this same table: nobody
// carries bleed-out or revive progress across a round boundary.
function resetMummyCombat(room) {
    const g = room.game;
    g.combat = {};
    for (const e of room.entries) {
        g.combat[mummyIdOf(e)] = {
            hp: MUMMY_HP,
            shield: 0,
            shieldUntil: 0,
            downed: false,
            downedSince: 0,
            eliminated: false,
            reviveMs: 0,
            reviveAt: 0,
            revivers: {},
            lastAttacker: null
        };
    }
}

// A fresh round also clears every clone and restarts every cooldown, so nobody
// carries a distraction or a locked button across a round boundary.
function resetMummyAbilities(room) {
    const g = room.game;
    g.abilities = {};
    g.clones = {};
    g.cloneSeq = 0;
    g.shields = {};
    for (const e of room.entries) {
        g.abilities[mummyIdOf(e)] = { cooldownUntil: 0, healUntil: 0, healAt: 0 };
    }
}

function abilityFor(entry) {
    return CHARACTER_ABILITIES[String(entry.characterId)] || "none";
}

// Ground distance only - the arena is played on one floor and a jump should not
// put a body out of reach.
function flatDistance(a, b) {
    if (!a || !b) return Infinity;
    const dx = Number(a.x) - Number(b.x);
    const dz = Number(a.z) - Number(b.z);
    return Math.sqrt(dx * dx + dz * dz);
}

// Player bodies are circles on that same floor plane, and these are the exact
// radii the arena client draws with (mummy_match.gd). Resolving the positions the
// room relays against them means no phone ever receives two bodies standing in
// each other, which is what keeps the client-side push from having to fight.
const PLAYER_RADIUS_HUMAN = 0.35;
const PLAYER_RADIUS_MUMMY = 0.42;
const PLAYER_COLLISION_SKIN = 0.02;

function playerRadius(room, entry) {
    const g = room.game;
    return (g && g.roles && g.roles[mummyIdOf(entry)] === "mummy")
        ? PLAYER_RADIUS_MUMMY : PLAYER_RADIUS_HUMAN;
}

// A body that is out of the round stops being reported, so its last position is a
// statue. Treating it as solid would hide an invisible wall where a corpse lies.
function collidesInRoom(room, entry) {
    const g = room.game;
    const c = g && g.combat ? g.combat[mummyIdOf(entry)] : null;
    return !(c && c.eliminated);
}

// Slide a reported position out of every other live body in the room. The mover
// yields: it is the only body whose owner can still correct for the move, and the
// others have already been resolved the same way on their own report.
function separateFromRoom(room, mover, x, z) {
    for (const other of room.entries) {
        if (other === mover || !other.pos || !collidesInRoom(room, other)) continue;
        const need = playerRadius(room, mover) + playerRadius(room, other) + PLAYER_COLLISION_SKIN;
        let dx = x - other.pos.x;
        let dz = z - other.pos.z;
        const d = Math.sqrt(dx * dx + dz * dz);
        if (d >= need) continue;
        if (d < 0.0001) {
            // Dead centre has no direction of its own: step out along +x rather
            // than leaving the two bodies stacked on one metre.
            x += need;
            continue;
        }
        const scale = (need - d) / d;
        x += dx * scale;
        z += dz * scale;
    }
    return { x, z };
}

function clonePayload(g, now) {
    return Object.keys(g.clones).map(id => {
        const c = g.clones[id];
        return {
            id: id,
            owner: c.owner,
            x: c.x,
            y: c.y,
            z: c.z,
            yaw: c.yaw,
            hits: c.hits,
            seconds_left: Math.max(0, Math.ceil((c.expiresAt - now) / 1000))
        };
    });
}

function destroyMummyClones(room, ids) {
    const g = room.game;
    const live = ids.filter(id => !!g.clones[id]);
    if (live.length === 0) return false;
    for (const id of live) delete g.clones[id];
    for (const e of room.entries) {
        sendJson(e.ws, { type: "clone_destroy", match_id: room.matchId, clone_ids: live });
    }
    return true;
}

// A clone belongs to a live Human. Whatever takes that player out - the clock, a
// knockdown, a dropped socket - takes their holograms with it, so the arena never
// keeps a distraction that nobody can still be defending.
function tickMummyClones(room, now) {
    const g = room.game;
    const dead = [];
    for (const id of Object.keys(g.clones)) {
        const c = g.clones[id];
        const state = g.combat[c.owner];
        const stillHere = room.entries.some(e => mummyIdOf(e) === c.owner);
        if (c.expiresAt <= now || !stillHere || !state || state.downed || state.eliminated || g.roles[c.owner] !== "human") {
            dead.push(id);
            continue;
        }
        // Bot-like wandering: move around (yeta-uti) with periodic random direction changes.
        const dt = Math.min(0.5, Math.max(0, (now - c.movedAt) / 1000));
        c.movedAt = now;
        if (now >= (c.nextTurnAt || 0)) {
            // Pick a new random direction (sometimes small turn, sometimes big turn)
            const turn = (Math.random() * Math.PI * 1.4) - (Math.PI * 0.7);
            c.targetYaw = (typeof c.yaw === "number" ? c.yaw : 0) + turn;
            c.nextTurnAt = now + CLONE_TURN_MIN_MS + Math.floor(Math.random() * (CLONE_TURN_MAX_MS - CLONE_TURN_MIN_MS));
        }
        // Smoothly turn toward target yaw
        const currentYaw = typeof c.yaw === "number" ? c.yaw : 0;
        const targetYaw = typeof c.targetYaw === "number" ? c.targetYaw : currentYaw;
        let deltaYaw = targetYaw - currentYaw;
        // normalize to [-PI, PI]
        while (deltaYaw > Math.PI) deltaYaw -= Math.PI * 2;
        while (deltaYaw < -Math.PI) deltaYaw += Math.PI * 2;
        const maxTurn = dt * 3.5; // turn speed (rad/s)
        c.yaw = currentYaw + Math.max(-maxTurn, Math.min(maxTurn, deltaYaw));

        const step = Math.min(CLONE_WALK_SPEED * dt, CLONE_WALK_LIMIT - c.walked);
        if (step > 0) {
            // +Z is the way the model faces at yaw 0, so this walks it forwards.
            c.x += Math.sin(c.yaw) * step;
            c.z += Math.cos(c.yaw) * step;
            c.walked += step;
        }
    }
    return destroyMummyClones(room, dead);
}

function activateMummyAbility(room, entry, now) {
    const g = room.game;
    const self = mummyIdOf(entry);
    const kind = abilityFor(entry);
    if (kind === "none") return "none";
    const mine = g.abilities[self] || (g.abilities[self] = { cooldownUntil: 0 });
    if (mine.cooldownUntil > now) return "cooldown";

    if (kind === "hp_shield") {
        const state = g.combat[self];
        if (!state || state.downed || state.eliminated) return "none";
        state.shield = HP_SHIELD_AMOUNT;
        state.shieldUntil = now + HP_SHIELD_LIFETIME_MS;
        mine.cooldownUntil = now + HP_SHIELD_COOLDOWN_MS;
        for (const e of room.entries) {
            sendJson(e.ws, {
                type: "ability_spawn",
                match_id: room.matchId,
                player_id: self,
                ability_type: "hp_shield",
                shield_hp: HP_SHIELD_AMOUNT,
                duration_ms: HP_SHIELD_LIFETIME_MS
            });
        }
        broadcastMummyState(room, true);
        console.log(`[MUMMY] ${self} raised a ${HP_SHIELD_AMOUNT} HP shadow shield in ${room.matchId}`);
        return "";
    }

    // The green aura is a burst on the spot: no body to track, no countdown beyond
    // the cooldown. Everyone is told where it bloomed so the phones agree.
    if (kind === "aura") {
        const at = entry.pos || { x: 0, y: 0, z: 0, yaw: 0 };
        mine.cooldownUntil = now + ABILITY_COOLDOWN_MS;
        // The caster's HP is healed from the server's clock for the aura's whole
        // window, so every screen sees the same green climb instead of each phone
        // inventing its own.
        mine.healUntil = now + AURA_HEAL_MS;
        mine.healAt = now;
        mine.healStartAt = now;
        mine.healGiven = 0;
        for (const e of room.entries) {
            sendJson(e.ws, {
                type: "ability_spawn",
                match_id: room.matchId,
                player_id: self,
                ability_type: "aura",
                x: Number(at.x),
                y: Number(at.y),
                z: Number(at.z),
                yaw: Number(at.yaw) || 0
            });
        }
        console.log(`[MUMMY] ${self} burst a green aura in ${room.matchId}`);
        return "";
    }

    // The green dome is planted where it was cast and stays there: the centre is
    // stored once, at activation, so a caster who runs off leaves the shell behind
    // for the rest of its 15 seconds.
    if (kind === "shield") {
        const at = entry.pos || { x: 0, y: 0, z: 0, yaw: 0 };
        g.shields[self] = {
            hits: 0,
            lastHitAt: 0,
            expiresAt: now + SHIELD_LIFETIME_MS,
            x: Number(at.x) || 0,
            y: Number(at.y) || 0,
            z: Number(at.z) || 0
        };
        mine.cooldownUntil = now + ABILITY_COOLDOWN_MS;
        for (const e of room.entries) {
            sendJson(e.ws, {
                type: "ability_spawn",
                match_id: room.matchId,
                player_id: self,
                ability_type: "shield",
                x: Number(at.x),
                y: Number(at.y),
                z: Number(at.z),
                yaw: Number(at.yaw) || 0,
                radius: SHIELD_RADIUS,
                duration_ms: SHIELD_LIFETIME_MS,
                destroy_at: SHIELD_DESTROY_AT
            });
        }
        console.log(`[MUMMY] ${self} raised a green shield in ${room.matchId}`);
        return "";
    }

    // The holograms step out in front of the body that cast them, turned the way
    // that body is already facing, so a clone leads the caster instead of standing
    // at their shoulder - and it never appears behind a player who has just spun
    // around to run. The roster's models face +Z at yaw 0 (the player controller
    // aims them with atan2(dx, dz), and the phone reports that same model yaw), so
    // "ahead" is +Z here - the opposite sign would put the pair behind the caster.
    const at = entry.pos || { x: 0, y: 0, z: 0, yaw: 0 };
    const yaw = Number(at.yaw) || 0;
    const forward = { x: Math.sin(yaw), z: Math.cos(yaw) };
    const right = { x: Math.cos(yaw), z: -Math.sin(yaw) };
    const created = [];
    for (let i = 0; i < CLONE_COUNT; i++) {
        const side = i === 0 ? 1 : -1;
        const id = `${self}#${g.cloneSeq++}`;
        const startYaw = yaw + (Math.random() * 1.2 - 0.6); // slight random initial spread
        const clone = {
            owner: self,
            x: Number(at.x) + forward.x * CLONE_FRONT_METRES + right.x * CLONE_SPREAD_METRES * side,
            y: Number(at.y),
            z: Number(at.z) + forward.z * CLONE_FRONT_METRES + right.z * CLONE_SPREAD_METRES * side,
            yaw: startYaw,
            targetYaw: startYaw,
            nextTurnAt: now + CLONE_TURN_MIN_MS + Math.floor(Math.random() * (CLONE_TURN_MAX_MS - CLONE_TURN_MIN_MS)),
            hits: 0,
            lastHitAt: 0,
            walked: 0,
            movedAt: now,
            expiresAt: now + CLONE_LIFETIME_MS
        };
        g.clones[id] = clone;
        created.push({ id: id, owner: self, x: clone.x, y: clone.y, z: clone.z, yaw: clone.yaw });
    }
    mine.cooldownUntil = now + ABILITY_COOLDOWN_MS;
    for (const e of room.entries) {
        sendJson(e.ws, {
            type: "ability_spawn",
            match_id: room.matchId,
            player_id: self,
            ability_type: "clone",
            clones: created
        });
    }
    console.log(`[MUMMY] ${self} spawned ${created.length} clones in ${room.matchId}`);
    return "";
}

// One swing landed on one hologram. The catcher reports it the same way it
// reports a hit on a body, and the server owns the count to three. A clone can
// only be knocked once every CLONE_HIT_GAP_MS, however many reports arrive, so a
// catcher swinging through a crowd cannot spend one swing on every body it
// reaches.
function landCloneHit(room, cloneId, now) {
    const g = room.game;
    const clone = g.clones[cloneId];
    if (!clone) return false;
    if (now - (clone.lastHitAt || 0) < CLONE_HIT_GAP_MS) return false;
    clone.lastHitAt = now;
    clone.hits += 1;
    for (const e of room.entries) {
        sendJson(e.ws, {
            type: "clone_hit",
            match_id: room.matchId,
            clone_id: cloneId,
            hits: clone.hits,
            hits_left: Math.max(0, CLONE_MAX_HITS - clone.hits)
        });
    }
    if (clone.hits >= CLONE_MAX_HITS) destroyMummyClones(room, [cloneId]);
    return true;
}

// The closest hologram within reach, and only if it really is closer than the
// Human the swing was aimed at - that gap is the entire distraction.
function cloneAbsorbing(room, fromPos, humanPos) {
    const g = room.game;
    const humanDistance = flatDistance(fromPos, humanPos);
    let bestId = "";
    let bestDistance = humanDistance;
    for (const id of Object.keys(g.clones)) {
        const d = flatDistance(fromPos, g.clones[id]);
        if (d <= MUMMY_ATTACK_RANGE && d < bestDistance) {
            bestDistance = d;
            bestId = id;
        }
    }
    return bestId;
}

// ---- Character 4: the green shield ----
// One dome per caster, keyed by that caster, and it does not move: the centre was
// recorded when the cast went off, so the shell stays where it was raised even if
// the caster runs away from it.
function shieldCenter(room, ownerId) {
    const s = room.game.shields[ownerId];
    return s ? { x: s.x, y: s.y, z: s.z } : null;
}

function shieldStage(hits) {
    if (hits >= SHIELD_DESTROY_AT) return 3;
    if (hits >= SHIELD_BREAK_AT) return 2;
    if (hits >= SHIELD_CRACK_AT) return 1;
    return 0;
}

function shieldPayload(room, now) {
    const g = room.game;
    return Object.keys(g.shields).map(owner => {
        const s = g.shields[owner];
        return {
            owner: owner,
            hits: s.hits,
            stage: shieldStage(s.hits),
            seconds_left: Math.max(0, Math.ceil((s.expiresAt - now) / 1000)),
            x: s.x,
            y: s.y,
            z: s.z
        };
    });
}

function destroyMummyShields(room, owners) {
    const g = room.game;
    const live = owners.filter(o => !!g.shields[o]);
    if (live.length === 0) return false;
    for (const owner of live) {
        delete g.shields[owner];
        for (const e of room.entries) {
            sendJson(e.ws, { type: "shield_destroy", match_id: room.matchId, owner_id: owner });
        }
    }
    return true;
}

// A dome belongs to its caster's team while that caster is still standing in the
// round. Whatever takes the caster out - the clock, a knockdown, a dropped socket -
// takes the dome with it, exactly as it takes a Human's holograms.
function tickMummyShields(room, now) {
    const g = room.game;
    const dead = [];
    for (const owner of Object.keys(g.shields)) {
        const s = g.shields[owner];
        const state = g.combat[owner];
        const stillHere = room.entries.some(e => mummyIdOf(e) === owner);
        if (s.expiresAt <= now || !stillHere || !state
            || state.downed || state.eliminated || g.roles[owner] !== "human") {
            dead.push(owner);
        }
    }
    return destroyMummyShields(room, dead);
}

// The blue body shield lasts exactly 20 seconds, and the server's clock is what
// ends it so every phone drops the effect on the same tick.
function tickMummyHpShields(room, now) {
    const g = room.game;
    let changed = false;
    for (const id of Object.keys(g.combat)) {
        const c = g.combat[id];
        if (!c) continue;
        if ((c.shield || 0) > 0 && c.shieldUntil > 0 && c.shieldUntil <= now) {
            c.shield = 0;
            c.shieldUntil = 0;
            changed = true;
        }
    }
    return changed;
}

// The dome that covers `targetId`: it has to be the target's own team's shield, and
// the target has to be inside its footprint. A catcher standing inside a dome is
// not protected by it - the shell only ever guards the team that raised it.
function shieldCovering(room, targetId) {
    const g = room.game;
    const target = room.entries.find(e => mummyIdOf(e) === targetId);
    if (!target || !target.pos) return "";
    for (const owner of Object.keys(g.shields)) {
        const holder = room.entries.find(e => mummyIdOf(e) === owner);
        if (!holder || holder.side !== target.side) continue;
        const centre = shieldCenter(room, owner);
        if (!centre) continue;
        if (flatDistance(centre, target.pos) <= SHIELD_RADIUS) return owner;
    }
    return "";
}

// One swing landed on one shell. The count is the server's, and the stage it reports
// is the only thing the cracks are drawn from, so all eight phones crack in step.
function landShieldHit(room, ownerId, now) {
    const g = room.game;
    const s = g.shields[ownerId];
    if (!s) return false;
    if (now - (s.lastHitAt || 0) < SHIELD_HIT_GAP_MS) return false;
    s.lastHitAt = now;
    s.hits += 1;
    for (const e of room.entries) {
        sendJson(e.ws, {
            type: "shield_hit",
            match_id: room.matchId,
            owner_id: ownerId,
            hits: s.hits,
            stage: shieldStage(s.hits),
            hits_left: Math.max(0, SHIELD_DESTROY_AT - s.hits)
        });
    }
    if (s.hits >= SHIELD_DESTROY_AT) destroyMummyShields(room, [ownerId]);
    return true;
}

// ---- Knockdown state, all of it decided here ----
function mummyAlive(room, id) {
    const c = room.game.combat[id];
    return !!c && !c.eliminated;
}

// A downed Human is still in the round: the 30-second knockdown HP has to empty
// before the elimination is real, and a teammate can still channel a revive.
function downMummyPlayer(room, id) {
    const c = room.game.combat[id];
    if (!c || c.downed || c.eliminated) return false;
    c.downed = true;
    c.downedSince = Date.now();
    c.hp = MUMMY_HP;
    c.reviveMs = 0;
    c.reviveAt = 0;
    c.revivers = {};
    return true;
}

function reviveMummyPlayer(room, id) {
    const c = room.game.combat[id];
    if (!c || !c.downed) return false;
    c.downed = false;
    c.downedSince = 0;
    // A revived player stands back up at half health, not a fresh full bar.
    c.hp = Math.floor(MUMMY_HP / 2);
    c.reviveMs = 0;
    c.reviveAt = 0;
    c.revivers = {};
    return true;
}

function eliminateMummyPlayer(room, id, killerId) {
    const g = room.game;
    // Only the live part of a round can kill. Once the round has settled, a
    // second bleed-out tick or a late hit report must not touch anything.
    if (!g || g.phase !== "playing" || g.settled) return false;
    const c = g.combat[id];
    if (!c || c.eliminated) return false;
    c.downed = false;
    c.downedSince = 0;
    c.eliminated = true;
    c.hp = 0;
    c.reviveMs = 0;
    c.reviveAt = 0;
    c.revivers = {};
    // Record kill event for the kill feed
    const killer = killerId || c.lastAttacker || null;
    const victimEntry = room.entries.find(e => mummyIdOf(e) === id);
    const killerEntry = killer ? room.entries.find(e => mummyIdOf(e) === killer) : null;
    g.killEvents.push({
        killerId: killer,
        killerName: killerEntry ? killerEntry.username : null,
        victimId: id,
        victimName: victimEntry ? victimEntry.username : id,
        time: Date.now(),
        type: killer ? "kill" : "eliminated",
        is_streamer: false
    });
    // If the human side has no standing (alive, not downed, not eliminated) players left,
    // nobody can revive the knocked ones: eliminate the whole team immediately and start
    // the next round/settle. Never wait for bleed-out or revive in this state.
    if (g.roles[id] === "human") {
        const anyStandingHuman = room.entries.some(e => {
            const eid = mummyIdOf(e);
            if (g.roles[eid] !== "human") return false;
            const st = g.combat[eid];
            return !!st && !st.eliminated && !st.downed;
        });
        if (!anyStandingHuman) {
            for (const e of room.entries) {
                const eid = mummyIdOf(e);
                if (g.roles[eid]
