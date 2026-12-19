// Read-only external file watcher for novarave.model-router (v1.0.0).
// Tracks canonical directories (and in-home symlink target dirs, capped at 8),
// suppresses self-writes via exact (realPath, sha256) matching, debounces config/rule
// changes (400ms trailing / 2s maxWait / 1s minInterval), throttles optional auth.json
// digest transitions, and reconciles missing/replaced dirs every 60s (unref'd).
import fs from 'node:fs'
import path from 'node:path'
import {
  MAX_READ_FILE_BYTES,
  inspectManagedFilePath,
  isAutomatedTestRuntime,
  isDirectSymlink,
  isPathInsideDir,
  isPluginCheckEnvironment,
  readHermesAuthDigest,
  resolveCanonicalPath,
  resolvePaths,
  sha256Hex
} from '../storage-sync'

export type ExternalChangeCategory = 'config_or_rule' | 'hermes_auth'

export interface FsWatcherLike {
  close: () => void
  on?: (event: 'error', listener: (err: unknown) => void) => unknown
}

export type FsWatcherListener = (eventType: string, filename: string | Buffer | null) => void

export type FsWatcherFactory = (
  dirPath: string,
  options: { persistent: false },
  listener: FsWatcherListener
) => FsWatcherLike

export interface WatcherClockHooks {
  now?: () => number
  debounceMs?: number
  maxWaitMs?: number
  minIntervalMs?: number
  authThrottleMs?: number
  authRetryDelayMs?: number
  authMaxRetries?: number
  reconcileIntervalMs?: number
}

export interface ExternalFileWatcher {
  markKnown: (realPath: string, sha256: string) => void
  reconcile: () => void
  dispose: () => void
}

interface WatchedTarget {
  filePath: string
  filename: string
  kind: ExternalChangeCategory
}

interface WatchedDirSpec {
  dirPath: string
  filenames: Set<string>
  targets: WatchedTarget[]
}

interface ActiveDirEntry {
  watcher: FsWatcherLike
  dev: number | null
  ino: number | null
  filenames: Set<string>
  targets: WatchedTarget[]
}

const MAX_WATCHED_DIRS = 8
const MAX_KNOWN_HASHES = 64
const DEFAULT_DEBOUNCE_MS = 400
const DEFAULT_MAX_WAIT_MS = 2_000
const DEFAULT_MIN_INTERVAL_MS = 1_000
const DEFAULT_AUTH_THROTTLE_MS = 15_000
const DEFAULT_AUTH_RETRY_DELAY_MS = 350
const DEFAULT_AUTH_MAX_RETRIES = 2
const DEFAULT_RECONCILE_INTERVAL_MS = 60_000

let customWatcherFactoryForTest: FsWatcherFactory | null = null
let customWatcherClockForTest: WatcherClockHooks | null = null

export function setWatcherFactoryForTest(
  factory: FsWatcherFactory | null,
  clock?: WatcherClockHooks | null
): void {
  customWatcherFactoryForTest = factory
  if (factory === null) {
    customWatcherClockForTest = null
  } else if (clock !== undefined) {
    customWatcherClockForTest = clock
  }
}

export function isAutomatedTestOrCheckRuntime(): boolean {
  return isPluginCheckEnvironment() || isAutomatedTestRuntime()
}

export function shouldStartExternalWatcher(): boolean {
  if (customWatcherFactoryForTest !== null) {
    return true
  }
  if (isAutomatedTestOrCheckRuntime()) {
    return false
  }
  return process.env.ORCA_MODEL_ROUTER_DISABLE_WATCHER?.trim() !== '1'
}

function defaultFsWatcherFactory(
  dirPath: string,
  options: { persistent: false },
  listener: FsWatcherListener
): FsWatcherLike {
  return fs.watch(dirPath, options, listener)
}

