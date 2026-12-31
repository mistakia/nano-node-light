/* global describe it afterEach */
import { execFileSync } from 'child_process'
import fs from 'fs'
import chai from 'chai'

import NanoNode from '#lib/nano-node.js'
import { constants, ed25519, encode_address } from '#common'
import {
  connect_raw_peer,
  create_server_node,
  encode_state_block,
  encode_asc_pull_ack,
  encode_vote,
  random_hash,
  wait,
  wait_for_event,
  FINAL_VOTE_TIMESTAMP,
  TEST_NETWORK,
  TEST_REPRESENTATIVE_KEY
} from '#test/utils.js'

const { expect } = chai

describe('Nano Node', function () {
  this.timeout(10000)

  const cleanup = []
  afterEach(() => {
    for (const close of cleanup.splice(0)) close()
  })

  async function start_node(config) {
    const node = await create_server_node(config)
    cleanup.push(() => node.stop())
    return node
  }

  async function connect_peer(node) {
    const peer = await connect_raw_peer(node)
    cleanup.push(() => peer.close())
    return peer
  }

  it('emits a duplicate vote with is_duplicate set and verifies it once', async () => {
    const node = await start_node()
    const peer = await connect_peer(node)
    const votes = []
    node.on('vote', (vote) => votes.push(vote))

    const vote_message = encode_vote({ block_hashes: [random_hash()] })
    peer.send(vote_message)
    peer.send(vote_message)
    await wait(100)

    expect(votes.map((vote) => vote.is_duplicate)).to.deep.equal([false, true])
    expect(votes[0].peer_node_id).to.equal(peer.peer_node_id)
    expect(votes[0].vote_hash).to.equal(vote_message.vote_hash.toString('hex'))
    expect(votes[0].representative_account).to.match(/^nano_/)
    const statistics = node.get_statistics()
    expect(statistics.votes_verified_count).to.equal(1)
    expect(statistics.votes_duplicate_count).to.equal(1)
  })

  it('emits invalid_signature for a vote with a corrupted signature', async () => {
    const node = await start_node()
    const peer = await connect_peer(node)
    const invalid_signature = wait_for_event(node, 'invalid_signature')
    const votes = []
    node.on('vote', (vote) => votes.push(vote))

    peer.send(
      encode_vote({ block_hashes: [random_hash()], corrupt_signature: true })
    )
    const event = await invalid_signature

    expect(event.message_type).to.equal('confirm_ack')
    expect(event.peer_node_id).to.equal(peer.peer_node_id)
    expect(event.signer_public_key).to.equal(
      TEST_REPRESENTATIVE_KEY.public_key_buf.toString('hex')
    )
    expect(votes).to.have.length(0)
    expect(node.get_statistics().invalid_signature_count).to.equal(1)
  })

  it('emits block for a published state block with its hash and root', async () => {
    const node = await start_node()
    const peer = await connect_peer(node)
    const block_received = wait_for_event(node, 'block')

    const block_message = encode_state_block({ balance: 123456789n })
    peer.send(block_message)
    const block = await block_received

    expect(block.block_hash).to.equal(block_message.block_hash.toString('hex'))
    expect(block.root).to.equal(block_message.root.toString('hex'))
    expect(block.balance).to.equal('123456789')
    expect(block.is_duplicate).to.equal(false)
    expect(node.get_statistics().blocks_verified_count).to.equal(1)
  })

  it('counts a legacy publish as ignored', async () => {
    const node = await start_node()
    const peer = await connect_peer(node)

    peer.send({
      message_type: constants.MESSAGE_TYPE.PUBLISH,
      message: Buffer.alloc(constants.BLOCK_SIZES[constants.BLOCK_TYPE.SEND]),
      extensions: constants.BLOCK_TYPE.SEND << 8
    })
    await wait(100)

    const { messages_dropped_by_reason } = node.get_statistics()
    expect(messages_dropped_by_reason.publish_legacy_ignored).to.equal(1)
  })

  it('closes a peer whose telemetry is signed by a different node id', async () => {
    const node = await start_node()
    const peer = await connect_peer(node)
    const disconnected = wait_for_event(node, 'peer_disconnected')
    const fixtures = JSON.parse(
      fs.readFileSync(
        new URL('./fixtures/mainnet-messages.json', import.meta.url)
      )
    )
    const [telemetry] = fixtures.telemetry

    peer.send({
      message_type: constants.MESSAGE_TYPE.TELEMETRY_ACK,
      message: Buffer.from(telemetry.body, 'hex'),
      extensions: telemetry.extensions
    })

    expect((await disconnected).disconnect_reason).to.equal(
      constants.DISCONNECT_REASON.TELEMETRY_NODE_ID_MISMATCH
    )
  })

  it('request_votes_from_peer returns only the target peer votes with the rebroadcast flag clear', async () => {
    const node = await start_node()
    const target_peer = await connect_peer(node)
    const other_peer = await connect_peer(node)
    const block_hash = random_hash()
    const root = random_hash()

    target_peer.on('message', ({ message_type }) => {
      if (message_type !== constants.MESSAGE_TYPE.CONFIRM_REQ) return
      target_peer.send(
        encode_vote({
          block_hashes: [block_hash],
          timestamp: FINAL_VOTE_TIMESTAMP
        })
      )
      target_peer.send(
        encode_vote({
          block_hashes: [block_hash],
          timestamp: FINAL_VOTE_TIMESTAMP - 1n,
          is_rebroadcast: true
        })
      )
      target_peer.send(encode_vote({ block_hashes: [random_hash()] }))
      other_peer.send(
        encode_vote({
          block_hashes: [block_hash],
          timestamp: FINAL_VOTE_TIMESTAMP
        })
      )
    })

    const { requested_at_ms, votes } = await node.request_votes_from_peer({
      peer_node_id: target_peer.peer_node_id,
      hash_root_pairs: [
        { block_hash: block_hash.toString('hex'), root: root.toString('hex') }
      ],
      timeout_ms: 300
    })

    expect(votes).to.have.length(1)
    expect(votes[0].peer_node_id).to.equal(target_peer.peer_node_id)
    expect(votes[0].is_rebroadcast).to.equal(false)
    expect(votes[0].block_hashes).to.deep.equal([block_hash.toString('hex')])
    expect(requested_at_ms).to.be.a('number')
    expect(votes[0].received_at_ms - requested_at_ms).to.be.within(0, 300)
  })

  it('request_votes_from_peer rejects for an unknown peer', async () => {
    const node = await start_node()
    let error
    try {
      await node.request_votes_from_peer({
        peer_node_id: 'node_unknown',
        hash_root_pairs: []
      })
    } catch (caught) {
      error = caught
    }
    expect(error.message).to.match(/no handshaken peer/)
  })

  it('get_peers lists exactly the handshaken peers', async () => {
    const node = await start_node()
    const peer_a = await connect_peer(node)
    const peer_b = await connect_peer(node)

    const peer_node_ids = node.get_peers().map((peer) => peer.peer_node_id)
    expect(peer_node_ids.sort()).to.deep.equal(
      [peer_a.peer_node_id, peer_b.peer_node_id].sort()
    )
    for (const peer of node.get_peers()) {
      expect(peer.peer_address).to.equal('::ffff:127.0.0.1')
      expect(peer.connected_at_ms).to.be.a('number')
    }
  })

  it('throws when constructed without network or bootstrap_peers', () => {
    expect(() => new NanoNode({ bootstrap_peers: [] })).to.throw(
      'network is required'
    )
    expect(() => new NanoNode({ network: TEST_NETWORK })).to.throw(
      /bootstrap_peers is required/
    )
  })

  it('rethrows a listener exception after the other listeners ran', () => {
    const script = `
      import NanoNode from '#lib/nano-node.js'
      import { constants } from '#common'
      const node = new NanoNode({ network: constants.NETWORK.BETA, bootstrap_peers: [] })
      node.on('peer_connected', () => { throw new Error('listener failure') })
      node.on('peer_connected', () => { console.log('second listener ran') })
      node.emit_to_consumers('peer_connected', {})
    `
    let result
    try {
      execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: new URL('..', import.meta.url),
        encoding: 'utf8',
        stdio: 'pipe'
      })
    } catch (error) {
      result = error
    }

    expect(result, 'child process should exit non-zero').to.not.equal(undefined)
    expect(result.status).to.not.equal(0)
    expect(result.stdout).to.include('second listener ran')
    expect(result.stderr).to.include('listener failure')
  })
  describe('request_block', () => {
    // Calls handler for each asc_pull_req any of peers receives, in order.
    function on_block_requests(peers, handler) {
      let request_index = 0
      for (const peer of peers) {
        peer.on('message', ({ message_type, body }) => {
          if (message_type !== constants.MESSAGE_TYPE.ASC_PULL_REQ) return
          handler({
            peer,
            request_index: request_index++,
            request_id: body.readBigUInt64BE(1),
            start: body.subarray(9, 41)
          })
        })
      }
    }

    const block_reply = ({ request_id, block }) =>
      encode_asc_pull_ack({ request_id, blocks: [{ body: block.message }] })

    const { BLOCK_REQUEST_OUTCOME } = constants

    const outcomes_of = ({ fetch_attempts }) =>
      fetch_attempts.map(({ attempt_outcome }) => attempt_outcome)

    const without_timing = ({
      received_at_ms,
      requested_at_ms,
      is_duplicate,
      ...fields
    }) => fields

    it('resolves to the block event a publish of the same block emits', async () => {
      const node = await start_node()
      const peer = await connect_peer(node)
      const block = encode_state_block()
      on_block_requests([peer], ({ request_id }) =>
        peer.send(block_reply({ request_id, block }))
      )

      const { block_event: requested, fetch_attempts } =
        await node.request_block({
          block_hash: block.block_hash.toString('hex')
        })
      const published = wait_for_event(node, 'block')
      peer.send(block)
      const block_event = await published

      expect(requested.requested_at_ms).to.be.a('number')
      expect(requested.is_duplicate).to.equal(false)
      expect(without_timing(requested)).to.deep.equal(
        without_timing(block_event)
      )
      expect(fetch_attempts).to.deep.equal([
        {
          peer_node_id: peer.peer_node_id,
          attempt_outcome: BLOCK_REQUEST_OUTCOME.BLOCK_RETURNED
        }
      ])
      const statistics = node.get_statistics()
      expect(statistics.block_requests_sent_count).to.equal(1)
      expect(statistics.block_requests_found_count).to.equal(1)
    })

    it('moves to a second peer after an empty ack', async () => {
      const node = await start_node()
      const peers = [await connect_peer(node), await connect_peer(node)]
      const block = encode_state_block()
      const asked = []
      on_block_requests(peers, ({ peer, request_index, request_id }) => {
        asked.push(peer)
        peer.send(
          request_index === 0
            ? encode_asc_pull_ack({ request_id })
            : block_reply({ request_id, block })
        )
      })

      const result = await node.request_block({
        block_hash: block.block_hash.toString('hex')
      })
      const requested = result.block_event

      expect(requested.block_hash).to.equal(block.block_hash.toString('hex'))
      expect(asked[0]).to.not.equal(asked[1])
      expect(requested.peer_node_id).to.equal(asked[1].peer_node_id)
      expect(result.fetch_attempts).to.deep.equal([
        {
          peer_node_id: asked[0].peer_node_id,
          attempt_outcome: BLOCK_REQUEST_OUTCOME.BLOCK_NOT_HELD
        },
        {
          peer_node_id: asked[1].peer_node_id,
          attempt_outcome: BLOCK_REQUEST_OUTCOME.BLOCK_RETURNED
        }
      ])
      const statistics = node.get_statistics()
      expect(statistics.block_requests_empty_count).to.equal(1)
      expect(statistics.block_requests_found_count).to.equal(1)
    })

    it('moves to a second peer after a block with an invalid signature', async () => {
      const node = await start_node()
      const peers = [await connect_peer(node), await connect_peer(node)]
      const block = encode_state_block()
      const corrupted = Buffer.from(block.message)
      corrupted[150] ^= 0xff
      on_block_requests(peers, ({ peer, request_index, request_id }) =>
        peer.send(
          encode_asc_pull_ack({
            request_id,
            blocks: [{ body: request_index === 0 ? corrupted : block.message }]
          })
        )
      )

      const result = await node.request_block({
        block_hash: block.block_hash.toString('hex')
      })

      expect(result.block_event.signature).to.equal(
        block.message.subarray(144, 208).toString('hex')
      )
      expect(outcomes_of(result)).to.deep.equal([
        BLOCK_REQUEST_OUTCOME.UNUSABLE_REPLY,
        BLOCK_REQUEST_OUTCOME.BLOCK_RETURNED
      ])
      const statistics = node.get_statistics()
      expect(statistics.invalid_signature_count).to.equal(1)
      expect(statistics.block_requests_empty_count).to.equal(1)
    })

    it('moves to a second peer after a legacy block of another hash or a malformed ack', async () => {
      const node = await start_node()
      const peers = [
        await connect_peer(node),
        await connect_peer(node),
        await connect_peer(node)
      ]
      const block = encode_state_block()
      on_block_requests(peers, ({ peer, request_index, request_id }) => {
        if (request_index === 0) {
          return peer.send(
            encode_asc_pull_ack({
              request_id,
              blocks: [
                {
                  block_type: constants.BLOCK_TYPE.CHANGE,
                  body: Buffer.alloc(136)
                }
              ]
            })
          )
        }
        if (request_index === 1) {
          const malformed = encode_asc_pull_ack({ request_id })
          malformed.message[9] = 0x00 // an invalid block type, no terminator
          return peer.send(malformed)
        }
        peer.send(block_reply({ request_id, block }))
      })

      const started_at_ms = Date.now()
      const result = await node.request_block({
        block_hash: block.block_hash.toString('hex'),
        timeout_ms: 5000
      })

      expect(result.block_event.block_hash).to.equal(
        block.block_hash.toString('hex')
      )
      expect(Date.now() - started_at_ms).to.be.below(1000)
      expect(outcomes_of(result)).to.deep.equal([
        BLOCK_REQUEST_OUTCOME.UNUSABLE_REPLY,
        BLOCK_REQUEST_OUTCOME.UNUSABLE_REPLY,
        BLOCK_REQUEST_OUTCOME.BLOCK_RETURNED
      ])
      const statistics = node.get_statistics()
      expect(statistics.block_requests_empty_count).to.equal(2)
      expect(statistics.messages_dropped_by_reason.malformed).to.equal(1)
    })

    it('resolves to a legacy block hashing to the request without asking another peer', async () => {
      const node = await start_node()
      const peers = [await connect_peer(node), await connect_peer(node)]
      const previous = random_hash()
      const representative = TEST_REPRESENTATIVE_KEY.public_key_buf
      const hashed = Buffer.concat([previous, representative])
      const block_hash = ed25519.hash(hashed)
      const signature = random_hash()
      const work = Buffer.from('0102030405060708', 'hex')
      const asked = []
      on_block_requests(peers, ({ peer, request_id }) => {
        asked.push(peer)
        peer.send(
          encode_asc_pull_ack({
            request_id,
            blocks: [
              {
                block_type: constants.BLOCK_TYPE.CHANGE,
                body: Buffer.concat([
                  hashed,
                  signature,
                  signature,
                  Buffer.from(work).reverse()
                ])
              }
            ]
          })
        )
      })

      const result = await node.request_block({
        block_hash: block_hash.toString('hex')
      })

      expect(asked).to.have.length(1)
      expect(without_timing(result.block_event)).to.deep.equal({
        peer_address: result.block_event.peer_address,
        peer_port: result.block_event.peer_port,
        peer_node_id: asked[0].peer_node_id,
        block_hash: block_hash.toString('hex'),
        block_type: 'change',
        root: previous.toString('hex'),
        account: null,
        previous: previous.toString('hex'),
        representative: encode_address({ public_key_buf: representative }),
        balance: null,
        link: null,
        signature: Buffer.concat([signature, signature]).toString('hex'),
        work: work.toString('hex'),
        is_epoch: false
      })
      expect(result.fetch_attempts).to.deep.equal([
        {
          peer_node_id: asked[0].peer_node_id,
          attempt_outcome: BLOCK_REQUEST_OUTCOME.LEGACY_BLOCK
        }
      ])
      const statistics = node.get_statistics()
      expect(statistics.block_requests_found_count).to.equal(1)
      expect(statistics.block_requests_empty_count).to.equal(0)
    })

    it('does not mark the later publish of a fetched block a duplicate', async () => {
      const node = await start_node()
      const peer = await connect_peer(node)
      const block = encode_state_block()
      on_block_requests([peer], ({ request_id }) =>
        peer.send(block_reply({ request_id, block }))
      )
      await node.request_block({
        block_hash: block.block_hash.toString('hex')
      })

      const published = wait_for_event(node, 'block')
      peer.send(block)
      expect((await published).is_duplicate).to.equal(false)
    })

    it('rejects a block that does not hash to the requested hash', async () => {
      const node = await start_node()
      const peer = await connect_peer(node)
      on_block_requests([peer], ({ request_id }) =>
        peer.send(block_reply({ request_id, block: encode_state_block() }))
      )

      const result = await node.request_block({
        block_hash: random_hash().toString('hex')
      })

      expect(result).to.deep.equal({
        block_event: null,
        fetch_attempts: [
          {
            peer_node_id: peer.peer_node_id,
            attempt_outcome: BLOCK_REQUEST_OUTCOME.UNUSABLE_REPLY
          }
        ]
      })
      expect(node.get_statistics().block_requests_empty_count).to.equal(1)
    })

    it('resolves null after a per-attempt timeout with no other peer', async () => {
      const node = await start_node()
      const peer = await connect_peer(node)

      const started_at_ms = Date.now()
      const result = await node.request_block({
        block_hash: random_hash().toString('hex'),
        timeout_ms: 100
      })

      expect(result).to.deep.equal({
        block_event: null,
        fetch_attempts: [
          {
            peer_node_id: peer.peer_node_id,
            attempt_outcome: BLOCK_REQUEST_OUTCOME.TIMED_OUT
          }
        ]
      })
      expect(Date.now() - started_at_ms).to.be.below(1000)
      expect(node.get_statistics().block_requests_timeout_count).to.equal(1)
    })

    it('moves to the next peer at once when the asked peer closes', async () => {
      const node = await start_node()
      const peers = [await connect_peer(node), await connect_peer(node)]
      const block = encode_state_block()
      on_block_requests(peers, ({ peer, request_index, request_id }) => {
        if (request_index === 0) return peer.close()
        peer.send(block_reply({ request_id, block }))
      })

      const started_at_ms = Date.now()
      const result = await node.request_block({
        block_hash: block.block_hash.toString('hex'),
        timeout_ms: 5000
      })

      expect(result.block_event.block_hash).to.equal(
        block.block_hash.toString('hex')
      )
      expect(Date.now() - started_at_ms).to.be.below(1000)
      expect(outcomes_of(result)).to.deep.equal([
        BLOCK_REQUEST_OUTCOME.PEER_CLOSED,
        BLOCK_REQUEST_OUTCOME.BLOCK_RETURNED
      ])
      expect(node.get_statistics().block_requests_timeout_count).to.equal(0)
    })

    it('ignores an ack carrying the request id from a peer it was not sent to', async () => {
      const node = await start_node()
      const peers = [await connect_peer(node), await connect_peer(node)]
      const block = encode_state_block()
      on_block_requests(peers, ({ peer, request_index, request_id }) => {
        if (request_index === 0) {
          const other_peer = peers.find((candidate) => candidate !== peer)
          return other_peer.send(block_reply({ request_id, block }))
        }
        peer.send(encode_asc_pull_ack({ request_id }))
      })

      const result = await node.request_block({
        block_hash: block.block_hash.toString('hex'),
        timeout_ms: 300
      })

      expect(result.block_event).to.equal(null)
      expect(outcomes_of(result)).to.deep.equal([
        BLOCK_REQUEST_OUTCOME.TIMED_OUT,
        BLOCK_REQUEST_OUTCOME.BLOCK_NOT_HELD
      ])
      const statistics = node.get_statistics()
      expect(statistics.block_requests_found_count).to.equal(0)
      expect(statistics.block_requests_timeout_count).to.equal(1)
      expect(statistics.block_requests_empty_count).to.equal(1)
    })

    it('records an ack with a payload other than blocks as unusable', async () => {
      const node = await start_node()
      const peer = await connect_peer(node)
      on_block_requests([peer], ({ request_id }) =>
        peer.send(
          encode_asc_pull_ack({
            request_id,
            payload_type: constants.ASC_PULL_TYPE.ACCOUNT_INFO
          })
        )
      )

      const result = await node.request_block({
        block_hash: random_hash().toString('hex'),
        timeout_ms: 5000
      })

      expect(result).to.deep.equal({
        block_event: null,
        fetch_attempts: [
          {
            peer_node_id: peer.peer_node_id,
            attempt_outcome: BLOCK_REQUEST_OUTCOME.UNUSABLE_REPLY
          }
        ]
      })
    })

    it('records one attempt per peer when three peers lack the block', async () => {
      const node = await start_node()
      const peers = [
        await connect_peer(node),
        await connect_peer(node),
        await connect_peer(node),
        await connect_peer(node)
      ]
      const asked = []
      on_block_requests(peers, ({ peer, request_id }) => {
        asked.push(peer.peer_node_id)
        peer.send(encode_asc_pull_ack({ request_id }))
      })

      const result = await node.request_block({
        block_hash: random_hash().toString('hex')
      })

      expect(result.block_event).to.equal(null)
      expect(result.fetch_attempts).to.deep.equal(
        asked.map((peer_node_id) => ({
          peer_node_id,
          attempt_outcome: BLOCK_REQUEST_OUTCOME.BLOCK_NOT_HELD
        }))
      )
      expect(new Set(asked).size).to.equal(3)
    })

    it('resolves null without counting when the node stops', async () => {
      const node = await create_server_node()
      const peer = await connect_peer(node)

      const pending = node.request_block({
        block_hash: random_hash().toString('hex')
      })
      await wait(50)
      node.stop()

      expect(await pending).to.deep.equal({
        block_event: null,
        fetch_attempts: [
          {
            peer_node_id: peer.peer_node_id,
            attempt_outcome: BLOCK_REQUEST_OUTCOME.NODE_STOPPED
          }
        ]
      })
      const statistics = node.get_statistics()
      expect(statistics.block_requests_sent_count).to.equal(1)
      expect(statistics.block_requests_timeout_count).to.equal(0)
      expect(statistics.block_requests_empty_count).to.equal(0)
    })

    it('resolves null with no handshaken peers', async () => {
      const node = await start_node()
      expect(
        await node.request_block({ block_hash: random_hash().toString('hex') })
      ).to.deep.equal({ block_event: null, fetch_attempts: [] })
      expect(node.get_statistics().block_requests_sent_count).to.equal(0)
    })
  })
})
