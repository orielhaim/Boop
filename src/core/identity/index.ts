import { NDKUser, type NDKSigner } from "@nostr-dev-kit/ndk";
import { catalog } from "@/plugins/catalog";
import { getRandomBytesAsync } from "expo-crypto";
import { Directory, Paths } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { removeAccountDatabase, type Database } from "@/db";
import { preference, setPreference } from "@/db/queries";
import {
  marmotAccounts,
  type IdentityInput,
  type MarmotRelays,
} from "../marmot/native";
import { speechKeySlot } from "../speech/types";
import { accountImageDirectories } from "../media/files";

const selected = "account.selected";
const previous = "account.previous";
const settings = ["language", "theme", "haptics", "security.appLock"];
const options = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};
const downloadSlot = (account: string) => `boop.downloads.v2.${account}`;
const outgoingSlot = (account: string) => `boop.outgoing.v1.${account}`;
const textSlot = (account: string) => `boop.derived-text.v1.${account}`;

export function copyInstallationPreferences(
  source: Database,
  target: Database,
) {
  target.transaction((tx) => {
    for (const setting of settings) {
      const value = preference(source, setting);
      if (value !== null) setPreference(tx, setting, value);
    }
  });
}

export function selectAccount(db: Database, account: string) {
  db.transaction((tx) => {
    const current = preference(tx, selected);
    if (current && current !== account) setPreference(tx, previous, current);
    setPreference(tx, selected, account);
  });
}

export function clearSelectedAccount(db: Database) {
  setPreference(db, selected, "");
}

export async function selectedAccount(db: Database, relays: MarmotRelays) {
  const accounts = await marmotAccounts.list(relays, null);
  const key = preference(db, selected);
  const account = accounts.find((candidate) => candidate.key === key);
  const priorKey = preference(db, previous);
  const prior = accounts.find((candidate) => candidate.key === priorKey);
  if (key && !account) throw new IdentityMismatchError();
  if (!key && !prior && accounts.length > 1) throw new IdentityMismatchError();
  return {
    account: account ?? prior ?? accounts[0],
    accounts,
    previousAccount: prior?.key,
  };
}

export class IdentityMismatchError extends Error {
  constructor() {
    super("Selected Marmot account is missing");
  }
}

export async function createOrImportIdentity(
  db: Database,
  input: IdentityInput,
  relays: MarmotRelays,
  selectedRelaysOnly = false,
) {
  if (!("importToken" in input)) {
    const name = input.name.trim();
    const about = input.about.trim();
    if (!name || name.length > 128 || about.length > 1000)
      throw new Error("Invalid profile");
    input = { name, about };
  }
  const key = await marmotAccounts.install(input, relays, selectedRelaysOnly);
  selectAccount(db, key);
  return key;
}

export async function accountDownloadKey(account: string) {
  return accountStorageKey(downloadSlot(account));
}

export async function accountOutgoingKey(account: string) {
  return accountStorageKey(outgoingSlot(account));
}

export async function accountTextKey(account: string) {
  return accountStorageKey(textSlot(account));
}

async function accountStorageKey(slot: string) {
  const stored = await SecureStore.getItemAsync(slot, options);
  if (stored !== null) {
    if (!/^[a-f0-9]{64}$/.test(stored))
      throw new Error("Invalid account storage key");
    return hexToBytes(stored);
  }
  const key = await getRandomBytesAsync(32);
  try {
    await SecureStore.setItemAsync(slot, bytesToHex(key), options);
    return key;
  } catch (error) {
    key.fill(0);
    throw error;
  }
}

export async function removeBoopAccountData(account: string) {
  for (const directory of Object.values(accountImageDirectories(account))) {
    if (directory.exists) directory.delete();
  }
  const stored = await SecureStore.getItemAsync(downloadSlot(account), options);
  if (stored && /^[a-f0-9]{64}$/u.test(stored)) {
    const key = hexToBytes(stored);
    try {
      const scope = bytesToHex(sha256(key));
      for (const kind of [
        ...catalog.flatMap(
          ({ descriptor }) => descriptor.provider?.directory ?? [],
        ),
        "blossom-downloads",
        "audio",
      ]) {
        const files = new Directory(Paths.document, kind, scope);
        if (files.exists) files.delete();
      }
    } finally {
      key.fill(0);
    }
  }
  await Promise.all([
    SecureStore.deleteItemAsync(downloadSlot(account), options),
    SecureStore.deleteItemAsync(textSlot(account), options),
    SecureStore.deleteItemAsync(speechKeySlot(account), options),
    removeAccountOutgoingFiles(account),
  ]);
  await removeAccountDatabase(account);
}

export async function removeAccountOutgoingFiles(account: string) {
  await SecureStore.deleteItemAsync(outgoingSlot(account), options);
  const outgoing = new Directory(
    Paths.document,
    "outgoing-media",
    bytesToHex(sha256(new TextEncoder().encode(account))),
  );
  if (outgoing.exists) outgoing.delete();
}

export async function removeLocalAccount(account: string) {
  await marmotAccounts.remove(account);
  await removeBoopAccountData(account);
}

export function accountSigner(
  key: string,
  available: () => boolean,
): NDKSigner {
  const user = new NDKUser({ pubkey: key });
  async function authorize<T>(operation: () => Promise<T>) {
    if (!available()) throw new Error("AccountClosed");
    const result = await operation();
    if (!available()) throw new Error("AccountClosed");
    return result;
  }
  return {
    pubkey: key,
    userSync: user,
    user: async () => user,
    blockUntilReady: async () => user,
    sign: (event) =>
      authorize(() => marmotAccounts.sign(key, JSON.stringify(event))),
    encryptionEnabled: async (scheme) =>
      scheme ? [scheme] : ["nip04", "nip44"],
    encrypt: (peer, value, scheme) =>
      authorize(() =>
        marmotAccounts.cipher(
          key,
          peer.pubkey,
          value,
          scheme === "nip44",
          true,
        ),
      ),
    decrypt: (peer, value, scheme) =>
      authorize(() =>
        marmotAccounts.cipher(
          key,
          peer.pubkey,
          value,
          scheme === "nip44",
          false,
        ),
      ),
    toPayload() {
      throw new Error("Account signer cannot be serialized");
    },
  };
}
