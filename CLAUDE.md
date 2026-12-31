# CLAUDE.md

Guidance for Claude Code working in this repository.

For graph context (related task dir, tags, sibling nano repos), see [ABOUT.md](ABOUT.md).

## Project Overview

Lightweight nano protocol implementation for browser and Node.js environments. Aimed at wallets, RPC alternatives, and continuous network observation (it is the protocol source for the nano.community network observer). Pure ES modules; minimal dependencies. Not production-ready (under heavy development per README).

Crypto is delegated to the sibling `ed25519-blake2b` package.

## Build / Run

```bash
yarn install
yarn test              # Mocha
yarn lint              # ESLint
yarn verify            # lint + test, what CI runs
node bin/observe-network.js --network live --bootstrap-peers <host:port,...>
```

No build step — pure JS library.

## Layout

```
lib/                   # nano-node.js (events, dedupe, queries), nano-socket.js (one peer),
                       # peer-manager.js (address table, dialing, backoff)
common/                # Decoding, framing (stream.js), constants, bounded-cache.js
bin/observe-network.js # Network observation CLI: JSON lines of statistics and peer events
test/                  # Mocha suite; test/utils.js has the scripted raw peer and encoders
test/fixtures/         # Mainnet message bodies captured 2026-11-11
```

## Major Subsystems

- V2 handshake, gated: every message before the handshake is dropped and counted.
- Peer management: a bounded address table, a 15 s refill loop, per-address backoff.
- Framing that matches nano-node, with per-peer error isolation.
- Vote, state block and telemetry decoding and verification (via `ed25519-blake2b`), deduped by bounded caches.
- By-hash block fetch (`request_block`) over `asc_pull_req` on the handshaken peer channel. The legacy bootstrap protocols (`bulk_pull`, `frontier_req`, `bulk_pull_account`) are not implemented: V28+ nodes abort a bootstrap-mode connection.

## Configuration

`new NanoNode({ network, bootstrap_peers, ...config })`. `network` is a preset from `constants.NETWORK` (`LIVE`, `BETA`, `TEST`) and is required, as it is for `NanoStream` and `encode_message`.

`bootstrap_peers` is required: an array of `host:port` or `[address]:port`. There is no built-in default. `peering.nano.org:7075` works as a seed: a node bootstrapped from it alone reached 93 handshaken peers on 2026-11-18. Bootstrap hosts are re-resolved over IPv4 and IPv6 on every refill, and they skip the private-range filter that applies to addresses learned from keepalives, so a local peer can be named explicitly.

| Key                                                                               | Default |
| --------------------------------------------------------------------------------- | ------- |
| `maximum_peer_count`                                                              | 200     |
| `handshake_timeout_ms`                                                            | 10000   |
| `idle_timeout_ms` (nothing received)                                              | 120000  |
| `reconnect_delay_ms` (keep at 60000 or more: V29 refuses a reconnect within 60 s) | 60000   |
| `vote_cache_maximum_entry_count`                                                  | 65536   |

Peer rules: one outbound connection per IP, one connection per node id (a second closes with `duplicate_node_id`). Backoff doubles from `reconnect_delay_ms` to 30 minutes and resets only after a connection stays up 5 minutes. Loopback, private, reserved and port-0 addresses from keepalives are never dialed.

## Event API

Value types: hashes, roots, signatures, `link`, `work` and public keys are lowercase hex strings; `representative_account`, `account` and `representative` are `nano_` addresses; `peer_node_id` is a `node_` string (null before the handshake); `received_at_ms` is epoch milliseconds.

Every peer-scoped event carries `peer_address` (canonical: `::ffff:a.b.c.d` for IPv4), `peer_port`, `peer_node_id` and `received_at_ms`.

| Event               | Payload beyond the peer fields                                                                                                                                                                                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `peer_connected`    | —                                                                                                                                                                                                                                                                                       |
| `peer_disconnected` | `disconnect_reason`                                                                                                                                                                                                                                                                     |
| `vote`              | `representative_account`, `signature`, `vote_hash`, `block_hashes`, `is_final`, `vote_timestamp_ms`, `vote_duration_ms` (both null when final), `is_rebroadcast`, `is_duplicate`                                                                                                        |
| `block`             | `block_hash`, `block_type`, `root`, `account`, `previous`, `representative`, `balance` (raw decimal string), `link`, `signature`, `work`, `is_epoch`, `is_duplicate`                                                                                                                    |
| `invalid_signature` | `message_type` (`confirm_ack`, `publish`, `asc_pull_ack`, `telemetry_ack`, `node_id_handshake`), `signer_public_key`                                                                                                                                                                    |
| `telemetry`         | `block_count`, `cemented_count`, `unchecked_count`, `account_count`, `bandwidth_cap`, `peer_count`, `protocol_version`, `uptime_seconds`, `genesis_block`, `major_version`, `minor_version`, `patch_version`, `pre_release_version`, `maker`, `timestamp_ms`, `active_difficulty` (hex) |

