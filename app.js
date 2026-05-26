// peer — Jitsi-style peer-to-peer video calls through your own pod. Your pod's
// JSS WebRTC signaling server (jss start --webrtc, endpoint wss://<pod>/.webrtc)
// just *introduces* peers; once connected, audio/video flow DIRECTLY between
// browsers — nothing routes through a server. Small mesh rooms (best ~2-5).
//
// Uses JSS's content-addressed room mode: join a room name → hashed to a
// resource id → the server pairs your SDP offers with the peers already there,
// and relays offers/answers (NOT ICE candidates). So we gather ICE fully before
// sending each SDP (non-trickle) — the WebTorrent-tracker pattern. No glare:
// the joiner offers, peers already in the room answer; later joiners offer to us.

const appEl = document.getElementById('app')
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/.webrtc`
const ICE = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:global.stun.twilio.com:3478' }]
const POOL = 8                 // offers per announce (server caps at 10) → room tops out ~8 peers
const ICE_WAIT_MS = 3500       // non-trickle: how long to wait for full ICE gathering

let room = null                // human room name
let roomHash = null            // sha-256 hex of the name (the resource id)
let ws = null
let localStream = null
let micOn = true, camOn = true
const peers = new Map()        // peerId → { pc }
let offerPool = {}             // offer_id → { pc, used }
let joined = false

const rand = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2)) .replace(/-/g, '')
async function sha256hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('')
}
const send = (m) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(m)) }
function toast(m, err) { let t = document.querySelector('.toast'); if (!t) { t = document.createElement('div'); t.className = 'toast'; document.body.appendChild(t) } t.className = 'toast' + (err ? ' error' : ''); t.textContent = m; requestAnimationFrame(() => t.classList.add('show')); setTimeout(() => t.classList.remove('show'), 2600) }

// --- WebRTC helpers ---
function newPC() {
  const pc = new RTCPeerConnection({ iceServers: ICE })
  if (localStream) localStream.getTracks().forEach((t) => pc.addTrack(t, localStream))
  return pc
}
function waitIce(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((res) => {
    const done = () => { clearTimeout(timer); pc.removeEventListener('icegatheringstatechange', check); res() }
    const check = () => { if (pc.iceGatheringState === 'complete') done() }
    const timer = setTimeout(done, ICE_WAIT_MS)
    pc.addEventListener('icegatheringstatechange', check)
  })
}
function watchPC(pc, peerId) {
  pc.onconnectionstatechange = () => { if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) dropPeer(peerId) }
}
function registerPeer(peerId, pc) {
  peers.set(peerId, { pc })
  pc.ontrack = (e) => attachTile(peerId, e.streams[0])
  watchPC(pc, peerId)
}
function dropPeer(peerId) {
  const p = peers.get(peerId); if (!p) return
  try { p.pc.close() } catch { /* */ }
  peers.delete(peerId)
  const tile = document.getElementById('tile-' + peerId); if (tile) tile.remove()
  layoutGrid()
}

// --- signaling ---
function connect() {
  ws = new WebSocket(WS_URL)
  ws.onopen = () => { setStatus('Connected — announcing…'); announce() }
  ws.onclose = () => { if (joined) setStatus('Signaling closed') }
  ws.onerror = () => setStatus('Can’t reach signaling. Is the pod started with --webrtc and reachable?', true)
  ws.onmessage = async (ev) => {
    let m; try { m = JSON.parse(ev.data) } catch { return }
    if (m.type === 'error') { if (!/peer not in resource/i.test(m.message || '')) toast(m.message || 'signaling error', true); return }
    if (m.type === 'resource-peers') { setStatus(m.count ? `In room with ${m.count} other${m.count > 1 ? 's' : ''}` : 'In room — waiting for others…'); return }
    if (m.type === 'offer' && m.resource) return onRemoteOffer(m)
    if (m.type === 'answer' && m.resource) return onRemoteAnswer(m)
  }
}

async function announce() {
  offerPool = {}
  const offers = []
  for (let i = 0; i < POOL; i++) {
    const pc = newPC()
    const offer_id = rand()
    offerPool[offer_id] = { pc, used: false }
    try {
      const offer = await pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true })
      await pc.setLocalDescription(offer)
      await waitIce(pc)
      offers.push({ sdp: pc.localDescription.sdp, offer_id })
    } catch { try { pc.close() } catch { /* */ } delete offerPool[offer_id] }
  }
  send({ type: 'announce', resource: roomHash, offers })
  // reclaim offers nobody answered
  setTimeout(() => { for (const id in offerPool) { if (!offerPool[id].used) { try { offerPool[id].pc.close() } catch { /* */ } delete offerPool[id] } } }, 15000)
}

// someone already in the room received my offer? no — this fires when a LATER
// joiner offers to me (I'm an existing peer). Answer it.
async function onRemoteOffer(m) {
  if (peers.has(m.from)) return
  const pc = newPC()
  registerPeer(m.from, pc)
  try {
    await pc.setRemoteDescription({ type: 'offer', sdp: m.sdp })
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await waitIce(pc)
    send({ type: 'answer', resource: roomHash, to: m.from, offer_id: m.offer_id, sdp: pc.localDescription.sdp })
  } catch (e) { dropPeer(m.from) }
}

// a peer already in the room answered one of my pooled offers.
async function onRemoteAnswer(m) {
  const slot = offerPool[m.offer_id]
  if (!slot || slot.used) return
  slot.used = true
  registerPeer(m.from, slot.pc)
  try { await slot.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp }) } catch { dropPeer(m.from) }
}

// --- media ---
async function getMedia() {
  try { localStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); return true }
  catch {
    try { localStream = await navigator.mediaDevices.getUserMedia({ audio: true }); camOn = false; toast('No camera — joined with audio only'); return true }
    catch { return false }
  }
}

// --- views ---
function renderJoin(prefill) {
  joined = false
  appEl.innerHTML = `
    <div class="join">
      <div class="join-card">
        <h1>peer</h1>
        <p class="lede">Peer-to-peer video, introduced by your pod. Pick a room name and share the link.</p>
        <div class="join-row">
          <input class="room-in" placeholder="room name" value="${esc(prefill || '')}" autofocus>
          <button class="primary go">Join</button>
        </div>
        <button class="ghost rnd">🎲 New random room</button>
        <p class="hint muted">Anyone who opens this page with the same room name joins the call. Best for small groups (2–5). Your pod must be running <code>--webrtc</code>.</p>
      </div>
    </div>`
  const input = appEl.querySelector('.room-in')
  const go = () => { const v = input.value.trim(); if (!v) { toast('Enter a room name', true); return } location.search = '?room=' + encodeURIComponent(v) }
  appEl.querySelector('.go').onclick = go
  input.onkeydown = (e) => { if (e.key === 'Enter') go() }
  appEl.querySelector('.rnd').onclick = () => { location.search = '?room=' + Math.random().toString(36).slice(2, 8) }
}

function renderCall() {
  joined = true
  const link = `${location.origin}${location.pathname}?room=${encodeURIComponent(room)}`
  appEl.innerHTML = `
    <div class="call">
      <div class="callbar">
        <div class="rinfo"><b>${esc(room)}</b><span class="status muted">starting…</span></div>
        <button class="mini share">⧉ Share link</button>
      </div>
      <div class="grid" id="grid">
        <div class="tile self" id="tile-self"><video id="v-self" autoplay playsinline muted></video><span class="label">You</span></div>
      </div>
      <div class="controls">
        <button class="ctl mic" title="Mute">🎙</button>
        <button class="ctl cam" title="Camera">📷</button>
        <button class="ctl leave" title="Leave">📞</button>
      </div>
    </div>`
  const sv = appEl.querySelector('#v-self'); if (localStream) sv.srcObject = localStream
  appEl.querySelector('#tile-self').classList.toggle('off', !camOn)
  appEl.querySelector('.share').onclick = async () => { try { await navigator.clipboard.writeText(link); toast('Room link copied') } catch { toast(link) } }
  appEl.querySelector('.mic').onclick = (e) => { micOn = !micOn; localStream && localStream.getAudioTracks().forEach((t) => (t.enabled = micOn)); e.currentTarget.classList.toggle('off', !micOn); e.currentTarget.textContent = micOn ? '🎙' : '🔇' }
  appEl.querySelector('.cam').onclick = (e) => { camOn = !camOn; localStream && localStream.getVideoTracks().forEach((t) => (t.enabled = camOn)); e.currentTarget.classList.toggle('off', !camOn); appEl.querySelector('#tile-self').classList.toggle('off', !camOn) }
  appEl.querySelector('.leave').onclick = leave
  layoutGrid()
}

function attachTile(peerId, stream) {
  let tile = document.getElementById('tile-' + peerId)
  if (!tile) {
    tile = document.createElement('div'); tile.className = 'tile'; tile.id = 'tile-' + peerId
    tile.innerHTML = `<video autoplay playsinline></video><span class="label">Guest</span>`
    document.getElementById('grid').appendChild(tile)
  }
  tile.querySelector('video').srcObject = stream
  layoutGrid()
}
function setStatus(t, err) { const s = document.querySelector('.status'); if (s) { s.textContent = t; s.classList.toggle('err', !!err) } }
function layoutGrid() {
  const grid = document.getElementById('grid'); if (!grid) return
  const n = grid.children.length
  grid.style.setProperty('--cols', n <= 1 ? 1 : n <= 4 ? 2 : 3)
}

function leave() {
  try { send({ type: 'leave', resource: roomHash }) } catch { /* */ }
  for (const id of [...peers.keys()]) dropPeer(id)
  for (const id in offerPool) { try { offerPool[id].pc.close() } catch { /* */ } }
  offerPool = {}
  try { ws && ws.close() } catch { /* */ }
  if (localStream) localStream.getTracks().forEach((t) => t.stop())
  localStream = null
  location.search = ''
}

// --- boot ---
async function start() {
  const params = new URLSearchParams(location.search)
  room = params.get('room')
  if (!room) { renderJoin(); return }
  if (!navigator.mediaDevices || !window.RTCPeerConnection) { appEl.innerHTML = '<div class="join"><div class="join-card"><h1>peer</h1><p class="lede">This browser doesn’t support WebRTC.</p></div></div>'; return }
  roomHash = await sha256hex('peer:' + room)
  renderCall()
  const ok = await getMedia()
  const sv = document.querySelector('#v-self'); if (sv && localStream) sv.srcObject = localStream
  document.querySelector('#tile-self')?.classList.toggle('off', !camOn)
  if (!ok) { setStatus('Camera/mic blocked — allow access and reload', true); return }
  connect()
}

window.addEventListener('beforeunload', () => { try { send({ type: 'leave', resource: roomHash }) } catch { /* */ } })
start()
