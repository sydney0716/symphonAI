import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { dirname, join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { command } from './host.mjs'

const width = 256
const height = 402
const fileLimit = 1024 * 1024

// Five rows of three pixels per glyph. The SDK says the simulator font is approximate.
const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789+-:/.,? '
const glyphs = [
  '25755','65656','34443','65556','74647','74644','34553','55755','72227',
  '11152','55655','44447','57755','57775','25552','65644','25573','65655',
  '34216','72222','55557','55552','55775','55255','55222','71247',
  '75557','26227','71247','71217','55711','74617','74657','71111','75757','75717',
  '02720','00700','02020','11244','00002','00024','71202','00000',
]

function pngChunk(name, data) {
  const type = Buffer.from(name)
  const bytes = Buffer.concat([type, data])
  const header = Buffer.alloc(4)
  header.writeUInt32BE(data.length)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(bytes))
  return Buffer.concat([header, bytes, crc])
}

export async function buildFit3(repo, project, destination, env, kind = 'preview') {
  if (process.platform === 'linux') {
    const variable = kind === 'preview' ? 'FIT3_WASM_CLANG' : 'ARM_GNU_BIN'
    const path = env[variable]
    if (!path) throw new Error('Set ' + variable + ' for Fit3 on Linux.')
    const programs = kind === 'preview' ? [path] : ['gcc', 'ld', 'nm', 'objcopy', 'objdump'].map(name => join(path, 'arm-none-eabi-' + name))
    for (const program of programs) await access(program, constants.X_OK).catch(() => {
      throw new Error('Check ' + variable + ': missing executable ' + program)
    })
  }
  const result = await command('python3', [
    join(repo, 'fit3/sdk/fit3.py'), kind, join(repo, project), '--output', destination,
  ], { cwd: repo, env })
  if (result.code !== 0) {
    const message = result.output.trim().split('\n').at(-1) ?? ''
    if (/wasm-ld.*(?:not found|no such file)|(?:not found|no such file|unable to execute).*wasm-ld|Arm GNU|Install LLVM|posix_spawn failed: No such file/iu.test(result.output)) {
      throw new Error(message)
    }
    throw Object.assign(new Error('Fit3 ' + kind + ' failed. ' + message), { code: 'ERR_ASSERTION' })
  }
  return destination
}

