import { describe, expect, test } from "bun:test";
import { createPluginHost } from "../src/core/plugins/host";
import type { Plugin, FileSubject } from "../src/core/plugins/contracts";
import type {
  DeliveryState,
  PluginDelivery,
} from "../src/core/plugins/delivery";
import type { PluginEnvironment } from "../src/core/plugins/runtime";
import { createFileRegistry } from "../src/core/media/file-registry";
import { activateLink } from "../src/core/messaging/link-actions";
import { createDownloadManager } from "../src/core/downloads/manager";
import {
  downloadTransports,
  type DownloadTransport,
} from "../src/core/downloads/transport";
import {
  sourceId,
  type DownloadSource,
  type ProviderDownload,
} from "../src/core/downloads/types";
import { guardianAngel } from "../src/plugins/guardian-angel";
import { torrents } from "../src/plugins/torrents/descriptor";
import { unavailable } from "../src/core/plugins/assessments";
import { catalog } from "../src/plugins/catalog";
import android from "../extensions/registry.json";
import {
  displayUntrusted,
  assessmentSummary,
  linkHeading,
} from "../src/components/plugins/assessment-text";
import { i18n } from "../src/i18n";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const signal = () => new AbortController().signal;
const localFile = {
  name: "map.png",
  type: "image/png",
  path: "/app/private/verified",
};
const quiet = { level: "low", reasons: [] } as const;
function setup(override: Partial<PluginDelivery> = {}) {
  let live = true;
  const preferences = new Map<string, string>();
  const calls: Record<string, unknown>[] = [];
  const loads: string[] = [];
  const listeners = new Map<string, () => void>();
  const environment: PluginEnvironment = {
    canAccess: () => live,
    canRunInBackground: () => false,
    readPreference: (key) => preferences.get(key) ?? null,
    writePreference: (key, value) => {
      preferences.set(key, value);
    },
    changed() {},
    pauseDownloads: async () => undefined,
    delivery: (module) => ({
      async status() {
        return { kind: "installed" };
      },
      async install() {
        return { kind: "installed" };
      },
      async uninstall() {},
      async cancel() {},
      async confirm() {
        return true;
      },
      subscribe(listener) {
        listeners.set(module, listener);
        return () => listeners.delete(module);
      },
      async load() {
        loads.push(module);
        return 1;
      },
      async release() {},
      async execute(request) {
        const command = JSON.parse(request);
        calls.push(command);
        if (command.kind === "file")
          return JSON.stringify(
            command.path
              ? { ...quiet, detectedType: "image/png" }
              : { level: "unknown", reasons: ["fileUnverified"] },
          );
        return JSON.stringify(quiet);
      },
      ...override,
    }),
  };
  return {
    environment,
    preferences,
    loads,
    calls,
    listeners,
    setLive(value: boolean) {
      live = value;
    },
  };
}

function fixturePlugin(id: string, register: Plugin["register"]): Plugin {
  return {
    descriptor: {
      id,
      title: "plugins",
      description: "categoryPluginsHelp",
      settings: {},
    },
    register,
  };
}

async function mount(extra: Plugin[] = [], options = setup()) {
  const host = createPluginHost([guardianAngel, ...extra], options.environment);
  const runtime = host.entries[0].runtime;
  await runtime.refresh();
  await runtime.enable(true);
  return { ...options, host, runtime };
}

test("one generic catalog drives distinct installed modules and localized settings", () => {
  const modules = catalog.flatMap(
    ({ descriptor }) => descriptor.native?.module ?? [],
  );
  expect([...modules].sort()).toEqual(Object.keys(android).sort());
  for (const language of ["he", "en"]) {
    const t = i18n.getFixedT(language, "settings");
    for (const { descriptor } of catalog) {
      for (const key of [
        descriptor.title,
        descriptor.description,
        descriptor.notice,
        ...Object.values(descriptor.settings).flatMap((setting) => [
          setting.title,
          setting.detail,
          ...(setting.kind === "choice"
            ? setting.options.map(({ label }) => label)
            : []),
        ]),
      ]) {
        if (key) expect(t(key)).not.toBe(key);
      }
    }
    const risk = {
      level: "high",
      host: "example.org",
      reasons: ["linkLabelMismatch"],
      note: "guardianLinkNote",
    } as const;
    const summary = assessmentSummary([quiet, risk, risk], t)!;
    expect(summary.title).toBe(t("assessmentHigh"));
    expect(summary.details).toEqual([t("linkLabelMismatch")]);
    expect(summary.notes).toEqual([t("guardianLinkNote")]);
    expect(
      linkHeading("https://another.example@example.org", summary.host),
    ).toEqual({
      title: "\u2068example.org\u2069",
      detail: displayUntrusted("https://another.example@example.org"),
    });
    expect(linkHeading("https://example.org/", summary.host)).toEqual({
      title: displayUntrusted("https://example.org/"),
    });
    expect(assessmentSummary([quiet, unavailable], t)?.level).toBe("unknown");
    expect(assessmentSummary([], t)).toBeUndefined();
  }
  expect(displayUntrusted("file\u202Egpj.exe")).not.toContain("\u202E");
});

