import {generateKeyPair} from "@libp2p/crypto/keys";
import {multiaddrConnectionPair} from "@libp2p/utils";
import {multiaddr} from "@multiformats/multiaddr";
import {expect, it} from "vitest";
import {createNodeJsLibp2p} from "../../../../src/network/libp2p/index.js";

it("reserves a pending upgrade slot for another IP while peers behind a NAT connect", async () => {
  const node = await createNodeJsLibp2p(
    await generateKeyPair("secp256k1"),
    {tcp: true, quic: false, localMultiaddrs: []},
    {disablePeerDiscovery: true}
  );
  try {
    expect(node.getMultiaddrs()).toHaveLength(0);
    const manager = node.services.components.connectionManager;
    const shared = [1, 2, 3, 4, 5].map(
      (port) => multiaddrConnectionPair({inbound: {remoteAddr: multiaddr(`/ip4/192.0.2.1/tcp/${port}`)}})[1]
    );
    const [, other] = multiaddrConnectionPair({inbound: {remoteAddr: multiaddr("/ip4/192.0.2.2/tcp/1")}});
    for (const conn of shared.slice(0, 4)) {
      expect(await manager.acceptIncomingConnection(conn), conn.remoteAddr.toString()).toBe(true);
    }
    expect(await manager.acceptIncomingConnection(shared[4])).toBe(false);
    expect(await manager.acceptIncomingConnection(other)).toBe(true);
  } finally {
    await node.stop();
  }
});
