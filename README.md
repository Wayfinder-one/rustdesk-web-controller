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

`web/index.html` loads the deployment defaults (`/config.js`), the TypeScript core bundle
(`/js/dist/index.js`) and the Flutter Web UI (`main.dart.js`, with its `assets/` and `canvaskit/`
runtime files).

## Repository layout

```
.
├── LICENSE              # AGPL-3.0
├── README.md
├── Dockerfile           # builds the TS core and serves the controller via nginx
├── nginx.conf
├── docker-entrypoint.d/ # writes /config.js from RUSTDESK_* env vars at start
├── .dockerignore
├── .github/workflows/   # CI: test + build, Docker image build + smoke test
├── web/
│   ├── index.html       # loads config.js, the TS core bundle and the Flutter Web UI
│   ├── config.js        # default deployment config (replaced at container start)
│   ├── main.dart.js     # Flutter Web UI bundle (committed)
│   ├── assets/          # Flutter Web assets
│   ├── canvaskit/       # CanvasKit / SkWasm runtime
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
- **Docker** — to build and run the image.
- **A self-hosted RustDesk server** (`hbbs` + `hbbr`) reachable over WSS.

The Flutter Web UI bundle (`web/main.dart.js`, `web/assets/`, `web/canvaskit/`) is committed, so
the repository is self-contained: no Flutter SDK is needed for `docker build`.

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

## Flutter Web UI bundle

`web/main.dart.js`, `web/assets/` and `web/canvaskit/` are the compiled Flutter Web UI from the
RustDesk client (`flutter build web --release`). They are committed so the repository builds
without a Flutter SDK. To update them, rebuild in a RustDesk client checkout and copy the build
output into `web/`:

```bash
# in a RustDesk client checkout
flutter build web --release
cp <rustdesk-client>/build/web/{main.dart.js,flutter.js,flutter_bootstrap.js,flutter_service_worker.js,version.json} web/
cp -r <rustdesk-client>/build/web/{assets,canvaskit} web/
```

`web/index.html` is the repository's own entry page (it loads `/config.js` before the core and the
Flutter UI); keep it instead of copying the generated `index.html`.

## Docker

From the repository root:

```bash
docker build -t rustdesk-web-controller .
docker run -d --name rustdesk-web-controller -p 8080:80 \
  -e RUSTDESK_SERVER=your-server.example.com \
  -e RUSTDESK_RELAY=your-server.example.com \
  -e RUSTDESK_KEY=<server public key> \
  rustdesk-web-controller
# open http://localhost:8080
```

The image builds the TypeScript core and serves the controller with nginx. At container start,
`docker-entrypoint.d/40-rustdesk-config.sh` writes `/config.js` from these environment variables:

| Variable | Meaning |
| --- | --- |
| `RUSTDESK_SERVER` | Rendezvous (ID) server address → `custom-rendezvous-server` |
| `RUSTDESK_RELAY` | Relay server address; defaults to `RUSTDESK_SERVER` |
| `RUSTDESK_KEY` | Server public key |

All three are optional; when none is set, the committed `web/config.js` (empty defaults) is served.

## CI

GitHub Actions runs the TypeScript core test suite and build on every push and pull request, then
builds the Docker image and smoke-tests it: the container is started with `RUSTDESK_SERVER` /
`RUSTDESK_KEY`, and `/`, `/config.js`, `/main.dart.js`, `/js/dist/index.js` and
`/assets/FontManifest.json` are fetched over HTTP.

## Connecting to your server

The controller reaches your RustDesk server over WSS. In a typical deployment the server's
WebSocket endpoints are reverse-proxied, e.g.:

| Browser endpoint        | Upstream            |
| ----------------------- | ------------------- |
| `wss://your-domain/ws/id`    | `hbbs:21118` |
| `wss://your-domain/ws/relay` | `hbbr:21119` |

Point the controller at your server's ID/relay addresses and serve it over **HTTPS** so the
browser permits secure WebSocket connections. For the Docker image these are the
`RUSTDESK_SERVER` / `RUSTDESK_RELAY` / `RUSTDESK_KEY` environment variables described above.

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