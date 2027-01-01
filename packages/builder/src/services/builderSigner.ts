import {BeaconConfig} from "@lodestar/config";
import {PublicKey, SecretKey} from "@lodestar/native/blst";
import {ForkPostGloas, ForkPreIzar} from "@lodestar/params";
import {getExecutionPayloadBidSigningRoot, getExecutionPayloadEnvelopeSigningRoot} from "@lodestar/state-transition";
import {ExecutionPayloadEnvelope, SignedExecutionPayloadEnvelope, gloas} from "@lodestar/types";

export type Keypair = {publicKey: PublicKey; secretKey: SecretKey};

export class BuilderSigner {
  readonly config: BeaconConfig;
  private readonly keypair: Keypair;

  constructor(config: BeaconConfig, keypair: Keypair) {
    this.config = config;
    this.keypair = keypair;
  }

  signExecutionPayloadEnvelope(
    envelope: ExecutionPayloadEnvelope<ForkPostGloas & ForkPreIzar>
  ): SignedExecutionPayloadEnvelope<ForkPostGloas & ForkPreIzar> {
    const signingRoot = getExecutionPayloadEnvelopeSigningRoot(this.config, envelope);

    return {
      message: envelope,
      signature: this.keypair.secretKey.sign(signingRoot).toBytes(),
    };
  }

  signExecutionPayloadBid(bid: gloas.ExecutionPayloadBid): gloas.SignedExecutionPayloadBid {
    const signingRoot = getExecutionPayloadBidSigningRoot(this.config, bid);

    return {
      message: bid,
      signature: this.keypair.secretKey.sign(signingRoot).toBytes(),
    };
  }

  getPubkeyHex(): string {
    return this.keypair.publicKey.toHex();
  }
}
