import { useTranslation } from "react-i18next";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { ScopedSocialFollowButton } from "@/components/social/interactions";
import type { IconName } from "@/components/ui/icon";
import { CompactAction } from "@/components/ui/messenger-ui";

export type ProfileAction =
  | { kind: "command"; icon: IconName; label: string; run: () => void }
  | { kind: "follow" }
  | { kind: "followLoading" };

export function ProfileActionGroup({
  primary,
  secondary,
  active,
}: {
  primary?: ProfileAction;
  secondary: readonly ProfileAction[];
  active: boolean;
}) {
  return (
    <View style={styles.group}>
      {primary && <ProfileActionControl action={primary} active={active} />}
      {secondary.map((action) => (
        <ProfileActionControl
          key={action.kind === "command" ? action.icon : "follow"}
          action={action}
          active={active}
          secondary
        />
      ))}
    </View>
  );
}

export function ProfileActionControl({
  action,
  secondary = false,
  active,
}: {
  action: ProfileAction;
  secondary?: boolean;
  active: boolean;
}) {
  const { t } = useTranslation("social");
  if (action.kind === "followLoading") {
    return (
      <View
        accessible
        accessibilityLabel={t("post.follow")}
        accessibilityState={{ busy: true, disabled: true }}
        style={[styles.placeholder, !secondary && styles.primaryPlaceholder]}
      />
    );
  }
  if (action.kind === "follow") {
    return (
      <ScopedSocialFollowButton
        active={active}
        iconOnly={secondary}
        buttonStyle={secondary ? styles.icon : [styles.primary, styles.follow]}
      />
    );
  }
  return (
    <CompactAction
      icon={action.icon}
      label={action.label}
      onPress={action.run}
      disabled={!active}
      iconOnly={secondary}
      prominent={!secondary}
      style={secondary ? styles.icon : styles.primary}
    />
  );
}

const styles = StyleSheet.create(({ colors, radius, space }) => ({
  group: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "flex-end",
    gap: space.xs,
  },
  follow: { width: 82 },
  primary: {
    minHeight: 44,
    minWidth: 0,
    maxWidth: "100%",
    flexShrink: 1,
    paddingHorizontal: space.sm,
    borderRadius: radius.round,
  },
  icon: { minHeight: 44, minWidth: 44, paddingHorizontal: 0 },
  placeholder: {
    height: 44,
    width: 44,
    borderRadius: radius.round,
    backgroundColor: colors.line,
  },
  primaryPlaceholder: { width: 82, flexShrink: 1 },
}));
