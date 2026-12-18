# RideNest Socket Server

> Dedicated Node.js + Socket.IO microservice for **RideNest** — handling JWT-authenticated WebSocket connections, authorized ride rooms, throttled live driver tracking, real-time chat, and secret-protected HTTP-to-Socket event dispatch.

<p align="left">
  <img src="https://img.shields.io/badge/Express-5-000000?logo=express" alt="Express 5" />
  <img src="https://img.shields.io/badge/Socket.IO-4.8-010101?logo=socket.io" alt="Socket.IO 4.8" />
  <img src="https://img.shields.io/badge/MongoDB-Mongoose_9-47a248?logo=mongodb&logoColor=white" alt="MongoDB" />
  <img src="https://img.shields.io/badge/Auth-HS256_JWT-blue" alt="HS256 JWT" />
  <img src="https://img.shields.io/badge/Upstash-Rate_Limit-00e9a3" alt="Upstash Redis" />
  <img src="https://img.shields.io/badge/Security-Helmet_%2B_CORS-4c1" alt="Helmet & CORS" />
</p>

[Live Sync Demo](#live-sync-demo) · [Architecture](#architecture) · [Security & Throttling](#security--throttling) · [Events & HTTP API](#socket-events--http-api) · [Getting Started](#getting-started) · [Main RideNest Repo](https://github.com/Pratik-Tiruwa/RideNest)

---

## Live Sync Demo

![RideNest dual-client real-time driver tracking over Socket.IO](docs/live-ride-sync.gif)
*Customer (`/user/ride/[id]`) and Partner (`/partner/active-ride`) synchronized in real time via authorized `ride-{bookingId}` rooms (`driver-location-update` → `driver-location`, throttled at 2s intervals with zero per-tick DB writes).*

---

## Architecture

This service decouples persistent WebSocket connections from the [RideNest Next.js application](https://github.com/Pratik-Tiruwa/RideNest). Clients obtain a short-lived signed JWT from Next.js (`/api/socket/token`) and authenticate directly at the Socket.IO handshake.

```mermaid
flowchart LR
    Customer[Customer Browser]
    Partner[Partner Browser]
    NextAPI[RideNest Next.js API]

    subgraph SocketService["RideNest Socket Server (Express + Socket.IO)"]
        Auth["Handshake JWT Middleware<br/>(HS256 + timingSafeEqual)"]
        Events["Socket Event Handlers<br/>(Cooldown Throttled)"]
        HTTP["Internal HTTP Bridge<br/>POST /emit · /emit-room · /emit-all"]
        Limiter["Upstash Redis HTTP Limiter<br/>(100 req / 1 min) + x-socket-secret"]
    end

    DB[(MongoDB<br/>Users & Bookings)]

    Customer <-->|"JWT + ride-{id} Room"| Auth
    Partner <-->|"JWT + driver-location-update"| Auth
    Auth --> Events
    Events <-->|"Presence, GeoJSON & Room Auth"| DB
    NextAPI -->|"x-socket-secret"| Limiter --> HTTP --> Events
```

### Real-Time Ride & Event Sequence

```mermaid
sequenceDiagram
    autonumber
    participant Driver as Partner Client
    participant Customer as Customer Client
    participant Socket as Socket Server
    participant DB as MongoDB
    participant Next as RideNest Backend

    Driver->>Socket: Handshake with auth.token (JWT)
    Customer->>Socket: Handshake with auth.token (JWT)
    Note over Socket: verifySocketJwt() checks HS256 & exp

    Driver->>Socket: emit("identity")
    Socket->>DB: Update socketId & isOnline = true

    Next->>Socket: POST /emit (x-socket-secret, event: "new-booking")
    Socket->>DB: Lookup target user's socketId
    Socket->>Driver: io.to(socketId).emit("new-booking", data)

    Driver->>Socket: emit("join-ride", bookingId)
    Customer->>Socket: emit("join-ride", bookingId)
    Note over Socket,DB: Verifies Booking.user / Booking.driver<br/>Joins room "ride-{bookingId}"

    loop Active Ride (2000ms server cooldown)
        Driver->>Socket: emit("driver-location-update", { bookingId, latitude, longitude })
        Socket->>Customer: io.to("ride-{bookingId}").emit("driver-location", { latitude, longitude })
    end

    Driver-->>Socket: disconnect
    Socket->>DB: Clear socketId & set isOnline = false
```

---

## Security & Throttling

- **JWT Handshake Auth (`verifySocketJwt`):** Verifies `HS256` tokens using `crypto.timingSafeEqual` and rejects expired or malformed tokens before allowing socket connection; identity is always derived from `socket.userId`, never trusted from client payloads.
- **Room-Level Authorization:** `join-ride` validates ObjectId format and queries `Booking` to ensure only the booking's `user` or `driver` can join `ride-${bookingId}` and emit `driver-location-update` / `chat-message`.
- **Internal Bridge Protection:** `POST /emit`, `POST /emit-room`, and `POST /emit-all` require a matching `x-socket-secret` header (`SOCKET_INTERNAL_SECRET`) and pass through an Upstash Redis sliding-window rate limiter (`100 req / 1 min`, failing open when Redis env vars are omitted locally).
- **Per-Socket Event Cooldowns (`canEmit`):**
  - `identity`: `2000 ms` · `update-location`: `3000 ms` · `join-ride`: `500 ms` · `driver-location-update`: `2000 ms` · `chat-message`: `400 ms`
- **HTTP Hardening:** Uses `helmet()` security headers and restricts CORS to `process.env.NEXT_BASE_URL` (`GET`, `POST`).

---

## Socket Events & HTTP API

### Socket.IO Events

| Direction | Event | Payload / Guard | Behavior |
| --- | --- | --- | --- |
| Client → Server | `identity` | *None (uses JWT `socket.userId`)* | Saves `socketId` and marks `isOnline: true` in `User`. |
| Client → Server | `update-location` | `{ latitude, longitude }` (finite numbers) | Persists GeoJSON `Point` `[longitude, latitude]` to `User.location` (`2dsphere`). |
| Client → Server | `join-ride` | `bookingId` (valid ObjectId) | Authorizes against `Booking` and joins `ride-${bookingId}`. |
| Client → Server | `driver-location-update` | `{ bookingId, latitude, longitude }` (`driver` role) | Broadcasts `driver-location` to `ride-${bookingId}` without DB writes. |
| Client → Server | `chat-message` | `{ bookingId, ... }` (joined room member) | Broadcasts `chat-message` to `ride-${bookingId}` with server-verified `sender`. |
| Server → Client | `driver-location` | `{ latitude, longitude }` | Live coordinate stream consumed by `LiveRideMap`. |

### Internal HTTP Endpoints (`x-socket-secret` required)

| Endpoint | Body | Behavior |
| --- | --- | --- |
| `POST /emit` | `{ event, userId, data }` | Looks up `User.socketId` and emits to that socket if online. |
| `POST /emit-room` | `{ room, event, data }` | Emits `event` and `data` to a target room (e.g. `ride-${bookingId}`). |
| `POST /emit-all` | `{ event, data }` | Broadcasts `event` and `data` to all connected clients. |

---

## Getting Started

### Prerequisites

- Node.js `>= 20.9` and `npm`
- MongoDB database (shared with the main [RideNest](https://github.com/Pratik-Tiruwa/RideNest) app)
- Optional Upstash Redis credentials for HTTP rate limiting

### Run Locally

```bash
git clone https://github.com/Pratik-Tiruwa/ridenest-socketServer.git
cd ridenest-socketServer
npm install
npm run dev
```

Defaults to **http://localhost:6000** (or `PORT` from `.env`).

<details>
<summary><strong>Environment Variables, Project Structure & Client Example</strong></summary>

#### Environment Variables (`.env`)

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP and Socket.IO port (defaults to `6000`). |
| `MONGODB_URL` | Shared MongoDB connection string (`users` & `bookings`). |
| `NEXT_BASE_URL` | Allowed frontend origin for Socket.IO & Express CORS (e.g. `http://localhost:3008`). |
| `SOCKET_JWT_SECRET` | Must match `RideNest` (`HS256` token signing secret). |
| `SOCKET_INTERNAL_SECRET` | Must match `RideNest` (`x-socket-secret` header for `/emit*`). |
| `UPSTASH_REDIS_REST_URL` | Optional Upstash Redis REST URL (`100 req/min` HTTP emit limiter). |
| `UPSTASH_REDIS_REST_TOKEN` | Optional Upstash Redis REST token. |

```env
PORT=6000
MONGODB_URL=mongodb+srv://<username>:<password>@<cluster>/<database>
NEXT_BASE_URL=http://localhost:3008
SOCKET_JWT_SECRET=<same-value-as-main-app>
SOCKET_INTERNAL_SECRET=<same-value-as-main-app>
UPSTASH_REDIS_REST_URL=<upstash-redis-url>
UPSTASH_REDIS_REST_TOKEN=<upstash-redis-token>
```

#### Project Structure

```text
ridenest-socketServer/
├── docs/
│   └── live-ride-sync.gif   # Dual-client live tracking demo
├── models/
│   ├── booking.model.js     # Booking schema for ride-room authorization
│   └── user.model.js        # User schema with socketId, isOnline & 2dsphere index
├── index.js                 # Express + Socket.IO server, JWT auth & rate limiters
└── package.json
```

#### Client Connection Example

```javascript
import { io } from "socket.io-client";

const socket = io("http://localhost:6000", {
  auth: async (cb) => {
    const res = await fetch("/api/socket/token", { cache: "no-store" });
    const { token } = await res.json();
    cb({ token });
  },
});

socket.emit("identity");
socket.emit("join-ride", bookingId);
socket.on("driver-location", ({ latitude, longitude }) => {
  console.log("Driver moved:", latitude, longitude);
});
```

</details>

---

## Trade-Offs & Roadmap

- **Single `socketId` per User:** Current `User.socketId` tracking assumes one active connection per user; supporting multiple tabs/devices requires per-user Socket.IO rooms (`user-${userId}`) instead of overwriting `socketId`.
- **Horizontal Scaling:** Multi-instance deployment will require `@socket.io/redis-adapter` (e.g., backed by Redis) so rooms and targeted emits fan out across server instances.
- **Health & Automated Tests:** Add `/health` readiness checks (verifying MongoDB connection state) and integration tests covering JWT rejection, room isolation, and rate limits.

---

**Author:** [Pratik Tiruwa](https://github.com/Pratik-Tiruwa) · [RideNest](https://github.com/Pratik-Tiruwa/RideNest) · [ridenest-socketServer](https://github.com/Pratik-Tiruwa/ridenest-socketServer)
