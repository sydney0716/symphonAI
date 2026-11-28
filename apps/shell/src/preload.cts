import electron = require('electron')

import type { ComputerAction, ComputersBridge } from './computer-contract.js'
import type { PreviewEvent, ShellPreview } from './preview-contract.js'

const argument = process.argv.find(value => value.startsWith('--symphonai-host-origin='))
const origin = argument?.slice('--symphonai-host-origin='.length)
const { ipcRenderer } = electron
const readOnlyPreview = process.argv.includes('--symphonai-read-only-preview')
const computerArg = process.argv.find(value => value.startsWith('--symphonai-computer='))
const locationOrigin = window.location.origin
const computer = process.isMainFrame && (readOnlyPreview
  ? /^https?:/.test(locationOrigin) && ipcRenderer.sendSync('symphonai:preview:identity', locationOrigin)
  : locationOrigin === origin && computerArg && JSON.parse(computerArg.slice('--symphonai-computer='.length)))
if (computer) {
  const preview: ShellPreview | undefined = readOnlyPreview ? undefined : {
    authorize: address => ipcRenderer.invoke('symphonai:preview:authorize', address),
    pick: (id, enabled) => ipcRenderer.invoke('symphonai:preview:pick', id, enabled),
    address: id => ipcRenderer.invoke('symphonai:preview:address', id),
    onPick(listener) {
      const forward = (_event: Electron.IpcRendererEvent, message: PreviewEvent) => listener(message)
      ipcRenderer.on('symphonai:preview:event', forward)
      return () => { ipcRenderer.off('symphonai:preview:event', forward) }
    },
  }
  const read = (action: string, path?: string) =>
    ipcRenderer.invoke(readOnlyPreview ? 'symphonai:preview:read' : 'symphonai:computers', action, path)
  const command = async (action: string, ...args: unknown[]) => {
    if (!readOnlyPreview) return ipcRenderer.invoke('symphonai:computers', action, ...args)
  }
  const computerTree: ComputersBridge = {
    snapshot: () => read('snapshot'),
    providerEstimates: () => read('provider-estimates'),
    publishConversationIds: ids => command('conversation-ids', ids),
    subscribe(listener) {
      const relay = () => listener()
      ipcRenderer.on('symphonai:computers-change', relay)
      return () => { ipcRenderer.off('symphonai:computers-change', relay) }
    },
    receive(listener) {
      const relay = (_event: Electron.IpcRendererEvent, action: ComputerAction) => listener(action)
      ipcRenderer.on('symphonai:computer-action', relay)
      return () => { ipcRenderer.off('symphonai:computer-action', relay) }
    },
    ready: () => readOnlyPreview ? ipcRenderer.invoke('symphonai:preview:ready') : command('ready'),
    activeConversation: (id, title) => command('active-conversation', id, title),
    openConfiguration: () => command('open-configuration'),
    openConversation: (id, sessionId) => readOnlyPreview
      ? ipcRenderer.invoke('symphonai:preview:navigate', id, sessionId) : command('open', id, sessionId),
    activate: id => command('activate', id),
    start: (id, draft) => readOnlyPreview ? ipcRenderer.invoke('symphonai:preview:navigate', id) : command('new', id, draft),
    reconnect: id => command('retry', id),
    copyCommand: id => command('copy', id),
    setCollapsed: (id, collapsed) => command('collapse', id, collapsed),
    add: () => command('add'),
    rename: (id, label) => command('rename', id, label),
    remove: id => command('remove', id),
    makeDefault: id => command('default', id),
    notchPreferences: change => readOnlyPreview || change === undefined
      ? read('notch-preferences') : command('notch-preferences', change),
    notchFailure: session => command('notch-failure', session),
    notchActivity: rows => command('notch-activity', rows),
    hubSettings: (path, body) => body === undefined ? read('hub-settings', path) : command('hub-settings', path, body),
    providerBilling: () => read('provider-billing'),
  }
  electron.contextBridge.exposeInMainWorld('symphonaiShell', Object.freeze({
    version: process.versions.electron,
    platform: process.platform,
    computer,
    readOnlyPreview,
    computerTree,
    phone: async (action: string, data?: string) => {
      if (!readOnlyPreview) return ipcRenderer.invoke('symphonai:phone', action, data)
    },
    preview,
  }))
}
