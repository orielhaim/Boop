import { expect, test } from "bun:test";
import { StackRouter } from "../node_modules/expo-router/build/react-navigation/routers/StackRouter";
import { isActionHandled } from "../node_modules/expo-router/build/react-navigation/routers/utils";
import { getInitialDestinationMeasurementSignal } from "../node_modules/react-native-screen-transitions/src/components/boundary/utils/destination-signals";
import { buildBlankStackState } from "../node_modules/react-native-screen-transitions/src/navigators/blank-stack/state/helpers/build-blank-stack-state";
import { deriveBlankStackState } from "../node_modules/react-native-screen-transitions/src/navigators/blank-stack/state/helpers/derive-blank-stack-state";
import { deriveDescriptorDerivations } from "../node_modules/react-native-screen-transitions/src/providers/builder/helpers/derive-descriptor-derivations";
import { chatStackRouter } from "../src/components/navigation/chat-stack-router";

test("a committed pop hands input to the inbox while the old chat finishes sliding away", () => {
  const tabs = { key: "tabs", name: "(tabs)" };
  const chat = { key: "chat", name: "chat/[key]" };
  const routes = [tabs, chat];
  const descriptor = { options: {}, render: () => null };
  const descriptors = { tabs: descriptor, chat: descriptor };
  function activities(committed: boolean) {
    const state = {
      key: "messenger",
      routes: committed ? [tabs] : routes,
      index: committed ? 0 : 1,
    };
    return buildBlankStackState({
      props: {
        state,
        navigation: { getState: () => state, dispatch() {} },
        descriptors,
      },
      routes,
      descriptors,
      closingRouteKeys: new Set([chat.key]),
    }).scenes.map((scene) => scene.activity);
  }
  // A gesture can still cancel before the navigator commits its pop.
  expect(activities(false)).toEqual(["inert", "closing"]);
  expect(activities(true)).toEqual(["active", "closing"]);
});

test("back gestures follow the stack's first route even for a preloaded chat", () => {
  const descriptor = (key: string) => ({
    route: { key, name: key },
    navigation: {
      getState() {
        throw new Error("Render must use the subscribed stack snapshot");
      },
      dispatch() {},
    },
    options: {},
  });
  const tabs = descriptor("tabs");
  const chat = descriptor("chat");
  const preloaded = { firstRouteKey: tabs.route.key, current: chat };
  expect(deriveDescriptorDerivations(preloaded).isFirstKey).toBeFalse();
  expect(
    deriveDescriptorDerivations({ ...preloaded, previous: tabs }),
  ).toMatchObject({ isFirstKey: false, previousScreenKey: "tabs" });
  expect(
    deriveDescriptorDerivations({ ...preloaded, firstRouteKey: chat.route.key })
      .isFirstKey,
  ).toBeTrue();
});

function messengerRouter() {
  const router = StackRouter({ initialRouteName: "(tabs)" });
  const config = {
    routeNames: ["(tabs)", "chat/[key]", "person/[key]"],
    routeGetIdList: {},
  };
  const getStateForAction = chatStackRouter(router).getStateForAction;
  if (!getStateForAction) throw new Error("Missing messenger router override");

  let state: Parameters<typeof getStateForAction>[0] = {
    key: "messenger",
    routeKeySeq: 0,
    index: 0,
    routeNames: config.routeNames,
    routes: [{ key: "tabs", name: "(tabs)" }],
    stale: false,
    type: "stack",
  };
  const dispatch = (action: Parameters<typeof getStateForAction>[1]) => {
    const result = getStateForAction(state, action, config);
    if (!isActionHandled(result)) throw new Error("Action was not handled");
    state = result.state;
    return result.affectedRouteKey;
  };

  return { dispatch, current: () => state };
}

const chat = { name: "chat/[key]", params: { key: "marmot-ab" } };