describe("Boop link actions", () => {
  const url = "https://example.org/path?q=original";
  test("ordinary taps, long presses and review before opening work without plugins", async () => {
    const opened: boolean[] = [];
    const target = {
      url,
      open: (reviewed: boolean) => {
        opened.push(reviewed);
      },
    };
    const context = {
      signal: signal(),
      mode: "long-press" as const,
      allowed: () => true,
    };
    expect(await activateLink(target, "press", context)).toBeUndefined();
    expect(opened).toEqual([false]);
    for (const gesture of ["press", "longPress"] as const) {
      const menu = await activateLink(target, gesture, {
        ...context,
        mode: gesture === "press" ? "always" : "long-press",
      });
      expect(menu?.url).toBe(url);
      expect(menu?.reports).toEqual([]);
      menu?.open?.();
    }
    expect(opened).toEqual([false, true, true]);
    const inert = await activateLink(
      { url: "javascript:ignored" },
      "press",
      context,
    );
    expect(inert?.open).toBeUndefined();
    expect(inert?.url).toBe("javascript:ignored");
  });

  test("taps require explicit confirmation when configured, and the source is rechecked at Open", async () => {
    const { host, calls } = await mount();
    const opened: boolean[] = [];
    let allowed = true;
    const target = {
      url,
      label: "example.net",
      allowed: () => allowed,
      open: (reviewed: boolean) => {
        opened.push(reviewed);
      },
    };
    const context = {
      signal: signal(),
      mode: "always" as const,
      allowed: () => true,
      checks: host.assessments,
    };
    const menu = await activateLink(target, "press", context);
    expect(calls).toEqual([{ kind: "link", url, label: "example.net" }]);
    expect(menu?.reports[0].level).toBe("low");
    expect(opened).toEqual([]);
    allowed = false;
    menu?.open?.();
    expect(menu?.allowed()).toBe(false);
    expect(opened).toEqual([]);
    allowed = true;
    await activateLink(target, "press", { ...context, mode: "long-press" });
    expect(opened).toEqual([false]);
    expect(calls).toHaveLength(1);
    await host.dispose();
  });

  test("cancelled and locked link requests neither present nor open", async () => {
    const pending = Promise.withResolvers<never[]>();
    const abort = new AbortController();
    const context = {
      signal: abort.signal,
      mode: "always" as const,
      allowed: () => true,
      checks: { hasLinks: () => true, link: async () => pending.promise },
    };
    const target = {
      url,
      open: () => {
        throw new Error("UnexpectedOpen");
      },
    };
    expect(
      await activateLink(target, "press", { ...context, allowed: () => false }),
    ).toBeUndefined();
    const inspection = activateLink(target, "longPress", context);
    abort.abort();
    pending.resolve([]);
    expect(await inspection).toBeUndefined();
  });
});

