import fs from "node:fs";
import path from "node:path";
import {Keystore} from "@chainsafe/bls-keystore";
import {DeletionStatus, ImportStatus, PubkeyHex, SignerDefinition} from "@lodestar/api/keymanager";
import {MapDef} from "@lodestar/utils";
import {ProposerConfig} from "@lodestar/validator";
import {
  getPubkeyHexFromKeystore,
  readPassphraseFile,
  readProposerConfigDir,
  rmdirSyncMaybe,
  unlinkSyncMaybe,
  writeFile600Perm,
} from "../../../util/index.js";
import {lockFilepath} from "../../../util/lockfile.js";
import {IPersistedKeysBackend, LocalKeystoreDefinition} from "./interface.js";

export {DeletionStatus, ImportStatus};

type PathArgs = {
  keystoresDir: string;
  secretsDir: string;
  remoteKeysDir: string;
  proposerDir: string;
};

/**
 * Class to unify read+write of keystores and remoteKeys from disk.
 * Consumers of this class include:
 * - validator cmd: Read all keystores + lock them, and read all remote keys
 * - import cmd: Write keystores
 * - list cmd: Read all keystores
 * - keymanager importKeystores route: Write keystores + lock them
 * - keymanager importRemoteKeys route: Write remote keys
 *
 * This logic ensures no inconsistencies between all methods of read + write.
 * It also ensures that keystores lockfiles are consistent and checked in all code paths.
 *
 * NOTES:
 * - Keystores imported via keymanager API behave the same and import cmd end result.
 * - Logic to scan an external dir for keystores is the same for import cmd and validator cmd.
 * - lockfile locks are not explicitly released. The underlying library handles that automatically
 * - Imported remote key definitions are stored in a separate directory from imported keystores
 */
export class PersistedKeysBackend implements IPersistedKeysBackend {
  private remoteKeyFiles?: MapDef<PubkeyHex, Set<string>>;

  constructor(private readonly paths: PathArgs) {}

  writeProposerConfig(pubkeyHex: PubkeyHex, proposerConfig: ProposerConfig | null): void {
    if (!fs.existsSync(this.paths.proposerDir)) {
      // create directory
      fs.mkdirSync(this.paths.proposerDir);
    }

    if (proposerConfig !== null) {
      // if proposerConfig is not empty write or update the json to file
      const {proposerDirPath} = this.getValidatorPaths(pubkeyHex);
      writeFile600Perm(
        proposerDirPath,
        // Default JSON serialization can't handle BigInt
        JSON.stringify(proposerConfig, (_key, value) => (typeof value === "bigint" ? value.toString() : value))
      );

      const filenames = this.getProposerConfigFilenames(pubkeyHex);
      const hasExactName = filenames.includes(pubkeyHex);
      for (const filename of filenames) {
        if (filename === pubkeyHex) continue;
        const filepath = path.join(this.paths.proposerDir, filename);
        if (hasExactName) {
          unlinkSyncMaybe(filepath);
        } else {
          // A case-insensitive filesystem may have kept the old spelling for the file we just wrote.
          fs.renameSync(filepath, proposerDirPath);
        }
      }
    } else {
      this.deleteProposerConfig(pubkeyHex);
    }
  }

  deleteProposerConfig(pubkeyHex: PubkeyHex): void {
    if (fs.existsSync(this.paths.proposerDir)) {
      for (const filename of this.getProposerConfigFilenames(pubkeyHex)) {
        unlinkSyncMaybe(path.join(this.paths.proposerDir, filename));
      }
    }
  }

  private getProposerConfigFilenames(pubkeyHex: PubkeyHex): string[] {
    const key = pubkeyHex.toLowerCase();
    return fs.readdirSync(this.paths.proposerDir).filter((filename) => filename.toLowerCase() === key);
  }

  readProposerConfigs(): {[index: string]: ProposerConfig} {
    if (!fs.existsSync(this.paths.proposerDir)) {
      return {};
    }
    const proposerConfigs = {};

    for (const pubkey of fs.readdirSync(this.paths.proposerDir)) {
      Object.assign(proposerConfigs, {[pubkey]: readProposerConfigDir(this.paths.proposerDir, pubkey)});
    }
    return proposerConfigs;
  }

