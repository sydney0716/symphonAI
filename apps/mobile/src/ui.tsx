import { createContext, useContext, type ReactNode } from 'react'
import { Pressable, Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native'
import { themeTokens } from './theme.generated'

export const themes = {
  light: { ...themeTokens.light, spacing: themeTokens.spacing, radius: themeTokens.radius, type: themeTokens.type },
  dark: { ...themeTokens.dark, spacing: themeTokens.spacing, radius: themeTokens.radius, type: themeTokens.type },
}
export const Theme = createContext<(typeof themes)[keyof typeof themes]>(themes.light)
export const useTheme = () => useContext(Theme)

export function Body({ children, weight, small, color, padded, lines, style }: {
  children: ReactNode; weight?: 'bold' | '600'; small?: boolean; color?: string; padded?: boolean;
  lines?: number; style?: StyleProp<TextStyle>
}) {
  const theme = useTheme()
  return <Text numberOfLines={lines} style={[small ? theme.type.small : theme.type.body, {
    color: color ?? theme.text, fontWeight: weight, padding: padded ? theme.spacing.lg : undefined,
  }, style]}>{children}</Text>
}

export function Action({ label, name, onPress, disabled, primary, style }: {
  label: string; name?: string; onPress(): void; disabled?: boolean; primary?: boolean; style?: StyleProp<ViewStyle>
}) {
  const theme = useTheme()
  return <Pressable accessibilityRole="button" accessibilityLabel={name ?? label} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center',
      borderRadius: theme.radius.sm, paddingHorizontal: theme.spacing.sm,
      backgroundColor: primary ? theme.button : pressed ? theme.selected : undefined,
    }, style]}>
    <Body weight="600" color={disabled ? theme.disabled : primary ? theme.buttonText : undefined}>{label}</Body>
  </Pressable>
}

export function Bar({ leading, title, trailing }: { leading?: ReactNode; title: string; trailing?: ReactNode }) {
  const theme = useTheme()
  return <View style={{ paddingHorizontal: theme.spacing.sm, minHeight: 54, flexDirection: 'row', alignItems: 'center',
    gap: theme.spacing.xs, borderBottomWidth: 1, borderColor: theme.border }}>
    {leading}
    <Body weight="bold" lines={1} style={{ flex: 1, paddingHorizontal: theme.spacing.xs }}>{title}</Body>
    {trailing}
  </View>
}

export function Row({ title, value, onPress, disabled, offline, selected, wrapValue, indent = 0 }: {
  title: string; value?: string; onPress?: () => void; disabled?: boolean; offline?: boolean; selected?: boolean; wrapValue?: boolean; indent?: number;
}) {
  const theme = useTheme()
  const color = offline ? theme.offline : undefined
  const content = <><Body color={color} lines={wrapValue ? undefined : 1} style={{ flex: 1 }}>{title}</Body>
    {value ? <Body small={!wrapValue} color={color} lines={wrapValue ? undefined : 1} style={{ maxWidth: '55%' }}>{value}</Body> : null}</>
  const style: ViewStyle = {
    flexDirection: 'row', alignItems: 'center', gap: theme.spacing.sm, minHeight: 44,
    paddingHorizontal: theme.spacing.md, paddingLeft: theme.spacing.md + indent,
    borderRadius: theme.radius.sm, backgroundColor: selected ? theme.selected : undefined,
  }
  return onPress ? <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled} onPress={onPress}
    style={({ pressed }) => [style, pressed && { backgroundColor: theme.selected }]}>{content}</Pressable>
    : <View style={style}>{content}</View>
}
