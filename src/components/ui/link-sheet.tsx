import { useIsFocused } from "expo-router";
import { useRef, useState } from "react";
import { Keyboard, ScrollView } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassInput } from "@/components/glassyui/glass-input";
import { GlassSheet } from "@/components/glassyui/glass-sheet";
import { Action, Icon, type IconName } from "@/components/ui/kit";
import { useTheme } from "@/theme";

type LinkEntry = {
  title: string;
  label: string;
  placeholder: string;
  icon: IconName;
  action: string;
  onSubmit: (value: string) => string | undefined;
};

export function LinkSheet({
  open,
  close,
  ...entry
}: LinkEntry & { open: boolean; close: () => void }) {
  const focused = useIsFocused();
  return (
    <GlassSheet title={entry.title} open={open && focused} onOpenChange={close}>
      <LinkEditor {...entry} close={close} active={open && focused} />
    </GlassSheet>
  );
}

function LinkEditor({
  label,
  icon,
  action,
  placeholder,
  onSubmit,
  close,
  active,
}: LinkEntry & { close: () => void; active: boolean }) {
  const { colors } = useTheme();
  const [text, setText] = useState("");
  const [error, setError] = useState<string>();
  const submitted = useRef(false);
  const value = text.trim();
  function submit() {
    if (!active || submitted.current || !value) return;
    const failure = onSubmit(value);
    if (failure) return setError(failure);
    submitted.current = true;
    Keyboard.dismiss();
    close();
  }

  return (
    <ScrollView
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.form}
    >
      <GlassInput
        autoFocus
        autoCapitalize="none"
        autoCorrect={false}
        autoComplete="off"
        keyboardType="url"
        returnKeyType="done"
        submitBehavior="submit"
        maxLength={2048}
        label={label}
        placeholder={placeholder}
        style={styles.url}
        leading={<Icon name={icon} size={20} color={colors.muted} />}
        value={text}
        onChangeText={(next) => {
          setText(next);
          setError(undefined);
        }}
        onSubmitEditing={submit}
        hint={error}
        invalid={!!error}
      />
      <Action
        variant="prominent"
        onPress={submit}
        disabled={!value}
        style={styles.action}
      >
        <Icon name={icon} color={colors.outgoingInk} size={19} />
        {action}
      </Action>
    </ScrollView>
  );
}

const styles = StyleSheet.create(({ space }) => ({
  form: { gap: space.lg, paddingBottom: space.sm },
  url: { writingDirection: "ltr", textAlign: "left" },
  action: { alignSelf: "stretch" },
}));