  deleteProposerConfigs(): void {
    for (const pubkey of fs.readdirSync(this.paths.proposerDir)) {
      unlinkSyncMaybe(path.join(this.paths.proposerDir, pubkey));
    }
  }

  readAllKeystores(): LocalKeystoreDefinition[] {
    const {keystoresDir} = this.paths;

    if (!fs.existsSync(keystoresDir)) {
      return [];
    }

    const keystoreDefinitions: LocalKeystoreDefinition[] = [];

    for (const pubkey of fs.readdirSync(keystoresDir)) {
      const {dirpath, keystoreFilepath, passphraseFilepath} = this.getValidatorPaths(pubkey);

      if (fs.statSync(dirpath).isDirectory()) {
        keystoreDefinitions.push({
          keystorePath: keystoreFilepath,
          password: readPassphraseFile(passphraseFilepath),
        });
      }
    }

    return keystoreDefinitions;
  }

  writeKeystore({
    keystoreStr,
    password,
    lockBeforeWrite,
    persistIfDuplicate,
  }: {
    keystoreStr: string;
    password: string;
    lockBeforeWrite: boolean;
    persistIfDuplicate: boolean;
  }): boolean {
    // Validate Keystore JSON + pubkey format.
    // Note: while this is currently redundant, it's free to check that format is correct before writing
    const keystore = Keystore.parse(keystoreStr);
    const pubkeyHex = getPubkeyHexFromKeystore(keystore);

    const {dirpath, keystoreFilepath, passphraseFilepath} = this.getValidatorPaths(pubkeyHex);

    // Check if duplicate first.
    // TODO: Check that the content is actually equal. But not naively, the JSON could be formated differently
    if (!persistIfDuplicate && fs.existsSync(keystoreFilepath)) {
      return false;
    }

    // Make dirs before creating the lock
    fs.mkdirSync(this.paths.secretsDir, {recursive: true});
    fs.mkdirSync(dirpath, {recursive: true});

    if (lockBeforeWrite) {
      // Lock before writing keystore
      lockFilepath(keystoreFilepath);
    }

    writeFile600Perm(keystoreFilepath, keystoreStr);
    writeFile600Perm(passphraseFilepath, password);

    return true;
  }

  /** Returns true if some component was actually deleted */
  deleteKeystore(pubkey: PubkeyHex): boolean {
    const {dirpath, keystoreFilepath, passphraseFilepath} = this.getValidatorPaths(
      this.getPersistedKeystorePubkey(pubkey)
    );

    // Attempt to delete everything, retaining each status
    const deletedKeystore = unlinkSyncMaybe(keystoreFilepath);
    const deletedPassphrase = unlinkSyncMaybe(passphraseFilepath);
    const deletedDir = rmdirSyncMaybe(dirpath);

    // TODO: Unlock keystore .lock
    // Note: not really necessary since current lockfile lib does that automatically on process exit

    return deletedKeystore || deletedPassphrase || deletedDir;
  }

  readAllRemoteKeys(): SignerDefinition[] {
    const signerDefinitions: SignerDefinition[] = [];

    if (!fs.existsSync(this.paths.remoteKeysDir)) {
      return [];
    }

    for (const pubkey of fs.readdirSync(this.paths.remoteKeysDir)) {
      const {definitionFilepath} = this.getDefinitionPaths(pubkey);
      signerDefinitions.push(readRemoteSignerDefinition(definitionFilepath));
    }

    return signerDefinitions;
  }

  writeRemoteKey({
    pubkey,
    url,
    persistIfDuplicate,
  }: {
    pubkey: PubkeyHex;
    url: string;
    persistIfDuplicate: boolean;
  }): boolean {
    const {definitionFilepath} = this.getDefinitionPaths(pubkey);

    // Check if duplicate first.
    // TODO: Check that the content is actually equal. But not naively, the JSON could be formated differently
    if (!persistIfDuplicate && fs.existsSync(definitionFilepath)) {
      return false;
    }

    fs.mkdirSync(path.dirname(definitionFilepath), {recursive: true});
    try {
      writeRemoteSignerDefinition(definitionFilepath, {
        pubkey,
        url,
        readonly: false,
      });
    } catch (e) {
      // A failed write may have created a partial file.
      this.remoteKeyFiles = undefined;
      throw e;
    }
    this.remoteKeyFiles?.getOrDefault(pubkey.toLowerCase()).add(pubkey);

    return true;
  }

