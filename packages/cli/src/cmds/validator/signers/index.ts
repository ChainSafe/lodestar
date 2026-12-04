import fs from "node:fs";
import path from "node:path";
import {mnemonicToSeedSync, validateMnemonic} from "ethereum-cryptography/bip39/index.js";
import {wordlist} from "ethereum-cryptography/bip39/wordlists/english.js";
import {deriveEth2ValidatorKeys, deriveKeyFromMnemonic} from "@chainsafe/bls-keygen";
import {SecretKey} from "@lodestar/native/blst";
import {interopSecretKey} from "@lodestar/state-transition";
import {
  LogLevel,
  Logger,
  byteArrayEquals,
  fetch,
  fromHex,
  isValidHttpUrl,
  retry,
  toHex,
  toPubkeyHex,
} from "@lodestar/utils";
import {
  Erc8517Role,
  Signer,
  SignerType,
  XmssSeeds,
  XmssSigner,
  XmssTreeStore,
  XmssTrees,
  deriveAccountSeed,
  externalSignerGetKeys,
  getAccountXmssSeeds,
  getBlsKeystoreXmssSeeds,
  getXmssPublicParameter,
  hasXmssTrees,
  interopXmssSigner,
  isErc8519Keystore,
} from "@lodestar/validator";
import {getBeaconConfigFromArgs} from "../../../config/index.js";
import {GlobalArgs, defaultNetwork} from "../../../options/index.js";
import {YargsError, assertValidPubkeysHex} from "../../../util/index.js";
import {showProgress} from "../../../util/progress.js";
import {
  KeystoreDecryptOptions,
  decryptErc8519KeystoreDefinitions,
  decryptKeystoreDefinitions,
} from "../keymanager/decryptKeystoreDefinitions.js";
import {LocalKeystoreDefinition} from "../keymanager/interface.js";
import {PersistedKeysBackend} from "../keymanager/persistedKeys.js";
import {IValidatorCliArgs} from "../options.js";
import {getAccountPaths} from "../paths.js";
import {importKeystoreDefinitionsFromExternalDir, readPassphraseOrPrompt} from "./importExternalKeystores.js";
import {fetchXmssTrees} from "./xmssCache.js";

const KEYSTORE_IMPORT_PROGRESS_MS = 10000;

/**
 * Options processing hierarchy
 * --interopIndexes
 * --fromMnemonic, then requires --mnemonicIndexes
 * --importKeystores, then requires --importKeystoresPassword
 * --externalSigner.fetch, then requires --externalSigner.urls
 * --externalSigner.pubkeys, then requires --externalSigner.urls
 * else load from persisted
 * - both remote keys and local keystores
 *
 * @returns Signers =  an item capable of producing signatures. Two types exist:
 * - Local: a secret key capable of signing
 * - Remote: a URL that supports EIP-3030 (BLS Remote Signer HTTP API)
 *
 *  Local secret keys can be gathered from:
 * - Local keystores existent on disk
 * - Local keystores imported via keymanager api
 * - Derived from a mnemonic (TESTING ONLY)
 * - Derived from interop keys (TESTING ONLY)
 *
 * Remote signers need to pre-declare the list of pubkeys to validate with
 * - Via CLI argument
 * - Fetched directly from remote signer API
 * - Remote signer definition imported from keymanager api
 *
 * With `xmssOpts`, of a network that starts at the pq fork, an ERC-8519 keystore among the local
 * keystores gives the leanXMSS signer of its account. Without, it is refused as no BLS keystore.
 */
