import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { wait } from './scope.mjs'

export const debuggerAddress = (profile, task) => wait(async () => {
  const port = Number((await readFile(profile + '/DevToolsActivePort', 'utf8')).split('\n')[0])
  return port > 0 && port < 65536 ? 'http://127.0.0.1:' + port : undefined
}, 'Browser debugger did not start.', 25_000, task)

function loopback(address, protocol) {
  const url = new URL(address)
  if (url.protocol !== protocol || url.username || url.password || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
    throw new Error('Use a fixture debugger on loopback.')
  }
  return url
}

export async function pages(address) {
  const result = await fetch(new URL('/json/list', loopback(address, 'http:')), { signal: AbortSignal.timeout(3000), redirect: 'error' })
  if (!result.ok) throw new Error('Electron debugger refused its target list.')
  return result.json()
}

export async function connect(target) {
  const ws = new WebSocket(loopback(target.webSocketDebuggerUrl, 'ws:'))
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Debugger connection timed out.')), 4000)
      ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Debugger connection failed.')) }, { once: true })
    })
  } catch (error) { ws.close(); throw error }
  const pending = new Map()
  let sequence = 0
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data)
    const call = pending.get(message.id)
    if (!call) return
    pending.delete(message.id)
    clearTimeout(call.timer)
    if (message.error) call.reject(new Error(message.error.message))
    else call.resolve(message.result)
  })
  ws.addEventListener('close', () => {
    for (const call of pending.values()) {
      clearTimeout(call.timer)
      call.reject(new Error('Debugger target closed.'))
    }
    pending.clear()
  })
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    if (ws.readyState !== WebSocket.OPEN) { reject(new Error('Debugger target closed.')); return }
    const id = ++sequence
    const timer = setTimeout(() => { pending.delete(id); reject(new Error('Debugger command timed out.')) }, 5000)
    pending.set(id, { resolve, reject, timer })
    ws.send(JSON.stringify({ id, method, params }))
  })
  return {
    call, close: () => ws.close(),
    async evaluate(expression) {
      const result = await call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true })
      if (result.exceptionDetails) throw new Error('Fixture renderer evaluation failed.')
      return result.result.value
    },
  }
}

async function save(prefix, theme, data) {
  await mkdir(dirname(prefix), { recursive: true })
  await writeFile(prefix + '-' + theme + '.png', data)
}

export async function electronScreens(page, prefix, { darkOnly = false } = {}) {
  try {
    for (const theme of darkOnly ? ['dark'] : ['light', 'dark']) {
      await page.call('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] })
      await sleep(350)
      const screenshot = await page.call('Page.captureScreenshot', { format: 'png', fromSurface: true })
      await save(prefix, theme, Buffer.from(screenshot.data, 'base64'))
    }
  } finally { await page.call('Emulation.setEmulatedMedia', { features: [] }) }
}

export async function emulatorScreens(device, prefix) {
  const output = String(await device.adb('shell', 'cmd', 'uimode', 'night'))
  const previous = /Night mode:\s*(yes|no|auto|custom)\b/.exec(output)?.[1]
  if (!previous) throw new Error('Could not read the emulator night mode.')
  try {
    for (const [theme, mode] of [['light', 'no'], ['dark', 'yes']]) {
      await device.adb('shell', 'cmd', 'uimode', 'night', mode)
      await sleep(800)
      await save(prefix, theme, await device.adb('exec-out', 'screencap', '-p'))
    }
  } finally { await device.adb('shell', 'cmd', 'uimode', 'night', previous) }
}