function buildWatchedDirSpecs(): {
  dirs: Map<string, WatchedDirSpec>
  hermesAuthPath: string
} {
  const paths = resolvePaths()
  const dirs = new Map<string, WatchedDirSpec>()

  const registerTarget = (
    rawDir: string,
    filePath: string,
    filename: string,
    kind: ExternalChangeCategory
  ): void => {
    const dirKey = resolveCanonicalPath(rawDir)
    let entry = dirs.get(dirKey)
    if (!entry) {
      if (dirs.size >= MAX_WATCHED_DIRS) {
        return
      }
      entry = {
        dirPath: dirKey,
        filenames: new Set<string>(),
        targets: []
      }
      dirs.set(dirKey, entry)
    }
    entry.filenames.add(filename)
    if (!entry.targets.some((t) => t.filePath === filePath && t.filename === filename && t.kind === kind)) {
      entry.targets.push({ filePath, filename, kind })
    }
  }

  const baseTargets: Array<{ filePath: string; kind: ExternalChangeCategory }> = [
    { filePath: paths.routingJsonPath, kind: 'config_or_rule' },
    { filePath: paths.routingMdPath, kind: 'config_or_rule' },
    { filePath: paths.hermesConfigPath, kind: 'config_or_rule' },
    { filePath: paths.hermesAuthPath, kind: 'hermes_auth' },
    ...paths.globalRuleTargets.map((t) => ({
      filePath: t.path,
      kind: 'config_or_rule' as const
    }))
  ]

  for (const item of baseTargets) {
    registerTarget(path.dirname(item.filePath), item.filePath, path.basename(item.filePath), item.kind)
  }

  for (const ruleTarget of paths.globalRuleTargets) {
    if (!isDirectSymlink(ruleTarget.path) && !isDirectSymlink(path.dirname(ruleTarget.path))) {
      continue
    }
    try {
      const realTarget = fs.realpathSync(ruleTarget.path)
      if (isPathInsideDir(realTarget, paths.homeDir)) {
        registerTarget(path.dirname(realTarget), realTarget, path.basename(realTarget), 'config_or_rule')
      }
    } catch {
      // Ignore broken or unreadable symlinks
    }
  }

  return { dirs, hermesAuthPath: paths.hermesAuthPath }
}

function readCurrentFileSha256(filePath: string): { realPath: string; sha256: string } | null {
  try {
    const identity = inspectManagedFilePath(filePath)
    if (identity.kind !== 'file' || identity.size > MAX_READ_FILE_BYTES) {
      return null
    }
    const raw = fs.readFileSync(identity.realPath)
    return { realPath: identity.realPath, sha256: sha256Hex(raw) }
  } catch {
    return null
  }
}

