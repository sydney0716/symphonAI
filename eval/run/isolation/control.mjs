import { readFile } from 'node:fs/promises'
import { createConnection } from 'node:net'

const { socketPath } = JSON.parse(await readFile(process.argv[2], 'utf8'))
const socket = createConnection(socketPath)
socket.setTimeout(4_000, () => socket.destroy(new Error('The evaluation host stopped responding.')))
socket.on('error', () => { process.exitCode = 1 })
process.stdin.pipe(socket, { end: false })
socket.pipe(process.stdout)
