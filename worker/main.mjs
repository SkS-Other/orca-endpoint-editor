import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, promises as fs } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { localeOf, t } from '../src/i18n.js'

const FILE_NAME = 'orca-environments.json'
const KEEP_BACKUPS = 10
const PROBE_TIMEOUT = 2000
const HANDSHAKE_TIMEOUT = 3000
const CLI_TIMEOUT = 25000

let locale = 'en'

async function readLocale(orca) {
  try {
    const stored = await orca.storage.get('locale')
    locale = typeof stored === 'string' ? localeOf(stored) : 'en'
  } catch {
    locale = 'en'
  }
  return locale
}

class ActionableError extends Error {}

function fail(message) {
  return new ActionableError(message)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function envFile() {
  const dir = process.env.ORCA_USER_DATA_PATH?.trim()
  if (dir) return path.join(dir, FILE_NAME)
  const candidates = []
  if (process.platform === 'darwin') {
    candidates.push(path.join(os.homedir(), 'Library', 'Application Support', 'orca', FILE_NAME))
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA ?? path.join(os.homedir(), 'AppData', 'Roaming')
    candidates.push(path.join(appData, 'orca', FILE_NAME), path.join(appData, 'Orca', FILE_NAME))
  } else {
    const config = process.env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config')
    candidates.push(path.join(config, 'orca', FILE_NAME), path.join(config, 'Orca', FILE_NAME))
  }
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

async function readStore() {
  const file = envFile()
  let last = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return { file, data: JSON.parse(await fs.readFile(file, 'utf8')) }
    } catch (error) {
      last = error
      await sleep(60)
    }
  }
  if (last?.code === 'ENOENT') {
    throw fail(t(locale, 'fileMissing', { file }))
  }
  throw fail(t(locale, 'readFailed', { file, reason: last?.message ?? last }))
}

async function writeStore(file, data) {
  const text = `${JSON.stringify(data, null, 2)}\n`
  let last = null
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await fs.writeFile(file, text, 'utf8')
      return
    } catch (error) {
      last = error
      await sleep(60)
    }
  }
  throw fail(t(locale, 'writeFailed', { file, reason: last?.message ?? last }))
}

let backupSeq = 0

async function backup(file) {
  const stamp = `${Date.now()}-${String(backupSeq++).padStart(4, '0')}`
  const copy = `${file}.bak.${stamp}`
  try {
    await fs.copyFile(file, copy)
    const mode = (await fs.stat(file)).mode & 0o777
    await fs.chmod(copy, mode).catch(() => undefined)
  } catch (error) {
    throw fail(t(locale, 'backupFailed', { reason: error?.message ?? error }))
  }
  const dir = path.dirname(file)
  const prefix = `${path.basename(file)}.bak.`
  try {
    const names = (await fs.readdir(dir)).filter((name) => name.startsWith(prefix)).sort()
    for (const name of names.slice(0, Math.max(0, names.length - KEEP_BACKUPS))) {
      await fs.unlink(path.join(dir, name)).catch(() => undefined)
    }
  } catch {}
}

function splitEndpoint(value) {
  try {
    const parsed = new URL(value)
    return {
      host: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? '443' : '80')
    }
  } catch {
    return { host: '', port: '' }
  }
}

function rowsOf(data) {
  const rows = []
  const environments = Array.isArray(data?.environments) ? data.environments : []
  for (const environment of environments) {
    const endpoints = Array.isArray(environment?.endpoints) ? environment.endpoints : []
    const endpoint =
      endpoints.find((item) => item?.id === environment?.preferredEndpointId) ?? endpoints[0]
    if (!endpoint) continue
    const address = splitEndpoint(String(endpoint?.endpoint ?? ''))
    rows.push({
      environmentId: String(environment?.id ?? ''),
      name: String(environment?.name ?? '(unnamed)'),
      endpointId: String(endpoint?.id ?? ''),
      endpoint: String(endpoint?.endpoint ?? ''),
      host: address.host,
      port: address.port,
      dependency: environment?.connectionDependency ?? null
    })
  }
  return rows.sort((a, b) => a.name.localeCompare(b.name) || a.endpoint.localeCompare(b.endpoint))
}

function cleanHost(value) {
  const host = String(value ?? '').trim()
  if (!/^[A-Za-z0-9._-]+$/.test(host)) throw fail(t(locale, 'badHost', { host }))
  return host
}

function cleanScheme(value) {
  return value === 'wss' ? 'wss' : 'ws'
}

function cleanPort(value) {
  const port = String(value ?? '').trim()
  const number = Number(port)
  if (!Number.isInteger(number) || number < 1 || number > 65535) {
    throw fail(t(locale, 'badPort', { port }))
  }
  return number
}

