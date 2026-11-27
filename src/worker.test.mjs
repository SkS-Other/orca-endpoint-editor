import { promises as fs } from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, assert, beforeEach, mockHost, mountWorker, test } from 'orca/testing'
import * as workerModule from '../worker/main.mjs'

let dir = ''
let file = ''

const baseStore = {
  version: 1,
  environments: [
    {
      id: 'env-dev',
      name: 'Dev/Linux',
      connectionDependency: null,
      endpoints: [
        {
          id: 'ws-env-dev',
          kind: 'websocket',
          endpoint: 'ws://192.0.2.10:40455',
          deviceToken: 'secret-token',
          publicKeyB64: 'secret-key'
        }
      ]
    },
    {
      id: 'env-win',
      name: 'Dev/Win',
      connectionDependency: 'ssh-tunnel',
      endpoints: [{ id: 'ws-env-win', endpoint: 'ws://127.0.0.1:54144/' }]
    },
    { id: 'env-empty', name: 'Empty', endpoints: [] }
  ]
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-endpoint-editor-'))
  file = path.join(dir, 'orca-environments.json')
  process.env.ORCA_USER_DATA_PATH = dir
  await fs.writeFile(file, JSON.stringify(baseStore, null, 2))
})

afterEach(async () => {
  delete process.env.ORCA_USER_DATA_PATH
  delete process.env.ORCA_CLI_COMMAND
  await fs.rm(dir, { recursive: true, force: true })
})

async function worker(storage) {
  return mountWorker(workerModule, {
    host: mockHost({ capabilities: ['storage:own'], ...(storage ? { storage } : {}) })
  })
}

async function stored() {
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

async function listen(handler) {
  const server = net.createServer(handler)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: server.address().port }
}

async function close(server) {
  await new Promise((resolve) => server.close(resolve))
}

test('lists saved environments and their endpoints', async () => {
  const answer = await (await worker()).request('endpoints.list')
  assert.deepEqual(
    answer.endpoints.map((row) => [row.name, row.host, row.port, row.dependency]),
    [
      ['Dev/Linux', '192.0.2.10', '40455', null],
      ['Dev/Win', '127.0.0.1', '54144', 'ssh-tunnel']
    ]
  )
})

test('draws one row per environment and prefers its preferred endpoint', async () => {
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 1,
      environments: [
        {
          id: 'env-multi',
          name: 'Multi',
          preferredEndpointId: 'ws-b',
          endpoints: [
            { id: 'ws-a', endpoint: 'ws://192.0.2.10:1000' },
            { id: 'ws-b', endpoint: 'ws://192.0.2.11:2000' }
          ]
        },
        { id: 'env-fallback', name: 'Fallback', endpoints: [{ id: 'ws-c', endpoint: 'ws://192.0.2.12:3000' }] },
        { id: 'env-empty', name: 'Empty', endpoints: [] }
      ]
    })
  )
  const answer = await (await worker()).request('endpoints.list')
  assert.deepEqual(
    answer.endpoints.map((row) => [row.name, row.endpointId, row.host, row.port]),
    [
      ['Fallback', 'ws-c', '192.0.2.12', '3000'],
      ['Multi', 'ws-b', '192.0.2.11', '2000']
    ]
  )
})

test('says which file is missing', async () => {
  await fs.rm(file)
  const failure = await (await worker()).request('endpoints.list').then(
    () => null,
    (thrown) => thrown.message
  )
  assert.match(String(failure), /environments file was not found/)
  assert.match(String(failure), /orca-environments\.json/)
})

test('speaks Russian when the panel stored a Russian locale', async () => {
  await fs.rm(file)
  const failure = await (await worker({ locale: 'ru-RU' })).request('endpoints.list').then(
    () => null,
    (thrown) => thrown.message
  )
  assert.match(String(failure), /Файл окружений Orca не найден/)
})

test('writes the requested scheme and keeps the secrets', async () => {
  const { server, port } = await listen((socket) => socket.destroy())
  try {
    const answer = await (await worker()).request('endpoints.set', {
      environmentId: 'env-dev',
      endpointId: 'ws-env-dev',
      host: '127.0.0.1',
      port: String(port),
      scheme: 'ws'
    })

    assert.equal(answer.endpoint, `ws://127.0.0.1:${port}`)
    assert.equal(answer.reachable, true)

    const data = await stored()
    const endpoint = data.environments[0].endpoints[0]
    assert.equal(endpoint.endpoint, `ws://127.0.0.1:${port}`)
    assert.equal(endpoint.deviceToken, 'secret-token')
    assert.equal(endpoint.publicKeyB64, 'secret-key')
  } finally {
    await close(server)
  }
})