export async function getSignersFromArgs(
  args: IValidatorCliArgs & GlobalArgs,
  network: string,
  {
    logger,
    signal,
    xmssOpts,
  }: {
    logger: Pick<Logger, LogLevel.info | LogLevel.warn | LogLevel.debug | LogLevel.error>;
    signal: AbortSignal;
    xmssOpts?: XmssSignerOpts;
  }
): Promise<Signer[]> {
  const accountPaths = getAccountPaths(args, network);

  // ONLY USE FOR TESTNETS - Derive interop keys
  if (args.interopIndexes) {
    const indexes = args.interopIndexes;
    // Using a remote signer with TESTNETS
    if (args["externalSigner.pubkeys"] || args["externalSigner.fetch"]) {
      return getRemoteSigners(args, logger);
    }
    // A network that starts at the pq fork has leanXMSS validators
    if (getBeaconConfigFromArgs(args).config.PQ_FORK_EPOCH === 0) {
      logger.info("Generating interop leanXMSS keys and VRF trees", {count: indexes.length});
      return Promise.all(
        indexes.map(async (index): Promise<Signer> => ({type: SignerType.Xmss, signer: await interopXmssSigner(index)}))
      );
    }
    return indexes.map((index) => ({type: SignerType.Local, secretKey: interopSecretKey(index)}));
  }

  // UNSAFE, ONLY USE FOR TESTNETS - Derive keys directly from a mnemonic
  if (args.fromMnemonic) {
    const masterSK = deriveKeyFromMnemonic(args.fromMnemonic);
    return getMnemonicIndexes(args, network).map((index) => ({
      type: SignerType.Local,
      secretKey: SecretKey.fromBytes(deriveEth2ValidatorKeys(masterSK, index).signing),
    }));
  }

  // Import JSON keystores and run
  if (args.importKeystores) {
    const keystoreDefinitions = importKeystoreDefinitionsFromExternalDir({
      keystoresPath: args.importKeystores,
      password: await readPassphraseOrPrompt(args),
    });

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
    return decryptKeystores(
      keystoreDefinitions,
      {
        ignoreLockFile: args.force,
        onDecrypt: needle,
        cacheFilePath: path.join(accountPaths.cacheDir, "imported_keystores.cache"),
        disableThreadPool: args.disableKeystoresThreadPool,
        logger,
        signal,
      },
      xmssOpts
    );
  }

  // Remote keys are declared manually or will be fetched from external signer
  if (args["externalSigner.pubkeys"] || args["externalSigner.fetch"]) {
    return getRemoteSigners(args, logger);
  }

  // Read keys from local account manager
  const persistedKeysBackend = new PersistedKeysBackend(accountPaths);

  // Read and decrypt local keystores, imported via keymanager api or import cmd
  const keystoreDefinitions = persistedKeysBackend.readAllKeystores();

  const needle = showProgress({
    total: keystoreDefinitions.length,
    frequencyMs: KEYSTORE_IMPORT_PROGRESS_MS,
    signal,
    progress: ({ratePerSec, percentage, current, total}) => {
      logger.info(
        `${percentage.toFixed(0)}% of local keystores imported. current=${current} total=${total} rate=${(
          ratePerSec * 60
        ).toFixed(2)}keys/m`
      );
    },
  });

  const keystoreSigners = await decryptKeystores(
    keystoreDefinitions,
    {
      ignoreLockFile: args.force,
      onDecrypt: needle,
      cacheFilePath: path.join(accountPaths.cacheDir, "local_keystores.cache"),
      disableThreadPool: args.disableKeystoresThreadPool,
      logger,
      signal,
    },
    xmssOpts
  );

  // Read local remote keys, imported via keymanager api
  const signerDefinitions = persistedKeysBackend.readAllRemoteKeys();
  const remoteSigners = signerDefinitions.map(({url, pubkey}): Signer => ({type: SignerType.Remote, url, pubkey}));

  return [...keystoreSigners, ...remoteSigners];
}

async function decryptKeystores(
  keystoreDefinitions: LocalKeystoreDefinition[],
  opts: KeystoreDecryptOptions & {
    logger: Pick<Logger, LogLevel.info | LogLevel.warn | LogLevel.debug | LogLevel.error>;
  },
  xmssOpts?: XmssSignerOpts
): Promise<Signer[]> {
  const erc8519Definitions = xmssOpts
    ? keystoreDefinitions.filter(({keystorePath}) => isErc8519Keystore(fs.readFileSync(keystorePath, "utf8")))
    : [];
  if (!xmssOpts || erc8519Definitions.length === 0) {
    return decryptKeystoreDefinitions(keystoreDefinitions, opts);
  }

  const blsSigners = await decryptKeystoreDefinitions(
    keystoreDefinitions.filter((definition) => !erc8519Definitions.includes(definition)),
    opts
  );
  const accounts = await decryptErc8519KeystoreDefinitions(erc8519Definitions, opts);
  const xmssSigners = await getXmssSigners(
    accounts.map(({accountSeed, publicKey}) => getAccountXmssKey(accountSeed, publicKey)),
    xmssOpts,
    opts.logger
  );
  return [...blsSigners, ...xmssSigners];
}

