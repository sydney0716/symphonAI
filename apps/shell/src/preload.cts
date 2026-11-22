import electron = require('electron')

import type { PreviewEvent, ShellPreview } from './preview-contract.js'

const argument = process.argv.find(value => value.startsWith('--symphonai-host-origin='))
const origin = argument?.slice('--symphonai-host-origin='.length)
if (process.isMainFrame && origin && window.location.origin === origin) {
  const { ipcRenderer } = electron
  const preview: ShellPreview = {
    authorize: address => ipcRenderer.invoke('symphonai:preview:authorize', address),
    pick: (id, enabled) => ipcRenderer.invoke('symphonai:preview:pick', id, enabled),
    openExternal: id => ipcRenderer.invoke('symphonai:preview:open', id),
    onPick(listener) {
      const forward = (_event: Electron.IpcRendererEvent, message: PreviewEvent) => listener(message)
      ipcRenderer.on('symphonai:preview:event', forward)
      return () => { ipcRenderer.off('symphonai:preview:event', forward) }
    },
  }
  electron.contextBridge.exposeInMainWorld('symphonaiShell', Object.freeze({
    version: process.versions.electron,
    platform: process.platform,
    preview,
  }))
}