test('leaves the file alone when the host or port is invalid', async () => {
  const before = await fs.readFile(file, 'utf8')
  const mounted = await worker()

  await assert.rejects(
    mounted.request('endpoints.set', {
      environmentId: 'env-dev',
      endpointId: 'ws-env-dev',
      host: '1.2.3.4; rm -rf /',
      port: '40455',
      scheme: 'ws'
    })
  )
  await assert.rejects(
    mounted.request('endpoints.set', {
      environmentId: 'env-dev',
      endpointId: 'ws-env-dev',
      host: '192.0.2.10',
      port: '70000',
      scheme: 'ws'
    })
  )
  assert.equal(await fs.readFile(file, 'utf8'), before)
})

test('refuses an endpoint that is no longer saved', async () => {
  const failure = await (await worker())
    .request('endpoints.set', {
      environmentId: 'env-dev',
      endpointId: 'gone',
      host: '192.0.2.10',
      port: '40455',
      scheme: 'ws'
    })
    .then(
      () => null,
      (thrown) => thrown.message
    )
  assert.match(String(failure), /no longer saved/)
})

test('keeps only the ten newest backups', async () => {
  await fs.chmod(file, 0o600)
  const mounted = await worker()
  for (let index = 0; index < 12; index += 1) {
    await mounted.request('endpoints.set', {
      environmentId: 'env-dev',
      endpointId: 'ws-env-dev',
      host: '127.0.0.1',
      port: String(1000 + index),
      scheme: 'ws'
    })
  }
  const backups = (await fs.readdir(dir)).filter((name) => name.startsWith('orca-environments.json.bak.'))
  assert.equal(backups.length, 10)
  const mode = (await fs.stat(path.join(dir, backups[0]))).mode & 0o777
  assert.equal(mode, 0o600, 'a backup keeps the secrets file private')
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
})

test('probes a live port and a dead one in input order', async () => {
  const { server, port } = await listen((socket) => socket.destroy())
  try {
    const answer = await (await worker()).request('endpoints.probe', {
      targets: [
        { host: '127.0.0.1', port: String(port) },
        { host: '127.0.0.1', port: '1' }
      ]
    })
    assert.deepEqual(answer.reachable, [true, false])
  } finally {
    await close(server)
  }
})

test('accepts a WebSocket handshake', async () => {
  const { server, port } = await listen((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    })
  })
  try {
    const result = await (await worker()).request('endpoints.test', {
      environmentId: 'env-dev',
      endpointId: 'ws-env-dev',
      name: 'Dev/Linux',
      host: '127.0.0.1',
      port: String(port),
      scheme: 'ws',
      applied: false
    })
    assert.equal(result.handshake, 'ok')
    assert.match(result.detail, /101/)
    assert.equal(result.orca, null)
    assert.equal(result.skipped, 'apply the address first')
  } finally {
    await close(server)
  }
})

test('reports something that is not a WebSocket', async () => {
  const { server, port } = await listen((socket) => {
    socket.once('data', () => socket.end('HTTP/1.1 404 Not Found\r\n\r\n'))
  })
  try {
    const result = await (await worker()).request('endpoints.test', {
      environmentId: 'env-dev',
      endpointId: 'ws-env-dev',
      name: 'Dev/Linux',
      host: '127.0.0.1',
      port: String(port),
      scheme: 'ws',
      applied: false
    })
    assert.equal(result.handshake, 'not-websocket')
    assert.match(result.detail, /404/)
  } finally {
    await close(server)
  }
})

test('reports the runtime answer from the orca CLI', async () => {
  const { server, port } = await listen((socket) => {
    socket.once('data', () => {
      socket.end('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')
    })
  })
  const cli = path.join(dir, 'orca')
  await fs.writeFile(cli, '#!/bin/sh\nprintf \'%s\' \'{"ok":false,"error":{"code":"remote_runtime_unavailable","message":"no route"}}\'\nexit 1\n')
  await fs.chmod(cli, 0o755)
  process.env.ORCA_CLI_COMMAND = cli
  try {
    const result = await (await worker()).request('endpoints.test', {
      environmentId: 'env-dev',
      endpointId: 'ws-env-dev',
      name: 'Dev/Linux',
      host: '127.0.0.1',
      port: String(port),
      scheme: 'ws',
      applied: true
    })
    assert.equal(result.handshake, 'ok')
    assert.equal(result.orca.ok, false)
    assert.match(result.orca.message, /^remote_runtime_unavailable: no route/)
    assert.equal(result.skipped, null)
  } finally {
    await close(server)
  }
})
