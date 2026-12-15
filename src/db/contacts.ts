import { useSyncExternalStore } from "react";
import { toNpub } from "@/core/identity/keys";
import { useLocal } from "@/services/local-context";
import type { ContactDirectorySnapshot } from "./contact-directory";

const emptyDirectory: ContactDirectorySnapshot = { all: [], byKey: new Map() };
const inactiveDirectory = () => emptyDirectory;
const subscribeNever = () => () => {};

export function useContactDirectory(enabled = true) {
  const { contacts } = useLocal();
  return useSyncExternalStore(
    enabled ? contacts.subscribe : subscribeNever,
    enabled ? contacts.snapshot : inactiveDirectory,
  );
}

export function useContacts() {
  return useContactDirectory().all;
}

export function useContact(publicKey: string) {
  const { contacts } = useLocal();
  return useSyncExternalStore(contacts.subscribe, () =>
    contacts.get(publicKey),
  );
}

export function nameOrAddress(name: string | undefined | null, key: string) {
  return name?.trim() || `${toNpub(key).slice(0, 15)}…`;
}
