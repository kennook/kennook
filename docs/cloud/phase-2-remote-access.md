# Phase 2 — Remote access via customer vanity hostnames

> Status: **in build** (branch `cloud/m6-remote-access`, off `cloud/m5-agent-client`).
> Builds directly on the Phase-0 spine (enroll + heartbeat + entitlements + DNS-01
> cert issuance) and the M5 agent client (native TLS/HTTP-2 termination).
> Decisions here were costed before approval (2026-12-10); see §3.

## 1. Goal

Every KenNook user picks a memorable **`<name>.kennook.net`** and reaches their own
instance by it from anywhere — the name persists in the URL bar (the instance
serves it directly, not a redirect). This also retires the long-standing
**HTTP/1.1 six-connection wall**: today the instance is fronted by caddy with a
local-CA cert (`tls internal`), untrusted off-box, so other devices fall back to
plain HTTP/1.1 and choke on media-heavy pages. A publicly-trusted cert + HTTP/2
fixes that for every device, local or remote.

`kennook.net` is **dedicated to vanity hostnames** for all customers. The brands
stay separate: `kennook.com` = consumer/billing, `kennook.ai` = AI product. The
cert-issuer owning DNS-01 in the `kennook.net` apex is therefore by design.

## 2. Topology

Instances sit behind NAT and can't accept inbound connections, so the instance
**dials out** and holds a persistent tunnel to a **relay** in our cloud. The relay
is the stable public front door for `<vanity>.kennook.net`; it forwards traffic
down the right tunnel. Crucially it is a **layer-4 pass-through** — it routes
*ciphertext* by TLS SNI and never terminates TLS, so it never sees user media.

```mermaid
flowchart LR
  subgraph Client [Remote browser]
    B[https://moises.kennook.net]
  end
  subgraph Cloud [AWS cloud]
    DNS[(Route 53<br/>moises.kennook.net A -> relay EIP)]
    R[Relay<br/>EC2 + Elastic IP<br/>L4 SNI proxy]
    S[Spine API GW + Lambda<br/>enroll / heartbeat / cert / metering]
  end
  subgraph Home [User home - behind NAT]
    A[KenNook agent<br/>= app + native h2 TLS<br/>holds outbound tunnel]
  end
  B -->|1 DNS| DNS
  B -->|2 TLS ClientHello SNI=moises.kennook.net| R
  R -. tunnel auth / metering .-> S
  A ==>|outbound tunnel TLS, authed by agent token| R
  R -->|3 forward ciphertext down tunnel| A
  A -->|4 terminate TLS with own cert, serve app| A
```

**LAN stays direct.** On the home network, clients reach the instance over the
transport wildcard (`*.<hash>.d.kennook.net`) straight to its LAN IP — no relay,
no egress — with the same cert. The relay is only the *remote* path.

## 3. Core decisions (costed, 2026-12-10)

| # | Decision | Why |
|---|----------|-----|
| D1 | **Relay-everything** through the stable vanity hostname. NOT a control/data-plane split that streams media direct to the home IP. | A home's **DHCP IP churns unpredictably**; keeping DNS fresh enough for direct HTTPS is unreliable (stale DNS → broken media; raw-IP connect → no valid cert → plain HTTP → the 6-conn wall returns). Relay-everything **inverts direction**: the instance dials OUT, so the client only ever talks to the stable relay and the home IP churn is invisible. Real HTTPS/HTTP-2, nothing to keep fresh. |
| D2 | **E2E SNI pass-through** — relay is an L4 TCP proxy, routes ciphertext by SNI, never terminates TLS. | The relay is effectively third-party infra; it must never see a user's photos/videos in plaintext. Preserves the private-library trust story, and reuses the per-instance cert we already issue. (Rejected Cloudflare Tunnel: it terminates TLS at CF = no E2E + media-ToS friction.) |
| D3 | **All-AWS now**, pay the egress premium; **Hetzner is a future deploy-swap**, not a re-architecture. | AWS egress $0.09/GB → ~$400–500/mo for a 100-user active beta — inside the operator's tolerance. One provider + existing CDK/OIDC pipeline beats standing up a 2nd toolchain now. Hetzner (~$1.20/TB ≈ **75× cheaper**) waits until the bill or user count crosses the line (§6). |
| D4 | **Portability discipline:** relay runs as a plain **container on EC2 + Elastic IP — NOT behind an NLB.** | That shape maps 1:1 to a Hetzner VM + floating IP, so the later swap is ~1 day. Also dodges NLB hourly/LCU/data-processing charges stacking on egress. Relay reaches the spine over HTTPS for auth + metering → no AWS-coupling in its logic. |
| D5 | **`kennook.net` apex dedicated to vanity** hostnames for all customers. | Keeps brand domains (`.com`/`.ai`) clean; makes the cert-issuer's DNS-01 write into the apex intentional, not a privilege leak. |