  /** Returns true if it was actually deleted */
  deleteRemoteKey(pubkey: PubkeyHex): boolean {
    const {remoteKeysDir} = this.paths;
    if (!fs.existsSync(remoteKeysDir)) {
      this.remoteKeyFiles = undefined;
      return false;
    }

    if (!this.remoteKeyFiles) {
      const files = new MapDef<PubkeyHex, Set<string>>(() => new Set());
      for (const filename of fs.readdirSync(remoteKeysDir)) {
        files.getOrDefault(filename.toLowerCase()).add(filename);
      }
      this.remoteKeyFiles = files;
    }

    const key = pubkey.toLowerCase();
    let deleted = false;
    for (const filename of this.remoteKeyFiles.get(key) ?? []) {
      deleted = unlinkSyncMaybe(this.getDefinitionPaths(filename).definitionFilepath) || deleted;
    }
    this.remoteKeyFiles.delete(key);
    return deleted;
  }

  private getDefinitionPaths(pubkey: PubkeyHex): {definitionFilepath: string} {
    // TODO: Ensure correct formating 0x prefixed

    return {
      definitionFilepath: path.join(this.paths.remoteKeysDir, pubkey),
    };
  }

  /** Keystores are persisted under the spelling of their own pubkey field, which does not have to be lower case */
  private getPersistedKeystorePubkey(pubkey: PubkeyHex): PubkeyHex {
    const {keystoresDir} = this.paths;
    if (fs.existsSync(path.join(keystoresDir, pubkey)) || !fs.existsSync(keystoresDir)) {
      return pubkey;
    }
    const lowerCase = pubkey.toLowerCase();
    return fs.readdirSync(keystoresDir).find((dirname) => dirname.toLowerCase() === lowerCase) ?? pubkey;
  }

  private getValidatorPaths(pubkey: PubkeyHex): {
    dirpath: string;
    keystoreFilepath: string;
    passphraseFilepath: string;
    proposerDirPath: string;
  } {
    // TODO: Ensure correct formating 0x prefixed

    const dirpath = path.join(this.paths.keystoresDir, pubkey);

    return {
      dirpath,
      keystoreFilepath: path.join(dirpath, "voting-keystore.json"),
      passphraseFilepath: path.join(this.paths.secretsDir, pubkey),
      proposerDirPath: path.join(this.paths.proposerDir, pubkey),
    };
  }
}

/**
 * Validate SignerDefinition from un-trusted disk file.
 * Performs type validation and re-maps only expected properties.
 */
export function readRemoteSignerDefinition(filepath: string): SignerDefinition {
  const remoteSignerStr = fs.readFileSync(filepath, "utf8");
  const remoteSignerJson = JSON.parse(remoteSignerStr) as SignerDefinition;
  if (typeof remoteSignerJson.pubkey !== "string") throw Error(`invalid SignerDefinition.pubkey ${filepath}`);
  if (typeof remoteSignerJson.url !== "string") throw Error(`invalid SignerDefinition.url ${filepath}`);
  return {
    pubkey: remoteSignerJson.pubkey,
    url: remoteSignerJson.url,
    readonly: false,
  };
}

/**
 * Re-map all properties to ensure they are defined.
 * To just write `remoteSigner` is not safe since it may contain extra properties too.
 */
export function writeRemoteSignerDefinition(filepath: string, remoteSigner: SignerDefinition): void {
  const remoteSignerJson: SignerDefinition = {
    pubkey: remoteSigner.pubkey,
    url: remoteSigner.url,
    readonly: false,
  };
  writeFile600Perm(filepath, JSON.stringify(remoteSignerJson));
}