- `vote` fires for every valid vote, duplicates included. A duplicate (same vote hash, account and signature) skips signature verification.
- `is_rebroadcast` is header extension bit 2. A vote with it clear came straight from the sending peer's own representative, so it attributes that representative to the peer without crawling.
- `block` covers state blocks only, so its `block_type` is `state`; a legacy publish is counted as `publish_legacy_ignored`. Work is not validated. An epoch block (link "epoch v1 block" or "epoch v2 block") is verified against the network's epoch signer, and `is_epoch` is true.
- Telemetry is verified over the full body, so V29's 216-byte form verifies. Telemetry signed by a node id other than the handshake's closes the peer.
- `error` is emitted only for a listen failure.
- Each consumer listener runs in its own try. An exception is rethrown on the next tick: the other listeners still run, and the process still crashes loudly.

Disconnect reasons: `socket_closed`, `socket_error`, `handshake_timeout`, `idle_timeout`, `protocol_error` (framing: bad header, wrong network, unknown message or publish block type), `handshake_invalid` (bad signature, genesis mismatch, or a connection to self), `duplicate_node_id`, `telemetry_node_id_mismatch`. A malformed message or a handler exception drops the message and keeps the peer.

## Queries

- `get_peers()` returns handshaken peers: `peer_address`, `peer_port`, `peer_node_id`, `connected_at_ms`.
- `request_votes_from_peer({ peer_node_id, hash_root_pairs: [{ block_hash, root }], timeout_ms = 5000 })` sends one confirm_req to that peer and resolves to `{ requested_at_ms, votes }`: the send time and its `vote` events that name a requested hash with `is_rebroadcast` false, collected until the timeout. The earliest vote's `received_at_ms` minus `requested_at_ms` is the peer's messaging round trip: on mainnet 2026-11-14 it ran a median 192 ms against 166 ms ICMP to the same peers. Peers ignore `telemetry_req`, so confirm_req is the only round trip that draws a reliable reply. Contract: a peer replies only with final votes for blocks it has confirmed, so pass a pair confirmed at least 60 s earlier; rebroadcast-flagged votes are excluded because flooded relays carry the flag. Checked on mainnet 2026-11-11: 23 of 26 asked peers replied, 0 of 25 control peers.
- `get_statistics()` returns `peer_count`, `handshaken_peer_count`, `known_address_count`, `bootstrap_resolution_error_count`, `messages_received_by_type` (including `asc_pull_ack`), `messages_dropped_by_reason` (`before_handshake`, `malformed`, `handler_error`, `publish_legacy_ignored`), `votes_verified_count`, `votes_duplicate_count`, `blocks_verified_count`, `blocks_duplicate_count`, `block_requests_sent_count` (attempts, one per peer asked), `block_requests_found_count`, `block_requests_empty_count` (a reply without the requested block), `block_requests_timeout_count`, `invalid_signature_count`, `disconnects_by_reason`, `verify_seconds`.
- `request_block({ block_hash, timeout_ms = 1500 })` fetches one block by hash with an `asc_pull_req` blocks request, which V28+ nodes serve over a handshaken channel whether or not the block is confirmed. It asks handshaken peers round-robin, never the same node id twice, and moves to the next peer on an empty or malformed reply, a block that does not hash to `block_hash`, a state block with an invalid signature, a per-attempt timeout or the peer closing, up to three peers. An ack is accepted only from the peer its request id was sent to. Resolves to `{ block_event, fetch_attempts }` without emitting a `block` event. `block_event` is the `block` event shape plus `requested_at_ms`, or null when no peer returns it or the node stops. A legacy block (`send`, `receive`, `open` or `change`) hashing to `block_hash` resolves the request at once, since every peer holds the same one: its `block_type` names it, its signature is not verified (only an open block names its signing account; the hash match authenticates it), `is_epoch` is false, and fields its type lacks (`account` but for an open, `representative`, `balance`, `link`) are null. `fetch_attempts` holds one `{ peer_node_id, attempt_outcome }` per request sent, and `attempt_outcome` is a `constants.BLOCK_REQUEST_OUTCOME` value: `block_returned`, `block_not_held` (the ack held no block), `legacy_block` (a legacy block that resolved the request), `unusable_reply` (a malformed ack, a hash mismatch or a bad signature), `timed_out`, `peer_closed` or `node_stopped`. No attempt is recorded when no untried peer is left or the node has stopped, so a null `block_event` with fewer than three attempts, the last not `node_stopped`, means no further peer was available. The returned block is verified like a publish but not added to the publish dedupe cache, so its later publish is not marked `is_duplicate`. Nodes serve at most 500 requests a second and queue 16 per channel. On mainnet 2026-11-18, 99.84% resolved within two attempts at p50 141 ms and p99 508 ms.
- `publish(block_body)` sends a state block to a log-fanout sample of handshaken peers.

## Network observation CLI

`bin/observe-network.js --network live --bootstrap-peers <list> [--duration-seconds N] [--probe-confirm-request]` prints JSON lines: `statistics` every 30 s (the counters, event-loop lag p50/p99/max including the 10 ms sampling resolution, RSS, and `voting_representative_count_5m`), and one line per `peer_disconnected` and `invalid_signature`. `--probe-confirm-request` asks half the peers once for blocks first finally voted 10 to 60 s earlier, and prints every vote naming them for the asked and control halves, plus `round_trips` (`peer_node_id`, `peer_address`, `round_trip_ms`) for each asked peer that replied.

## Conventions

- ESM only.
- Crypto operations go through `ed25519-blake2b`; do not import other crypto libraries.
- Tests against the v2 handshake protocol must stay in lockstep with the spec — protocol changes land here and in any consuming code together.
