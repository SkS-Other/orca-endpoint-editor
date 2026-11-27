import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Collapsible,
  EmptyState,
  env,
  IconButton,
  Input,
  plugin,
  RadioGroup,
  read,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  storage,
  Text,
  update,
  type PanelContext
} from 'orca'
import { localeOf, t } from './i18n'
import type { ConnectionTest, Preset, Scheme, ServerEndpoint } from './protocol'

/** null until the worker answers; [] when it answered with nothing. */
const rows = atom<ServerEndpoint[] | null>(null)
/** Which environment is selected; survives a panel restart. */
const selected = atom('selected', '', { persist: 'plugin' })
/** Presets per environment id, mirrored into the plugin's own storage. */
const presets = atom<Record<string, Preset[]>>({})
const PRESETS_KEY = 'presets'
/** Unsaved Host/Port/Scheme edits, so a Refresh or Probe does not throw away typing. */
const drafts = atom<Record<string, { host: string; port: string; scheme: Scheme }>>({})
/** Last probe result per "host:port". */
const reach = atom<Record<string, boolean>>({})
const presetName = atom('')
/** The preset being renamed, with its in-progress name. */
const renaming = atom<{ id: string; name: string } | null>(null)
const error = atom<string | null>(null)
const note = atom<string | null>(null)
const busy = atom<string | null>(null)
const probing = atom(false)
/** The environment whose connection is being tested right now. */
const testingEnv = atom<string | null>(null)
/** The last connection test, with the environment it belongs to. */
const tested = atom<{ environmentId: string; result: ConnectionTest } | null>(null)

const MAX_TARGETS = 64

function reason(thrown: unknown): string {
  if (thrown instanceof Error) return thrown.message
  return String(thrown)
}

function keyOf(host: string, port: string): string {
  return `${host.trim()}:${port.trim()}`
}

/** The tab label; a duplicate name would otherwise draw the same tab twice. */
export function tabLabel(item: ServerEndpoint, all: ServerEndpoint[]): string {
  const sameName = all.filter((other) => other.name === item.name)
  if (sameName.length < 2) return item.name
  const address = `${item.host}:${item.port}`
  const sameAddress = sameName.filter((other) => `${other.host}:${other.port}` === address)
  if (sameAddress.length < 2) return `${item.name} · ${address}`
  return `${item.name} · ${address} (${sameAddress.indexOf(item) + 1})`
}

function split(endpoint: string): { host: string; port: string; scheme: Scheme } {
  try {
    const parsed = new URL(endpoint)
    return {
      host: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? '443' : '80'),
      scheme: parsed.protocol === 'wss:' || parsed.protocol === 'https:' ? 'wss' : 'ws'
    }
  } catch {
    return { host: '', port: '', scheme: 'ws' }
  }
}

/**
 * The scheme an address most likely speaks, for presets saved before schemes were stored.
 * TLS is what a public name on a TLS port has; a private or overlay address is plaintext.
 */
function defaultScheme(host: string, port: string): Scheme {
  const clean = host.trim()
  if (port.trim() === '443' || port.trim() === '8443') return 'wss'
  if (/^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|127\.)/.test(clean)) {
    return 'ws'
  }
  if (['localhost', '::1'].includes(clean)) return 'ws'
  if (/\.(?:local|internal|lan|ts\.net)$/i.test(clean)) return 'ws'
  return 'wss'
}

/** True when the saved endpoint already points at this scheme, host and port. */
function savedAs(endpoint: string, host: string, port: string, scheme: Scheme): boolean {
  const parts = split(endpoint)
  return parts.host === host.trim() && parts.port === port.trim() && parts.scheme === scheme
}

/** Endpoints Orca rewrites on its own (an SSH tunnel it owns); editing them is pointless. */
function managed(row: ServerEndpoint): boolean {
  if (row.dependency === 'ssh-tunnel') return true
  return row.host === '127.0.0.1' || row.host === 'localhost' || row.host === '::1'
}

function draftOf(row: ServerEndpoint): { host: string; port: string; scheme: Scheme } {
  return read(drafts)[row.endpointId] ?? { host: row.host, port: row.port, scheme: split(row.endpoint).scheme }
}

function setDraft(row: ServerEndpoint, change: Partial<{ host: string; port: string; scheme: Scheme }>): void {
  const base = draftOf(row)
  update(drafts, (all) => ({ ...all, [row.endpointId]: { ...base, ...change } }))
}