function getMnemonicIndexes(args: IValidatorCliArgs, network: string): number[] {
  if (network === defaultNetwork) {
    throw new YargsError("fromMnemonic must only be used in testnets");
  }
  if (!args.mnemonicIndexes) {
    throw new YargsError("Must specify mnemonicIndexes with fromMnemonic");
  }
  return Array.from(new Set(args.mnemonicIndexes));
}

/**
 * The seeds of a pq validator, the name its trees are kept under between runs, and the leanXMSS
 * public key its keystore states, if it is of one
 */
export type XmssKeySource = {seeds: XmssSeeds; name: string; publicKey?: Uint8Array};

function getAccountXmssKey(accountSeed: Uint8Array, publicKey?: Uint8Array): XmssKeySource {
  const seeds = getAccountXmssSeeds(accountSeed);
  return {seeds, name: toHex(getXmssPublicParameter(seeds.xmssSeed)), publicKey};
}

/**
 * UNSAFE, ONLY USE FOR TESTNETS: the pq validators of --fromMnemonic at --mnemonicIndexes, each
 * the ERC-8517 validator account of its index on the network of `chainId`. The mnemonic has no
 * passphrase.
 */
export function getMnemonicXmssKeys(args: IValidatorCliArgs, network: string, chainId: number): XmssKeySource[] {
  const indexes = getMnemonicIndexes(args, network);
  const mnemonic = args.fromMnemonic ?? "";
  if (!validateMnemonic(mnemonic, wordlist)) {
    throw new YargsError("fromMnemonic is not a valid mnemonic");
  }
  const seed = mnemonicToSeedSync(mnemonic);
  return indexes.map((index) => getAccountXmssKey(deriveAccountSeed(seed, chainId, Erc8517Role.validator, index)));
}

/**
 * UNSAFE, ONLY USE FOR TESTNETS: the pq validators of the ERC-8517 account seeds in the file of
 * --pqSeedsFile. Each line is an account seed in hex, or what `eth2-val-tools pq-seeds` prints
 * for an account: a JSON object with its `account_seed`. The file may also be the JSON list that
 * tool prints.
 */
export function getSeedsFileXmssKeys(args: IValidatorCliArgs, network: string): XmssKeySource[] {
  if (network === defaultNetwork) {
    throw new YargsError("pqSeedsFile must only be used in testnets");
  }
  const content = fs.readFileSync(args.pqSeedsFile ?? "", "utf8").trim();
  const entries: unknown[] = content.startsWith("[")
    ? JSON.parse(content)
    : content
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "")
        .map((line): unknown => (line.startsWith("{") ? JSON.parse(line) : line));

  const accountSeeds = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const accountSeed = typeof entry === "string" ? entry : (entry as {account_seed?: unknown} | null)?.account_seed;
    if (typeof accountSeed !== "string" || !/^(0x)?[0-9a-fA-F]{64}$/.test(accountSeed)) {
      throw new YargsError(`pqSeedsFile entry ${index} has no account seed of 32 bytes in hex`);
    }
    accountSeeds.add(accountSeed.replace(/^0x/, "").toLowerCase());
  }
  return Array.from(accountSeeds, (accountSeed) => getAccountXmssKey(fromHex(accountSeed)));
}

type XmssSignerOpts = {
  vrfStateUrl?: string;
  xmssCacheUrl?: string;
  /** Where each key keeps its trees between runs */
  treesDir: string;
  /** The leanXMSS public keys of the validators, by index, from a beacon node */
  listXmssPublicKeys: () => Promise<Uint8Array[]>;
};

/**
 * On pq-devnet-0 and pq-devnet-1, a validator's BLS keystore stands for its leanXMSS key and its
 * VRF tree, both derived from the keystore's secret key. ERC-8517 keys are of an ERC-8519
 * keystore, a mnemonic or a file of account seeds instead: {@link getSignersFromArgs},
 * {@link getMnemonicXmssKeys}, {@link getSeedsFileXmssKeys}.
 */