describe("independent plugin lifecycle", () => {
  test("discovery does not initialize native code, and settings survive an account restart", async () => {
    const setupState = setup();
    const { host, runtime, loads, calls, preferences } = await mount(
      [],
      setupState,
    );
    expect(loads).toEqual([]);
    expect(runtime.state.getState().settings).toEqual({
      links: true,
      files: true,
      mode: "high-confidence",
    });
    await host.assessments.file(localFile, signal());
    expect(calls[0]).toEqual({
      ...localFile,
      kind: "file",
      mode: "high-confidence",
    });
    runtime.configure("files", false);
    expect(await host.assessments.file(localFile, signal())).toEqual([]);
    await host.assessments.link(
      { url: "https://example.org", label: "example.org" },
      signal(),
    );
    expect(calls[1]).toEqual({
      kind: "link",
      url: "https://example.org",
      label: "example.org",
    });
    runtime.configure("links", false);
    runtime.configure("files", true);
    expect(
      await host.assessments.link({ url: "https://example.org" }, signal()),
    ).toEqual([]);
    for (const mode of ["medium-confidence", "best-guess"]) {
      runtime.configure("mode", mode);
      await host.assessments.file(localFile, signal());
      expect(calls.at(-1)?.mode).toBe(mode);
    }
    expect(() => runtime.configure("mode", "invalid")).toThrow();
    expect(() => runtime.configure("links", "false")).toThrow();
    expect(() => runtime.configure("unknown", true)).toThrow();
    expect(loads).toEqual(["guardian_angel"]);
    await host.dispose();
    const reopened = createPluginHost([guardianAngel], setupState.environment);
    expect(reopened.entries[0].runtime.state.getState()).toMatchObject({
      enabled: true,
      settings: { links: false, files: true, mode: "best-guess" },
    });
    expect(JSON.stringify([...preferences])).not.toContain("private");
    await reopened.dispose();
    const other = createPluginHost([guardianAngel], setup().environment);
    expect(other.assessments.hasFiles()).toBe(false);
    await other.dispose();
  });

  test("a failed ABI handshake and malformed native output cannot enable previews", async () => {
    for (const override of [
      { load: async () => 23 },
      { execute: async () => "{bad" },
      { execute: async () => JSON.stringify(quiet) },
      {
        execute: async () =>
          JSON.stringify({
            ...quiet,
            detectedType: "image/png",
            reasons: ["fileScript"],
          }),
      },
      {
        execute: async () =>
          JSON.stringify({ level: "high", reasons: ["untrustedText"] }),
      },
      {
        execute: async () => {
          throw new Error("local read failed");
        },
      },
    ]) {
      const { host } = await mount([], setup(override));
      expect(await host.assessments.file(localFile, signal())).toEqual([
        unavailable,
      ]);
      await host.dispose();
    }
  });

  test("multiple providers of the same hook compose and fail independently", async () => {
    const seen: FileSubject[] = [];
    const extra = fixturePlugin("independent", () => ({
      files: {
        async assess(file) {
          seen.push(file);
          return { level: "high", reasons: ["fileScript"] };
        },
      },
      links: {
        async assess() {
          throw new Error("unavailable");
        },
      },
    }));
    const { host, runtime } = await mount([extra]);
    await host.entries[1].runtime.enable(true);
    const reports = await host.assessments.file(localFile, signal());
    expect(reports.map((report) => report.level)).toEqual(["low", "high"]);
    expect(seen).toEqual([localFile]);
    expect(
      (
        await host.assessments.link({ url: "https://example.org" }, signal())
      ).map((report) => report.level),
    ).toEqual(["low", "unknown"]);
    await runtime.enable(false);
    expect(
      (await host.assessments.file(localFile, signal())).map(
        (report) => report.level,
      ),
    ).toEqual(["high"]);
    await host.dispose();
  });

  test("broken discovery or registration cannot suppress unrelated capabilities", async () => {
    const broken = fixturePlugin("broken", () => {
      throw new Error("bind");
    });
    const matcher = fixturePlugin("matcher", () => ({
      messages: {
        prefix: "example:",
        match() {
          throw new Error("bad input");
        },
        render: () => null,
      },
    }));
    const working = fixturePlugin("working", () => ({
      messages: {
        prefix: "example:",
        match: () => [{ id: "one", payload: 4 }],
        render: () => null,
      },
    }));
    const { host } = await mount([broken, matcher, working]);
    expect(host.get("broken")?.runtime.supported).toBe(false);
    expect(
      host.match({ text: "example:4", eligible: true }).map((item) => item.id),
    ).toEqual(["working:one"]);
    expect((await host.assessments.file(localFile, signal()))[0].level).toBe(
      "low",
    );
    await host.dispose();
  });

  test("a cancelled provider cannot pin a file or block the next assessment", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    let acquired = 0;
    const extra = fixturePlugin("slow", () => ({
      files: {
        async assess(_, request) {
          if (++acquired === 1) {
            started.resolve(request);
            return new Promise<never>(() => {});
          }
          return quiet;
        },
      },
    }));
    const { host } = await mount([extra]);
    await host.entries[1].runtime.enable(true);
    const controller = new AbortController();
    let released = false;
    const first = host.assessments.file(
      localFile,
      controller.signal,
      async (consume) => {
        try {
          await consume(localFile);
        } finally {
          released = true;
        }
      },
    );
    const pending = await started.promise;
    const next = host.assessments.file(localFile, signal());
    controller.abort();
    expect(await first).toEqual([unavailable]);
    expect(pending.aborted).toBe(true);
    expect(released).toBe(true);
    expect((await next).map((report) => report.level)).toEqual(["low", "low"]);
    await host.dispose();
  });

  test("disabling or locking during load cannot dispatch to a retired account", async () => {
    const gate = Promise.withResolvers<number>();
    const loading = Promise.withResolvers<void>();
    const { host, calls, listeners, setLive } = await mount(
      [],
      setup({
        load: () => {
          loading.resolve();
          return gate.promise;
        },
      }),
    );
    const check = host.assessments.file(localFile, signal());
    await loading.promise;
    setLive(false);
    host.sync();
    gate.resolve(1);
    expect(await check).toEqual([unavailable]);
    expect(calls).toHaveLength(0);
    await host.dispose();
    expect(listeners.size).toBe(0);
  });

  test("a stalled native handshake cannot consume the next foreground lifetime", async () => {
    const first = Promise.withResolvers<number>();
    const entered = Promise.withResolvers<void>();
    let attempts = 0;
    const { host, setLive, calls, runtime } = await mount(
      [],
      setup({
        async load() {
          if (++attempts > 1) return 1;
          entered.resolve();
          return first.promise;
        },
      }),
    );
    const cancelled = host.assessments.link(
      { url: "https://example.org" },
      signal(),
    );
    await entered.promise;
    setLive(false);
    host.sync();
    expect(await cancelled).toEqual([unavailable]);
    setLive(true);
    host.sync();
    await runtime.refresh();
    expect((await host.assessments.file(localFile, signal()))[0].level).toBe(
      "low",
    );
    expect(attempts).toBe(2);
    first.resolve(0);
    await tick();
    expect(runtime.ready()).toBe(true);
    expect(calls.map((c) => c.kind)).toEqual(["file"]);
    await host.dispose();
  });

  test("a late installation acknowledgement cannot replace the completed state with a spinner", async () => {
    const started = Promise.withResolvers<DeliveryState>();
    let status: DeliveryState = { kind: "notInstalled" };
    const { listeners, environment } = setup({
      status: async () => status,
      install: () => started.promise,
    });
    const host = createPluginHost([guardianAngel], environment);
    const { runtime } = host.entries[0];
    await runtime.refresh();
    const pending = runtime.install();
    status = { kind: "installed" };
    listeners.get("guardian_angel")!();
    await tick();
    started.resolve({
      kind: "installing",
      sessionId: 5,
      received: 0,
      total: 5,
    });
    await pending;
    expect(runtime.state.getState().delivery).toEqual({ kind: "installed" });
    await host.dispose();
  });

  test("separate install events, out-of-order refreshes, cancellation and deferred removal", async () => {
    const { environment, listeners } = setup();
    const waiting = Promise.withResolvers<DeliveryState>();
    const events: string[] = [];
    const native = environment.delivery;
    let status: DeliveryState = { kind: "notInstalled" };
    let stale = false;
    environment.delivery = (id) => ({
      ...native(id)!,
      status: async () =>
        id !== "guardian_angel"
          ? { kind: "installed" }
          : stale
            ? waiting.promise
            : status,
      install: async () => ({
        kind: "installing",
        sessionId: 7,
        received: 1,
        total: 5,
      }),
      cancel: async (n) => {
        events.push(id + ":" + n);
      },
      uninstall: async () => {
        status = { kind: "pendingRemoval" };
      },
    });
    const other = fixturePlugin("another", () => ({}));
    other.descriptor.native = { module: "second", abi: 1 };
    const host = createPluginHost([guardianAngel, other], environment);
    await tick();
    const [first, second] = host.entries.map((entry) => entry.runtime);
    await second.enable(true);
    stale = true;
    const pending = first.refresh();
    await first.install();
    stale = false;
    waiting.resolve({ kind: "failed", errorCode: 2 });
    await pending;
    expect(first.state.getState().delivery?.kind).toBe("installing");
    await first.cancelInstall(7);
    expect(events).toEqual(["guardian_angel:7"]);
    status = { kind: "installed" };
    listeners.get("guardian_angel")!();
    await tick();
    await first.enable(true);
    await first.uninstall();
    expect(first.state.getState()).toMatchObject({
      enabled: false,
      delivery: { kind: "pendingRemoval" },
    });
    expect(second.ready()).toBe(true);
    await host.dispose();
  });

  test("duplicate identities, modules and malformed settings are rejected", () => {
    const { environment } = setup();
    expect(() =>
      createPluginHost([guardianAngel, guardianAngel], environment),
    ).toThrow("duplicate");
    expect(() =>
      createPluginHost(
        [
          guardianAngel,
          {
            ...guardianAngel,
            descriptor: { ...guardianAngel.descriptor, id: "second" },
          },
        ],
        environment,
      ),
    ).toThrow("Duplicate delivery");
    const bad = fixturePlugin("bad", () => ({
      files: { setting: "missing", assess: async () => quiet },
    }));
    expect(() => createPluginHost([bad], environment)).toThrow(
      "InvalidCapability",
    );
  });
});

