import { describe, expect, test } from "bun:test";
import { createDeviceController } from "../src/core/marmot/device-controller";
import {
  linkedDeviceSchema,
  unrecognizedSignInSchema,
} from "../src/core/marmot/device-contract";
import type { DeviceEventKind } from "../src/core/marmot/native";

type Source = Parameters<typeof createDeviceController>[0]["source"];

function pending<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

async function drain() {
  for (let turn = 0; turn < 32; turn++) await Promise.resolve();
}

const pairing = {
  newDevice: null,
  prompts: [],
  moves: [],
  deviceGroupStalled: false,
  chatProgress: [],
};
const owner = "a".repeat(64);

function row(hex: string, current = false) {
  return linkedDeviceSchema.parse({
    slotIdHex: hex.repeat(64),
    isThisDevice: current,
    label: hex,
    client: "Boop",
    platform: "android",
    linkedAt: 1,
    linkedBySlotIdHex: null,
    status: { kind: "active" },
    addToAllChats: true,
    bringHistory: true,
    keepWhileInactive: false,
    lastActiveAt: null,
    inactive: false,
    removalPending: false,
  });
}

function fixture() {
  const observers: {
    account: string;
    receive: (kind: DeviceEventKind) => void;
    closed: boolean;
    ready: ReturnType<typeof pending<void>>;
  }[] = [];
  const source: Source = {
    observe(account, receive) {
      const opened = {
        account,
        receive,
        closed: false,
        ready: pending<void>(),
      };
      observers.push(opened);
      return {
        ready: opened.ready.promise,
        close() {
          opened.closed = true;
        },
      };
    },
    linkedDevices: async () => [],
    accountIsUnlinked: async () => false,
    deviceLinkSnapshot: async () => pairing,
    deviceLinkActivity: async () => [],
    deviceSecurityStatus: async () => ({
      deviceGroup: null,
      accountPqKeyHashHex: null,
      keyPackageSlots: [],
    }),
    peerPqKeyAlerts: async () => [],
    confirmPeerPqKey: async () => {},
    dismissPeerPqKeyAlert: async () => {},
    startDeviceLink: async () => pairing,
    cancelDeviceLink: async () => pairing,
    confirmDeviceLinkMatch: async () => pairing,
    reportDeviceLinkMismatch: async () => pairing,
    linkDevice: async () => pairing,
    declineDeviceLink: async () => pairing,
    reportDeviceLinkPromptMismatch: async () => pairing,
    renameLinkedDevice: async () => {},
    updateLinkedDeviceSettings: async () => {},
    removeLinkedDevice: async () => {},
    unrecognizedSignIns: async () => [],
    checkSignIns: async () => [],
    answerSignIn: async () => {},
    compromiseWarning: async () => [],
    dismissCompromiseWarning: async () => {},
    startFresh: async () => {},
    startedFresh: async () => false,
    chatHistoryImports: async () => [],
    dismissHistoryNotice: async () => true,
    accountRecoveryStatus: async () => ({
      catchingUpGroupIdsHex: [],
      inboxCatchingUp: false,
      notices: [],
    }),
    keyPackageRefreshOverdue: async () => false,
    removedDeviceLeftoverChats: async () => 0,
    chatsClosedToLinkedDevices: async () => [],
    resetDeviceGroupForRepair: async () => pairing,
    rotateKeyPackage: async () => {},
    dismissDeviceGroupMoveSibling: async () => pairing,
    accountDevicesActivation: async () => ({
      activation: "eligible",
      ownAccount: null,
      blockingAccounts: [],
    }),
    enableAccountDevices: async () => {},
  };
  let allowed = true;
  let networkAllowed = true;
  let refreshAllowed = true;
  let unlinks = 0;
  const controller = createDeviceController({
    account: owner,
    source,
    canAct: () => allowed,
    canSynchronize: () => networkAllowed,
    canRefresh: () => refreshAllowed,
    onUnlinked: () => unlinks++,
  });
  return {
    controller,
    observers,
    source,
    allow: (next: boolean) => {
      allowed = next;
    },
    allowNetwork: (next: boolean) => {
      networkAllowed = next;
    },
    allowRefresh: (next: boolean) => {
      refreshAllowed = next;
    },
    unlinks: () => unlinks,
  };
}