## 4. Naming & certificates

One per-instance Let's Encrypt cert carries **two SANs** (one cert, one renewal —
the vanity name adds no cert count):

```
SAN 1: *.<hash>.d.kennook.net   — transport: every interface (each LAN IP + relay path)
SAN 2: <vanity>.kennook.net     — vanity: shown in the URL bar
```

- The **transport wildcard** is what `src/server/cloud/certs.ts` already acquires
  (DNS-01 in the delegated `d.kennook.net` zone). M1 adds the vanity SAN to the
  same order; the issuer (`~/kennook-cloud/.../spine-cert-issuer`) must also be
  able to answer the DNS-01 challenge for `<vanity>.kennook.net`, i.e. write into
  the `kennook.net` apex zone.
- The **instance terminates TLS** with this cert (native h2 via `server.mjs`,
  M5 Slice 2b). The relay only reads the SNI; it holds no cert and no key.

> **ECH caveat:** TLS 1.3 Encrypted Client Hello would hide the SNI and break L4
> routing. Not forced by default browsers today; revisit if/when ECH is ubiquitous
> (fallback: a thin ALPN/first-request hostname handshake over the tunnel).

## 5. The relay

A small, self-contained service — the only new always-on compute.

- **Tunnel:** the agent dials out to the relay over TLS, authenticates with its
  **agent token** (validated against the spine, same credential as heartbeat), and
  registers the vanity name(s) + `hash` it serves. The relay multiplexes inbound
  client connections as streams over that one long-lived connection
  (yamux/HTTP-2-style multiplexing).
- **SNI routing:** on an inbound :443 connection, peek the TLS ClientHello SNI
  (unencrypted, first bytes), look up the tunnel registered for that vanity name,
  and splice the raw TCP stream through. No decryption.
- **Auth:** only enrolled, entitled agents may register a tunnel; the relay checks
  with the spine and caches (with grace, like entitlements). A vanity name maps to
  exactly one agent (enforced at registration, §8).
- **Impl / portability:** containerized; runs on EC2 + EIP now (D4). Node is fine
  at beta scale (libuv socket piping); the hot data path can later be a static Go
  binary if throughput demands — isolated in its own container, so that's a swap,
  not a rewrite. The relay talks to the spine only over HTTPS.
- **Failure posture:** relay down/unreachable → remote access degrades, but LAN
  access and the fully offline path are **unchanged** (Phase-0 invariant C5).

## 6. Cost model

AWS internet egress (us-west-2): **$0.09/GB** first 10 TB, tiering to $0.05/GB past
150 TB. Media is the whole payload, so relay cost ≈ egress.

| Scenario (relayed) | Bandwidth | AWS egress |
|---|---|---|
| 1 active remote user, ~150 GB HD | 150 GB | ~$13.50 |
| 1 heavy 4K user, ~1 TB | 1,000 GB | ~$90 |
| 100-user beta, 30% remote @150 GB | ~4.5 TB | **~$405/mo** |
| Same at 1,000 users | ~45 TB | ~$3,800/mo |

