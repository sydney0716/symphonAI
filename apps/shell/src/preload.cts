import electron = require('electron')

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
  electron.contextBridge.exposeInMainWorld('symphonaiShell', Object.freeze({
    version: process.versions.electron,
    platform: process.platform,
    computer,
    computers: () => ipcRenderer.invoke('symphonai:computers'),
    phone: (action: string, data?: string) => ipcRenderer.invoke('symphonai:phone', action, data),
    preview,
  }))
}