describe("MDK device controller", () => {
  test("peer key decisions recheck the exact currently observed hash", async () => {
    const { controller, source, observers } = fixture();
    const peer = "b".repeat(64);
    const observed = "c".repeat(64);
    const accepted: string[] = [];
    source.peerPqKeyAlerts = async () => [
      {
        accountIdHex: peer,
        observedPqKeyHashHex: observed,
        pinnedPqKeyHashHex: "d".repeat(64),
        groupIdHex: null,
        leafIndex: null,
        source: "keyPackage",
        firstSeenAt: 1,
      },
    ];
    source.confirmPeerPqKey = async (_account, _peer, hash) => {
      accepted.push(hash);
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      await expect(
        controller.decidePeerKey(peer, "e".repeat(64), true),
      ).rejects.toThrow("PeerPqKeyAlertChanged");
      expect(accepted).toEqual([]);
      await controller.decidePeerKey(peer, observed, true);
      expect(accepted).toEqual([observed]);
    } finally {
      controller.stop();
    }
  });

  test("a missing peer key cannot be accepted as a trusted key", async () => {
    const { controller, source, observers } = fixture();
    const peer = "f".repeat(64);
    source.peerPqKeyAlerts = async () => [
      {
        accountIdHex: peer,
        observedPqKeyHashHex: null,
        pinnedPqKeyHashHex: "e".repeat(64),
        groupIdHex: null,
        leafIndex: null,
        source: "keyPackage",
        firstSeenAt: 1,
      },
    ];
    let dismissals = 0;
    source.dismissPeerPqKeyAlert = async () => {
      dismissals++;
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      await expect(controller.decidePeerKey(peer, null, true)).rejects.toThrow(
        "PeerPqKeyMissing",
      );
      expect(dismissals).toBe(0);
      await controller.decidePeerKey(peer, null, false);
      expect(dismissals).toBe(1);
    } finally {
      controller.stop();
    }
  });

  test("refreshes link activity and peer key alerts from their account events", async () => {
    const { controller, source, observers } = fixture();
    let activityReads = 0;
    let alertReads = 0;
    source.deviceLinkActivity = async () => {
      activityReads++;
      return [];
    };
    source.peerPqKeyAlerts = async () => {
      alertReads++;
      return [];
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      expect(activityReads).toBe(0);
      expect(alertReads).toBe(1);
      const close = controller.observeDetails();
      await drain();
      expect(activityReads).toBe(1);
      observers[0]?.receive("deviceLinkActivityChanged");
      observers[0]?.receive("peerPqKeyAlertsChanged");
      await drain();
      expect(activityReads).toBe(2);
      expect(alertReads).toBe(2);
      close();
    } finally {
      controller.stop();
    }
  });

  test("chat notices share recovery reads with Devices and refresh after stale dismissal", async () => {
    const { controller, source, observers } = fixture();
    const firstId = "ab".repeat(24);
    const replacement = "cd".repeat(24);
    let current = firstId;
    let reads = 0;
    source.accountRecoveryStatus = async () => {
      reads++;
      return {
        catchingUpGroupIdsHex: [],
        inboxCatchingUp: false,
        notices: [
          {
            noticeId: current,
            cause: "deliveryLoss",
            groupIdHex: null,
            parkedAtMs: null,
          },
        ],
      };
    };
    source.dismissHistoryNotice = async (_account, id) => {
      expect(id).toBe(firstId);
      current = replacement;
      return false;
    };
    controller.start();
    const release = controller.observeHistory();
    try {
      observers[0]?.ready.resolve();
      await drain();
      expect(reads).toBe(1);
      expect(controller.getState().projections.history).toBeUndefined();
      const stop = controller.observeDetails();
      await drain();
      expect(reads).toBe(1);
      stop();
      await controller.dismissHistoryNotice(firstId);
      await drain();
      expect(
        controller.getState().projections.recovery?.notices[0]?.noticeId,
      ).toBe(replacement);
      expect(reads).toBe(2);
      release();
      observers[0]?.receive("recoveryStatusChanged");
      await drain();
      expect(reads).toBe(2);
    } finally {
      release();
      controller.stop();
    }
  });

  test("a slow roster does not hold security warnings or start detail reads at login", async () => {
    const { controller, observers, source } = fixture();
    const roster = pending<Awaited<ReturnType<Source["linkedDevices"]>>>();
    source.linkedDevices = () => roster.promise;
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      expect(Object.keys(controller.getState().projections).sort()).toEqual([
        "pairing",
        "peerKeyAlerts",
        "signIns",
        "startedFresh",
        "warnings",
      ]);
      observers[0]?.receive("chatHistoryImportsChanged");
      await drain();
      expect(controller.getState().projections.history).toBeUndefined();
      roster.resolve([]);
      await drain();
      expect(Object.keys(controller.getState().projections)).toHaveLength(6);
      const close = controller.observeDetails();
      await drain();
      expect(Object.keys(controller.getState().projections)).toHaveLength(13);
      close();
    } finally {
      controller.stop();
    }
  });

  test("detail screens share reads and discard results that arrive after the last blur", async () => {
    const { controller, observers, source } = fixture();
    const first =
      pending<Awaited<ReturnType<Source["chatsClosedToLinkedDevices"]>>>();
    let reads = 0;
    source.chatsClosedToLinkedDevices = () =>
      ++reads === 1 ? first.promise : Promise.resolve([]);
    controller.start();
    try {
      observers[0]?.ready.resolve();
      const close1 = controller.observeDetails();
      await drain();
      const close2 = controller.observeDetails();
      close1();
      close1();
      await drain();
      expect(reads).toBe(1);
      expect(controller.getState().projections.recovery).toBeDefined();
      close2();
      observers[0]?.receive("deviceLinkChanged");
      first.resolve([
        {
          groupIdHex: "ff",
          reason: "deviceLimitReached",
          activation: "alreadyEnabled",
        },
      ]);
      await drain();
      expect(reads).toBe(1);
      expect(controller.getState().projections.closedChats).toBeUndefined();
      const close3 = controller.observeDetails();
      await drain();
      expect(reads).toBe(2);
      expect(controller.getState().projections.closedChats).toEqual([]);
      close3();
    } finally {
      controller.stop();
    }
  });

  test("messaging startup defers background device reads while explicit security checks stay available", async () => {
    const { controller, observers, source, allowRefresh } = fixture();
    let reads = 0;
    source.linkedDevices = async () => {
      reads++;
      return [];
    };
    allowRefresh(false);
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      expect(reads).toBe(0);
      await controller.checkSignIns();
      expect(controller.getState().discovery).toBe("checked");
      allowRefresh(true);
      controller.reconnect();
      await drain();
      expect(reads).toBe(1);
    } finally {
      controller.stop();
    }
  });

  test("foreground resume refreshes invalidated device data without replaying every read", async () => {
    const { controller, observers, source, allow } = fixture();
    const reads: string[] = [];
    source.linkedDevices = async () => {
      reads.push("roster");
      return [];
    };
    source.unrecognizedSignIns = async () => {
      reads.push("sign-ins");
      return [];
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      expect(reads).toEqual(["roster", "sign-ins"]);
      allow(false);
      controller.suspend();
      observers[0]?.receive("unrecognizedSignInsChanged");
      await drain();
      allow(true);
      controller.reconnect();
      await drain();
      expect(reads).toEqual(["roster", "sign-ins", "sign-ins"]);
    } finally {
      controller.stop();
    }
  });

  test("resume waits for an interrupted device read before attempting its replacement", async () => {
    const { controller, observers, source, allow } = fixture();
    const previous =
      Promise.withResolvers<Awaited<ReturnType<Source["linkedDevices"]>>>();
    let reads = 0;
    source.linkedDevices = () =>
      ++reads === 1 ? previous.promise : Promise.resolve([]);
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      expect(reads).toBe(1);
      allow(false);
      controller.suspend();
      allow(true);
      controller.reconnect();
      await drain();
      expect(reads).toBe(1);
      previous.resolve([row("b", false)]);
      await drain();
      expect(reads).toBe(2);
      expect(controller.getState().projections.roster).toEqual([]);
    } finally {
      controller.stop();
    }
  });

  test("a reconnect checks durable unlink even when the event was missed", async () => {
    const { controller, observers, source, unlinks, allow } = fixture();
    allow(false);
    source.accountIsUnlinked = async () => true;
    controller.start();
    observers[0]?.ready.resolve();
    await drain();
    controller.reconnect();
    await drain();
    expect(unlinks()).toBe(1);
    expect(controller.getState().connection).toBe("unlinked");
  });

  test("disconnecting Chats blocks worker reads and commands while leaving unlink observation active", async () => {
    const { controller, observers, source, allowNetwork, unlinks } = fixture();
    let reads = 0;
    source.linkedDevices = async () => {
      reads++;
      return [];
    };
    allowNetwork(false);
    controller.start();
    observers[0]?.ready.resolve();
    await drain();
    expect(reads).toBe(0);
    await expect(controller.checkSignIns()).rejects.toThrow("AccountClosed");
    observers[0]?.receive("deviceUnlinked");
    expect(unlinks()).toBe(1);
  });

  test("a stale sign-in decision cannot reject an existing linked-elsewhere result", async () => {
    const { controller, observers, source } = fixture();
    const signIn = unrecognizedSignInSchema.parse({
      slotIdHex: "c".repeat(64),
      appearedAt: 1,
      lastSeenAt: 1,
      client: "Boop",
      beforeThisDevice: true,
      signedIn: true,
      state: { kind: "linkedElsewhere" },
      previouslyLinkedHere: false,
      otherPqKey: false,
      linkedBySlotIdHex: null,
    });
    source.unrecognizedSignIns = async () => [signIn];
    const responses: string[] = [];
    source.answerSignIn = async (_account, _slot, response) => {
      responses.push(response);
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await expect(
        controller.answerSignIn(signIn.slotIdHex, "reject"),
      ).rejects.toThrow("SignInChanged");
      await controller.answerSignIn(signIn.slotIdHex, "dismiss");
      expect(responses).toEqual(["dismiss"]);
    } finally {
      controller.stop();
    }
  });

  test("setting patches leave omitted roster fields untouched", async () => {
    const { controller, observers, source } = fixture();
    const slot = row("b", true).slotIdHex;
    const settings: Parameters<Source["updateLinkedDeviceSettings"]>[] = [];
    source.updateLinkedDeviceSettings = async (...args) => {
      settings.push(args);
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await controller.updateDevice(slot, { bringHistory: false });
      expect(settings).toEqual([[owner, slot, null, false, null]]);
    } finally {
      controller.stop();
    }
  });

  test("subscribes before initial reads and drains duplicate invalidations through one following read", async () => {
    const { controller, observers, source } = fixture();
    const first = pending<Awaited<ReturnType<Source["linkedDevices"]>>>();
    const roster = [row("b", true), row("c")];
    let reads = 0;
    source.linkedDevices = async () => (++reads === 1 ? first.promise : roster);
    controller.start();
    try {
      expect(observers[0]?.account).toBe(owner);
      expect(reads).toBe(0);
      observers[0]?.ready.resolve();
      await drain();
      expect(reads).toBe(1);
      observers[0]?.receive("linkedDevicesChanged");
      observers[0]?.receive("linkedDevicesChanged");
      first.resolve([]);
      await drain();
      expect(reads).toBe(2);
      expect(controller.getState().projections.roster).toEqual(roster);
    } finally {
      controller.stop();
    }
  });

  test("an empty native roster is distinct from unreadable state", async () => {
    const { controller, observers } = fixture();
    controller.start();
    try {
      expect(controller.getState().projections.roster).toBeUndefined();
      observers[0]?.ready.resolve();
      await drain();
      expect(controller.getState().projections.roster).toEqual([]);
    } finally {
      controller.stop();
    }
  });

  test("reconnects after termination and ignores old stream callbacks and reads", async () => {
    const { controller, observers, source, unlinks } = fixture();
    const old = pending<Awaited<ReturnType<Source["linkedDevices"]>>>();
    let reads = 0;
    source.linkedDevices = async () =>
      ++reads === 1 ? old.promise : [row("b", true)];
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      observers[0]?.receive("ended");
      expect(observers[0]?.closed).toBe(true);
      expect(controller.getState().connection).toBe("reconnecting");
      controller.reconnect();
      observers[1]?.ready.resolve();
      await drain();
      old.resolve([row("c")]);
      observers[0]?.receive("deviceUnlinked");
      await drain();
      expect(controller.getState().projections.roster?.[0]?.label).toBe("b");
      expect(unlinks()).toBe(0);
    } finally {
      controller.stop();
    }
  });

  test("unlink revokes synchronously while locked and rejects late commands", async () => {
    const { controller, observers, source, allow, unlinks } = fixture();
    const link = pending<typeof pairing>();
    source.startDeviceLink = () => link.promise;
    controller.start();
    observers[0]?.ready.resolve();
    await drain();
    const action = controller.startLink();
    const result = action.catch((error: unknown) => error);
    allow(false);
    controller.suspend();
    observers[0]?.receive("deviceUnlinked");
    observers[0]?.receive("deviceUnlinked");
    expect(controller.getState().connection).toBe("unlinked");
    expect(controller.getState().projections).toEqual({});
    expect(unlinks()).toBe(1);
    link.resolve(pairing);
    expect(await result).toEqual(new Error("AccountClosed"));
  });

  test("App Lock invalidates admitted command presentation even after unlock", async () => {
    const { controller, observers, source, allow } = fixture();
    const discovery = pending<[]>();
    source.checkSignIns = () => discovery.promise;
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      const result = controller.checkSignIns().catch((error: unknown) => error);
      allow(false);
      controller.suspend();
      allow(true);
      controller.reconnect();
      discovery.resolve([]);
      expect(await result).toEqual(new Error("AccountClosed"));
      expect(controller.getState().discovery).toBe("unchecked");
    } finally {
      controller.stop();
    }
  });

  test("failed discovery stays distinct from a successful empty relay check", async () => {
    const { controller, observers, source } = fixture();
    source.checkSignIns = async () => {
      throw new Error("relay unavailable");
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await expect(controller.checkSignIns()).rejects.toThrow(
        "relay unavailable",
      );
      expect(controller.getState().discovery).toBe("failed");
      source.checkSignIns = async () => [];
      await expect(controller.checkSignIns()).resolves.toEqual([]);
      expect(controller.getState().discovery).toBe("checked");
    } finally {
      controller.stop();
    }
  });

  test("bulk removal tracks failure and native pending, and never includes self or newly found rows", async () => {
    const { controller, observers, source } = fixture();
    const [current, first, second, added] = [
      row("b", true),
      row("c"),
      row("d"),
      row("e"),
    ];
    let roster = [current, first, second, added];
    const calls: string[] = [];
    source.linkedDevices = async () => roster;
    source.removeLinkedDevice = async (_, slot) => {
      calls.push(slot);
      if (slot === first.slotIdHex) throw new Error("device_group_busy");
      roster = roster.map((device) =>
        device.slotIdHex === slot
          ? { ...device, removalPending: true }
          : device,
      );
    };
    controller.start();
    try {
      observers[0]?.ready.resolve();
      await drain();
      await controller.removeDevices([
        current.slotIdHex,
        first.slotIdHex,
        second.slotIdHex,
      ]);
      await drain();
      expect(calls).toEqual([first.slotIdHex, second.slotIdHex]);
      expect(controller.getState().removals.get(first.slotIdHex)).toBe(
        "failed",
      );
      expect(controller.getState().removals.get(second.slotIdHex)).toBe(
        "pending",
      );
      roster = roster.filter(({ slotIdHex }) => slotIdHex !== second.slotIdHex);
      observers[0]?.receive("linkedDevicesChanged");
      await drain();
      expect(controller.getState().removals.get(second.slotIdHex)).toBe(
        "removed",
      );
    } finally {
      controller.stop();
    }
  });
});