export async function toXmssSigners(
  signers: Signer[],
  opts: XmssSignerOpts,
  logger: Pick<Logger, LogLevel.info | LogLevel.warn | LogLevel.error>
): Promise<Signer[]> {
  const keys: XmssKeySource[] = [];
  for (const signer of signers) {
    if (signer.type !== SignerType.Local) continue;
    keys.push({
      seeds: getBlsKeystoreXmssSeeds(signer.secretKey.toBytes()),
      name: signer.secretKey.toPublicKey().toHex(),
    });
  }
  if (keys.length === 0) return signers;

  logger.info("Deriving leanXMSS seeds from BLS keystores, as pq-devnet-1 does: not ERC-8517", {count: keys.length});
  const xmssSigners = await getXmssSigners(keys, opts, logger);
  let next = 0;
  return signers.map((signer) => (signer.type === SignerType.Local ? xmssSigners[next++] : signer));
}

/** The signers of `keys`, in their order */
export async function getXmssSigners(
  keys: XmssKeySource[],
  {vrfStateUrl, xmssCacheUrl, treesDir, listXmssPublicKeys}: XmssSignerOpts,
  logger: Pick<Logger, LogLevel.info | LogLevel.warn | LogLevel.error>
): Promise<Signer[]> {
  let vrfStates: Uint8Array | undefined;
  if (vrfStateUrl) {
    if (isValidHttpUrl(vrfStateUrl)) {
      vrfStates = await retry(
        async () => {
          const res = await fetch(vrfStateUrl);
          if (!res.ok) throw Error(`Fetching ${vrfStateUrl} failed with status ${res.status}`);
          return new Uint8Array(await res.arrayBuffer());
        },
        {retries: 5, retryDelay: 2000}
      );
    } else {
      vrfStates = fs.readFileSync(vrfStateUrl.replace(/^file:\/\//, ""));
    }
  } else {
    logger.warn("No vrfStateUrl: VRF trees hold their first 2^20 slots and zeros after, not full trees");
  }

  fs.mkdirSync(treesDir, {recursive: true});
  const getTreeStore = ({name}: XmssKeySource): XmssTreeStore => xmssTreeStore(path.join(treesDir, `${name}.bin`));
  // A VRF tree is good without its store, so a store that fails costs the build at the next start only
  const getVrfTreeStore = ({name}: XmssKeySource): XmssTreeStore => {
    const store = xmssTreeStore(path.join(treesDir, `${name}.vrf.bin`));
    return {
      read: () => {
        try {
          return store.read();
        } catch (e) {
          logger.warn("Stored VRF tree not read: building it", {name}, e as Error);
          return null;
        }
      },
      write: (bytes) => {
        try {
          store.write(bytes);
        } catch (e) {
          logger.warn("VRF tree not stored: the next start builds it again", {name}, e as Error);
        }
      },
    };
  };

  // The trees of keys that have not stored their own, before the keys are derived
  let fetchedTrees = new Map<string, XmssTrees>();
  if (xmssCacheUrl) {
    const publicParameters: Uint8Array[] = [];
    for (const key of keys) {
      const {xmssSeed} = key.seeds;
      if (!hasXmssTrees(xmssSeed, getTreeStore(key))) publicParameters.push(getXmssPublicParameter(xmssSeed));
    }
    if (publicParameters.length > 0) {
      try {
        fetchedTrees = await fetchXmssTrees(xmssCacheUrl, publicParameters, await listXmssPublicKeys(), logger);
      } catch (e) {
        logger.warn("No leanXMSS trees from xmssCacheUrl: building them", {}, e as Error);
      }
      logger.info("Fetched leanXMSS trees", {count: fetchedTrees.size, wanted: publicParameters.length});
    }
  }

  logger.info("Loading leanXMSS keys", {count: keys.length});
  const deriveStart = Date.now();
  const xmssSigners = await Promise.all(
    keys.map(async (key): Promise<Signer & {type: SignerType.Xmss}> => {
      const signer = await XmssSigner.fromSeeds(key.seeds, {
        vrfStates,
        treeStore: getTreeStore(key),
        vrfTreeStore: getVrfTreeStore(key),
        trees: fetchedTrees.get(toHex(getXmssPublicParameter(key.seeds.xmssSeed))),
      });
      if (key.publicKey && !byteArrayEquals(signer.publicKey, key.publicKey)) {
        throw Error(
          `Keystore of leanXMSS public key ${toHex(key.publicKey)} holds the account seed of ${toHex(signer.publicKey)}`
        );
      }
      return {type: SignerType.Xmss, signer};
    })
  );

  const treesSources = {stored: 0, given: 0, built: 0};
  for (const {signer} of xmssSigners) treesSources[signer.treesSource]++;
  // A key that built its trees took seconds of a thread to load: the others loaded theirs
  logger.info("Loaded leanXMSS keys", {...treesSources, seconds: (Date.now() - deriveStart) / 1000});

  // Only a proposal needs a VRF tree, and one that is not stored takes about a second of one core
  // to build: they are built behind the client's start, one at a time on one thread, so that
  // duties have the others
  void (async () => {
    const vrfStart = Date.now();
    const vrfSources = {stored: 0, built: 0};
    let failed = 0;
    for (const {signer} of xmssSigners) {
      try {
        await signer.getVrfRoot(1);
        if (signer.vrfTreeSource) vrfSources[signer.vrfTreeSource]++;
      } catch (e) {
        failed++;
        logger.error(
          "No VRF tree for validator: it cannot propose",
          {pubkey: toPubkeyHex(signer.publicKey)},
          e as Error
        );
      }
    }
    logger.info("Built VRF trees", {
      count: keys.length - failed,
      ...vrfSources,
      failed,
      seconds: (Date.now() - vrfStart) / 1000,
    });
  })();

  return xmssSigners;
}

function xmssTreeStore(filepath: string): XmssTreeStore {
  return {
    read: () => {
      try {
        return fs.readFileSync(filepath);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
        throw e;
      }
    },
    // Renamed into place, so that a stop mid-write leaves the file it had
    write: (bytes) => {
      fs.writeFileSync(`${filepath}.tmp`, bytes);
      fs.renameSync(`${filepath}.tmp`, filepath);
    },
  };
}

export function getSignerPubkeyHex(signer: Signer): string {
  switch (signer.type) {
    case SignerType.Local:
      return signer.secretKey.toPublicKey().toHex();

    case SignerType.Remote:
      return signer.pubkey;

    case SignerType.Xmss:
      return toPubkeyHex(signer.signer.publicKey);
  }
}

async function getRemoteSigners(
  args: IValidatorCliArgs & GlobalArgs,
  logger: Pick<Logger, LogLevel.info | LogLevel.warn | LogLevel.debug>
): Promise<Signer[]> {
  const externalSignerUrls = args["externalSigner.urls"] ?? [];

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

  const signers: Signer[] = [];

  if (args["externalSigner.pubkeys"]) {
    // If pubkeys are explicitly provided with multiple URLs, warn user about limitation
    if (externalSignerUrls.length > 1) {
      throw new YargsError(
        "Cannot use --externalSigner.pubkeys with multiple --externalSigner.urls. " +
          "When using --externalSigner.pubkeys, only a single URL is allowed. " +
          "To use multiple signers, use --externalSigner.fetch instead to fetch pubkeys from each signer."
      );
    }
    // If pubkeys are explicitly provided, assign them to the first (and only) URL
    // This maintains backward compatibility
    const pubkeys = args["externalSigner.pubkeys"];
    assertValidPubkeysHex(pubkeys);
    for (const pubkey of pubkeys) {
      signers.push({type: SignerType.Remote, pubkey, url: externalSignerUrls[0]});
    }
  } else {
    // Fetch pubkeys from all external signer URLs, fail startup if any signer is unavailable
    const results: {url: string; pubkeys: string[]}[] = [];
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

    const seenPubkeys = new Map<string, string>();
    for (const {url, pubkeys} of results) {
      if (pubkeys.length > 0) {
        assertValidPubkeysHex(pubkeys);
        for (const pubkey of pubkeys) {
          const firstUrl = seenPubkeys.get(pubkey);
          if (firstUrl !== undefined) {
            logger.warn("Duplicate pubkey found on multiple signers, using first occurrence only", {
              pubkey,
              firstUrl,
              duplicateUrl: url,
            });
            continue;
          }
          seenPubkeys.set(pubkey, url);
          signers.push({type: SignerType.Remote, pubkey, url});
        }
      }
    }
  }

  return signers;
}
