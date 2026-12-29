import {createHmac, timingSafeEqual} from "node:crypto";
import {DbReqOpts, encodeKey} from "@lodestar/db";
import {XmssSecretKey} from "@lodestar/native/xmss";
import {XMSS_PUBKEY_SIZE} from "@lodestar/params";
import {Bucket, getBucketNameByValue} from "../buckets.js";
import {LodestarValidatorDatabaseController} from "../types.js";
import {XmssKeyRange} from "../util/xmss.js";

const CACHE_ID_LABEL = "lodestar xmss key cache id";
const CACHE_MAC_LABEL = "lodestar xmss key cache mac";
const TAG_SIZE = 32;

/**
 * The bytes an XMSS key is loaded from without generating it again, so that a restart is fast. They hold no secret
 * but are tagged with a key derived from the XMSS seed: the public key they are checked against must not come from
 * anyone without the seed.
 */
export class XmssKeyCacheRepository {
  private readonly bucket = Bucket.xmssKeyCache;
  private readonly dbReqOpts: DbReqOpts = {bucketId: getBucketNameByValue(this.bucket)};

  constructor(private readonly db: LodestarValidatorDatabaseController) {}

  /** The key of `xmssSeed` over `leaves`, or null if there is no valid cache of it */
  async get(xmssSeed: Uint8Array, leaves: XmssKeyRange): Promise<XmssSecretKey | null> {
    const value = await this.db.get(this.encodeKey(xmssSeed), this.dbReqOpts);
    if (value === null || value.length < XMSS_PUBKEY_SIZE + TAG_SIZE) {
      return null;
    }
    const content = value.subarray(0, value.length - TAG_SIZE);
    if (!timingSafeEqual(tag(xmssSeed, content), value.subarray(content.length))) {
      return null;
    }

    let key: XmssSecretKey;
    try {
      key = XmssSecretKey.fromCache(
        xmssSeed,
        content.subarray(0, XMSS_PUBKEY_SIZE),
        content.subarray(XMSS_PUBKEY_SIZE)
      );
    } catch {
      return null;
    }
    return key.firstLeaf() === leaves.first && key.lastLeaf() === leaves.last ? key : null;
  }

  async put(xmssSeed: Uint8Array, key: XmssSecretKey): Promise<void> {
    const content = Buffer.concat([key.publicKey(), key.toCache()]);
    await this.db.put(this.encodeKey(xmssSeed), Buffer.concat([content, tag(xmssSeed, content)]), this.dbReqOpts);
  }

  private encodeKey(xmssSeed: Uint8Array): Uint8Array {
    return encodeKey(this.bucket, createHmac("sha256", xmssSeed).update(CACHE_ID_LABEL).digest());
  }
}

function tag(xmssSeed: Uint8Array, content: Uint8Array): Uint8Array {
  const macKey = createHmac("sha256", xmssSeed).update(CACHE_MAC_LABEL).digest();
  return createHmac("sha256", macKey).update(content).digest();
}
