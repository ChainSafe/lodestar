import path from "node:path";
import {deriveEth2ValidatorKeys, deriveKeyFromMnemonic} from "@chainsafe/bls-keygen";
import {SecretKey} from "@lodestar/native/blst";
import {interopSecretKey} from "@lodestar/state-transition";
import {Logger, isValidHttpUrl, toPrintableUrl} from "@lodestar/utils";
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

/**
 * Options processing hierarchy
 * - Combine all explicitly selected sources, even if one returns no validators.
 * - Otherwise load both persisted local keystores and remote signer definitions.
 * - Repeated keys within one source are ignored with a warning. A key shared
 *   by different sources, including different remote signer URLs, is an error.
 *
 * Local secret keys can be gathered from:
 * - Keystores on disk via --importKeystores and --importKeystoresPassword or a prompt
 * - Keystores persisted by validator import or the keymanager API
 * - A mnemonic via --fromMnemonic and --mnemonicIndexes (testing only)
 * - Interop keys via --interopIndexes (testing only). Not loaded when an external signer is selected,
 *   the signer is then expected to hold them.
 *
 * Remote signers need to declare the public keys to validate with:
 * - Via --externalSigner.pubkeys and a single --externalSigner.urls entry
 * - Fetched from each --externalSigner.urls entry via --externalSigner.fetch
 * - Remote signer definitions persisted by the keymanager API
 *
 * @returns Local signers holding a secret key and remote signers with a public key and signer URL.
 */
export async function getSignersFromArgs(
  args: IValidatorCliArgs & GlobalArgs,
  network: string,
  {logger, signal}: {logger: Logger; signal: AbortSignal}
): Promise<Signer[]> {
  const accountPaths = getAccountPaths(args, network);

  const useRemote = Boolean(args["externalSigner.pubkeys"] || args["externalSigner.fetch"]);
  const persisted =
    args.interopIndexes || args.fromMnemonic || args.importKeystores || useRemote
      ? undefined
      : new PersistedKeysBackend(accountPaths);
  const signers: Signer[] = [];
  const sources = new Map<string, {source: string; url?: string; file?: string; warned?: boolean}>();

  function uniqueIndexes(indexes: number[], source: string): Set<number> {
    const unique = new Set(indexes);
    if (unique.size < indexes.length) {
      logger.warn("Ignoring duplicate validator indices", {source, duplicates: indexes.length - unique.size});
    }
    return unique;
  }

  function addSigner(signer: Signer, source: string, file?: string): void {
    const pubkey = getSignerPubkeyHex(signer);
    const url = signer.type === SignerType.Remote ? signer.url : undefined;
    const previous = sources.get(pubkey);
    if (previous !== undefined) {
      if (previous.source === source && previous.url === url) {
        if (!previous.warned) {
          logger.warn("Ignoring duplicate validator key", {
            pubkey,
            source,
            ...(url && {url: toPrintableUrl(url)}),
          });
          previous.warned = true;
        }
        return;
      }
      const conflict =
        previous.source === source
          ? `on multiple external signers in ${source}`
          : `in both ${previous.source} and ${source}`;
      const files = [previous.file, file].filter((filepath) => filepath !== undefined);
      throw new YargsError(
        `Validator ${pubkey} appears ${conflict}.` +
          (files.length > 0 ? ` Conflicting files: ${files.join(", ")}.` : "") +
          " Keep only one definition for this public key."
      );
    }
    sources.set(pubkey, {source, url, file});
    signers.push(signer);
  }

  if (args.interopIndexes && !useRemote) {
    for (const index of uniqueIndexes(args.interopIndexes, "--interopIndexes")) {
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
    for (const index of uniqueIndexes(args.mnemonicIndexes, "--fromMnemonic")) {
      const secretKey = SecretKey.fromBytes(deriveEth2ValidatorKeys(masterSK, index).signing);
      addSigner({type: SignerType.Local, secretKey}, "--fromMnemonic");
    }
  }

  const keystoreDefinitions = args.importKeystores
    ? importKeystoreDefinitionsFromExternalDir({
        keystoresPath: args.importKeystores,
        password: await readPassphraseOrPrompt(args),
        logger,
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
    for (const [index, signer] of keystoreSigners.entries()) {
      addSigner(
        signer,
        persisted ? "persisted keystores" : "--importKeystores",
        keystoreDefinitions[index].keystorePath
      );
    }
  }

  if (useRemote) {
    for (const signer of await getRemoteSigners(args)) {
      addSigner(signer, args["externalSigner.pubkeys"] ? "--externalSigner.pubkeys" : "--externalSigner.fetch");
    }
  } else if (persisted) {
    for (const {url, pubkey} of persisted.readAllRemoteKeys()) {
      addSigner(
        {type: SignerType.Remote, url, pubkey},
        "persisted remote keys",
        path.join(accountPaths.remoteKeysDir, pubkey)
      );
    }
  }

  return signers;
}

/** Lowercase pubkey to compare signers by. A remote signer keeps the pubkey as it was configured. */
export function getSignerPubkeyHex(signer: Signer): string {
  switch (signer.type) {
    case SignerType.Local:
      return signer.secretKey.toPublicKey().toHex();

    case SignerType.Remote:
      return signer.pubkey.toLowerCase();
  }
}

/**
 * Dedupe signer URLs that differ only in spelling, such as a trailing slash or the case of the host.
 * Invalid URLs are returned unchanged for the caller to reject.
 */
export function normalizeExternalSignerUrls(urls: string[] = []): string[] {
  return Array.from(
    new Set(
      urls.map((url) => {
        if (!isValidHttpUrl(url)) {
          return url;
        }
        const {href, search, hash} = new URL(url);
        return search || hash ? href : href.replace(/\/+$/, "");
      })
    )
  );
}

async function getRemoteSigners(args: IValidatorCliArgs & GlobalArgs): Promise<SignerRemote[]> {
  const externalSignerUrls = normalizeExternalSignerUrls(args["externalSigner.urls"]);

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
    for (const pubkey of pubkeys) {
      signers.push({type: SignerType.Remote, pubkey, url});
    }
  }
  return signers;
}
