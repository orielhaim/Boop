import type { ComponentProps } from "react";
import type { BlankStack } from "react-native-screen-transitions/expo-router";
import { marmotChatScene } from "@/core/marmot/conversation-route";

type ChatStackRouter = NonNullable<
  ComponentProps<typeof BlankStack>["UNSTABLE_router"]
>;

export const chatStackRouter: ChatStackRouter = (router) => ({
  getStateForAction(state, action, options) {
    if (
      action.type === "PRELOAD" &&
      action.payload &&
      "name" in action.payload &&
      action.payload.name === "chat/[key]"
    ) {
      const warm = state.routes
        .slice(state.index + 1)
        .find((route) => route.name === "chat/[key]");
      if (warm) return { state, affectedRouteKey: warm.key };
    }

    const result = router.getStateForAction(state, action, options);
    if (
      (action.type !== "POP" && action.type !== "GO_BACK") ||
      state.index !== 1 ||
      state.routes[0]?.name !== "(tabs)" ||
      !result ||
      typeof result !== "object" ||
      result.state.index !== 0
    )
      return result;

    const chat = state.routes[state.index];
    if (
      marmotChatScene(chat)?.kind !== "conversation" ||
      !chat.params ||
      "view" in chat.params ||
      "messageTarget" in chat.params ||
      "openingPeer" in chat.params
    )
      return result;

    // Hand the measured conversation back to the single preload slot. A push
    // for this conversation can then reverse the exit on the same scene.
    const routes = result.state.routes.filter(
      (route) => route.name !== chat.name,
    );
    return {
      ...result,
      state: {
        ...result.state,
        routes: [...routes, { ...chat, isPreloaded: true }],
      },
    };
  },
});
