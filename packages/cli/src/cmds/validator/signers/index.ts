import path from "node:path";
import {deriveEth2ValidatorKeys, deriveKeyFromMnemonic} from "@chainsafe/bls-keygen";
import {SecretKey} from "@lodestar/native/blst";
import {interopSecretKey} from "@lodestar/state-transition";
import {LogLevel, Logger, isValidHttpUrl} from "@lodestar/utils";
import {Signer, SignerRemote, SignerType, externalSignerGetKeys} from "@lodestar/validator";
import {GlobalArgs, defaultNetwork} from "../../../options/index.js";
import {YargsError, assertValidPubkeysHex} from "../../../util/index.js";
import {showProgress} from "../../../util/progress.js";
import {decryptKeystoreDefinitions} from "../keymanager/decryptKeystoreDefinitions.js";
import {PersistedKeysBackend} from "../keymanager/persistedKeys.js";
import {IValidatorCliArgs} from "../options.js";
import {getAccountPaths} from "../paths.js";
import {importKeystoreDefinitionsFromExternalDir, readPassphraseOrPrompt} from "./importExternalKeystores.js";

const KEYSTORE_IMPORT_PROGRESS_MS = 10000;

export function countExplicitSignerSources(args: IValidatorCliArgs): number {
  return [
    args.interopIndexes,
    args.fromMnemonic,
    args.importKeystores,
    args["externalSigner.pubkeys"] || args["externalSigner.fetch"],
  ].filter(Boolean).length;
}

/**
 * Combine explicit sources. Load persisted keystores and remote keys only when no
 * source was selected, even if a configured source returns no validators.
 */
export async function getSignersFromArgs(
  args: IValidatorCliArgs & GlobalArgs,
  network: string,
  {logger, signal}: {logger: Pick<Logger, LogLevel.info | LogLevel.warn | LogLevel.debug>; signal: AbortSignal}
): Promise<Signer[]> {
  const accountPaths = getAccountPaths(args, network);

  const persisted = countExplicitSignerSources(args) === 0 ? new PersistedKeysBackend(accountPaths) : undefined;
  const signers: Signer[] = [];
  const sources = new Map<string, string>();

  function addSigner(signer: Signer, source: string): void {
    const pubkey = getSignerPubkeyHex(signer);
    const previous = sources.get(pubkey);
    if (previous !== undefined) {
      const conflict = previous === source ? `more than once in ${source}` : `in both ${previous} and ${source}`;
      throw new YargsError(`Validator ${pubkey} appears ${conflict}. Keep only one definition for this public key.`);
    }
    sources.set(pubkey, source);
    signers.push(signer);
  }

  if (args.interopIndexes) {
    for (const index of new Set(args.interopIndexes)) {
      addSigner({type: SignerType.Local, secretKey: interopSecretKey(index)}, "--interopIndexes");
    }
  }

  // UNSAFE, ONLY USE FOR TESTNETS - Derive keys directly from a mnemonic
  if (args.fromMnemonic) {
    if (network === defaultNetwork) {
      throw new YargsError("fromMnemonic must only be used in testnets");
    }
    if (!args.mnemonicIndexes) {
      throw new YargsError("Must specify mnemonicIndexes with fromMnemonic");
    }

    const masterSK = deriveKeyFromMnemonic(args.fromMnemonic);
    for (const index of new Set(args.mnemonicIndexes)) {
      const secretKey = SecretKey.fromBytes(deriveEth2ValidatorKeys(masterSK, index).signing);
      addSigner({type: SignerType.Local, secretKey}, "--fromMnemonic");
    }
  }

  const keystoreDefinitions = args.importKeystores
    ? importKeystoreDefinitionsFromExternalDir({
        keystoresPath: args.importKeystores,
        password: await readPassphraseOrPrompt(args),
      })
    : persisted?.readAllKeystores();
  if (keystoreDefinitions) {
    const needle = showProgress({
      total: keystoreDefinitions.length,
      frequencyMs: KEYSTORE_IMPORT_PROGRESS_MS,
      signal,
      progress: ({ratePerSec, percentage, current, total}) => {
        logger.info(
          `${percentage.toFixed(0)}% of keystores imported. current=${current} total=${total} rate=${(
            ratePerSec * 60
          ).toFixed(2)}keys/m`
        );
      },
    });
    const keystoreSigners = await decryptKeystoreDefinitions(keystoreDefinitions, {
      ignoreLockFile: args.force,
      onDecrypt: needle,
      cacheFilePath: path.join(accountPaths.cacheDir, persisted ? "local_keystores.cache" : "imported_keystores.cache"),
      disableThreadPool: args.disableKeystoresThreadPool,
      logger,
      signal,
    });
    for (const signer of keystoreSigners) {
      addSigner(signer, persisted ? "persisted keystores" : "--importKeystores");
    }
  }

  if (args["externalSigner.pubkeys"] || args["externalSigner.fetch"]) {
    for (const signer of await getRemoteSigners(args)) {
      addSigner(signer, args["externalSigner.pubkeys"] ? "--externalSigner.pubkeys" : "--externalSigner.fetch");
    }
  } else if (persisted) {
    for (const {url, pubkey} of persisted.readAllRemoteKeys()) {
      addSigner({type: SignerType.Remote, url, pubkey: pubkey.toLowerCase()}, "persisted remote keys");
    }
  }

  return signers;
}

