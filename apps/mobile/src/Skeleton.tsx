import { useEffect, useRef, useState } from 'react'
import { AccessibilityInfo, Animated, Easing, Platform, Text, View } from 'react-native'
import { useTheme } from './ui'

export function ListSkeleton({ label, valueColumn }: { label: string; valueColumn?: boolean }) {
  const theme = useTheme()
  const [visible, setVisible] = useState(false)
  const [reduceMotion, setReduceMotion] = useState(true)
  const opacity = useRef(new Animated.Value(1)).current

  useEffect(() => {
    let active = true
    let changed = false
    const timer = setTimeout(() => setVisible(true), 200)
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      changed = true
      setReduceMotion(value)
    })
    void AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (active && !changed) setReduceMotion(value)
    })
    return () => {
      active = false
      clearTimeout(timer)
      subscription?.remove()
    }
  }, [])

  useEffect(() => {
    if (!visible || reduceMotion) return
    const timing = (toValue: number, duration: number) => Animated.timing(opacity, {
      toValue, duration, easing: Easing.bezier(0.36, 0, 0.64, 1), useNativeDriver: Platform.OS !== 'web', isInteraction: false,
    })
    const pulse = Animated.loop(Animated.sequence([timing(0.6, 800), timing(1, 800), timing(1, 400)]))
    pulse.start()
    return () => {
      pulse.stop()
      opacity.setValue(1)
    }
  }, [opacity, reduceMotion, visible])

  const bar = { height: theme.spacing.md, borderRadius: theme.radius.sm, backgroundColor: theme.skeleton }
  return <>
    <Text accessibilityRole="text" accessibilityLiveRegion="polite" role={Platform.OS === 'web' ? 'status' : undefined}
      style={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden' }}>{visible ? label : null}</Text>
    <View accessibilityState={{ busy: true }}>
      <Animated.View aria-hidden accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
        style={{ opacity: visible ? opacity : 0 }}>
        {(['55%', '42%', '60%'] as const).map(width => <View key={width} style={{
          minHeight: 44, paddingHorizontal: theme.spacing.md, gap: theme.spacing.sm,
          flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
        }}>
          <View style={[bar, { width }]}/>
          {valueColumn && <View style={[bar, { width: theme.spacing.sm }]}/>}
        </View>)}
      </Animated.View>
    </View>
  </>
}