function dirtyOf(row: ServerEndpoint): boolean {
  const draft = draftOf(row)
  return (
    draft.host.trim() !== row.host || draft.port.trim() !== row.port || draft.scheme !== split(row.endpoint).scheme
  )
}

function clearDraft(endpointId: string): void {
  update(drafts, (all) => {
    const next = { ...all }
    delete next[endpointId]
    return next
  })
}

/** What the two-step test proved, in words. */
function describeTest(
  result: ConnectionTest,
  locale: ReturnType<typeof localeOf>
): { tone: 'success' | 'warning' | 'danger'; title: string; body: string } {
  const handshake: Record<string, string> = {
    ok: t(locale, 'handshakeOk'),
    refused: t(locale, 'handshakeRefused'),
    'not-websocket': t(locale, 'handshakeNotWs'),
    'tls-error': t(locale, 'handshakeTls'),
    timeout: t(locale, 'handshakeTimeout'),
    unknown: t(locale, 'handshakeUnknown')
  }
  const head = handshake[result.handshake] ?? result.handshake
  const detail = result.detail ? ` (${result.detail})` : ''
  if (result.handshake !== 'ok') {
    return {
      tone: 'danger',
      title: t(locale, 'testNoConnection'),
      body: t(locale, 'bodyNoConnection', { head, detail })
    }
  }
  if (result.orca?.ok) {
    return {
      tone: 'success',
      title: t(locale, 'testWorks'),
      body: t(locale, 'bodyWorks', { head })
    }
  }
  if (result.orca) {
    return {
      tone: 'warning',
      title: t(locale, 'testWsOrca'),
      body: t(locale, 'bodyWsOrca', { head, message: result.orca.message })
    }
  }
  return {
    tone: 'warning',
    title: t(locale, 'testWs'),
    body: t(locale, 'bodyWs', {
      head,
      skipped: result.skipped ?? t(locale, 'defaultSkipped')
    })
  }
}

async function testConnection(row: ServerEndpoint): Promise<void> {
  const draft = draftOf(row)
  set(testingEnv, row.environmentId)
  set(error, null)
  set(tested, null)
  try {
    const result = await plugin.request(
      'endpoints.test',
      {
        environmentId: row.environmentId,
        endpointId: row.endpointId,
        name: row.name,
        host: draft.host.trim(),
        port: draft.port.trim(),
        scheme: draft.scheme,
        applied: !dirtyOf(row)
      },
      { timeoutMs: 90000 }
    )
    set(tested, { environmentId: row.environmentId, result })
  } catch (thrown) {
    set(error, reason(thrown))
  } finally {
    set(testingEnv, null)
  }
}

function reachBadge(host: string, port: string, isProbing: boolean) {
  const locale = localeOf(env.locale)
  const value = read(reach)[keyOf(host, port)]
  if (value === true) return <Badge tone="success">{t(locale, 'reachYes')}</Badge>
  if (value === false) return <Badge tone="danger">{t(locale, 'reachNo')}</Badge>
  if (isProbing) return <Badge tone="neutral">{t(locale, 'reachChecking')}</Badge>
  return <Badge tone="neutral">{t(locale, 'reachUnknown')}</Badge>
}

async function probeAll(): Promise<void> {
  if (read(probing)) return
  const locale = localeOf(env.locale)
  const list = read(rows) ?? []
  const all = read(presets)
  const targets: { host: string; port: string }[] = []
  const seen = new Set<string>()
  const push = (host: string, port: string) => {
    const cleanHost = host.trim()
    const cleanPort = port.trim()
    const key = keyOf(cleanHost, cleanPort)
    if (!cleanHost || !cleanPort || seen.has(key) || targets.length >= MAX_TARGETS) return
    seen.add(key)
    targets.push({ host: cleanHost, port: cleanPort })
  }
  for (const row of list) {
    push(row.host, row.port)
    for (const preset of all[row.environmentId] ?? []) push(preset.host, preset.port)
  }
  if (targets.length === 0) return
  set(probing, true)
  try {
    const answer = await plugin.request('endpoints.probe', { targets }, { timeoutMs: 60000 })
    const map: Record<string, boolean> = {}
    targets.forEach((target, index) => {
      map[keyOf(target.host, target.port)] = answer.reachable[index] === true
    })
    set(reach, map)
  } catch (thrown) {
    set(error, t(locale, 'probeFailed', { reason: reason(thrown) }))
  } finally {
    set(probing, false)
  }
}