export function getSignerPubkeyHex(signer: Signer): string {
  switch (signer.type) {
    case SignerType.Local:
      return signer.secretKey.toPublicKey().toHex();

    case SignerType.Remote:
      return signer.pubkey;
  }
}

async function getRemoteSigners(args: IValidatorCliArgs & GlobalArgs): Promise<SignerRemote[]> {
  const externalSignerUrls = Array.from(new Set(args["externalSigner.urls"]));

  if (externalSignerUrls.length === 0) {
    throw new YargsError(
      `Must set externalSigner.urls with ${
        args["externalSigner.pubkeys"] ? "externalSigner.pubkeys" : "externalSigner.fetch"
      }`
    );
  }

  for (const url of externalSignerUrls) {
    if (!isValidHttpUrl(url)) {
      throw new YargsError(`Invalid external signer URL: ${url}`);
    }
  }

  if (args["externalSigner.pubkeys"] && args["externalSigner.pubkeys"].length === 0) {
    throw new YargsError("externalSigner.pubkeys is set to an empty list");
  }

  const results: {url: string; pubkeys: string[]}[] = [];

  if (args["externalSigner.pubkeys"]) {
    if (externalSignerUrls.length > 1) {
      throw new YargsError(
        "Cannot use --externalSigner.pubkeys with multiple --externalSigner.urls. " +
          "When using --externalSigner.pubkeys, only a single URL is allowed. " +
          "To use multiple signers, use --externalSigner.fetch instead to fetch pubkeys from each signer."
      );
    }
    results.push({url: externalSignerUrls[0], pubkeys: args["externalSigner.pubkeys"]});
  } else {
    const failures: {url: string; error: string}[] = [];
    await Promise.all(
      externalSignerUrls.map(async (url) => {
        try {
          const pubkeys = await externalSignerGetKeys(url);
          results.push({url, pubkeys});
        } catch (e) {
          const errorMsg = e instanceof Error ? e.message : String(e);
          failures.push({url, error: errorMsg});
        }
      })
    );
    if (failures.length > 0) {
      const errorMessages = failures.map((f) => `  ${f.url}: ${f.error}`).join("\n");
      throw new YargsError(
        `Failed to fetch pubkeys from external signer(s):\n${errorMessages}\n` +
          "Please verify the signer URLs are correct and reachable."
      );
    }
  }

  const signers: SignerRemote[] = [];
  for (const {url, pubkeys} of results) {
    assertValidPubkeysHex(pubkeys);
    for (const pubkey of new Set(pubkeys.map((key) => key.toLowerCase()))) {
      signers.push({type: SignerType.Remote, pubkey, url});
    }
  }
  return signers;
}
