import {ChainForkConfig} from "@lodestar/config";
import {PublicKey} from "@lodestar/native/blst";
import {SLOTS_PER_EPOCH} from "@lodestar/params";
import {fromHex, toPrintableUrl} from "@lodestar/utils";
import {externalSignerGetKeys} from "../util/externalSignerClient.js";
import {LoggerVc} from "../util/index.js";
import {SignerType, ValidatorStore} from "./validatorStore.js";

export type ExternalSignerOptions = {
  urls?: string[];
  fetch?: boolean;
  fetchInterval?: number;
};

/**
 * This service is responsible for keeping the keys managed by the connected
 * external signer and the validator client in sync by adding newly discovered keys
 * and removing no longer present keys on external signer from the validator store.
 */
export function pollExternalSignerPubkeys(
  config: ChainForkConfig,
  logger: LoggerVc,
  signal: AbortSignal,
  validatorStore: ValidatorStore,
  opts?: ExternalSignerOptions
): void {
  const externalSigner = opts ?? {};
  const externalSignerUrls = new Set(externalSigner.urls);

  if (externalSignerUrls.size === 0 || !externalSigner.fetch) {
    return; // Disabled
  }

  async function syncSignerPubkeys(externalSignerUrl: string): Promise<void> {
    // External signer URL is already validated earlier
    const printableUrl = toPrintableUrl(externalSignerUrl);

    try {
      logger.debug("Fetching public keys from external signer", {url: printableUrl});
      const externalPubkeys = await externalSignerGetKeys(externalSignerUrl);
      assertValidPubkeysHex(externalPubkeys);
      logger.debug("Received public keys from external signer", {url: printableUrl, count: externalPubkeys.length});

      const localPubkeys = validatorStore.getRemoteSignerPubkeys(externalSignerUrl);
      logger.debug("Local public keys stored for external signer", {url: printableUrl, count: localPubkeys.length});

      const localPubkeysSet = new Set(localPubkeys);
      // Keys are compared in lowercase and registered as the signer returned them
      const externalPubkeysByKey = new Map<string, string>();
      for (const pubkey of externalPubkeys) {
        const key = pubkey.toLowerCase();
        if (!externalPubkeysByKey.has(key)) {
          externalPubkeysByKey.set(key, pubkey);
        }
      }
      if (externalPubkeysByKey.size < externalPubkeys.length) {
        logger.warn("External signer returned duplicate public keys", {
          url: printableUrl,
          duplicates: externalPubkeys.length - externalPubkeysByKey.size,
        });
      }
      for (const [key, pubkey] of externalPubkeysByKey) {
        if (localPubkeysSet.has(key)) {
          continue;
        }
        if (validatorStore.hasSignerOrPending(key)) {
          logger.warn("Skipping remote key already registered by another signer", {pubkey: key, url: printableUrl});
          continue;
        }
        await validatorStore.addSigner({type: SignerType.Remote, pubkey, url: externalSignerUrl});
        logger.info("Added remote signer", {pubkey, url: printableUrl});
      }

      for (const pubkey of localPubkeys) {
        if (!externalPubkeysByKey.has(pubkey)) {
          validatorStore.removeSigner(pubkey);
          logger.info("Removed remote signer", {pubkey, url: printableUrl});
        }
      }
    } catch (e) {
      logger.error("Failed to fetch public keys from external signer", {url: printableUrl}, e as Error);
    }
  }

  async function fetchExternalSignerPubkeys(): Promise<void> {
    const promises: Promise<void>[] = [];
    for (const url of externalSignerUrls) {
      promises.push(syncSignerPubkeys(url));
    }
    await Promise.all(promises);
  }

  const interval = setInterval(
    fetchExternalSignerPubkeys,
    externalSigner.fetchInterval ??
      // Once per epoch by default
      SLOTS_PER_EPOCH * config.SLOT_DURATION_MS
  );
  signal.addEventListener("abort", () => clearInterval(interval), {once: true});
}

function assertValidPubkeysHex(pubkeysHex: string[]): void {
  for (const pubkeyHex of pubkeysHex) {
    const pubkeyBytes = fromHex(pubkeyHex);
    PublicKey.fromBytes(pubkeyBytes, true);
  }
}
