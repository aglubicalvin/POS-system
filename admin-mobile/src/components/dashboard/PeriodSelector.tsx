import { Pressable, StyleSheet, Text, View } from 'react-native';
import { PERIOD_OPTIONS, type DashboardPeriod } from '@/lib/dashboard-view';
import { colors, fontWeights, layout, radii, spacing, typography } from '@/theme/tokens';

interface PeriodSelectorProps {
  value: DashboardPeriod;
  onChange: (period: DashboardPeriod) => void;
}

/**
 * Segmented control that picks which reporting period the charts visualise.
 * It never changes the three window cards - those always show today, this week
 * and this month - it only decides the chart range.
 */
export function PeriodSelector({ value, onChange }: PeriodSelectorProps) {
  return (
    <View style={styles.track} role="tablist" accessibilityLabel="Chart reporting period">
      {PERIOD_OPTIONS.map((option) => {
        const selected = option.key === value;
        return (
          <Pressable
            key={option.key}
            onPress={() => onChange(option.key)}
            style={({ pressed }) => [styles.segment, selected && styles.segmentSelected, pressed && styles.pressed]}
            role="tab"
            // Web: aria-selected is typed on RN's AriaAttributes and forwarded
            // by react-native-web. Native: accessibilityState below. Both are
            // set so neither platform loses the selected state.
            aria-selected={selected}
            accessibilityState={{ selected }}
            accessibilityLabel={`${option.label} charts`}
            accessibilityHint={option.caption}
            testID={`period-${option.key}`}
          >
            <Text style={[styles.label, selected && styles.labelSelected]}>{option.label}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  track: {
    flexDirection: 'row',
    alignSelf: 'flex-start',
    backgroundColor: colors.surfaceMuted,
    borderRadius: radii.md,
    padding: spacing.xxs,
    gap: spacing.xxs,
  },
  segment: {
    // DESIGN.md §10: no control below the 44 px minimum target.
    minHeight: layout.navItemHeight,
    paddingHorizontal: spacing.md,
    justifyContent: 'center',
    borderRadius: radii.sm,
  },
  segmentSelected: {
    backgroundColor: colors.surface,
    borderWidth: 1,
    borderColor: colors.border,
  },
  pressed: { opacity: 0.75 },
  label: { fontSize: typography.body, color: colors.textMuted, fontWeight: fontWeights.medium },
  labelSelected: { color: colors.text, fontWeight: fontWeights.semibold },
});
