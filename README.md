# RustDesk Web Controller

A browser-based controller for [RustDesk](https://github.com/rustdesk/rustdesk). It runs entirely
in the browser — the controlled side needs **no plugin** — and connects to a self-hosted RustDesk
server (`hbbs` / `hbbr`) over WSS to control ordinary RustDesk peers.

## How it works

The controller is made of two parts:

- **TypeScript session core** (`web/js/`, npm package `rustdesk-web-core`) — the protocol,
  session, transport (WebSocket and WebRTC), crypto, clipboard, file transfer, video and input
  logic, plus a Jest test suite.
- **Flutter Web UI** (`main.dart.js`) — the Dart/Flutter UI shell, built separately from the
  RustDesk client. The Dart side talks to the TypeScript core through a small web bridge
  (`dart-bridge/bridge.dart`).

`web/index.html` loads both: the TypeScript core bundle (`/js/dist/index.js`) and the Flutter Web
UI (`main.dart.js`).

## Repository layout

```
.
├── LICENSE              # AGPL-3.0
├── README.md
├── Dockerfile           # builds the TS core and serves the controller via nginx
├── nginx.conf
├── .dockerignore
├── .github/workflows/   # CI: test + build, and Docker image build
├── web/
│   ├── index.html       # loads the TS core bundle and the Flutter Web UI
│   └── js/              # TypeScript session core (rustdesk-web-core)
│       ├── src/         # session, transport, webrtc, crypto, clipboard, input, video, ...
│       ├── scripts/     # generate_proto.mjs, generate_langs.mjs
│       ├── package.json
│       ├── tsconfig.json
│       ├── vite.config.ts
│       └── jest.config.cjs / jest.setup.cjs
├── test/fixtures/       # Jest fixtures (keyboard shortcuts, HID mappings)
└── dart-bridge/
    └── bridge.dart      # Dart <-> TypeScript web bridge used by the Flutter Web UI
```

## Prerequisites

- **Node.js ≥ 20** and npm — to build the TypeScript core.
- **The Flutter Web UI (`main.dart.js`)** — this repository does **not** build it. Build it from
  the RustDesk client with `flutter build web` and copy the result into `web/` before building the
  Docker image (see below).
- **A self-hosted RustDesk server** (`hbbs` + `hbbr`) reachable over WSS.

## Building the TypeScript core

The generated protocol bindings (`src/rendezvous.ts`, `src/message.ts`, `src/langs.ts`) are
committed, so the default build does not regenerate them:

```bash
cd web/js
npm ci
npm test                 # Jest protocol/unit tests
npm run build            # typecheck + vite build -> dist/index.js
```

To regenerate the bindings after a protocol change, run `npm run generate:proto`. It needs
`protoc` and the RustDesk `.proto` files (`libs/hbb_common/protos`, `libs/base/protos`), which
live in the RustDesk client repository.

## Building the Flutter Web UI

The Flutter Web UI lives in the RustDesk client repository. Build it there and copy the bundle
into this repository's `web/` directory:

```bash
# in a RustDesk client checkout
flutter build web --release
# copy the produced main.dart.js (plus any required assets) into web/
cp <rustdesk-client>/build/web/main.dart.js web/main.dart.js
```

## Docker

With `web/main.dart.js` in place, from the repository root:

```bash
docker build -t rustdesk-web-controller .
docker run -d -p 8080:80 --name rustdesk-web-controller rustdesk-web-controller
# open http://localhost:8080
```

The image builds the TypeScript core and serves `index.html`, the core bundle and `main.dart.js`
with nginx.

## CI

GitHub Actions runs the TypeScript core test suite and build on every push and pull request, and
builds the Docker image. The image build uses a placeholder `main.dart.js` — the real bundle comes
from the RustDesk client — so it verifies the build pipeline rather than producing a functional
client.

## Connecting to your server

The controller reaches your RustDesk server over WSS. In a typical deployment the server's
WebSocket endpoints are reverse-proxied, e.g.:

| Browser endpoint        | Upstream            |
| ----------------------- | ------------------- |
| `wss://your-domain/ws/id`    | `hbbs:21118` |
| `wss://your-domain/ws/relay` | `hbbr:21119` |

Point the controller at your server's ID/relay addresses and serve it over **HTTPS** so the
browser permits secure WebSocket connections.

## Controlled peer notes

- The controlled peer is a normal RustDesk peer and needs **no plugin**.
- **Relay** connections work with any RustDesk peer.
- **WebRTC direct** connections require the controlled peer to support WebRTC. Browsers hide host
  candidates behind mDNS (`.local`) names; a peer that drops remote mDNS candidates cannot complete
  a WebRTC handshake with a browser controller. Use a build with mDNS candidate support for
  reliable WebRTC direct connections — otherwise the session falls back to the relay.

## Implementation status

The TypeScript core, protocol-generation toolchain, Jest tests, Dart web bridge and the Docker
build are in this repository. A full real-browser end-to-end run (Chrome/Edge against a real
controlled peer through a self-hosted `hbbs`/`hbbr` behind an HTTPS/WSS reverse proxy) should be
performed before treating a release as complete.

## License

Licensed under the **GNU Affero General Public License v3.0** — see `LICENSE`. RustDesk and its
derivatives are AGPL-3.0, and this controller is part of that lineage.