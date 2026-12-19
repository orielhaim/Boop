import { eq } from "drizzle-orm";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { contactByKey, preference, setPreference } from "@/db/queries";
import { z } from "zod";
import { contacts } from "@/db/schema";
import type * as schema from "@/db/schema";
import type { Privacy } from "../privacy";
import { blossomHash, publicMediaUrl as publicImageUrl } from "../media/url";
import { photoAllowed, profilePhotoPolicies } from "./protocol";
import type { createProfileDirectory } from "../profiles/directory";

export type AvatarTransport = {
  download(
    id: string,
    url: string,
    destination: string,
    hash: string | null,
  ): Promise<number>;
  cancel(id: string): void;
};

export type AvatarDisk = {
  newId(): string;
  cacheTarget(name: string): string;
  cached(name: string): string | undefined;
  local(name: string): string | undefined;
  copyLocal(uri: string, name: string): void;
  authored(field: "photo" | "banner", name: string): string | undefined;
  keepAuthored(
    field: "photo" | "banner",
    file: string | null,
    name?: string,
  ): void;
  removeCached(name: string): void;
  commitCached(staged: string, name: string): void;
  pruneCache(): void;
  removeLocal(name: string): void;
  sweepLocal(localFiles: Set<string>): void;
  clearCache(): void;
};

const day = 86_400_000;
const maxVisibleAuthors = 32;
const maxDownloads = 3;
const maxAttemptsPerSource = 6;
const filenamePattern = /^[a-f0-9-]{36}\.jpg$/u;
const publicKeyPattern = /^[a-f0-9]{64}$/u;
const cachedName = z.string().regex(/^[a-f0-9]{64}\.jpg$/u);
const imageConsentKey = "privacy.profileImageConsent";
const imageConsent = z.object({
  policy: z.enum(profilePhotoPolicies),
  peers: z.record(
    z.string().regex(publicKeyPattern),
    z.object({ photo: cachedName.optional(), banner: cachedName.optional() }),
  ),
});