/** Drops presets of environments Orca no longer has; they can never be applied again. */
function prunePresets(environmentIds: string[]): void {
  const all = read(presets)
  const kept: Record<string, Preset[]> = {}
  let changed = false
  for (const [id, list] of Object.entries(all)) {
    if (environmentIds.includes(id)) kept[id] = list
    else changed = true
  }
  if (changed) persistPresets(kept)
}

async function refresh(): Promise<void> {
  try {
    const answer = await plugin.request('endpoints.list')
    set(rows, answer.endpoints)
    prunePresets(answer.endpoints.map((row) => row.environmentId))
    const current = read(selected)
    if (!answer.endpoints.some((row) => row.environmentId === current)) {
      set(selected, answer.endpoints[0]?.environmentId ?? '')
    }
    void probeAll()
  } catch (thrown) {
    set(rows, [])
    set(error, reason(thrown))
  }
}

async function write(row: ServerEndpoint, host: string, port: string, scheme: Scheme): Promise<void> {
  set(busy, row.environmentId)
  set(error, null)
  set(note, null)
  let failure: string | null = null
  try {
    const answer = await plugin.request('endpoints.set', {
      environmentId: row.environmentId,
      endpointId: row.endpointId,
      host: host.trim(),
      port: port.trim(),
      scheme
    })
    set(note, `${row.name}: ${answer.message}`)
    clearDraft(row.endpointId)
  } catch (thrown) {
    failure = reason(thrown)
  } finally {
    set(busy, null)
  }
  // Always re-read: a failed probe still means the file may already be rewritten.
  await refresh()
  if (failure) set(error, failure)
}

function persistPresets(next: Record<string, Preset[]>): void {
  set(presets, next)
  void storage.set(PRESETS_KEY, next).catch((thrown) => {
    set(error, t(localeOf(env.locale), 'presetsSaveFailed', { reason: reason(thrown) }))
  })
}

async function loadPresets(): Promise<void> {
  try {
    const stored = await storage.get(PRESETS_KEY)
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) {
      const raw = stored as Record<string, Preset[]>
      const filled: Record<string, Preset[]> = {}
      for (const [environmentId, list] of Object.entries(raw)) {
        filled[environmentId] = (Array.isArray(list) ? list : []).map((preset) => ({
          ...preset,
          scheme: preset.scheme === 'wss' || preset.scheme === 'ws' ? preset.scheme : defaultScheme(preset.host, preset.port)
        }))
      }
      set(presets, filled)
    }
  } catch (thrown) {
    set(error, t(localeOf(env.locale), 'presetsLoadFailed', { reason: reason(thrown) }))
  }
}

function savePreset(row: ServerEndpoint): void {
  const draft = draftOf(row)
  const host = draft.host.trim()
  const port = draft.port.trim()
  if (!host || !port) return
  const name = read(presetName).trim() || `${host}:${port}`
  const next: Preset = {
    id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    host,
    port,
    scheme: draft.scheme
  }
  const all = read(presets)
  const kept = (all[row.environmentId] ?? []).filter((preset) => !(preset.host === host && preset.port === port))
  persistPresets({ ...all, [row.environmentId]: [...kept, next] })
  set(presetName, '')
  void probeAll()
}

function removePreset(environmentId: string, id: string): void {
  const all = read(presets)
  persistPresets({ ...all, [environmentId]: (all[environmentId] ?? []).filter((preset) => preset.id !== id) })
  if (read(renaming)?.id === id) set(renaming, null)
}

function renamePreset(environmentId: string, id: string, name: string): void {
  const trimmed = name.trim()
  if (!trimmed) return
  const all = read(presets)
  persistPresets({
    ...all,
    [environmentId]: (all[environmentId] ?? []).map((preset) =>
      preset.id === id ? { ...preset, name: trimmed } : preset
    )
  })
  set(renaming, null)
}

export async function setup(_ctx: PanelContext): Promise<void> {
  await storage.set('locale', env.locale).catch(() => undefined)
  await loadPresets()
  await refresh()
}

