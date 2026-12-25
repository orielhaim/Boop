import { type EventSubscription, requireOptionalNativeModule } from "expo";
import { z } from "zod";

const state = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("notInstalled") }),
  z.object({
    kind: z.literal("installing"),
    sessionId: z.number().int().nonnegative(),
    received: z.number().nonnegative(),
    total: z.number().nonnegative(),
  }),
  z.object({
    kind: z.literal("confirmation"),
    sessionId: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal("installed") }),
  z.object({ kind: z.literal("failed"), errorCode: z.number().int() }),
  z.object({ kind: z.literal("pendingRemoval") }),
]);

export type DeliveryState = z.infer<typeof state>;

type NativeDelivery = {
  status(module: string): Promise<unknown>;
  install(module: string): Promise<unknown>;
  cancel(module: string, session: number): Promise<void>;
  confirm(module: string, session: number): Promise<boolean>;
  uninstall(module: string): Promise<void>;
  load(module: string): Promise<number>;
  release(module: string, scope: string): Promise<void>;
  execute(module: string, scope: string, request: string): Promise<string>;
  openStream?(
    module: string,
    scope: string,
    request: string,
    size: number,
  ): Promise<string | null>;
  closeStream?(module: string, scope: string, uri: string): Promise<void>;
  addListener(
    event: "onDeliveryChanged",
    listener: (event: { module: string }) => void,
  ): EventSubscription;
};

const native =
  requireOptionalNativeModule<NativeDelivery>("BoopPluginDelivery");

// Only the composition root can select a feature or an account. A plugin receives
// an already-scoped handle, never the native module or another plugin's events.
export function pluginDelivery(module: string, scope: string) {
  if (!native) return null;
  return {
    status: async () => state.parse(await native.status(module)),
    install: async () => state.parse(await native.install(module)),
    cancel: (session: number) => native.cancel(module, session),
    confirm: (session: number) => native.confirm(module, session),
    uninstall: () => native.uninstall(module),
    load: () => native.load(module),
    release: () => native.release(module, scope),
    execute: (request: string) => native.execute(module, scope, request),
    ...(native.openStream && native.closeStream
      ? {
          openStream: (request: string, size: number) =>
            native.openStream?.(module, scope, request, size),
          closeStream: (uri: string) =>
            native.closeStream?.(module, scope, uri),
        }
      : {}),
    subscribe(listener: () => void) {
      const subscription = native.addListener("onDeliveryChanged", (event) => {
        if (event.module === module) listener();
      });
      return () => subscription.remove();
    },
  };
}
export type PluginDelivery = NonNullable<ReturnType<typeof pluginDelivery>>;