Fixed costs are negligible: Route 53 vanity zone $0.50/mo, Lambda/DynamoDB pennies,
Let's Encrypt free, one small EC2 relay + EIP ~$10–30/mo.

**Exit ramp (D3/D4):** the same relay container on **Hetzner** — EU nodes include
20 TB/mo, overage ~€1/TB ≈ **$0.0012/GB (~75× cheaper)** — turns the $405 beta month
into tens of dollars flat. Triggered by bill size or scale; it's repoint-DNS +
run-container + move-metering, ~1 day.

## 7. DNS

- `<vanity>.kennook.net` → an **A record to the relay's Elastic IP** (stable). The
  home's churning IP never appears in DNS — the tunnel handles reachability. This
  is the reliability win of relay-everything (§3 D1).
- Transport wildcard records in `d.kennook.net` continue to serve the LAN-direct
  path (per-interface, updated by the agent/spine as today).
- DNS-01 `_acme-challenge.<vanity>.kennook.net` TXT is written by the cert-issuer
  into the `kennook.net` apex during issuance (M1).

## 8. Vanity-name registration

Users choose their name in the admin Cloud UI (`CloudConnection.tsx`):
- **Validation:** DNS-label-safe (`^[a-z0-9]([a-z0-9-]{1,30}[a-z0-9])?$`), lower-cased.
- **Reserved set:** `www`, `app`, `api`, `admin`, `mail`, `ns*`, `_*`, brand terms,
  profanity list, etc.
- **Uniqueness:** one name ↔ one agent, enforced in the spine agents table
  (conditional write). Rename allowed; frees the old name after a cooldown.
- Stored on the agent record; the relay reads it from the spine at registration.

## 9. Security & privacy invariants (carried from Phase 0)

- **Cloud-off = zero change.** With `KENNOOK_CLOUD_ENABLED` unset the agent makes no
  cloud contact and behaves exactly as a LAN-only install. No cloud path may block a
  request when `cloudConfigured()` is false.
- **Relay never sees plaintext** (D2). It holds no cert/key; it routes ciphertext.
- **Agent key never leaves the machine** (CSR generated locally, as today).
- The instance exposed to the internet must be hardened on that path (authn on all
  routes, rate-limiting) — it already faces the net via the transport plane.

## 10. Milestones

| M | Deliverable | Notes |
|---|-------------|-------|
| **M0** | Fresh **prod** transport cert (`*.<hash>.d.kennook.net`) + flip the operator instance to `pnpm start:tls`. | Fixes the HTTP/1.1 wall for all LAN devices now. No relay yet. Needs prod spine + `d.kennook.net` zone live. |
| **M1** | Vanity as **2nd SAN**: model `kennook.net` apex zone; grant cert-issuer DNS-01 there; extend the cert order + agent install. | One cert, one renewal. |
| **M2** | Vanity-name **registration** (validate/reserve/uniqueness) in the admin Cloud UI + spine. | §8. |
| **M3** | DNS: `<vanity>.kennook.net` A → relay EIP. | §7. |
| **M4** | **Relay**: agent outbound tunnel (token auth) + EC2/EIP SNI L4 proxy container. | §5. The big one. |
| **M5** | Relay **bandwidth metering** (per-account GB — table seam exists) + entitlement gate. | §6. |
| **M6** | Ship behind the cloud flag to a small beta; kill-switch intact. | |

M0–M3 land in days (operator's pain dies at M0). M4–M5 are the relay track.

## 11. Open / deferred

- **Hetzner swap** (D3/D4) — when bill/scale crosses the line.
- **P2P for the native app / PWA** — a WireGuard/WebRTC client can hole-punch
  (>90% direct, zero relay egress), but a plain browser can't, so the browser
  vanity URL always relays. Future lever for the app, not the browser.
- **ECH** (§4) — revisit L4 routing if Encrypted Client Hello becomes ubiquitous.
- **Relay data path in Go** — if Node throughput becomes the bottleneck (§5).
