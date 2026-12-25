import { createStore } from "zustand/vanilla";
import type {
  Plugin,
  PluginCapabilities,
  PluginDescriptor,
  PluginSetting,
} from "./contracts";
import type { DeliveryState, PluginDelivery } from "./delivery";

export type PluginEnvironment = {
  delivery(module: string): PluginDelivery | null;
  canAccess(): boolean;
  canRunInBackground(): boolean;
  readPreference(key: string): string | null;
  writePreference(key: string, value: string): void;
  pauseDownloads(provider: string): Promise<void>;
  changed(setting?: string): void;
};

type Snapshot = {
  enabled: boolean;
  delivery?: DeliveryState;
  initialized: boolean;
  loadFailed: boolean;
  settings: Readonly<Record<string, string | boolean>>;
};

function valid(setting: PluginSetting, value: unknown) {
  return setting.kind === "toggle"
    ? typeof value === "boolean"
    : setting.options.some((option) => option.value === value);
}

function initialSettings(descriptor: PluginDescriptor, env: PluginEnvironment) {
  return Object.fromEntries(
    Object.entries(descriptor.settings).map(([id, setting]) => {
      if (
        !valid(setting, setting.default) ||
        (setting.requires &&
          descriptor.settings[setting.requires]?.kind !== "toggle")
      )
        throw new Error("InvalidPluginSetting");
      const raw = env.readPreference(
        setting.preference ?? `plugin.${descriptor.id}.${id}`,
      );
      const stored =
        setting.kind === "toggle" && (raw === "true" || raw === "false")
          ? raw === "true"
          : raw;
      return [
        id,
        stored !== null && valid(setting, stored) ? stored : setting.default,
      ];
    }),
  );
}

export type PluginRuntime = ReturnType<typeof createRuntime>;

// Advisory work must not hold a media lease or a context menu indefinitely.
// Even a provider ignoring cancellation cannot publish after retirement.
async function bounded<T>(
  timeout: number,
  signals: AbortSignal[],
  work: (signal: AbortSignal) => Promise<T>,
) {
  for (const signal of signals) signal.throwIfAborted();
  const controller = new AbortController();
  const cancelled = Promise.withResolvers<never>();
  const abort = () => {
    cancelled.reject(new Error("PluginCancelled"));
    controller.abort();
  };
  for (const signal of signals)
    signal.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(abort, timeout);
  try {
    return await Promise.race([work(controller.signal), cancelled.promise]);
  } finally {
    clearTimeout(timer);
    for (const signal of signals) signal.removeEventListener("abort", abort);
  }
}