describe("file offers cooperate through Boop", () => {
  const source: ProviderDownload = {
    kind: "provider",
    provider: "archive",
    version: 2,
    payload: { opaque: "do-not-disclose" },
    total: 85,
    expiresAt: null,
    name: localFile.name,
    type: localFile.type,
  };
  async function fixture(options = setup()) {
    let transfers = 0;
    let leases = 0;
    let releases = 0;
    const transport: DownloadTransport = {
      async transfer() {
        transfers++;
        return "ready";
      },
      async status() {
        return transfers ? "ready" : "unavailable";
      },
      async control() {},
      async open(_source, consume) {
        leases++;
        try {
          await consume(localFile);
        } finally {
          releases++;
        }
      },
    };
    const producer = fixturePlugin("archive", () => ({ downloads: transport }));
    producer.descriptor.provider = { versions: [2], key: () => "entry" };
    const mounted = await mount(
      [
        producer,
        { descriptor: torrents, register: () => ({ downloads: transport }) },
      ],
      options,
    );
    const { host } = mounted;
    await host.entries[1].runtime.enable(true);
    await host.entries[2].runtime.enable(true);
    const downloads = createDownloadManager({
      store: { load: () => [], save() {}, remove() {}, clear() {} },
      transport: downloadTransports(transport, transport, host.transports),
      eligible: options.environment.canAccess,
      authorized: () => true,
      transferAvailable: (source) =>
        source.kind !== "provider" || host.canTransfer(source),
    });
    downloads.start();
    await tick();
    const files = createFileRegistry(host.assessments, downloads);
    return {
      ...mounted,
      downloads,
      files,
      counts: () => ({ transfers, leases, releases }),
    };
  }
  const examples: DownloadSource[] = [
    source,
    {
      ...source,
      kind: "provider",
      provider: "torrents",
      version: 1,
      payload: { torrentId: "a".repeat(40), fileIndex: 0 },
    },
    {
      kind: "http",
      artifact: "blossom",
      name: source.name,
      type: source.type,
      hash: "a".repeat(64),
      total: 85,
      expectedSize: 85,
      urls: ["https://private.example"],
      authors: [],
      expiresAt: null,
    },
    {
      kind: "marmot",
      name: source.name,
      type: source.type,
      sender: "secret",
      target: ["group", "message", "event", 0],
      total: 85,
      expiresAt: null,
    },
  ];
  for (const item of examples)
    test(
      (item.kind === "provider" ? item.provider : item.kind) +
        " metadata → explicit acquisition → verified local check → removal",
      async () => {
        const { host, downloads, files, counts, calls } = await fixture();
        const id = sourceId(item);
        const registration = files.offer(id, item);
        const unsubscribe = registration.subscribe(() => {});
        try {
          await tick();
          expect(downloads.get(id)).toBeUndefined();
          expect(counts()).toEqual({ transfers: 0, leases: 0, releases: 0 });
          expect(calls).toEqual([
            {
              kind: "file",
              mode: "high-confidence",
              name: item.name,
              type: item.type,
            },
          ]);
          expect(registration.snapshot()).toMatchObject({
            status: "checked",
            preview: false,
          });
          downloads.enqueue(item);
          await tick();
          expect(downloads.get(id)?.state).toBe("completed");
          expect(counts()).toEqual({ transfers: 1, leases: 1, releases: 1 });
          expect(registration.snapshot()).toMatchObject({
            status: "checked",
            preview: true,
          });
          expect(calls.at(-1)).toEqual({
            kind: "file",
            mode: "high-confidence",
            ...localFile,
          });
          await downloads.remove(id);
          await tick();
          expect(registration.snapshot().preview).toBe(false);
          expect(counts().transfers).toBe(1);
        } finally {
          unsubscribe();
          await downloads.drain();
          await host.dispose();
        }
      },
    );

  test("independent mechanisms only retire the verdicts that depend on their settings", async () => {
    const { host, runtime, files, downloads, counts } = await fixture();
    const entry = files.offer(sourceId(source), source);
    const stop = entry.subscribe(() => {});
    downloads.enqueue(source);
    await tick();
    const verified = entry.snapshot();
    expect(verified).toMatchObject({
      status: "checked",
      preview: true,
      local: true,
    });
    runtime.configure("links", false);
    host.get("torrents")!.runtime.configure("resolution", "automatic");
    await tick();
    expect(entry.snapshot()).toBe(verified);
    expect(counts().leases).toBe(1);
    runtime.configure("mode", "medium-confidence");
    expect(entry.snapshot().preview).toBe(false);
    await tick();
    expect(counts().leases).toBe(2);
    expect(entry.snapshot().preview).toBe(true);
    stop();
    await downloads.drain();
    await host.dispose();
  });

  test("a rejected type never prevents a transfer, and a policy change immediately retires the verdict", async () => {
    const { host, downloads, files, runtime, counts } = await fixture(
      setup({
        execute: async () =>
          JSON.stringify({ level: "high", reasons: ["fileExtensionMismatch"] }),
      }),
    );
    const entry = files.offer(sourceId(source), source);
    const stop = entry.subscribe(() => {});
    downloads.enqueue(source);
    await tick();
    expect(counts().transfers).toBe(1);
    expect(downloads.get(sourceId(source))?.state).toBe("completed");
    expect(entry.snapshot().preview).toBe(false);
    runtime.configure("files", false);
    expect(entry.snapshot()).toMatchObject({ status: "off", preview: true });
    runtime.configure("files", true);
    expect(entry.snapshot()).toMatchObject({
      status: "checking",
      preview: false,
    });
    await tick();
    expect(entry.snapshot().preview).toBe(false);
    stop();
    await downloads.drain();
    await host.dispose();
  });

  test("an automatic consumer cannot share a manual exception or a stale policy", async () => {
    const { files, runtime, host, downloads } = await fixture(
      setup({
        execute: async () =>
          JSON.stringify({ level: "unknown", reasons: ["fileLowConfidence"] }),
      }),
    );
    expect(await files.mayPreview(localFile, signal())).toBe(false);
    expect(await files.mayPreview(localFile, signal(), async () => true)).toBe(
      true,
    );
    expect(await files.mayPreview(localFile, signal())).toBe(false);
    expect(
      await files.mayPreview(localFile, signal(), async () => {
        runtime.configure("mode", "best-guess");
        return true;
      }),
    ).toBe(false);
    const aborted = new AbortController();
    aborted.abort();
    expect(
      await files.mayPreview(localFile, aborted.signal, async () => true),
    ).toBe(false);
    await downloads.drain();
    await host.dispose();
  });

  test("queued checks never acquire revoked leases; lock discards late success", async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { host, files, downloads, setLive } = await fixture();
    let queuedReads = 0;
    const first = files.present(localFile, async (consume) => {
      started.resolve();
      await release.promise;
      await consume(localFile);
    });
    const second = files.present(localFile, async () => {
      queuedReads++;
    });
    const stop = first.subscribe(() => {});
    await started.promise;
    const cancel = second.subscribe(() => {});
    cancel();
    setLive(false);
    host.sync();
    release.resolve();
    await tick();
    expect(first.snapshot().preview).toBe(false);
    expect(queuedReads).toBe(0);
    stop();
    await downloads.drain();
    await host.dispose();
  });
});
