import electron = require('electron')

import type { ComputerAction, ComputersBridge } from './computer-contract.js'
import type { PreviewEvent, ShellPreview } from './preview-contract.js'

const argument = process.argv.find(value => value.startsWith('--symphonai-host-origin='))
const origin = argument?.slice('--symphonai-host-origin='.length)
if (process.isMainFrame && origin && window.location.origin === origin) {
  const { ipcRenderer } = electron
  const preview: ShellPreview = {
    authorize: address => ipcRenderer.invoke('symphonai:preview:authorize', address),
    pick: (id, enabled) => ipcRenderer.invoke('symphonai:preview:pick', id, enabled),
    address: id => ipcRenderer.invoke('symphonai:preview:address', id),
    onPick(listener) {
      const forward = (_event: Electron.IpcRendererEvent, message: PreviewEvent) => listener(message)
      ipcRenderer.on('symphonai:preview:event', forward)
      return () => { ipcRenderer.off('symphonai:preview:event', forward) }
    },
  }
  const computerArg = process.argv.find(value => value.startsWith('--symphonai-computer='))
  const computer = computerArg && JSON.parse(computerArg.slice('--symphonai-computer='.length))
  const command = (action: string, ...args: (string | boolean | undefined)[]) => ipcRenderer.invoke('symphonai:computers', action, ...args)
  const computerTree: ComputersBridge = {
    snapshot: () => command('snapshot'),
    providerEstimates: () => command('provider-estimates'),
    publishConversationIds: ids => ipcRenderer.invoke('symphonai:computers', 'conversation-ids', ids),
    subscribe(listener) {
      ipcRenderer.on('symphonai:computers-change', listener)
      return () => { ipcRenderer.off('symphonai:computers-change', listener) }
    },
    receive(listener) {
      const relay = (_event: Electron.IpcRendererEvent, action: ComputerAction) => listener(action)
      ipcRenderer.on('symphonai:computer-action', relay)
      return () => { ipcRenderer.off('symphonai:computer-action', relay) }
    },
    ready: () => command('ready'),
    activeConversation: (id, title) => command('active-conversation', id, title),
    openConfiguration: () => command('open-configuration'),
    openConversation: (id, sessionId) => command('open', id, sessionId),
    activate: id => command('activate', id),
    start: (id, draft) => command('new', id, draft),
    reconnect: id => command('retry', id),
    copyCommand: id => command('copy', id),
    setCollapsed: (id, collapsed) => command('collapse', id, collapsed),
    add: () => command('add'),
    rename: (id, label) => command('rename', id, label),
    remove: id => command('remove', id),
    makeDefault: id => command('default', id),
    notchPreferences: change => ipcRenderer.invoke('symphonai:computers', 'notch-preferences', change),
    notchFailure: session => ipcRenderer.invoke('symphonai:computers', 'notch-failure', session),
    notchActivity: rows => ipcRenderer.invoke('symphonai:computers', 'notch-activity', rows),
    hubSettings: (path, body) => ipcRenderer.invoke('symphonai:computers', 'hub-settings', path, body),
    providerBilling: () => command('provider-billing'),
  }
  electron.contextBridge.exposeInMainWorld('symphonaiShell', Object.freeze({
    version: process.versions.electron,
    platform: process.platform,
    computer,
    computerTree,
    phone: (action: string, data?: string) => ipcRenderer.invoke('symphonai:phone', action, data),
    preview,
  }))
}
