import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { Icon, Ink } from "@/components/ui/kit";
import { useTheme } from "@/theme";
import type { assessmentSummary } from "./assessment-text";

export function AssessmentDetails({
  summary,
  notice,
}: {
  summary: ReturnType<typeof assessmentSummary>;
  notice?: string;
}) {
  const { colors } = useTheme();
  if (!summary)
    return notice ? (
      <Ink muted kind="label">
        {notice}
      </Ink>
    ) : null;
  const { level, title, details, notes } = summary;
  const tint = {
    low: colors.positive,
    unknown: colors.muted,
    caution: colors.warning,
    high: colors.danger,
  }[level];
  return (
    <View style={[styles.panel, { backgroundColor: tint + "12" }]}>
      <View style={styles.head}>
        <Icon
          name={
            level === "low" ? "lock" : level === "unknown" ? "info" : "warning"
          }
          color={tint}
          size={19}
          weight="duotone"
        />
        <Ink kind="control" style={[styles.title, { color: tint }]}>
          {title}
        </Ink>
      </View>
      {details.map((detail) => (
        <Ink kind="label" key={detail}>
          {detail}
        </Ink>
      ))}
      {notice && <Ink kind="label">{notice}</Ink>}
      {notes.map((note) => (
        <Ink key={note} muted kind="caption">
          {note}
        </Ink>
      ))}
    </View>
  );
}

const styles = StyleSheet.create(({ space, radius }) => ({
  panel: {
    marginTop: space.sm,
    padding: space.md,
    borderRadius: radius.control,
    gap: space.xs,
  },
  head: { flexDirection: "row", alignItems: "center", gap: space.sm },
  title: { flexShrink: 1 },
}));