function probe(host, port, timeout = PROBE_TIMEOUT) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      resolve(false)
      return
    }
    let socket
    try {
      socket = net.connect({ host, port })
    } catch {
      resolve(false)
      return
    }
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(value)
    }
    socket.setTimeout(timeout)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function handshake(host, port, scheme) {
  return new Promise((resolve) => {
    const socket =
      scheme === 'wss' ? tls.connect({ host, port, servername: host }) : net.connect({ host, port })
    let settled = false
    let connected = false
    let buffer = ''

    const finish = (verdict, detail) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({ verdict, detail })
    }

    socket.setTimeout(HANDSHAKE_TIMEOUT)
    socket.once('connect', () => {
      connected = true
    })
    socket.once('secureConnect', () => {
      connected = true
      send()
    })
    socket.once('connect', () => {
      if (scheme !== 'wss') send()
    })
    socket.once('timeout', () => finish('timeout', t(locale, 'timeoutShort')))
    socket.on('error', (error) => {
      if (scheme === 'wss' && connected) finish('tls-error', error?.code ?? error?.message ?? 'TLS error')
      else finish('refused', error?.code ?? error?.message ?? 'connection failed')
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('latin1')
      if (!buffer.includes('\r\n')) return
      const line = buffer.split('\r\n')[0].trim()
      if (/\s101\s/.test(line)) finish('ok', line)
      else finish('not-websocket', line || t(locale, 'emptyAnswer'))
    })

    function send() {
      const key = randomBytes(16).toString('base64')
      socket.write(
        `GET / HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`
      )
    }
  })
}

function cliCandidates() {
  const list = [process.env.ORCA_CLI_COMMAND?.trim(), 'orca']
  if (process.platform === 'darwin') list.push('/Applications/Orca.app/Contents/Resources/bin/orca')
  return list.filter(Boolean)
}

function parseCli(output, stderr) {
  const text = String(output ?? '').trim()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {}
  if (parsed?.ok === false) {
    const error = parsed.error ?? {}
    const message = `${error.code ?? t(locale, 'errorFallback')}: ${String(error.message ?? error.reason ?? '')}`.slice(0, 180)
    return { ok: false, message }
  }
  if (parsed?.ok === true) return { ok: true, message: t(locale, 'runtimeAnswered') }
  const details = text || String(stderr ?? '').trim()
  return { ok: false, message: t(locale, 'noAnswer', { text: details.slice(0, 160) }) }
}

function runCli(cli, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cli, args, { timeout }, (error, stdout, stderr) => {
      if (error?.code === 'ENOENT') {
        reject(error)
        return
      }
      if (error?.killed || error?.code === 'ETIMEDOUT') {
        reject(error)
        return
      }
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
    })
  })
}

async function orcaCheck(name) {
  let last = null
  for (const cli of cliCandidates()) {
    try {
      const { stdout, stderr } = await runCli(cli, ['repo', 'list', '--environment', name, '--json'], CLI_TIMEOUT)
      return parseCli(stdout, stderr)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        last = error
        continue
      }
      return { ok: false, message: String(error?.code ?? error?.message ?? error) }
    }
  }
  return { ok: false, message: (last ? t(locale, 'cliMissingReason', { reason: last.message }) : t(locale, 'cliMissing')).slice(0, 180) }
}

async function setEndpoint(input) {
  const host = cleanHost(input.host)
  const port = cleanPort(input.port)
  const scheme = cleanScheme(input.scheme)
  const { file, data } = await readStore()
  const environments = Array.isArray(data?.environments) ? data.environments : []
  const environment = environments.find((item) => item?.id === input.environmentId)
  if (!environment) throw fail(t(locale, 'envGone'))
  const endpoints = Array.isArray(environment.endpoints) ? environment.endpoints : []
  const endpoint = endpoints.find((item) => item?.id === input.endpointId)
  if (!endpoint) throw fail(t(locale, 'endpointGone'))

  const old = String(endpoint.endpoint ?? '')
  const next = `${scheme}://${host}:${port}`
  await backup(file)
  endpoint.endpoint = next
  await writeStore(file, data)

  const reachable = await probe(host, port)
  return {
    ok: true,
    message: `${old} -> ${next}` + t(locale, reachable ? 'portAnswers' : 'portSilent'),
    endpoint: next,
    reachable
  }
}

export default function activate(orca) {
  orca.panels.handle('endpoints.list', async () => {
    await readLocale(orca)
    const { data } = await readStore()
    return { endpoints: rowsOf(data), warning: null }
  })

  orca.panels.handle('endpoints.set', async (input) => {
    await readLocale(orca)
    return setEndpoint(input)
  })

  orca.panels.handle('endpoints.test', async ({ name, host, port, scheme, applied }) => {
    await readLocale(orca)
    const target = cleanHost(host)
    const portNumber = cleanPort(port)
    const result = await handshake(target, portNumber, cleanScheme(scheme))
    const orcaAnswer = applied === true ? await orcaCheck(String(name ?? '')) : null
    return {
      handshake: result.verdict,
      detail: result.detail,
      orca: orcaAnswer,
      skipped: orcaAnswer ? null : t(locale, 'skippedDraft')
    }
  })

  orca.panels.handle('endpoints.probe', async ({ targets }) => {
    const list = (Array.isArray(targets) ? targets : [])
      .map((entry) => ({ host: String(entry?.host ?? '').trim(), port: String(entry?.port ?? '').trim() }))
      .filter((entry) => /^[A-Za-z0-9._-]+$/.test(entry.host) && /^\d+$/.test(entry.port))
      .slice(0, 64)
    if (list.length === 0) return { reachable: [] }
    const reachable = await Promise.all(list.map((entry) => probe(entry.host, Number(entry.port))))
    return { reachable }
  })
}
