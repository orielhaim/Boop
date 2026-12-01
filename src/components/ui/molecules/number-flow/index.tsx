import { memo, useState } from "react";
import { Text, useWindowDimensions, View } from "react-native";

import { NUMBER_FLOW_FONT_SIZE } from "./const";
import { Digit } from "./digit";
import { Separator } from "./separator";
import { styles } from "./styles";
import type { INumberFlowProps } from "./types";

function formatParts(
  value: number,
  decimals?: number,
  format?: Intl.NumberFormat,
) {
  const absolute = Math.abs(Number.isFinite(value) ? value : 0);
  if (!format) {
    const [integer, fraction = ""] = (
      decimals == null ? absolute.toString() : absolute.toFixed(decimals)
    ).split(".");
    return {
      integer: integer ?? "0",
      fraction,
      suffix: "",
      group: undefined,
      decimal: undefined,
    };
  }
  const parts = format.formatToParts(absolute);
  const fraction = parts.find((part) => part.type === "fraction")?.value ?? "";
  const integer = parts
    .filter((part) => part.type === "integer")
    .map((part) => part.value)
    .join("");
  const compact = parts.findIndex((part) => part.type === "compact");
  const suffix =
    compact < 0
      ? ""
      : parts
          .slice(parts[compact - 1]?.type === "literal" ? compact - 1 : compact)
          .map((part) => part.value)
          .join("");
  return {
    integer,
    fraction,
    suffix,
    group: parts.find((part) => part.type === "group")?.value,
    decimal: parts.find((part) => part.type === "decimal")?.value,
  };
}

const NumberFlow = memo(function NumberFlow({
  value,
  initialValue = value,
  format,
  padStart = false,
  decimals,
  decimalSeparator = ".",
  groupSeparator,
  fontSize = NUMBER_FLOW_FONT_SIZE,
  color = "#fff",
  fontWeight = "600",
  style,
}: INumberFlowProps) {
  const {
    integer: integerPart,
    fraction: decimalPart,
    suffix,
    group,
    decimal,
  } = formatParts(value, decimals, format);
  const [initial] = useState(() => formatParts(initialValue, decimals, format));

  const integerValue = parseInt(integerPart, 10) || 0;
  const liveIntCount = Math.max(integerPart.length, padStart ? 2 : 1);
  const liveDecCount = decimalPart.length;
  const [intField, setIntField] = useState(
    Math.max(liveIntCount, initial.integer.length),
  );
  const [decField, setDecField] = useState(
    Math.max(liveDecCount, initial.fraction.length),
  );
  if (liveIntCount > intField) setIntField(liveIntCount);
  if (liveDecCount > decField) setDecField(liveDecCount);
  const intCount = Math.max(intField, liveIntCount);
  const decCount = Math.max(decField, liveDecCount);

  const intColumns = Array.from({ length: intCount }, (_, i) => {
    const digitsToRight = intCount - i - 1;
    return {
      place: Math.pow(10, digitsToRight),
      active: i >= intCount - liveIntCount,

      hasSep:
        !!(group ?? groupSeparator) &&
        digitsToRight > 0 &&
        digitsToRight % 3 === 0,
      enter: digitsToRight >= initial.integer.length,
    };
  });

  const decimalValue = decCount
    ? parseInt(decimalPart.padEnd(decCount, "0"), 10) || 0
    : 0;
  const decColumns = Array.from({ length: decCount }, (_, i) => ({
    place: Math.pow(10, decCount - i - 1),
    active: i < liveDecCount,
    enter: i >= initial.fraction.length,
  }));

  const { fontScale } = useWindowDimensions();
  const glyphProps = { fontSize: fontSize * fontScale, color, fontWeight };

  return (
    <View
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[styles.row, style]}
    >
      {value < 0 && <Separator char="-" active {...glyphProps} />}

      {intColumns.map((col, i) => (
        <View key={`int-${col.place}`} style={styles.row}>
          <Digit
            value={integerValue}
            initialValue={parseInt(initial.integer, 10) || 0}
            place={col.place}
            active={col.active}
            enter={col.enter}
            {...glyphProps}
          />
          {col.hasSep && (group ?? groupSeparator) && (
            <Separator
              char={group ?? groupSeparator ?? ""}
              active={col.active && intColumns[i + 1]?.active === true}
              {...glyphProps}
            />
          )}
        </View>
      ))}

      {decCount > 0 && (
        <>
          <Separator
            char={decimal ?? decimalSeparator}
            active={liveDecCount > 0}
            {...glyphProps}
          />
          {decColumns.map((col) => (
            <Digit
              key={`dec-${col.place}`}
              value={decimalValue}
              initialValue={
                parseInt(initial.fraction.padEnd(decCount, "0"), 10) || 0
              }
              place={col.place}
              active={col.active}
              enter={col.enter}
              {...glyphProps}
            />
          ))}
        </>
      )}
      {suffix ? (
        <Text allowFontScaling={false} style={glyphProps}>
          {suffix}
        </Text>
      ) : null}
    </View>
  );
});

export { NumberFlow };
