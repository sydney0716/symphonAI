import { requireNativeView } from 'expo'
import { useEffect, useRef, useState } from 'react'
import { AppState, BackHandler, View, type ViewStyle } from 'react-native'
import type { Preview } from '../../../plugins/board/src/mobile/protocol'
import { Action, Bar, Body } from './ui'

type BrowserHandle = { back(): Promise<void>; reload(): Promise<void> }
const Browser = requireNativeView<{ address: string; style: ViewStyle; ref: React.Ref<BrowserHandle>;
  onStatus: (event: { nativeEvent: { message: string } }) => void }>('SymphonAISecure')

export default function PreviewPage({ target, offline, back, close }: { target: Preview; offline: boolean; back(): void; close(): void }) {
  const view = useRef<BrowserHandle>(null)
  const [error, setError] = useState('')
  const [active, setActive] = useState(() => AppState.currentState !== 'background')
  useEffect(() => {
    const listener = AppState.addEventListener('change', state => setActive(state !== 'background'))
    return () => listener.remove()
  }, [])
  const goBack = () => { if (view.current) void view.current.back(); else back() }
  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      goBack()
      return true
    })
    return () => listener.remove()
  }, [back])
  const stopped = target.state === 'stopped'
  return <>
    <Bar leading={<Action label="Back" onPress={goBack} />}
      title={stopped ? `${target.name} · Stopped` : target.name}
      trailing={<><Action label="Reload" disabled={!target.address || offline || stopped} onPress={() => void view.current?.reload()} />
        <Action label="Close" onPress={close} /></>} />
    {offline ? <Body padded>This device is offline.</Body> : error ? <Body padded>{error}</Body> : null}
    {active && target.address ? <Browser ref={view} style={{ flex: 1 }} address={target.address} onStatus={({ nativeEvent }) => {
      if (nativeEvent.message === 'back') back()
      else setError(nativeEvent.message)
    }} /> : <View />}
  </>
}
