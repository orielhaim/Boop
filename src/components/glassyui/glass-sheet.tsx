import { Children, memo, type ReactNode } from "react";
import { View } from "react-native";
import { StyleSheet } from "react-native-unistyles";
import { GlassTray, GlassTrayScreen } from "./glass-tray";

export function GlassSheet({
  children,
  open,
  onOpenChange,
  title,
  closeLabel,
  onDismiss,
}: {
  children: ReactNode;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title?: string;
  closeLabel?: string;
  onDismiss?: () => void;
}) {
  return (
    <GlassTray
      initialScreen="content"
      presentation="sheet"
      open={open}
      onOpenChange={onOpenChange}
      onDismiss={onDismiss}
      showHeader={title !== undefined}
      closeLabel={closeLabel}
    >
      <GlassTrayScreen name="content" title={title ?? ""}>
        <SheetBody open={open}>{children}</SheetBody>
      </GlassTrayScreen>
    </GlassTray>
  );
}

// The owner may clear the selected item as soon as a sheet closes. Keep
// its last non-interactive frame until the tray has finished sliding out.
const SheetBody = memo(
  function SheetBody({ children }: { open: boolean; children: ReactNode }) {
    return <View style={styles.body}>{children}</View>;
  },
  (_previous, next) => !next.open && !Children.toArray(next.children).length,
);

const styles = StyleSheet.create(({ space }) => ({
  body: {
    gap: space.sm,
    flexShrink: 1,
    paddingHorizontal: space.lg,
    paddingVertical: space.sm,
  },
}));