// One lifetime per enabled feature and protected account. Native initialization
// is lazy. Even a command awaiting the ABI handshake belongs to this lifetime.
function createRuntime(
  descriptor: PluginDescriptor,
  env: PluginEnvironment,
  hooks: () => PluginCapabilities,
) {
  const { id, native } = descriptor;
  const delivery = native ? env.delivery(native.module) : null;
  const enabledKey = descriptor.enabledPreference ?? `plugin.${id}.enabled`;
  let supported = !native || !!delivery;
  const state = createStore<Snapshot>(() => ({
    enabled: env.readPreference(enabledKey) === "true",
    delivery: native ? undefined : { kind: "installed" },
    initialized: !native,
    loadFailed: false,
    settings: initialSettings(descriptor, env),
  }));
  let disposed = false;
  let access = env.canAccess();
  let revision = 0;
  let generation = new AbortController();
  let loading: Promise<void> | undefined;
  let lifetime: AbortController | undefined;
  let stopping: Promise<void> | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const pending = new Set<Promise<unknown>>();
  const leases = new Set<symbol>();

  function enabled(setting?: string) {
    const snapshot = state.getState();
    return (
      !disposed &&
      supported &&
      snapshot.enabled &&
      snapshot.delivery?.kind !== "notInstalled" &&
      snapshot.delivery?.kind !== "pendingRemoval" &&
      (!setting || snapshot.settings[setting] === true)
    );
  }
  function ready() {
    const snapshot = state.getState();
    return (
      enabled() &&
      !snapshot.loadFailed &&
      snapshot.delivery?.kind === "installed"
    );
  }
  const allowed = () => ready() && env.canAccess();
  const background = () =>
    ready() && !!hooks().downloads?.allowBackground && env.canRunInBackground();

  function suspend() {
    if (stopping) return stopping;
    clearTimeout(idle);
    const current = lifetime;
    const initialized = state.getState().initialized;
    lifetime = undefined;
    const retired = generation;
    const handshake = loading;
    generation = new AbortController();
    loading = undefined;
    leases.clear();
    const drain = async () => {
      try {
        await hooks().onSuspend?.();
      } finally {
        await Promise.allSettled([handshake, ...pending]);
        if (current && delivery && initialized)
          await bounded(5_000, [], delivery.release).catch(() => undefined);
      }
    };
    stopping = Promise.resolve()
      .then(drain)
      .finally(() => {
        stopping = undefined;
      });
    current?.abort();
    retired.abort();
    return stopping;
  }

  function scheduleIdle() {
    clearTimeout(idle);
    if (!disposed && lifetime && !pending.size && !leases.size)
      idle = setTimeout(() => void suspend(), 10_000);
  }

  // Reserve the revision before dispatch. Play may emit the final state
  // before its startInstall promise resolves with a session ID.
  async function updateDelivery(operation: "status" | "install") {
    if (!delivery || disposed) return;
    const token = ++revision;
    const result = await delivery[operation]().catch(
      () => ({ kind: "failed", errorCode: 0 }) satisfies DeliveryState,
    );
    if (disposed || token !== revision) return;
    const previous = state.getState().delivery?.kind;
    const closing =
      result.kind !== "installed" && (lifetime || loading)
        ? suspend()
        : undefined;
    state.setState({
      delivery: result,
      ...(result.kind !== "installed" || previous !== "installed"
        ? { initialized: false, loadFailed: false }
        : {}),
    });
    if (previous === result.kind) return;
    env.changed();
    await closing;
  }
  const refresh = () => updateDelivery("status");

  async function load() {
    if (!native || !delivery || state.getState().initialized) return;
    if (loading) return loading;
    const token = generation;
    loading = (async () => {
      try {
        const version = await bounded(10_000, [token.signal], () =>
          delivery.load(),
        );
        if (version !== native.abi) throw new Error("PluginAbiMismatch");
        if (token === generation && !disposed)
          state.setState({ initialized: true, loadFailed: false });
      } catch {
        if (token === generation && !disposed) {
          state.setState({ initialized: false, loadFailed: true });
          env.changed();
        }
        throw new Error("PluginLoadFailed");
      }
    })().finally(() => {
      if (token === generation) loading = undefined;
    });
    return loading;
  }

  async function run<T>(
    signal: AbortSignal,
    work: (lifetime: AbortSignal) => Promise<T>,
    timeout?: number,
  ): Promise<T> {
    signal.throwIfAborted();
    if (stopping) await stopping;
    if (!allowed()) throw new Error("PluginUnavailable");
    clearTimeout(idle);
    const session = (lifetime ??= new AbortController());
    const execute = async (lifetime: AbortSignal) => {
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      await load();
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      if (!allowed()) throw new Error("PluginUnavailable");
      const value = await work(lifetime);
      lifetime.throwIfAborted();
      return value;
    };
    const task = Promise.resolve().then(() =>
      timeout
        ? bounded(timeout, [signal, session.signal], execute)
        : execute(session.signal),
    );
    pending.add(task);
    try {
      return await task;
    } finally {
      pending.delete(task);
      scheduleIdle();
    }
  }

  function checkAccess() {
    if (disposed || !env.canAccess() || !supported)
      throw new Error("PluginUnavailable");
  }
  async function enable(value: boolean) {
    checkAccess();
    if (value && state.getState().delivery?.kind !== "installed")
      throw new Error("PluginUnavailable");
    env.writePreference(enabledKey, String(value));
    state.setState({ enabled: value });
    env.changed();
    if (!value)
      await Promise.all([
        suspend(),
        descriptor.provider && env.pauseDownloads(id),
      ]);
  }

  const unsubscribe = delivery?.subscribe(() => void refresh());
  void refresh();

  return {
    descriptor,
    delivery,
    state,
    get supported() {
      return supported;
    },
    enabled,
    ready,
    allowed,
    background,
    run,
    refresh,
    enable,
    unavailable() {
      supported = false;
      state.setState({ loadFailed: true });
      void this.dispose();
    },
    active: () => !!lifetime && !stopping && !disposed,
    retain() {
      if (!lifetime || !allowed()) throw new Error("PluginUnavailable");
      clearTimeout(idle);
      const lease = Symbol();
      leases.add(lease);
      return () => {
        if (leases.delete(lease)) scheduleIdle();
      };
    },
    configure(key: string, value: string | boolean) {
      checkAccess();
      const setting = Object.hasOwn(descriptor.settings, key)
        ? descriptor.settings[key]
        : undefined;
      if (!setting || !valid(setting, value))
        throw new Error("InvalidPluginSetting");
      if (state.getState().settings[key] === value) return;
      env.writePreference(
        setting.preference ?? `plugin.${id}.${key}`,
        String(value),
      );
      state.setState(({ settings }) => ({
        settings: { ...settings, [key]: value },
      }));
      env.changed(setting.requires ?? key);
    },
    async install() {
      checkAccess();
      if (!delivery) return;
      if (state.getState().enabled) await enable(false);
      checkAccess();
      await updateDelivery("install");
    },
    async cancelInstall(session: number) {
      checkAccess();
      await delivery?.cancel(session);
      await refresh();
    },
    async confirmInstall(session: number) {
      checkAccess();
      if (!(await delivery?.confirm(session)))
        throw new Error("ConfirmationUnavailable");
    },
    async retryLoad() {
      checkAccess();
      if (stopping) await stopping;
      if (state.getState().delivery?.kind !== "installed") return;
      await load();
      env.changed();
    },
    async uninstall() {
      checkAccess();
      if (!delivery) return;
      await enable(false);
      checkAccess();
      await delivery.uninstall();
      await refresh();
    },
    sync() {
      if (disposed) return;
      const previous = access;
      access = env.canAccess();
      if (!access) {
        hooks().onAccessLost?.();
        if (!background() && (lifetime || loading)) void suspend();
      } else if (!previous) void refresh();
    },
    async dispose() {
      if (disposed) return stopping;
      disposed = true;
      unsubscribe?.();
      await suspend();
      hooks().onDispose?.();
    },
  };
}

export function registerPlugin(
  { descriptor, register }: Plugin,
  env: PluginEnvironment,
) {
  let capabilities: PluginCapabilities = {};
  const runtime = createRuntime(descriptor, env, () => capabilities);
  try {
    try {
      capabilities = register(runtime);
    } catch {
      runtime.unavailable();
      return { runtime, capabilities };
    }
    if (!!capabilities.downloads !== !!descriptor.provider)
      throw new Error("MissingDownloadRegistration");
    for (const contribution of [capabilities.files, capabilities.links]) {
      if (
        contribution?.setting &&
        descriptor.settings[contribution.setting]?.kind !== "toggle"
      )
        throw new Error("InvalidCapabilitySetting");
    }
    return { runtime, capabilities };
  } catch (error) {
    void runtime.dispose();
    throw error;
  }
}
export type RegisteredPlugin = ReturnType<typeof registerPlugin>;
