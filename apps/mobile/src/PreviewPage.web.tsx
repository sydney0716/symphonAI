import { useState } from 'react'
import { View } from 'react-native'
import type { Preview } from '../../../plugins/board/src/mobile/protocol'
import { Action, Bar, Body, useTheme } from './ui'

export default function PreviewPage({ target, offline, back, close }: { target: Preview; offline: boolean; back(): void; close(): void }) {
  const theme = useTheme()
  const [reload, setReload] = useState(0)
  const stopped = target.state === 'stopped'
  return <>
    <Bar leading={<Action label="Back" onPress={back} />} title={stopped ? `${target.name} · Stopped` : target.name}
      trailing={<><Action label="Reload" disabled={stopped || offline} onPress={() => setReload(value => value + 1)} />
        <Action label="Close" onPress={close} /></>} />
    <View key={reload} style={{ flex: 1, backgroundColor: theme.sidebar, padding: theme.spacing.xl, gap: theme.spacing.md }}>
      <Body weight="bold">Workspace preview</Body>
      <Body>{offline ? 'This device is offline.' : 'The sample site is ready.'}</Body>
    </View>
  </>
}
