# Understanding the Directory Structure

```
|-- bin                                 user entry point
|   |-- observe-network.js              network observation CLI: JSON lines of statistics and peer events
|-- cli                                 repository tooling (lockfile age check)
|-- common                              decoding, framing, constants, bounded cache
|-- lib                                 main library
|   |-- nano-node.js                    entry point for the node: events, dedupe, queries
|   |-- nano-socket.js                  one peer connection: handshake, message sending and routing
|   |-- peer-manager.js                 address table, dialing, backoff
|-- test                                mocha suite; test/utils.js has the scripted raw peer and encoders
```

### Note

Github workflows are in `.github/workflows`.