export default function Panel() {
  const locale = localeOf(env.locale)
  const list = read(rows)
  const selectedId = read(selected)
  const allPresets = read(presets)
  const pending = read(busy)
  const isProbing = read(probing)
  const testing = read(testingEnv)
  const testResult = read(tested)
  const nameDraft = read(presetName)
  const rename = read(renaming)
  const failure = read(error)
  const done = read(note)

  const row = (list ?? []).find((item) => item.environmentId === selectedId) ?? (list ?? [])[0] ?? null
  const envPresets = row
    ? [...(allPresets[row.environmentId] ?? [])].sort((a, b) => a.name.localeCompare(b.name))
    : []
  const blocked = row ? managed(row) : true
  const draft = row ? draftOf(row) : { host: '', port: '', scheme: 'wss' as Scheme }
  const dirty = row ? dirtyOf(row) : false
  const testInfo =
    row && testResult && testResult.environmentId === row.environmentId
      ? describeTest(testResult.result, locale)
      : null
  const isTesting = row ? testing === row.environmentId : false

  return (
    <Stack gap="md">
      <Row justify="between" align="end" gap="sm">
        <Box grow minWidth={0}>
          <Select
            label={t(locale, 'environment')}
            value={row?.environmentId ?? ''}
            options={(list ?? []).map((item) => ({
              value: item.environmentId,
              label: tabLabel(item, list ?? [])
            }))}
            disabled={list === null || list.length === 0}
            onChange={(value) => set(selected, value)}
          />
        </Box>
        <IconButton
          icon="refresh"
          label={t(locale, 'refresh')}
          variant="ghost"
          size="sm"
          disabled={list === null || isProbing}
          onPress={() => {
            set(error, null)
            set(note, null)
            void refresh()
          }}
        />
        {isProbing ? <Spinner label={t(locale, 'spinnerPorts')} labelHidden /> : null}
      </Row>

      {failure ? (
        <Callout tone="danger" title={t(locale, 'error')}>
          {failure}
        </Callout>
      ) : null}
      {done ? (
        <Callout tone="success" title={t(locale, 'done')}>
          {done}
        </Callout>
      ) : null}

      {list === null ? <Spinner label={t(locale, 'loading')} /> : null}
      {list !== null && list.length === 0 && !failure ? (
        <EmptyState
          title={t(locale, 'noEnvironments')}
          description={t(locale, 'noEnvironmentsHint')}
          icon="globe"
        />
      ) : null}

      {row ? (
        <>
          <Stack gap="sm">
            <Row gap="xs" align="center" wrap>
              <Text weight="semibold">{t(locale, 'address')}</Text>
              {reachBadge(draft.host, draft.port, isProbing)}
              {dirty ? <Badge tone="warning">{t(locale, 'edited')}</Badge> : null}
              {blocked ? <Badge tone="neutral">{t(locale, 'managed')}</Badge> : null}
            </Row>
            {dirty ? (
              <Text muted size="xs" truncate>
                {`${t(locale, 'saved')} ${row.endpoint}`}
              </Text>
            ) : null}

            <Row gap="sm" align="end" wrap>
              <Box grow minWidth={0}>
                <Input
                  label={t(locale, 'host')}
                  value={draft.host}
                  disabled={blocked}
                  onChange={(value) => setDraft(row, { host: value })}
                />
              </Box>
              <Box width={120}>
                <Input
                  label={t(locale, 'port')}
                  value={draft.port}
                  maxLength={5}
                  disabled={blocked}
                  onChange={(value) => setDraft(row, { port: value })}
                />
              </Box>
            </Row>

            <RadioGroup
              label={t(locale, 'scheme')}
              orientation="horizontal"
              value={draft.scheme}
              options={[
                { value: 'ws', label: 'ws://' },
                { value: 'wss', label: 'wss://' }
              ]}
              disabled={blocked}
              onChange={(value) => setDraft(row, { scheme: value === 'wss' ? 'wss' : 'ws' })}
            />
            <Text muted size="xs">
              {t(locale, 'schemeNoteShort')}
            </Text>

            <Row justify="between" align="center" gap="sm" wrap>
              <Row gap="xs" align="center">
                <Button
                  size="sm"
                  variant="outline"
                  icon="link"
                  disabled={isTesting || !draft.host.trim() || !draft.port.trim()}
                  onPress={() => void testConnection(row)}
                >
                  {t(locale, 'testConnection')}
                </Button>
                {isTesting ? <Spinner label={t(locale, 'testingConnection')} labelHidden /> : null}
              </Row>
              <Row gap="xs" align="center">
                {pending === row.environmentId ? <Spinner label={t(locale, 'applying')} labelHidden /> : null}
                <Button
                  size="sm"
                  disabled={pending !== null || blocked || !dirty}
                  onPress={() => void write(row, draft.host, draft.port, draft.scheme)}
                >
                  {t(locale, 'apply')}
                </Button>
              </Row>
            </Row>

            {testInfo ? (
              <Callout tone={testInfo.tone} title={testInfo.title}>
                {testInfo.body}
              </Callout>
            ) : null}
          </Stack>

          <Separator />

          <Row justify="between" align="center" gap="sm">
            <Text weight="semibold">
              {envPresets.length > 0
                ? t(locale, 'presetsCount', { count: envPresets.length })
                : t(locale, 'presets')}
            </Text>
            <Button
              size="sm"
              variant="ghost"
              icon="zap"
              disabled={isProbing || list === null}
              onPress={() => void probeAll()}
            >
              {t(locale, 'checkPorts')}
            </Button>
          </Row>

          {envPresets.length === 0 ? (
            <Text muted size="xs">
              {t(locale, 'presetsEmpty')}
            </Text>
          ) : (
            <Stack gap="sm">
              {envPresets.map((preset) => {
                const presetScheme = preset.scheme ?? defaultScheme(preset.host, preset.port)
                const active = savedAs(row.endpoint, preset.host, preset.port, presetScheme)
                const value = read(reach)[keyOf(preset.host, preset.port)]
                const editingName = rename && rename.id === preset.id ? rename.name : null
                if (editingName !== null) {
                  return (
                    <Row key={preset.id} gap="sm" align="end" wrap>
                      <Input
                        label={t(locale, 'newName')}
                        value={editingName}
                        onChange={(next) => set(renaming, { id: preset.id, name: next })}
                        onSubmit={() => renamePreset(row.environmentId, preset.id, editingName)}
                      />
                      <Button
                        size="sm"
                        onPress={() => renamePreset(row.environmentId, preset.id, editingName)}
                      >
                        {t(locale, 'save')}
                      </Button>
                      <Button size="sm" variant="ghost" onPress={() => set(renaming, null)}>
                        {t(locale, 'cancel')}
                      </Button>
                    </Row>
                  )
                }
                return (
                  <Row key={preset.id} justify="between" align="center" gap="sm">
                    <Box grow minWidth={0}>
                      <Stack gap="none" align="start">
                        <Row gap="xs" align="center" wrap>
                          <Text weight="semibold" truncate>
                            {preset.name}
                          </Text>
                          {active ? (
                            <Text tone="success" size="xs" weight="semibold">
                              ●
                            </Text>
                          ) : null}
                          {value === false ? <Badge tone="danger">{t(locale, 'reachNo')}</Badge> : null}
                        </Row>
                        <Text muted size="xs" truncate>
                          {`${presetScheme}://${preset.host}:${preset.port}`}
                        </Text>
                      </Stack>
                    </Box>
                    <Row gap="xs" align="center">
                      {active ? null : (
                        <IconButton
                          icon="check"
                          label={t(locale, 'applyPreset', { name: preset.name })}
                          size="sm"
                          variant="ghost"
                          disabled={pending !== null || blocked}
                          onPress={() => void write(row, preset.host, preset.port, presetScheme)}
                        />
                      )}
                      <IconButton
                        icon="edit"
                        label={t(locale, 'renamePreset', { name: preset.name })}
                        size="sm"
                        variant="ghost"
                        onPress={() => set(renaming, { id: preset.id, name: preset.name })}
                      />
                      <IconButton
                        icon="delete"
                        label={t(locale, 'deletePreset', { name: preset.name })}
                        size="sm"
                        variant="ghost"
                        onPress={() => removePreset(row.environmentId, preset.id)}
                      />
                    </Row>
                  </Row>
                )
              })}
            </Stack>
          )}

          <Row gap="xs" align="end">
            <Box grow minWidth={0}>
              <Input
                label={t(locale, 'presetName')}
                placeholder={t(locale, 'presetPlaceholder')}
                value={nameDraft}
                disabled={blocked}
                onChange={(value) => set(presetName, value)}
                onSubmit={() => savePreset(row)}
              />
            </Box>
            <IconButton
              icon="add"
              label={t(locale, 'savePreset')}
              variant="outline"
              disabled={blocked}
              onPress={() => savePreset(row)}
            />
          </Row>

          {blocked ? (
            <Text muted size="xs">
              {t(locale, 'dependencyHint', {
                dependency: row.dependency ?? t(locale, 'dependencyFallback')
              })}
            </Text>
          ) : null}
        </>
      ) : null}

      <Collapsible title={t(locale, 'howItWorks')}>
        <Text muted size="xs">
          {t(locale, 'footer')}
        </Text>
      </Collapsible>
    </Stack>
  )
}