export function createAvatars<Result>(
  db: BaseSQLiteDatabase<"sync", Result, typeof schema>,
  owner: string,
  privacy: Pick<Privacy, "photoPolicy" | "isBlocked" | "isContact">,
  directory: Pick<
    ReturnType<typeof createProfileDirectory>,
    "profile" | "watch" | "subscribe"
  >,
  disk: AvatarDisk,
  native: AvatarTransport | null,
  mirrorOrigins: ((from: string) => string[]) | undefined,
  isCurrent: () => boolean,
  draftFiles: () => string[],
) {
  type Watcher = { profile: boolean; authorized?: () => boolean };
  const visible = new Map<string, Set<Watcher>>();
  // Tapping a chat avatar authorizes one visible photo source. It must never
  // grant persistent profile access or extend to a banner or replacement URL.
  const requestedPhotos = new Map<
    string,
    { source: string; authorized: () => boolean }
  >();
  const profileSubscriptions = new Map<string, () => void>();
  const requested = new Map<string, string>();
  const jobs = new Map<string, { id: string; source: string }>();
  const failures = new Map<
    string,
    { source: string; count: number; until: number }
  >();
  const listeners = new Map<string, Set<() => void>>();
  const resolved = new Map<
    string,
    {
      profile: ReturnType<typeof directory.profile>;
      uri: string | undefined;
    }
  >();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduledAt = 0;
  let active = false;
  let policy = privacy.photoPolicy();
  let consent: z.infer<typeof imageConsent>["peers"] = {};
  try {
    const stored = imageConsent.parse(
      JSON.parse(preference(db, imageConsentKey) ?? "null"),
    );
    if (stored.policy === policy) consent = stored.peers;
  } catch {}
  let initialized = false;
  let pausedUntil = 0;

  const author = (key: string) => key.split(":")[0];
  const banner = (key: string) => key.endsWith(":banner");
  const override = (key: string) => {
    if (banner(key)) return undefined;
    const name = contactByKey(db, key).get()?.localAvatarFile;
    return name && filenamePattern.test(name) ? disk.local(name) : undefined;
  };
  const allowed = (key: string) => {
    const peer = author(key);
    return isCurrent() && !privacy.isBlocked(peer);
  };
  const autoLoads = (peer: string) => {
    const policy = privacy.photoPolicy();
    return photoAllowed(
      policy,
      privacy.isBlocked(peer),
      policy === "contacts" && privacy.isContact(peer),
    );
  };
  const grant = (key: string) =>
    policy === privacy.photoPolicy() ? consent[author(key)] : undefined;
  const sourceFor = (key: string) => {
    const profile = directory.profile(author(key));
    return banner(key) ? profile?.banner : profile?.picture;
  };
  const cacheName = (source: string) =>
    `${bytesToHex(sha256(new TextEncoder().encode(source)))}.jpg`;
  const field = (key: string) => (banner(key) ? "banner" : "photo");
  function watched(key: string, profileOnly = false) {
    for (const watcher of visible.get(key) ?? []) {
      if (profileOnly && !watcher.profile) continue;
      if (!watcher.authorized || watcher.authorized()) return true;
    }
    return false;
  }
  function photoRequested(key: string, source: string) {
    const request = requestedPhotos.get(key);
    return request?.source === source && request.authorized();
  }
  const canFetch = (key: string, source: string) =>
    active &&
    allowed(key) &&
    !override(key) &&
    sourceFor(key) === source &&
    (requested.get(key) === source ||
      (watched(key, true) && grant(key) !== undefined) ||
      (watched(key) &&
        (photoRequested(key, source) || autoLoads(author(key)))));

  function saveConsent() {
    setPreference(
      db,
      imageConsentKey,
      JSON.stringify({ policy, peers: consent }),
    );
  }

  function remember(key: string, source: string) {
    const approved = grant(key);
    const name = cacheName(source);
    if (!approved || approved[field(key)] === name) return;
    approved[field(key)] = name;
    saveConsent();
  }

  const authored = (key: string, source: string) =>
    author(key) === owner
      ? disk.authored(banner(key) ? "banner" : "photo", cacheName(source))
      : undefined;

  function clearResolution(peer: string) {
    resolved.delete(peer);
    resolved.delete(`${peer}:banner`);
  }
  function changed(key: string) {
    const peer = author(key);
    clearResolution(peer);
    for (const listener of listeners.get(peer) ?? []) listener();
  }
  function readLocal(key: string) {
    const uri = override(key);
    if (uri) return uri;
    const previous = grant(key)?.[field(key)];
    const source = sourceFor(key);
    if (!source)
      return previous && !directory.profile(author(key))
        ? disk.cached(previous)
        : undefined;
    return (
      authored(key, source) ??
      disk.cached(cacheName(source)) ??
      (previous ? disk.cached(previous) : undefined)
    );
  }
  function schedule(delay = 100) {
    if (!active) return;
    const at = Date.now() + delay;
    if (timer && scheduledAt <= at) return;
    clearTimeout(timer);
    scheduledAt = at;
    timer = setTimeout(tick, delay);
  }
  function reconcile(key: string) {
    const photo = requestedPhotos.get(key);
    if (
      photo &&
      (!watched(key) ||
        !allowed(key) ||
        override(key) ||
        sourceFor(key) !== photo.source ||
        !photo.authorized())
    )
      requestedPhotos.delete(key);
    const source = requested.get(key);
    if (source && (!allowed(key) || override(key) || sourceFor(key) !== source))
      requested.delete(key);
    const job = jobs.get(key);
    if (job && !canFetch(key, job.source)) {
      jobs.delete(key);
      native?.cancel(job.id);
    }
  }
  function invalidate() {
    const next = privacy.photoPolicy();
    if (policy !== next) {
      policy = next;
      consent = {};
      requested.clear();
      requestedPhotos.clear();
      saveConsent();
    }
    for (const key of new Set([
      ...requested.keys(),
      ...requestedPhotos.keys(),
      ...jobs.keys(),
    ]))
      reconcile(key);
    for (const key of listeners.keys()) changed(key);
    schedule();
  }
  function initializeFiles() {
    const localFiles = new Set(
      db
        .select({ filename: contacts.localAvatarFile })
        .from(contacts)
        .all()
        .flatMap((row) => row.filename ?? []),
    );
    for (const filename of draftFiles()) localFiles.add(filename);
    disk.sweepLocal(localFiles);
    disk.pruneCache();
  }
  let running = 0;
  async function fetchPhoto(key: string, source: string) {
    const url = publicImageUrl(source);
    if (!native || !url || !canFetch(key, source)) return;
    const id = disk.newId();
    const job = { id, source };
    const filename = `${id}.jpg`;
    const current = () => jobs.get(key) === job && canFetch(key, source);
    jobs.set(key, job);
    changed(key);
    running++;
    let retained = false;
    try {
      const target = disk.cacheTarget(filename);
      const hash = blossomHash(url);
      let size: number;
      try {
        size = await native.download(id, source, target, hash ?? null);
      } catch (error) {
        const mirror =
          hash && current() ? mirrorOrigins?.(url.origin).at(0) : undefined;
        if (!hash || !mirror) throw error;
        job.id = disk.newId();
        size = await native.download(
          job.id,
          new URL(`/${hash}`, mirror).href,
          target,
          hash,
        );
      }
      if (!current()) return;
      if (size <= 0 || size > 2_097_152 || !disk.cached(filename))
        throw new Error("Invalid cached avatar");
      disk.commitCached(filename, cacheName(source));
      retained = true;
      remember(key, source);
      failures.delete(key);
      disk.pruneCache();
      // Different identities may share a URL, and eviction may have removed an
      // earlier hit. No resolved path outlives its active subscription.
      resolved.clear();
      changed(key);
    } catch {
      if (current()) {
        const failure = failures.get(key);
        const count = failure?.source === source ? failure.count + 1 : 1;
        failures.set(key, {
          source,
          count,
          until:
            Date.now() + Math.min(day, 30_000 * 2 ** Math.min(12, count - 1)),
        });
        if (failures.size > 128) {
          const first = failures.keys().next().value;
          if (first) failures.delete(first);
        }
      }
    } finally {
      if (!retained) disk.removeCached(filename);
      if (jobs.get(key) === job) {
        if (requested.get(key) === source) requested.delete(key);
        if (requestedPhotos.get(key)?.source === source)
          requestedPhotos.delete(key);
        jobs.delete(key);
        changed(key);
      }
      running--;
      schedule();
    }
  }
  function tick() {
    timer = undefined;
    if (!active || !isCurrent()) return;
    if (!initialized) {
      initialized = true;
      try {
        initializeFiles();
      } catch {}
    }
    const keys = [...new Set([...visible.keys(), ...requested.keys()])]
      .reverse()
      .filter((key) => !privacy.isBlocked(author(key)))
      .slice(0, maxVisibleAuthors);
    if (!native || !keys.length) return;
    const now = Date.now();
    if (now < pausedUntil) {
      schedule(pausedUntil - now);
      return;
    }
    let retryAt = Infinity;
    for (const key of keys) {
      if (running >= maxDownloads) break;
      const source = sourceFor(key);
      if (!source || jobs.has(key) || !canFetch(key, source)) continue;
      if (disk.cached(cacheName(source))) {
        remember(key, source);
        requested.delete(key);
        if (requestedPhotos.delete(key)) changed(key);
        continue;
      }
      if (authored(key, source)) continue;
      const failure = failures.get(key);
      if (failure?.source === source) {
        if (failure.count >= maxAttemptsPerSource) continue;
        if (failure.until > now) {
          retryAt = Math.min(retryAt, failure.until);
          continue;
        }
      }
      void fetchPhoto(key, source);
    }
    if (Number.isFinite(retryAt)) schedule(retryAt - now);
  }
  function watch(
    key: string,
    wide = false,
    profile = false,
    authorized?: () => boolean,
  ) {
    if (!publicKeyPattern.test(key)) return () => {};
    const media = wide ? `${key}:banner` : key;
    const watchers = visible.get(media) ?? new Set<Watcher>();
    const watcher = { profile, authorized };
    watchers.add(watcher);
    visible.set(media, watchers);
    const bannerKey = `${key}:banner`;
    if (!profileSubscriptions.has(key)) {
      const stopWatching = directory.watch(
        key,
        () => watched(key) || watched(bannerKey),
      );
      const stopUpdates = directory.subscribe(key, () => {
        const approved = grant(key);
        const updated = directory.profile(key);
        if (approved && updated) {
          const forgetPhoto = approved.photo && !updated.picture;
          const forgetBanner = approved.banner && !updated.banner;
          if (forgetPhoto) delete approved.photo;
          if (forgetBanner) delete approved.banner;
          if (forgetPhoto || forgetBanner) saveConsent();
        }
        reconcile(key);
        reconcile(bannerKey);
        changed(key);
        schedule();
      });
      profileSubscriptions.set(key, () => {
        stopWatching();
        stopUpdates();
      });
    }
    schedule();
    return () => {
      if (!watchers.delete(watcher)) return;
      if (!watchers.size) visible.delete(media);
      if (!visible.has(key) && !visible.has(bannerKey)) {
        profileSubscriptions.get(key)?.();
        profileSubscriptions.delete(key);
      }
      reconcile(media);
    };
  }
  return {
    invalidate,
    setActive(value: boolean) {
      if (active === value) return;
      active = value;
      if (!active) {
        requested.clear();
        requestedPhotos.clear();
        clearTimeout(timer);
        timer = undefined;
      }
      invalidate();
    },
    watch,
    photoAction(peer: string) {
      if (!active || !native || !allowed(peer)) return;
      const source = sourceFor(peer);
      if (!source || !publicImageUrl(source)) return;
      if (jobs.has(peer) || requestedPhotos.has(peer))
        return "loading" as const;
      if (!autoLoads(peer) || failures.get(peer)?.source === source)
        return "download" as const;
    },
    requestPhoto(peer: string, authorized: () => boolean) {
      if (
        !active ||
        !native ||
        !publicKeyPattern.test(peer) ||
        !authorized() ||
        !allowed(peer) ||
        !watched(peer) ||
        override(peer) ||
        jobs.has(peer) ||
        requestedPhotos.has(peer)
      )
        return;
      const source = sourceFor(peer);
      if (!source || !publicImageUrl(source) || authored(peer, source)) return;
      if (!disk.cached(cacheName(source))) {
        failures.delete(peer);
        requestedPhotos.set(peer, { source, authorized });
        schedule(0);
      }
      changed(peer);
    },
    requestProfileImages(peer: string) {
      if (!active || !publicKeyPattern.test(peer) || !allowed(peer)) return;
      if (!grant(peer)) {
        if (Object.keys(consent).length >= 256) {
          const oldest = Object.keys(consent)[0];
          if (oldest) delete consent[oldest];
        }
        consent[peer] = {};
        saveConsent();
      }
      for (const key of [peer, `${peer}:banner`]) {
        const source = sourceFor(key);
        if (
          !source ||
          !publicImageUrl(source) ||
          override(key) ||
          authored(key, source)
        )
          continue;
        if (disk.cached(cacheName(source))) remember(key, source);
        else {
          failures.delete(key);
          requested.set(key, source);
        }
      }
      invalidate();
    },
    autoLoads,
    profileImagesRequested: (peer: string) =>
      allowed(peer) && grant(peer) !== undefined,
    subscribe(key: string, listener: () => void) {
      const callbacks = listeners.get(key) ?? new Set();
      callbacks.add(listener);
      listeners.set(key, callbacks);
      return () => {
        callbacks.delete(listener);
        if (!callbacks.size) {
          listeners.delete(key);
          clearResolution(key);
        }
      };
    },
    resolve(peer: string, wide = false) {
      if (!peer || !isCurrent() || privacy.isBlocked(peer)) return undefined;
      const key = wide ? `${peer}:banner` : peer;
      const profile = directory.profile(peer);
      const cached = resolved.get(key);
      if (cached && cached.profile === profile) return cached.uri;
      const uri = readLocal(key);
      if (listeners.has(peer)) resolved.set(key, { profile, uri });
      return uri;
    },
    keepUploaded(
      field: "photo" | "banner",
      filename: string | null,
      url?: string,
    ) {
      if (!isCurrent()) return;
      const source = url && publicImageUrl(url);
      if (filename && !source) return;
      disk.keepAuthored(
        field,
        filename,
        source ? cacheName(source.href) : undefined,
      );
      changed(owner);
    },
    hasOverride: (key: string) => Boolean(override(key)),
    saveOverride(key: string, source: string | null) {
      if (!isCurrent() || privacy.isBlocked(key) || !privacy.isContact(key))
        throw new Error("Contact unavailable");
      const previous = contactByKey(db, key).get()?.localAvatarFile;
      const filename = source ? `${disk.newId()}.jpg` : null;
      if (source && filename) disk.copyLocal(source, filename);
      try {
        const contact = db
          .update(contacts)
          .set({ localAvatarFile: filename })
          .where(eq(contacts.publicKey, key))
          .returning({ key: contacts.publicKey })
          .get();
        if (!contact) throw new Error("Contact unavailable");
      } catch (error) {
        if (filename) disk.removeLocal(filename);
        throw error;
      }
      if (previous && filenamePattern.test(previous))
        disk.removeLocal(previous);
      invalidate();
    },
    clear() {
      pausedUntil = Date.now() + 30_000;
      for (const job of jobs.values()) native?.cancel(job.id);
      jobs.clear();
      failures.clear();
      requested.clear();
      requestedPhotos.clear();
      consent = {};
      saveConsent();
      try {
        disk.clearCache();
      } finally {
        invalidate();
      }
    },
  };
}