export function createExternalFileWatcher(params: {
  onExternalChange: (category: ExternalChangeCategory) => void | Promise<void>
}): ExternalFileWatcher {
  const factory = customWatcherFactoryForTest ?? defaultFsWatcherFactory
  const clock = customWatcherClockForTest ?? {}
  const now = clock.now ?? (() => Date.now())
  const debounceMs = clock.debounceMs ?? DEFAULT_DEBOUNCE_MS
  const maxWaitMs = clock.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
  const minIntervalMs = clock.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS
  const authThrottleMs = clock.authThrottleMs ?? DEFAULT_AUTH_THROTTLE_MS
  const authRetryDelayMs = clock.authRetryDelayMs ?? DEFAULT_AUTH_RETRY_DELAY_MS
  const authMaxRetries = clock.authMaxRetries ?? DEFAULT_AUTH_MAX_RETRIES
  const reconcileIntervalMs = clock.reconcileIntervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS

  let disposed = false
  let initialized = false
  const dirWatchers = new Map<string, ActiveDirEntry>()
  const knownHashes = new Map<string, string>()

  let configDirty = false
  let lastConfigFlushAt = 0
  let configDebounceTimer: ReturnType<typeof setTimeout> | null = null
  let configMaxWaitTimer: ReturnType<typeof setTimeout> | null = null
  let configMinIntervalTimer: ReturnType<typeof setTimeout> | null = null
  const pendingConfigTargetPaths = new Set<string>()

  let lastHermesAuthDigest: string | null | undefined = undefined
  let lastAuthBroadcastAt = 0
  let authRetryTimer: ReturnType<typeof setTimeout> | null = null
  let authThrottleTimer: ReturnType<typeof setTimeout> | null = null

  let currentHermesAuthPath = resolvePaths().hermesAuthPath

  const initialAuth = readHermesAuthDigest(currentHermesAuthPath)
  if (initialAuth.kind === 'ok') {
    lastHermesAuthDigest = initialAuth.digest
  } else if (initialAuth.kind === 'missing') {
    lastHermesAuthDigest = null
  }

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null): null => {
    if (timer !== null) {
      clearTimeout(timer)
    }
    return null
  }

  const recordKnownHash = (realPath: string, sha256: string): void => {
    const key = resolveCanonicalPath(realPath)
    knownHashes.delete(key)
    knownHashes.set(key, sha256)
    if (knownHashes.size > MAX_KNOWN_HASHES) {
      const oldest = knownHashes.keys().next().value
      if (oldest !== undefined) {
        knownHashes.delete(oldest)
      }
    }
  }

  const isSelfWriteEchoForTarget = (filePath: string): boolean => {
    const canonical = resolveCanonicalPath(filePath)
    const current = readCurrentFileSha256(filePath)
    if (!current) {
      knownHashes.delete(canonical)
      return false
    }
    const expected = knownHashes.get(current.realPath) ?? knownHashes.get(canonical)
    if (expected !== undefined && expected === current.sha256) {
      return true
    }
    knownHashes.delete(current.realPath)
    knownHashes.delete(canonical)
    return false
  }

  const tryFlushConfig = (): void => {
    configDebounceTimer = clearTimer(configDebounceTimer)
    configMaxWaitTimer = clearTimer(configMaxWaitTimer)
    if (disposed || !configDirty) {
      return
    }

    const currentNow = now()
    const elapsed = currentNow - lastConfigFlushAt
    if (lastConfigFlushAt > 0 && elapsed < minIntervalMs) {
      if (configMinIntervalTimer === null) {
        const waitMs = Math.max(1, minIntervalMs - elapsed)
        configMinIntervalTimer = setTimeout(() => {
          configMinIntervalTimer = null
          tryFlushConfig()
        }, waitMs)
        configMinIntervalTimer.unref?.()
      }
      return
    }

    configMinIntervalTimer = clearTimer(configMinIntervalTimer)
    configDirty = false

    const pendingPaths = Array.from(pendingConfigTargetPaths)
    pendingConfigTargetPaths.clear()

    if (pendingPaths.length > 0 && pendingPaths.every((p) => isSelfWriteEchoForTarget(p))) {
      return
    }

    lastConfigFlushAt = currentNow
    void Promise.resolve(params.onExternalChange('config_or_rule')).catch(() => undefined)
  }

  const scheduleConfigChange = (targets: readonly WatchedTarget[]): void => {
    if (disposed) return

    let hasExternalTarget = false
    for (const target of targets) {
      if (!isSelfWriteEchoForTarget(target.filePath)) {
        hasExternalTarget = true
        pendingConfigTargetPaths.add(target.filePath)
      }
    }
    if (!hasExternalTarget) {
      return
    }

    configDirty = true
    configDebounceTimer = clearTimer(configDebounceTimer)
    configDebounceTimer = setTimeout(() => {
      configDebounceTimer = null
      tryFlushConfig()
    }, debounceMs)
    configDebounceTimer.unref?.()

    if (configMaxWaitTimer === null) {
      configMaxWaitTimer = setTimeout(() => {
        configMaxWaitTimer = null
        tryFlushConfig()
      }, maxWaitMs)
      configMaxWaitTimer.unref?.()
    }
  }

  const handleHermesAuthChange = (attempt: number): void => {
    if (disposed) return

    const digestResult = readHermesAuthDigest(currentHermesAuthPath)
    if (digestResult.kind === 'transient_error') {
      if (attempt < authMaxRetries) {
        authRetryTimer = clearTimer(authRetryTimer)
        authRetryTimer = setTimeout(() => {
          authRetryTimer = null
          handleHermesAuthChange(attempt + 1)
        }, authRetryDelayMs)
        authRetryTimer.unref?.()
      }
      return
    }

    const nextDigest = digestResult.kind === 'ok' ? digestResult.digest : null
    if (lastHermesAuthDigest !== undefined && nextDigest === lastHermesAuthDigest) {
      return
    }

    const currentNow = now()
    if (lastAuthBroadcastAt > 0 && currentNow - lastAuthBroadcastAt < authThrottleMs) {
      if (authThrottleTimer === null) {
        const waitMs = Math.max(1, authThrottleMs - (currentNow - lastAuthBroadcastAt))
        authThrottleTimer = setTimeout(() => {
          authThrottleTimer = null
          handleHermesAuthChange(0)
        }, waitMs)
        authThrottleTimer.unref?.()
      }
      return
    }

    authThrottleTimer = clearTimer(authThrottleTimer)
    lastHermesAuthDigest = nextDigest
    lastAuthBroadcastAt = currentNow
    void Promise.resolve(params.onExternalChange('hermes_auth')).catch(() => undefined)
  }

  const onDirFsEvent = (dirPath: string, rawFilename: string | Buffer | null): void => {
    if (disposed) return
    const entry = dirWatchers.get(dirPath)
    if (!entry) return

    let filename: string | null = null
    if (typeof rawFilename === 'string') {
      filename = rawFilename
    } else if (Buffer.isBuffer(rawFilename)) {
      filename = rawFilename.toString('utf8')
    }

    if (filename !== null) {
      const base = path.basename(filename)
      if (!base || base.includes('.tmp-') || base.includes('.bak-')) {
        return
      }
      if (!entry.filenames.has(base)) {
        return
      }
      const matched = entry.targets.filter((t) => t.filename === base)
      const configTargets = matched.filter((t) => t.kind === 'config_or_rule')
      const hasAuthTarget = matched.some((t) => t.kind === 'hermes_auth')
      if (configTargets.length > 0) {
        scheduleConfigChange(configTargets)
      }
      if (hasAuthTarget) {
        authRetryTimer = clearTimer(authRetryTimer)
        handleHermesAuthChange(0)
      }
      return
    }

    const configTargets = entry.targets.filter((t) => t.kind === 'config_or_rule')
    const hasAuthTarget = entry.targets.some((t) => t.kind === 'hermes_auth')
    if (configTargets.length > 0) {
      scheduleConfigChange(configTargets)
    }
    if (hasAuthTarget) {
      authRetryTimer = clearTimer(authRetryTimer)
      handleHermesAuthChange(0)
    }
  }

  const closeDirEntry = (dirPath: string): void => {
    const existing = dirWatchers.get(dirPath)
    if (!existing) return
    dirWatchers.delete(dirPath)
    try {
      existing.watcher.close()
    } catch {
      // ignore watcher close errors
    }
  }

  const attachDirWatcher = (
    spec: WatchedDirSpec,
    dev: number | null,
    ino: number | null
  ): boolean => {
    closeDirEntry(spec.dirPath)
    try {
      const watcher = factory(spec.dirPath, { persistent: false }, (_eventType, filename) => {
        onDirFsEvent(spec.dirPath, filename)
      })
      watcher.on?.('error', () => {
        closeDirEntry(spec.dirPath)
      })
      dirWatchers.set(spec.dirPath, {
        watcher,
        dev,
        ino,
        filenames: new Set(spec.filenames),
        targets: [...spec.targets]
      })
      return true
    } catch {
      return false
    }
  }

  const reconcile = (): void => {
    if (disposed) return
    const { dirs, hermesAuthPath } = buildWatchedDirSpecs()
    currentHermesAuthPath = hermesAuthPath

    for (const existingDir of Array.from(dirWatchers.keys())) {
      if (!dirs.has(existingDir)) {
        closeDirEntry(existingDir)
      }
    }

    const rescanConfigTargets: WatchedTarget[] = []
    let rescanHermesAuth = false

    for (const [dirPath, spec] of dirs) {
      let stat: fs.Stats
      try {
        stat = fs.statSync(dirPath)
      } catch {
        closeDirEntry(dirPath)
        continue
      }
      if (!stat.isDirectory()) {
        closeDirEntry(dirPath)
        continue
      }

      const existing = dirWatchers.get(dirPath)
      if (existing && existing.dev === stat.dev && existing.ino === stat.ino) {
        existing.filenames = new Set(spec.filenames)
        existing.targets = [...spec.targets]
        continue
      }

      const attached = attachDirWatcher(spec, stat.dev, stat.ino)
      if (attached && initialized) {
        for (const target of spec.targets) {
          if (target.kind === 'config_or_rule') {
            rescanConfigTargets.push(target)
          } else if (target.kind === 'hermes_auth') {
            rescanHermesAuth = true
          }
        }
      }
    }

    if (rescanConfigTargets.length > 0) {
      scheduleConfigChange(rescanConfigTargets)
    }
    if (rescanHermesAuth) {
      authRetryTimer = clearTimer(authRetryTimer)
      handleHermesAuthChange(0)
    }
  }

  reconcile()
  initialized = true

  const reconcileTimer = setInterval(() => {
    if (!disposed) {
      reconcile()
    }
  }, reconcileIntervalMs)
  reconcileTimer.unref?.()

  return {
    markKnown(realPath: string, sha256: string): void {
      if (disposed) return
      recordKnownHash(realPath, sha256)
      const parentDir = resolveCanonicalPath(path.dirname(realPath))
      if (!dirWatchers.has(parentDir)) {
        reconcile()
      }
    },

    reconcile,

    dispose(): void {
      if (disposed) return
      disposed = true
      clearInterval(reconcileTimer)
      configDebounceTimer = clearTimer(configDebounceTimer)
      configMaxWaitTimer = clearTimer(configMaxWaitTimer)
      configMinIntervalTimer = clearTimer(configMinIntervalTimer)
      authRetryTimer = clearTimer(authRetryTimer)
      authThrottleTimer = clearTimer(authThrottleTimer)
      configDirty = false
      pendingConfigTargetPaths.clear()
      for (const dirPath of Array.from(dirWatchers.keys())) {
        closeDirEntry(dirPath)
      }
      knownHashes.clear()
    }
  }
}
