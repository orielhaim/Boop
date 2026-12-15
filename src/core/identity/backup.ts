export function backupKind(input: string) {
  const value = input
    .trim()
    .replace(/^nostr:/i, "")
    .toLowerCase();
  return value.startsWith("ncryptsec1") ? "encrypted" : "raw";
}

type BackupFile = {
  open(): { readBytes(count: number): Promise<Uint8Array>; close(): void };
};

/** Start reading only after control returns from the system picker. */
export async function readIdentityBackup(
  file: BackupFile,
  live: () => boolean,
) {
  if (!live()) return;
  const handle = file.open();
  try {
    const bytes = await handle.readBytes(513);
    try {
      if (!live()) return;
      if (bytes.length === 0 || bytes.length > 512)
        throw new Error("Invalid backup");
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } finally {
      bytes.fill(0);
    }
  } finally {
    handle.close();
  }
}
