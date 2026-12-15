import { randomUUID } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import type { AvatarDisk } from "../avatars/service";
import { cacheEvictions } from "./cache-policy";

export function removeMediaFile(file: File | Directory) {
  try {
    if (file.exists) file.delete();
  } catch {
    // Startup reclaims abandoned files.
  }
}

export function sweepFiles(directory: Directory, retained: Set<string>) {
  if (!directory.exists) return;
  for (const entry of directory.list())
    if (entry instanceof File && !retained.has(entry.name))
      removeMediaFile(entry);
}

export function accountImageDirectories(owner: string) {
  if (!/^[a-f0-9]{64}$/u.test(owner)) throw new Error("InvalidAccount");
  return {
    cache: new Directory(Paths.document, "avatar-cache", owner),
    localDirectory: new Directory(Paths.document, "avatar-local", owner),
    previews: new Directory(Paths.cache, "link-previews", owner),
  };
}

const localFilename = /^[a-f0-9-]{36}\.jpg$/u;
const cacheFilename = /^[a-f0-9]{64}\.jpg$/u;
const authoredFilename = /^(photo|banner)-[a-f0-9]{64}\.jpg$/u;

export function profileFiles(owner: string) {
  const { cache, localDirectory, previews } = accountImageDirectories(owner);
  type CachedImage = { file: File; size: number; accessedAt: number };
  // Only this account's avatar service writes these named files. Rebuild the
  // inventory once on activation, then update it as each staged file commits.
  let inventory: Map<string, CachedImage> | undefined;

  function remember(images: Map<string, CachedImage>, file: File) {
    const { exists, size, modificationTime } = file.info();
    if (exists && size) {
      images.set(file.name, { file, size, accessedAt: modificationTime ?? 0 });
    } else {
      images.delete(file.name);
      if (exists) removeMediaFile(file);
    }
  }

  function scanCache(cleanStaging = false) {
    const images = new Map<string, CachedImage>();
    if (cache.exists) {
      for (const file of cache.list()) {
        if (!(file instanceof File)) continue;
        if (cacheFilename.test(file.name)) remember(images, file);
        else if (cleanStaging) removeMediaFile(file);
      }
    }
    return images;
  }

  function lookup(directory: Directory, name: string) {
    const file = new File(directory, name);
    if (file.exists && file.size > 0) return file.uri;
    if (directory === cache) inventory?.delete(name);
    return undefined;
  }
  const disk: AvatarDisk = {
    newId: randomUUID,
    cached: (name) =>
      cacheFilename.test(name) || localFilename.test(name)
        ? lookup(cache, name)
        : undefined,
    local: (name) =>
      localFilename.test(name) ? lookup(localDirectory, name) : undefined,
    cacheTarget(name) {
      if (!localFilename.test(name))
        throw new Error("Invalid avatar staging name");
      cache.create({ idempotent: true, intermediates: true });
      return new File(cache, name).uri;
    },
    copyLocal(uri, name) {
      const source = new File(uri);
      localDirectory.create({ idempotent: true, intermediates: true });
      source.copySync(new File(localDirectory, name));
    },
    authored: (field, name) =>
      cacheFilename.test(name)
        ? lookup(localDirectory, `${field}-${name}`)
        : undefined,
    keepAuthored(field, staged, key) {
      const name = key && `${field}-${key}`;
      if (staged) {
        if (
          !localFilename.test(staged) ||
          !name ||
          !authoredFilename.test(name)
        )
          throw new Error("Invalid authored image name");
        const destination = new File(localDirectory, name);
        if (!destination.exists)
          new File(localDirectory, staged).copySync(destination);
      }
      if (!localDirectory.exists) return;
      for (const file of localDirectory.list()) {
        if (
          file instanceof File &&
          file.name !== name &&
          file.name.startsWith(`${field}-`) &&
          authoredFilename.test(file.name)
        )
          removeMediaFile(file);
      }
    },
    removeCached(name) {
      if (localFilename.test(name)) removeMediaFile(new File(cache, name));
    },
    commitCached(staged, name) {
      if (!localFilename.test(staged) || !cacheFilename.test(name))
        throw new Error("Invalid avatar cache name");
      const source = new File(cache, staged);
      const destination = new File(cache, name);
      if (destination.exists && destination.size > 0) removeMediaFile(source);
      else {
        if (destination.exists) destination.delete();
        source.moveSync(destination);
      }
      if (inventory) remember(inventory, destination);
    },
    pruneCache() {
      inventory ??= scanCache();
      const { evict } = cacheEvictions(
        [...inventory.values()].sort((a, b) => a.accessedAt - b.accessedAt),
        {
          maxBytes: 64 * 1024 * 1024,
          maxEntries: 512,
          expiresBefore: Date.now() - 60 * 86_400_000,
        },
      );
      for (const { file } of evict) {
        removeMediaFile(file);
        if (!file.exists) inventory.delete(file.name);
      }
    },
    removeLocal(name) {
      if (localFilename.test(name))
        removeMediaFile(new File(localDirectory, name));
    },
    clearCache() {
      if (cache.exists) cache.delete();
      inventory = new Map();
    },
    sweepLocal(localFiles) {
      inventory = scanCache(true);
      if (localDirectory.exists) {
        for (const entry of localDirectory.list())
          if (entry instanceof File && authoredFilename.test(entry.name))
            localFiles.add(entry.name);
        sweepFiles(localDirectory, localFiles);
      }
    },
  };
  return { disk, localDirectory, previews };
}