test("reopening a chat from the inbox reuses one prepared scene and invalidates its pending close", () => {
  const { dispatch, current } = messengerRouter();
  const profile = {
    name: "person/[key]",
    params: { key: "peer", profileMorph: "person:peer" },
  };
  const warmed = dispatch({ type: "PRELOAD", payload: chat });
  if (!warmed) throw new Error("Preload did not identify the conversation");
  expect(
    dispatch({
      type: "PRELOAD",
      payload: { ...chat, params: { key: "marmot-cd" } },
    }),
  ).toBe(warmed);
  expect(dispatch({ type: "PUSH", payload: chat })).toBe(warmed);
  dispatch({ type: "PUSH", payload: profile });
  expect(dispatch({ type: "POP", payload: { count: 1 } })).toBe(warmed);
  const open = current();
  const descriptor = { options: {}, render: () => null };
  const descriptors = { tabs: descriptor, [warmed]: descriptor };
  const navigation = { getState: current, dispatch() {} };
  const closingRouteKeys = new Set<string>();
  const initial = buildBlankStackState({
    props: { state: open, navigation, descriptors },
    routes: open.routes,
    descriptors,
    closingRouteKeys,
  });
  dispatch({ type: "POP", payload: { count: 1 } });
  const inbox = current();
  expect(inbox.index).toBe(0);
  expect(inbox.routes).toHaveLength(2);
  expect(inbox.routes[1]).toMatchObject({ key: warmed, isPreloaded: true });
  const activeInbox = { ...inbox, routes: inbox.routes.slice(0, 1) };
  const exiting = deriveBlankStackState({
    props: { state: activeInbox, navigation, descriptors },
    current: initial,
    previousRoutesSnapshot: open.routes,
    closingRouteKeys,
  });
  expect(exiting.scenes.map((scene) => scene.activity)).toEqual([
    "active",
    "closing",
  ]);
  const reopened = dispatch({ type: "PUSH", payload: chat });
  expect(reopened).toBe(warmed);
  expect(current().routes).toHaveLength(2);
  expect(current().routes[1]).toMatchObject(chat);
  const restored = deriveBlankStackState({
    props: { state: current(), navigation, descriptors },
    current: exiting,
    previousRoutesSnapshot: activeInbox.routes,
    closingRouteKeys,
  });
  expect(restored.scenes.map((scene) => scene.activity)).toEqual([
    "inert",
    "active",
  ]);
  expect(closingRouteKeys.size).toBe(0);
});

test("only a plain conversation may occupy the recent chat slot", () => {
  const { dispatch, current } = messengerRouter();
  for (const params of [
    { key: "new-group" },
    { ...chat.params, view: "search" },
    { ...chat.params, view: "details" },
    { ...chat.params, messageTarget: "pinned" },
  ]) {
    dispatch({ type: "PUSH", payload: { ...chat, params } });
    dispatch({ type: "POP", payload: { count: 1 } });
    expect(current().routes).toHaveLength(1);
  }
  const first = dispatch({ type: "PUSH", payload: chat });
  dispatch({ type: "POP", payload: { count: 1 } });
  const other = { ...chat, params: { key: "marmot-cd" } };
  const second = dispatch({ type: "PUSH", payload: other });
  expect(second).not.toBe(first);
  dispatch({ type: "POP", payload: { count: 1 } });
  expect(current().routes).toHaveLength(2);
  expect(current().routes[1]).toMatchObject({ ...other, key: second });
});

test("a profile boundary releases its gate when opening has already advanced", () => {
  const measurement = {
    enabled: true,
    linkId: "profile-morph-person-peer-avatar",
    destinationPresent: false,
    sourcePresent: true,
    canWaitForMeasurement: true,
  };
  expect(getInitialDestinationMeasurementSignal(measurement)?.action).toBe(
    "wait",
  );

  const afterOpenStarts = { ...measurement, canWaitForMeasurement: false };
  expect(getInitialDestinationMeasurementSignal(afterOpenStarts)?.action).toBe(
    "release",
  );
});