export async function openFit3(preview, { files = {}, now } = {}) {
  const pack = JSON.parse(await readFile(preview, 'utf8'))
  if (pack.format !== 'F3Preview1') throw new Error('Expected an F3Preview1 package.')
  const disk = new Map(Object.entries(files).map(([path, bytes]) => [path, Buffer.from(bytes)]))
  const handles = new Map()
  let handle = 0
  let ticks = 0
  let text = []
  let wasm
  const bytes = (at, length) => Buffer.from(wasm.memory.buffer, at >>> 0, length)
  const string = at => {
    const memory = bytes(at, wasm.memory.buffer.byteLength - (at >>> 0))
    const end = memory.indexOf(0)
    return memory.subarray(0, end < 0 ? memory.length : end).toString('latin1')
  }
  const env = {
    ticks: () => ticks >>> 0,
    vibrate() {},
    battery: () => 100,
    time(at) {
      const date = new Date(Date.parse(now) + ticks)
      const fields = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate(), date.getUTCHours(),
        date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCDay()]
      const output = bytes(at, 28)
      fields.forEach((value, index) => output.writeInt32LE(value, index * 4))
    },
    text(fb, x, y, at, size, color, centered) {
      const value = string(at)
      const glyphSize = Math.min(16, Math.max(1, size))
      const pitch = glyphSize * 4
      const left = centered ? x - Math.floor(value.length * pitch / 2) : x
      text.push({ value, x, y, size, left, width: value.length * pitch })
      const pixels = bytes(fb, width * height * 2)
      const clean = value.toUpperCase().normalize('NFD').replace(/\p{Mark}/gu, '')
      for (const [index, char] of [...clean].entries()) {
        const glyph = glyphs[chars.indexOf(char)] ?? glyphs[chars.indexOf('?')]
        for (let row = 0; row < glyphSize * 5; row++) {
          const py = y + row
          if (py < 0 || py >= height) continue
          const mask = Number(glyph[Math.floor(row / glyphSize)])
          for (let col = 0; col < glyphSize * 3; col++) {
            const px = left + index * pitch + col
            if (px < 0 || px >= width || !(mask & (4 >> Math.floor(col / glyphSize)))) continue
            pixels.writeUInt16LE(color & 0xffff, (py * width + px) * 2)
          }
        }
      }
    },
    fopen(at, modeAt) {
      const path = string(at)
      const mode = string(modeAt)[0]
      if (!['r', 'a', 'w'].includes(mode) || (mode === 'r' && !disk.has(path))) return -1
      if (!disk.has(path) || mode === 'w') disk.set(path, Buffer.alloc(0))
      handles.set(++handle, { path, mode, offset: 0 })
      return handle
    },
    fread(id, at, size) {
      const file = handles.get(id)
      if (file?.mode !== 'r') return 0
      const block = disk.get(file.path).subarray(file.offset, file.offset + size)
      block.copy(bytes(at, block.length))
      file.offset += block.length
      return block.length
    },
    fwrite(id, at, size) {
      const file = handles.get(id)
      if (!file || file.mode === 'r') return 0
      const old = disk.get(file.path)
      if (old.length + size > fileLimit) return 0
      disk.set(file.path, Buffer.concat([old, bytes(at, size)]))
      return size
    },
    fclose(id) {
      return handles.delete(id) ? 0 : -1
    },
  }
  const { instance } = await WebAssembly.instantiate(Buffer.from(pack.wasm, 'base64'), { env })
  wasm = instance.exports
  if (!wasm.start()) throw new Error('The Fit3 preview app failed to start.')

  function step(pressed = 0, x = 0, y = 0, tap = 0, ms = 33) {
    ticks += ms
    text = []
    wasm.step(pressed, x, y, tap)
  }
  function tap(x, y) {
    step(1, x, y)
    step(0, x, y, 1)
  }
  step()
  return {
    app: pack.app,
    text: () => text.slice(),
    snapshotFiles: () => Object.fromEntries([...disk].map(([path, data]) => [path, Buffer.from(data)])),
    read: path => disk.get(path)?.slice(),
    tap,
    tapText(value, index = 0) {
      const draw = text.filter(item => item.value === value)[index]
      if (!draw) throw Object.assign(new Error('Fit3 text was not drawn: ' + value), { code: 'ERR_ASSERTION' })
      tap(Math.round(draw.left + draw.width / 2), draw.y + draw.size * 2)
    },
    advance(ms) {
      if (ms === 0) return
      for (let remaining = ms; remaining > 0; remaining -= 33) step(0, 0, 0, 0, Math.min(33, remaining))
    },
    async savePng(file) {
      const fb = bytes(wasm.framebuffer(), width * height * 2)
      const row = 1 + width * 3
      const pixels = Buffer.alloc(row * height)
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const value = fb.readUInt16LE((y * width + x) * 2)
          const offset = y * row + 1 + x * 3
          pixels[offset] = Math.round((value >> 11) * 255 / 31)
          pixels[offset + 1] = Math.round(((value >> 5) & 63) * 255 / 63)
          pixels[offset + 2] = Math.round((value & 31) * 255 / 31)
        }
      }
      const ihdr = Buffer.alloc(13)
      ihdr.writeUInt32BE(width, 0)
      ihdr.writeUInt32BE(height, 4)
      ihdr[8] = 8
      ihdr[9] = 2
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr), pngChunk('IDAT', deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0)),
      ]))
    },
    close: () => wasm.close(),
  }
}
