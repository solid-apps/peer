# peer

Peer-to-peer video calls through your own Solid pod. A build-free
[solid-app](https://github.com/solid-apps): your pod's JSS **WebRTC signaling
server** just *introduces* people — once connected, audio & video flow
**directly between browsers**, nothing routes through a server. Jitsi-style
named rooms, no account, no install.

## How it works

- Your pod runs JSS with signaling enabled: `jss start --webrtc` (endpoint
  `wss://<pod>/.webrtc`).
- Open `…/apps/peer/?room=<name>` (or pick a name on the join screen). The name
  is hashed to a resource id; everyone using the same name on the same pod's
  signaling lands in the same room.
- The app uses JSS's **content-addressed room mode**: it sends a small pool of
  SDP offers; the server pairs them with peers already in the room and relays
  offers/answers. Because that mode relays SDP but **not** ICE candidates, peer
  gathers ICE fully before sending each offer/answer (**non-trickle ICE**, the
  WebTorrent-tracker pattern). No glare: the joiner offers, peers already there
  answer; later joiners offer to you.
- **Mesh** topology → best for **small rooms (2–5)**. Bigger calls need an SFU,
  which is a separate, heavier project.

## Sharing a call

The room link points at the pod that hosts the signaling, e.g.
`https://alice.pod/public/apps/peer/?room=standup`. Whoever opens it joins.
That pod must be **reachable** and started with `--webrtc` — so this works on a
hosted pod or a LAN; a `localhost`-only pod can't host calls to outside peers.

## Connectivity (STUN / TURN)

WebRTC needs help traversing NATs. peer uses public **STUN** servers, which
covers most home/mobile networks. A minority of networks (symmetric NAT, strict
firewalls) need a **TURN** relay to connect — JSS doesn't provide one, so those
cases will fail until a TURN server is configured. (Future: configurable TURN.)

## Roadmap

- **Call a contact** by WebID (JSS identity-based signaling + the intent bus).
- **Signal over Nostr relays** as an alternative backend (reachable without a
  hosted pod).
- Screen share, configurable TURN, optional recording to the pod.

## License

[AGPL-3.0-only](LICENSE).
