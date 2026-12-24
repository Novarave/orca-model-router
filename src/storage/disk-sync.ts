// High-level disk read/sync/cleanup orchestration and environment diagnostics
// for novarave.model-router (v1.0.0).
import fs from 'node:fs'
import path from 'node:path'
import type { RemoveManagedBlocksOutcome } from '../protocol'
import {
  ModelRouterError,
  STAGE_ORDER,
  anyStageUsesHermes,
  computeRouteAlerts,
  computeUnavailablePrefixes,
  configsEqual,
  evaluateCrossFamilyWarnings,
  getSupportedEffortsForModel,
  inferModelFamily,
  isOpenCodeModel,
  pickText,
  shortModelLabel,
  validateModelId,
  type ConfigSource,
  type EnvironmentDiagnostics,
  type GlobalSyncState,
  type HermesAccountHealth,
  type ModelOption,
  type RoutingConfig,
  type SyncTargetStatus,
  type UiLocale
} from '../types'
import {
  BACKUP_SUFFIX,
  BROKEN_SYMLINK_DETAIL,
  INVALID_UTF8_DETAIL,
  MAX_READ_FILE_BYTES,
  NON_REGULAR_FILE_DETAIL,
  OUTSIDE_TMPDIR_DETAIL,
  OVERLAPPING_TARGETS_DETAIL,
  SYMLINK_REJECTED_DETAIL,
  createCorruptBackupExclusive,
  decodeUtf8Strict,
  describeFsError,
  inspectManagedFilePath,
  isDirectSymlink,
  isIsolatedCheckOrTestHost,
  isPathInsideDir,
  isReadOnlyEnvironment,
  localizeFsDetail,
  parentDirectoryExists,
  resolveCanonicalPath,
  resolvePaths,
  sha256Hex,
  writeBackupExclusive,
  writeFileAtomicChecked,
  type BackupFenceOptions,
  type GlobalRuleTarget,
  type PathIdentity,
  type RouterPaths
} from './fs-safe'
import { collectAccountQuotas } from './probes-accounts'
import {
  MAX_DISCOVERED_MODELS,
  discoverCliModelsSnapshot,
  getKnownModelsSnapshot,
  mergeKnownModelsWithCli,
  peekCliModelsCache,
  sortModelOptions
} from './probes-cli'
import {
  collectHermesHealth,
  discoverHermesConfigModels,
  formatHermesPoolSummary,
  hasHermesEnvironment
} from './probes-hermes'
import { renderManagedRuleBlock, renderRoutingJson, renderRoutingMarkdown } from './render'
import {
  AMBIGUOUS_MARKER_DETAIL,
  MALFORMED_MARKER_DETAIL,
  STALE_DISPATCH_DETAIL,
  UNCLOSED_FENCE_DETAIL,
  hasStrictSignedBlock,
  inspectMarkers,
  localizeMarkerDetail,
  markerFailureDetail,
  normalizeRoutingInput,
  removeManagedBlockFromText,
  upsertManagedBlock,
  validateStoredConfig,
  type CapabilityContext
} from './validation'

export type ReadDiskErrorCode =
  | 'corrupted_json'
  | 'unsupported_version'
  | 'invalid_schema'
  | 'unreadable'
  | 'unsafe_path'

export type ReadDiskResult =
  | { kind: 'missing' }
  | {
      kind: 'ok'
      config: RoutingConfig
      rawUpdatedAt: number
      rawSha256?: string
      diskDispatchValid?: boolean
      capabilityUnverified?: boolean
    }
  | { kind: 'error'; code: ReadDiskErrorCode; message: string; fingerprint: string | null }

export type ProbeMode = 'full' | 'cached_only' | 'hermes_cached_only'

export interface StorageSyncOptions {
  homeDir?: string
  locale?: UiLocale
  readOnly?: boolean
  skipDiskWrites?: boolean
  skipCliDiscovery?: boolean
  probeMode?: ProbeMode
  configSource?: ConfigSource
  onAtomicFileWritten?: (realPath: string, sha256: string) => void
  forceRefresh?: boolean
  forceOverwrite?: boolean
  expectedUpdatedAt?: number | null
  expectedSha256?: string | null
  expectedCorruptFingerprint?: string | null
  isolatedSeeded?: boolean
  isolatedStale?: boolean
  knownModels?: readonly ModelOption[]
  cliModelsOverride?: readonly ModelOption[]
  diskReadResult?: ReadDiskResult
  syncTargetsOverride?: readonly SyncTargetStatus[]
  extraWarnings?: readonly string[]
  allowUnverifiedEffort?: boolean
  now?: number
}

export interface RemoveManagedBlocksResult {
  readOnly: boolean
  outcome: RemoveManagedBlocksOutcome
  targets: Array<{ label: string; path: string; removed: boolean; detail: string }>
  warnings: string[]
  writtenRealPaths?: string[]
}

export interface SyncDiskResult {
  written: boolean
  readOnly: boolean
  targets: SyncTargetStatus[]
  corruptBackupPath?: string
  warnings: string[]
  writtenRealPaths?: string[]
}

type StagedGlobalTarget =
  | { kind: 'skip_no_dir'; target: GlobalRuleTarget }
  | { kind: 'skip_error'; target: GlobalRuleTarget; exists: boolean; detail: string }
  | {
      kind: 'write'
      target: GlobalRuleTarget
      identity: Extract<PathIdentity, { kind: 'missing' | 'file' }>
      existed: boolean
      rawBuffer: Buffer | null
      existingText: string
      nextContent: string
      parentDev?: number
      parentIno?: number
    }

function buildCapabilityContext(
  knownModels?: readonly ModelOption[],
  authoritativeModels?: readonly ModelOption[],
  now = Date.now()
): CapabilityContext {
  const freshCli = peekCliModelsCache(now)
  return {
    knownModels: knownModels ?? getKnownModelsSnapshot(now),
    authoritativeModels:
      authoritativeModels !== undefined
        ? authoritativeModels
        : knownModels !== undefined
          ? knownModels
          : freshCli?.fresh
            ? freshCli.value
            : null
  }
}

export function readFromDisk(options?: StorageSyncOptions): ReadDiskResult {
  if (isIsolatedCheckOrTestHost(options)) {
    return { kind: 'missing' }
  }

  const locale = options?.locale ?? 'en'
  const paths = resolvePaths(options?.homeDir, locale)
  const homeReal = resolveCanonicalPath(paths.homeDir)
  const identity = inspectManagedFilePath(paths.routingJsonPath)

  if (identity.kind === 'missing') {
    if (
      isDirectSymlink(paths.orcaDir) ||
      !isPathInsideDir(resolveCanonicalPath(paths.orcaDir), homeReal)
    ) {
      return {
        kind: 'error',
        code: 'unsafe_path',
        message: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale),
        fingerprint: null
      }
    }
    return { kind: 'missing' }
  }
  if (identity.kind === 'unsafe') {
    return {
      kind: 'error',
      code: identity.reason === 'unreadable' ? 'unreadable' : 'unsafe_path',
      message: localizeFsDetail(identity.message, locale),
      fingerprint: null
    }
  }

  const otherManagedPaths = [
    paths.routingMdPath,
    paths.hermesAuthPath,
    paths.hermesConfigPath,
    ...paths.globalRuleTargets.map((item) => item.path)
  ]
  for (const otherPath of otherManagedPaths) {
    const otherIdentity = inspectManagedFilePath(otherPath)
    if (otherIdentity.kind !== 'unsafe' && otherIdentity.realPath === identity.realPath) {
      return {
        kind: 'error',
        code: 'unsafe_path',
        message: localizeFsDetail(OVERLAPPING_TARGETS_DETAIL, locale),
        fingerprint: null
      }
    }
  }

  if (
    isDirectSymlink(paths.orcaDir) ||
    isDirectSymlink(paths.routingJsonPath) ||
    identity.isSymlink ||
    !isPathInsideDir(resolveCanonicalPath(paths.orcaDir), homeReal) ||
    !isPathInsideDir(identity.realPath, homeReal)
  ) {
    return {
      kind: 'error',
      code: 'unsafe_path',
      message: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale),
      fingerprint: null
    }
  }

  if (identity.size > MAX_READ_FILE_BYTES) {
    return {
      kind: 'error',
      code: 'unreadable',
      message: pickText(
        locale,
        'Routing config file exceeds safe size limit; read blocked',
        '路由配置文件体积异常过大，已阻止读取以保护系统稳定'
      ),
      fingerprint: null
    }
  }

  let rawBuffer: Buffer
  try {
    rawBuffer = fs.readFileSync(identity.realPath)
  } catch (error) {
    return {
      kind: 'error',
      code: 'unreadable',
      message: pickText(
        locale,
        `Failed to read routing config: ${describeFsError(error, locale)}`,
        `无法读取路由配置文件：${describeFsError(error, locale)}`
      ),
      fingerprint: null
    }
  }

  const fingerprint = sha256Hex(rawBuffer)

  const decoded = decodeUtf8Strict(rawBuffer)
  if (!decoded.ok) {
    return {
      kind: 'error',
      code: 'corrupted_json',
      message: pickText(
        locale,
        'Routing config file is not valid UTF-8; automatic overwrite blocked',
        '路由配置文件不是有效的 UTF-8 编码，已阻止自动覆盖以保护原始文件'
      ),
      fingerprint
    }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(decoded.text)
  } catch {
    return {
      kind: 'error',
      code: 'corrupted_json',
      message: pickText(
        locale,
        'Routing config JSON syntax is corrupted; automatic overwrite blocked',
        '路由配置文件 JSON 语法损坏，已阻止自动覆盖以保护原始文件'
      ),
      fingerprint
    }
  }

  const capability = buildCapabilityContext(options?.knownModels, undefined, options?.now)
  const validated = validateStoredConfig(parsed, capability)
  if (!validated.ok) {
    return {
      kind: 'error',
      code: validated.code,
      message: validated.message,
      fingerprint
    }
  }

  return {
    kind: 'ok',
    config: validated.config,
    rawUpdatedAt: validated.rawUpdatedAt,
    rawSha256: fingerprint,
    diskDispatchValid: validated.diskDispatchValid,
    ...(validated.capabilityUnverified ? { capabilityUnverified: true } : {})
  }
}

function checkOverlappingTargets(
  paths: RouterPaths,
  jsonIdentity: Extract<PathIdentity, { kind: 'missing' | 'file' }>,
  mdIdentity: Extract<PathIdentity, { kind: 'missing' | 'file' }>,
  ruleIdentities: readonly { target: GlobalRuleTarget; identity: PathIdentity; active: boolean }[],
  locale: UiLocale
): void {
  if (jsonIdentity.realPath === mdIdentity.realPath) {
    throw new ModelRouterError('overlapping_targets', localizeFsDetail(OVERLAPPING_TARGETS_DETAIL, locale))
  }

  const hermesAuthIdentity = inspectManagedFilePath(paths.hermesAuthPath)
  const hermesRealPath =
    hermesAuthIdentity.kind === 'unsafe' ? null : hermesAuthIdentity.realPath
  const hermesConfigIdentity = inspectManagedFilePath(paths.hermesConfigPath)
  const hermesConfigRealPath =
    hermesConfigIdentity.kind === 'unsafe' ? null : hermesConfigIdentity.realPath

  const canonicalRealPaths = new Set<string>([jsonIdentity.realPath, mdIdentity.realPath])
  if (
    (hermesRealPath && canonicalRealPaths.has(hermesRealPath)) ||
    (hermesConfigRealPath && canonicalRealPaths.has(hermesConfigRealPath))
  ) {
    throw new ModelRouterError('overlapping_targets', localizeFsDetail(OVERLAPPING_TARGETS_DETAIL, locale))
  }

  const activeRealPaths = new Set<string>([jsonIdentity.realPath, mdIdentity.realPath])
  for (const entry of ruleIdentities) {
    if (entry.identity.kind === 'unsafe') {
      continue
    }
    const rp = entry.identity.realPath
    if (canonicalRealPaths.has(rp)) {
      throw new ModelRouterError('overlapping_targets', localizeFsDetail(OVERLAPPING_TARGETS_DETAIL, locale))
    }
    if (entry.active) {
      if (
        (hermesRealPath && rp === hermesRealPath) ||
        (hermesConfigRealPath && rp === hermesConfigRealPath)
      ) {
        throw new ModelRouterError('overlapping_targets', localizeFsDetail(OVERLAPPING_TARGETS_DETAIL, locale))
      }
      if (activeRealPaths.has(rp)) {
        throw new ModelRouterError('overlapping_targets', localizeFsDetail(OVERLAPPING_TARGETS_DETAIL, locale))
      }
      activeRealPaths.add(rp)
    }
  }
}

function isRuleTargetInsideHome(
  targetPath: string,
  identity: Extract<PathIdentity, { kind: 'missing' | 'file' }>,
  homeReal: string
): boolean {
  const parentReal = resolveCanonicalPath(path.dirname(targetPath))
  return isPathInsideDir(parentReal, homeReal) && isPathInsideDir(identity.realPath, homeReal)
}

function stageGlobalRuleTarget(
  target: GlobalRuleTarget,
  identity: PathIdentity,
  managedBlock: string,
  homeReal: string,
  locale: UiLocale
): StagedGlobalTarget {
  if (!parentDirectoryExists(target.path)) {
    return { kind: 'skip_no_dir', target }
  }

  if (identity.kind === 'unsafe') {
    return {
      kind: 'skip_error',
      target,
      exists: true,
      detail: localizeFsDetail(identity.message, locale)
    }
  }

  if (!isRuleTargetInsideHome(target.path, identity, homeReal)) {
    return {
      kind: 'skip_error',
      target,
      exists: identity.kind === 'file',
      detail: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
    }
  }

  const isSymlinked =
    isDirectSymlink(target.path) ||
    isDirectSymlink(path.dirname(target.path)) ||
    (identity.kind === 'file' && identity.isSymlink)

  let parentDev: number | undefined
  let parentIno: number | undefined
  try {
    const pStat = fs.statSync(path.dirname(target.path))
    parentDev = pStat.dev
    parentIno = pStat.ino
  } catch {
    return { kind: 'skip_no_dir', target }
  }

  if (identity.kind === 'missing') {
    if (isSymlinked) {
      return {
        kind: 'skip_error',
        target,
        exists: false,
        detail: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
      }
    }
    const nextContent = upsertManagedBlock('', managedBlock)
    return {
      kind: 'write',
      target,
      identity,
      existed: false,
      rawBuffer: null,
      existingText: '',
      nextContent,
      parentDev,
      parentIno
    }
  }

  if (identity.size > MAX_READ_FILE_BYTES) {
    return {
      kind: 'skip_error',
      target,
      exists: true,
      detail: pickText(
        locale,
        'Target rule file exceeds safe size limit; write skipped',
        '目标规则文件体积异常过大，已跳过写入以保护原文件'
      )
    }
  }

  let rawBuffer: Buffer
  try {
    rawBuffer = fs.readFileSync(identity.realPath)
  } catch (error) {
    return {
      kind: 'skip_error',
      target,
      exists: true,
      detail: pickText(
        locale,
        `Read failed: ${describeFsError(error, locale)}`,
        `读取文件失败：${describeFsError(error, locale)}`
      )
    }
  }

  const decoded = decodeUtf8Strict(rawBuffer)
  if (!decoded.ok) {
    return {
      kind: 'skip_error',
      target,
      exists: true,
      detail: localizeFsDetail(INVALID_UTF8_DETAIL, locale)
    }
  }

  // Symmetrical with cleanup: symlinked rule targets may ONLY be updated if already carrying a strict SIG v1 block
  if (isSymlinked && !hasStrictSignedBlock(decoded.text)) {
    return {
      kind: 'skip_error',
      target,
      exists: true,
      detail: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
    }
  }

  let nextContent: string
  try {
    nextContent = upsertManagedBlock(decoded.text, managedBlock)
  } catch (error) {
    if (error instanceof ModelRouterError && error.code === 'malformed_markers') {
      return {
        kind: 'skip_error',
        target,
        exists: true,
        detail: localizeMarkerDetail(error.message, locale)
      }
    }
    throw error
  }

  return {
    kind: 'write',
    target,
    identity,
    existed: true,
    rawBuffer,
    existingText: decoded.text,
    nextContent,
    parentDev,
    parentIno
  }
}

export function syncToDisk(config: RoutingConfig, options?: StorageSyncOptions): SyncDiskResult {
  const locale: UiLocale = config.locale === 'zh' ? 'zh' : 'en'
  const paths = resolvePaths(options?.homeDir, locale)
  const readOnly = isReadOnlyEnvironment(options)

  if (readOnly) {
    return {
      written: false,
      readOnly: true,
      targets: isIsolatedCheckOrTestHost(options)
        ? buildIsolatedSyncTargets(paths, config, options?.isolatedStale)
        : inspectSyncTargets(config, paths),
      warnings: [],
      writtenRealPaths: []
    }
  }

  // Pre-flight 1: validate normalized config structure & model IDs
  const knownModels =
    options?.knownModels ??
    (options?.cliModelsOverride !== undefined
      ? mergeKnownModelsWithCli(options.cliModelsOverride)
      : getKnownModelsSnapshot(options?.now))
  const capability = buildCapabilityContext(
    knownModels,
    options?.cliModelsOverride ?? options?.knownModels,
    options?.now
  )
  normalizeRoutingInput(config, config.updatedAt, capability, {
    allowUnverifiedEffort: options?.allowUnverifiedEffort
  })

  // Pre-flight 2: inspect canonical targets with lstatSync/realpathSync
  const jsonIdentity = inspectManagedFilePath(paths.routingJsonPath)
  if (jsonIdentity.kind === 'unsafe') {
    throw new ModelRouterError('unsafe_path', localizeFsDetail(jsonIdentity.message, locale))
  }
  const mdIdentity = inspectManagedFilePath(paths.routingMdPath)
  if (mdIdentity.kind === 'unsafe') {
    throw new ModelRouterError('unsafe_path', localizeFsDetail(mdIdentity.message, locale))
  }

  // Pre-flight 3: inspect all global rule targets & check real-path overlaps BEFORE any write
  const ruleIdentities = paths.globalRuleTargets.map((target) => {
    const dirExists = parentDirectoryExists(target.path)
    return {
      target,
      identity: inspectManagedFilePath(target.path),
      active: config.syncGlobalRules && dirExists
    }
  })

  checkOverlappingTargets(paths, jsonIdentity, mdIdentity, ruleIdentities, locale)

  // Pre-flight 3.5: canonical ~/.orca/model-routing.{json,md} & ~/.orca MUST NOT be direct symlinks or escape homeDir
  const homeReal = resolveCanonicalPath(paths.homeDir)
  if (
    isDirectSymlink(paths.orcaDir) ||
    isDirectSymlink(paths.routingJsonPath) ||
    isDirectSymlink(paths.routingMdPath) ||
    (jsonIdentity.kind === 'file' && jsonIdentity.isSymlink) ||
    (mdIdentity.kind === 'file' && mdIdentity.isSymlink) ||
    !isPathInsideDir(resolveCanonicalPath(paths.orcaDir), homeReal) ||
    !isPathInsideDir(jsonIdentity.realPath, homeReal) ||
    !isPathInsideDir(mdIdentity.realPath, homeReal)
  ) {
    throw new ModelRouterError('unsafe_path', localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale))
  }

  // Pre-flight 4: guard against silently overwriting corrupted disk JSON & verify updatedAt + sha256 lock
  const currentDisk = readFromDisk({
    ...options,
    locale,
    knownModels: options?.cliModelsOverride ?? options?.knownModels
  })
  if (currentDisk.kind === 'error') {
    if (currentDisk.code === 'unsafe_path') {
      throw new ModelRouterError('unsafe_path', currentDisk.message)
    }
    if (!options?.forceOverwrite) {
      throw new ModelRouterError(
        'config_corrupted',
        pickText(
          locale,
          `${currentDisk.message}. Confirm force recovery to back up the original file before overwriting.`,
          `${currentDisk.message}。如需强制覆盖，请先确认强制恢复（系统将先备份原始文件）。`
        )
      )
    }
  } else if (!options?.forceOverwrite) {
    if (options?.expectedUpdatedAt === null) {
      if (currentDisk.kind === 'ok') {
        throw new ModelRouterError(
          'conflict',
          pickText(
            locale,
            'Config file was created externally or by another panel; refresh before saving',
            '配置文件已被其他面板或外部创建，请先刷新后再保存'
          )
        )
      }
    } else if (typeof options?.expectedUpdatedAt === 'number') {
      if (currentDisk.kind === 'missing') {
        throw new ModelRouterError(
          'conflict',
          pickText(
            locale,
            'Config file was removed or changed externally; refresh before saving',
            '配置文件已被外部移除或变更，请先刷新后再保存'
          )
        )
      }
      if (currentDisk.rawUpdatedAt !== options.expectedUpdatedAt) {
        throw new ModelRouterError(
          'conflict',
          pickText(
            locale,
            'Config file was modified externally or by another panel; refresh before saving',
            '配置文件已被其他面板或外部修改，请先刷新后再保存'
          )
        )
      }
    }
    if (options?.expectedSha256 === null) {
      if (currentDisk.kind === 'ok') {
        throw new ModelRouterError(
          'conflict',
          pickText(
            locale,
            'Config file state changed externally; refresh before continuing',
            '配置文件状态已发生变化，请先刷新后再操作'
          )
        )
      }
    } else if (typeof options?.expectedSha256 === 'string' && options.expectedSha256.length > 0) {
      if (
        currentDisk.kind === 'missing' ||
        (currentDisk.kind === 'ok' && currentDisk.rawSha256 !== options.expectedSha256)
      ) {
        throw new ModelRouterError(
          'conflict',
          pickText(
            locale,
            'Config file was modified externally or by another panel; refresh before saving',
            '配置文件已被其他面板或外部修改，请先刷新后再保存'
          )
        )
      }
    }
  }

  // Pre-flight 5: stage JSON, Markdown, and global rule blocks BEFORE writing any file
  const jsonContent = renderRoutingJson(config)
  const mdContent = renderRoutingMarkdown(config, { knownModels })
  const managedBlock = renderManagedRuleBlock(config, { knownModels })

  const stagedGlobals: StagedGlobalTarget[] = config.syncGlobalRules
    ? ruleIdentities.map((entry) =>
        stageGlobalRuleTarget(entry.target, entry.identity, managedBlock, homeReal, locale)
      )
    : []

  // Pre-flight 6: exclusive raw-byte backup before overwriting corrupt JSON
  let corruptBackupPath: string | undefined
  let jsonBaselineSha256: string | null =
    currentDisk.kind === 'ok' ? (currentDisk.rawSha256 ?? null) : null

  const readOrcaBackupFence = (): BackupFenceOptions => {
    try {
      const orcaStat = fs.statSync(paths.orcaDir)
      return {
        allowedRootDir: homeReal,
        expectedParentDev: orcaStat.dev,
        expectedParentIno: orcaStat.ino
      }
    } catch {
      return { allowedRootDir: homeReal }
    }
  }

  if (options?.forceOverwrite) {
    if (currentDisk.kind !== 'error') {
      throw new ModelRouterError(
        'conflict',
        pickText(
          locale,
          'Config file state changed externally; refresh before continuing',
          '配置文件状态已发生变化，请先刷新后再操作'
        )
      )
    }
    if (jsonIdentity.kind !== 'file') {
      throw new ModelRouterError('unsafe_path', currentDisk.message)
    }
    let corruptRawBytes: Buffer
    try {
      corruptRawBytes = fs.readFileSync(jsonIdentity.realPath)
    } catch (error) {
      throw new ModelRouterError(
        'unreadable',
        pickText(
          locale,
          `Unable to read raw bytes of corrupted config: ${describeFsError(error, locale)}`,
          `无法读取原损坏配置文件的原始字节，已中止强制覆盖：${describeFsError(error, locale)}`
        )
      )
    }
    const actualFingerprint = sha256Hex(corruptRawBytes)
    if (
      options.expectedCorruptFingerprint !== undefined &&
      options.expectedCorruptFingerprint !== actualFingerprint
    ) {
      throw new ModelRouterError(
        'conflict',
        pickText(
          locale,
          'Config file state changed externally; refresh before continuing',
          '配置文件状态已发生变化，请先刷新后再操作'
        )
      )
    }
    jsonBaselineSha256 = actualFingerprint
    corruptBackupPath = createCorruptBackupExclusive(
      paths.routingJsonPath,
      corruptRawBytes,
      jsonIdentity.mode,
      options.now ?? Date.now(),
      readOrcaBackupFence()
    )
  }

  let mdBaselineSha256: string | null = null
  if (mdIdentity.kind === 'file') {
    try {
      mdBaselineSha256 = sha256Hex(fs.readFileSync(mdIdentity.realPath))
    } catch {
      mdBaselineSha256 = null
    }
  }

  const writtenRealPaths: string[] = []
  const recordWrite = (realPath: string, sha256: string): void => {
    writtenRealPaths.push(realPath)
    options?.onAtomicFileWritten?.(realPath, sha256)
  }

  // Commit step 1: write canonical JSON (always enforce 0o600)
  const exclusiveJsonCreate = options?.expectedUpdatedAt === null && !options?.forceOverwrite
  writeFileAtomicChecked(
    jsonIdentity,
    jsonContent,
    0o600,
    jsonBaselineSha256,
    exclusiveJsonCreate,
    {
      enforceMode: 0o600,
      onAtomicFileWritten: recordWrite,
      allowedRootDir: homeReal,
      rejectDirectSymlink: true
    }
  )

  const jsonLabel = pickText(locale, 'Orca Routing Config (JSON)', 'Orca 路由配置（JSON）')
  const mdLabel = pickText(locale, 'Orca Routing Handbook (Markdown)', 'Orca 路由参考文档')

  const targets: SyncTargetStatus[] = [
    {
      label: jsonLabel,
      path: paths.routingJsonPath,
      synced: true,
      exists: true,
      required: true,
      detail: pickText(locale, 'Atomically saved latest routing config', '已原子写入最新路由配置')
    }
  ]
  const warnings: string[] = []

  // Commit step 2: write canonical Markdown (always enforce 0o600)
  try {
    writeFileAtomicChecked(mdIdentity, mdContent, 0o600, mdBaselineSha256, false, {
      enforceMode: 0o600,
      onAtomicFileWritten: recordWrite,
      allowedRootDir: homeReal,
      rejectDirectSymlink: true
    })
    targets.push({
      label: mdLabel,
      path: paths.routingMdPath,
      synced: true,
      exists: true,
      required: true,
      detail: pickText(locale, 'Synced latest readable handbook', '已同步最新可读参考文档')
    })
  } catch (error) {
    const reason = describeFsError(error, locale)
    targets.push({
      label: mdLabel,
      path: paths.routingMdPath,
      synced: false,
      exists: inspectManagedFilePath(paths.routingMdPath).kind !== 'missing',
      required: true,
      detail: pickText(locale, `Write failed: ${reason}`, `写入失败：${reason}`)
    })
    warnings.push(
      pickText(
        locale,
        `${mdLabel} (${paths.routingMdPath}) sync failed: ${reason}`,
        `${mdLabel}（${paths.routingMdPath}）同步失败：${reason}`
      )
    )
  }

  // Commit step 3: write staged global rule targets individually (preserve user file permissions!)
  if (config.syncGlobalRules) {
    for (const staged of stagedGlobals) {
      if (staged.kind === 'skip_no_dir') {
        if (!staged.target.hideWhenParentMissing) {
          targets.push({
            label: staged.target.label,
            path: staged.target.path,
            synced: false,
            exists: false,
            required: false,
            detail: pickText(locale, 'Directory not found; skipped', '目录不存在，已跳过')
          })
        }
        continue
      }

      if (staged.kind === 'skip_error') {
        targets.push({
          label: staged.target.label,
          path: staged.target.path,
          synced: false,
          exists: staged.exists,
          required: true,
          detail: staged.detail
        })
        continue
      }

      try {
        if (staged.existed && staged.rawBuffer !== null) {
          const backupPath = `${staged.target.path}${BACKUP_SUFFIX}`
          const originalMode = staged.identity.kind === 'file' ? staged.identity.mode : null
          writeBackupExclusive(backupPath, staged.rawBuffer, originalMode, {
            allowedRootDir: homeReal,
            expectedParentDev: staged.parentDev,
            expectedParentIno: staged.parentIno
          })
        }

        if (!staged.existed || staged.nextContent !== staged.existingText) {
          const expectedRuleSha = staged.rawBuffer ? sha256Hex(staged.rawBuffer) : null
          writeFileAtomicChecked(staged.identity, staged.nextContent, 0o600, expectedRuleSha, false, {
            onAtomicFileWritten: recordWrite,
            allowedRootDir: homeReal
          })
        }

        targets.push({
          label: staged.target.label,
          path: staged.target.path,
          synced: true,
          exists: true,
          required: true,
          detail: staged.existed
            ? pickText(locale, 'Safely updated managed rule block', '已安全更新受管规则区块')
            : pickText(locale, 'Created with managed rule block', '已创建并写入受管规则区块')
        })
      } catch (error) {
        const reason = describeFsError(error, locale)
        targets.push({
          label: staged.target.label,
          path: staged.target.path,
          synced: false,
          exists: inspectManagedFilePath(staged.target.path).kind !== 'missing',
          required: true,
          detail: pickText(locale, `Write failed: ${reason}`, `写入失败：${reason}`)
        })
        warnings.push(
          pickText(
            locale,
            `${staged.target.label} (${staged.target.path}) sync failed: ${reason}`,
            `${staged.target.label}（${staged.target.path}）同步失败：${reason}`
          )
        )
      }
    }
  } else {
    for (const ruleTarget of paths.globalRuleTargets) {
      if (ruleTarget.hideWhenParentMissing && !parentDirectoryExists(ruleTarget.path)) {
        continue
      }
      targets.push(inspectSingleGlobalRuleTarget(ruleTarget, config, managedBlock, homeReal, locale))
    }
  }

  return {
    written: true,
    readOnly: false,
    targets,
    corruptBackupPath,
    warnings,
    writtenRealPaths
  }
}

export function removeManagedBlocksFromDisk(
  options?: StorageSyncOptions
): RemoveManagedBlocksResult {
  const locale = options?.locale ?? 'en'
  const paths = resolvePaths(options?.homeDir, locale)
  if (isReadOnlyEnvironment(options)) {
    const detail = pickText(
      locale,
      'Read-only or isolated environment; global rule files were not modified',
      '当前为只读或隔离环境，未修改全局规则文件'
    )
    return {
      readOnly: true,
      outcome: {
        ok: false,
        removedCount: 0,
        unchangedCount: 0,
        failedTargets: [
          {
            label: pickText(locale, 'Global Rule Files', '全局规则文件'),
            detail
          }
        ]
      },
      targets: paths.globalRuleTargets.map((t) => ({
        label: t.label,
        path: t.path,
        removed: false,
        detail
      })),
      warnings: [],
      writtenRealPaths: []
    }
  }

  const homeReal = resolveCanonicalPath(paths.homeDir)

  const protectedPaths = new Set<string>()
  for (const p of [
    paths.routingJsonPath,
    paths.routingMdPath,
    paths.hermesAuthPath,
    paths.hermesConfigPath
  ]) {
    const id = inspectManagedFilePath(p)
    if (id.kind !== 'unsafe') {
      protectedPaths.add(id.realPath)
    }
  }

  const results: RemoveManagedBlocksResult['targets'] = []
  const failedTargets: { label: string; detail: string }[] = []
  const warnings: string[] = []
  const writtenRealPaths: string[] = []
  let removedCount = 0
  let unchangedCount = 0

  const recordFailure = (label: string, targetPath: string, detail: string): void => {
    failedTargets.push({ label, detail })
    warnings.push(`${label} (${targetPath}): ${detail}`)
    results.push({ label, path: targetPath, removed: false, detail })
  }

  const recordWrite = (realPath: string, sha256: string): void => {
    writtenRealPaths.push(realPath)
    options?.onAtomicFileWritten?.(realPath, sha256)
  }

  const ruleRealPathCounts = new Map<string, number>()
  const inspectedRuleTargets = paths.globalRuleTargets.map((ruleTarget) => {
    const parentDir = path.dirname(ruleTarget.path)
    const parentIsSymlink = isDirectSymlink(parentDir)
    if (!parentIsSymlink && !parentDirectoryExists(ruleTarget.path)) {
      return { ruleTarget, state: 'no_dir' as const, isSymlinked: false, identity: null }
    }
    const targetIsSymlink = isDirectSymlink(ruleTarget.path)
    const identity = inspectManagedFilePath(ruleTarget.path)
    const isSymlinked =
      parentIsSymlink || targetIsSymlink || (identity.kind === 'file' && identity.isSymlink)
    if (identity.kind === 'file') {
      ruleRealPathCounts.set(identity.realPath, (ruleRealPathCounts.get(identity.realPath) ?? 0) + 1)
    }
    return { ruleTarget, state: 'inspected' as const, isSymlinked, identity }
  })

  for (const entry of inspectedRuleTargets) {
    const { ruleTarget, isSymlinked } = entry

    if (entry.state === 'no_dir' || entry.identity === null) {
      if (!ruleTarget.hideWhenParentMissing) {
        unchangedCount += 1
        results.push({
          label: ruleTarget.label,
          path: ruleTarget.path,
          removed: false,
          detail: pickText(locale, 'Directory not found; nothing to remove', '目录不存在，无需清理')
        })
      }
      continue
    }

    const identity = entry.identity
    if (identity.kind === 'missing') {
      unchangedCount += 1
      results.push({
        label: ruleTarget.label,
        path: ruleTarget.path,
        removed: false,
        detail: pickText(locale, 'File not found; nothing to remove', '文件不存在，无需清理')
      })
      continue
    }

    if (identity.kind === 'unsafe') {
      const rawDetail =
        isSymlinked && identity.reason === 'outside_tmpdir'
          ? SYMLINK_REJECTED_DETAIL
          : identity.message
      recordFailure(ruleTarget.label, ruleTarget.path, localizeFsDetail(rawDetail, locale))
      continue
    }

    if (!isRuleTargetInsideHome(ruleTarget.path, identity, homeReal)) {
      recordFailure(ruleTarget.label, ruleTarget.path, localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale))
      continue
    }

    if (
      protectedPaths.has(identity.realPath) ||
      (ruleRealPathCounts.get(identity.realPath) ?? 0) > 1
    ) {
      recordFailure(ruleTarget.label, ruleTarget.path, localizeFsDetail(OVERLAPPING_TARGETS_DETAIL, locale))
      continue
    }

    if (identity.size > MAX_READ_FILE_BYTES) {
      recordFailure(
        ruleTarget.label,
        ruleTarget.path,
        pickText(
          locale,
          'Target rule file exceeds safe size limit; cleanup skipped',
          '目标规则文件体积异常过大，已跳过清理以保护原文件'
        )
      )
      continue
    }

    let rawBuffer: Buffer
    try {
      rawBuffer = fs.readFileSync(identity.realPath)
    } catch (error) {
      recordFailure(
        ruleTarget.label,
        ruleTarget.path,
        pickText(
          locale,
          `Read failed: ${describeFsError(error, locale)}`,
          `读取文件失败：${describeFsError(error, locale)}`
        )
      )
      continue
    }

    const decoded = decodeUtf8Strict(rawBuffer)
    if (!decoded.ok) {
      recordFailure(ruleTarget.label, ruleTarget.path, localizeFsDetail(INVALID_UTF8_DETAIL, locale))
      continue
    }

    // Symlinked targets inside homeDir MUST prove strict SIG v1 + EN/ZH known header + <= 30 lines
    if (isSymlinked) {
      const markerState = inspectMarkers(decoded.text)
      if (markerState.kind === 'none') {
        unchangedCount += 1
        results.push({
          label: ruleTarget.label,
          path: ruleTarget.path,
          removed: false,
          detail: pickText(locale, 'No managed block found', '未检测到受管规则区块')
        })
        continue
      }
      if (!hasStrictSignedBlock(decoded.text)) {
        recordFailure(
          ruleTarget.label,
          ruleTarget.path,
          localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
        )
        continue
      }
    }

    let removal: { changed: boolean; nextContent: string }
    try {
      removal = removeManagedBlockFromText(decoded.text)
    } catch (error) {
      const msg =
        error instanceof ModelRouterError
          ? localizeMarkerDetail(error.message, locale)
          : localizeMarkerDetail(MALFORMED_MARKER_DETAIL, locale)
      recordFailure(ruleTarget.label, ruleTarget.path, msg)
      continue
    }

    if (!removal.changed) {
      unchangedCount += 1
      results.push({
        label: ruleTarget.label,
        path: ruleTarget.path,
        removed: false,
        detail: pickText(locale, 'No managed block found', '未检测到受管规则区块')
      })
      continue
    }

    try {
      writeFileAtomicChecked(identity, removal.nextContent, 0o600, sha256Hex(rawBuffer), false, {
        onAtomicFileWritten: recordWrite,
        allowedRootDir: homeReal
      })
      removedCount += 1
      results.push({
        label: ruleTarget.label,
        path: ruleTarget.path,
        removed: true,
        detail: pickText(
          locale,
          'Safely removed managed block while preserving existing rules',
          '已安全移除受管规则区块并保留原有规则'
        )
      })
    } catch (error) {
      recordFailure(
        ruleTarget.label,
        ruleTarget.path,
        pickText(
          locale,
          `Write failed: ${describeFsError(error, locale)}`,
          `移除写入失败：${describeFsError(error, locale)}`
        )
      )
    }
  }

  return {
    readOnly: false,
    outcome: {
      ok: failedTargets.length === 0,
      removedCount,
      unchangedCount,
      failedTargets
    },
    targets: results,
    warnings,
    writtenRealPaths
  }
}

function inspectSingleGlobalRuleTarget(
  target: GlobalRuleTarget,
  config: RoutingConfig,
  expectedBlock: string,
  homeReal: string,
  locale: UiLocale
): SyncTargetStatus {
  if (!parentDirectoryExists(target.path)) {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: false,
      required: false,
      detail: pickText(locale, 'Directory not found; skipped', '目录不存在，已跳过')
    }
  }

  const identity = inspectManagedFilePath(target.path)
  if (identity.kind === 'unsafe') {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: config.syncGlobalRules,
      detail: localizeFsDetail(identity.message, locale)
    }
  }

  if (!isRuleTargetInsideHome(target.path, identity, homeReal)) {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: identity.kind === 'file',
      required: config.syncGlobalRules,
      detail: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
    }
  }

  const isSymlinked =
    isDirectSymlink(target.path) ||
    isDirectSymlink(path.dirname(target.path)) ||
    (identity.kind === 'file' && identity.isSymlink)

  if (identity.kind === 'missing') {
    if (isSymlinked && config.syncGlobalRules) {
      return {
        label: target.label,
        path: target.path,
        synced: false,
        exists: false,
        required: true,
        detail: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
      }
    }
    if (config.syncGlobalRules) {
      return {
        label: target.label,
        path: target.path,
        synced: false,
        exists: false,
        required: true,
        detail: pickText(locale, 'Rule file does not exist; sync to create', '规则文件不存在，请重新同步生成')
      }
    }
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: false,
      required: false,
      detail: pickText(locale, 'Global sync disabled; file not created', '已关闭全局规则同步，文件未创建')
    }
  }

  if (identity.size > MAX_READ_FILE_BYTES) {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: config.syncGlobalRules,
      detail: pickText(
        locale,
        'Target rule file exceeds safe size limit; check skipped',
        '目标规则文件体积异常过大，已跳过检查以保护系统稳定'
      )
    }
  }

  let rawBuffer: Buffer
  try {
    rawBuffer = fs.readFileSync(identity.realPath)
  } catch (error) {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: config.syncGlobalRules,
      detail: pickText(
        locale,
        `Read failed: ${describeFsError(error, locale)}`,
        `读取文件失败：${describeFsError(error, locale)}`
      )
    }
  }

  const decoded = decodeUtf8Strict(rawBuffer)
  if (!decoded.ok) {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: config.syncGlobalRules,
      detail: localizeFsDetail(INVALID_UTF8_DETAIL, locale)
    }
  }

  const content = decoded.text
  if (isSymlinked && config.syncGlobalRules && !hasStrictSignedBlock(content)) {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: true,
      detail: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
    }
  }
  const markerState = inspectMarkers(content)
  if (markerState.kind === 'malformed') {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: config.syncGlobalRules,
      detail: markerFailureDetail(markerState.reason, locale)
    }
  }

  const currentBlock =
    markerState.kind === 'valid'
      ? content.slice(markerState.startOffset, markerState.endOffset).replace(/\r\n/g, '\n')
      : null

  if (!config.syncGlobalRules) {
    if (currentBlock === expectedBlock) {
      return {
        label: target.label,
        path: target.path,
        synced: true,
        exists: true,
        required: false,
        detail: pickText(
          locale,
          'Managed block matches current config (auto-sync disabled)',
          '受管区块与当前配置一致（自动同步已关闭）'
        )
      }
    }
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: false,
      detail: currentBlock
        ? pickText(
            locale,
            'Global sync disabled; existing managed block untouched',
            '已关闭全局规则同步，保留原有受管区块未修改'
          )
        : pickText(
            locale,
            'Global sync disabled; no managed block injected',
            '已关闭全局规则同步，未注入受管区块'
          )
    }
  }

  if (currentBlock === expectedBlock) {
    return {
      label: target.label,
      path: target.path,
      synced: true,
      exists: true,
      required: true,
      detail: pickText(locale, 'Synced with latest managed rule block', '已同步最新受管规则区块')
    }
  }
  if (currentBlock !== null) {
    return {
      label: target.label,
      path: target.path,
      synced: false,
      exists: true,
      required: true,
      stale: true,
      detail: pickText(locale, 'Managed rule block is outdated; sync recommended', '受管规则区块已过期，建议立即同步')
    }
  }
  return {
    label: target.label,
    path: target.path,
    synced: false,
    exists: true,
    required: true,
    stale: true,
    detail: pickText(
      locale,
      'Managed block not yet injected; sync will append safely',
      '尚未注入受管规则区块，同步后将自动追加'
    )
  }
}

function buildIsolatedSyncTargets(
  paths: RouterPaths,
  config: RoutingConfig,
  isolatedStale = false
): SyncTargetStatus[] {
  const locale = config.locale === 'zh' ? 'zh' : 'en'
  const detail = pickText(
    locale,
    'Isolated check mode — local disk I/O disabled',
    '检查模式已隔离本机文件读写'
  )
  const jsonLabel = pickText(locale, 'Orca Routing Config (JSON)', 'Orca 路由配置（JSON）')
  const mdLabel = pickText(locale, 'Orca Routing Handbook (Markdown)', 'Orca 路由参考文档')
  return [
    isolatedStale
      ? {
          label: jsonLabel,
          path: paths.routingJsonPath,
          synced: false,
          exists: true,
          required: true,
          stale: true,
          detail: localizeMarkerDetail(STALE_DISPATCH_DETAIL, locale)
        }
      : {
          label: jsonLabel,
          path: paths.routingJsonPath,
          synced: false,
          exists: false,
          required: true,
          detail
        },
    {
      label: mdLabel,
      path: paths.routingMdPath,
      synced: false,
      exists: false,
      required: true,
      detail
    },
    ...paths.globalRuleTargets.map((target) => ({
      label: target.label,
      path: target.path,
      synced: false,
      exists: false,
      required: config.syncGlobalRules,
      detail
    }))
  ]
}

export function inspectSyncTargets(
  config: RoutingConfig,
  paths: RouterPaths,
  diskReadResult?: ReadDiskResult
): SyncTargetStatus[] {
  const locale = config.locale === 'zh' ? 'zh' : 'en'
  const targets: SyncTargetStatus[] = []
  const homeReal = resolveCanonicalPath(paths.homeDir)
  const jsonLabel = pickText(locale, 'Orca Routing Config (JSON)', 'Orca 路由配置（JSON）')
  const mdLabel = pickText(locale, 'Orca Routing Handbook (Markdown)', 'Orca 路由参考文档')

  // 1. ~/.orca/model-routing.json
  const jsonRead = diskReadResult ?? readFromDisk({ homeDir: paths.homeDir, locale })
  if (jsonRead.kind === 'missing') {
    targets.push({
      label: jsonLabel,
      path: paths.routingJsonPath,
      synced: false,
      exists: false,
      required: true,
      detail: pickText(locale, 'Not created yet; save to initialize', '尚未生成，保存或同步后自动创建')
    })
  } else if (jsonRead.kind === 'error') {
    targets.push({
      label: jsonLabel,
      path: paths.routingJsonPath,
      synced: false,
      exists: true,
      required: true,
      detail: jsonRead.message
    })
  } else if (jsonRead.diskDispatchValid === false) {
    targets.push({
      label: jsonLabel,
      path: paths.routingJsonPath,
      synced: false,
      exists: true,
      required: true,
      stale: true,
      detail: localizeMarkerDetail(STALE_DISPATCH_DETAIL, locale)
    })
  } else {
    const synced = configsEqual(jsonRead.config, config, {
      compareLocale: true
    })
    targets.push({
      label: jsonLabel,
      path: paths.routingJsonPath,
      synced,
      exists: true,
      required: true,
      ...(synced ? {} : { stale: true }),
      detail: synced
        ? pickText(locale, 'Synced with latest routing config', '已同步最新路由配置')
        : pickText(locale, 'File differs from current config; sync recommended', '文件内容与当前配置不一致，建议重新同步')
    })
  }

  // 2. ~/.orca/model-routing.md
  const mdIdentity = inspectManagedFilePath(paths.routingMdPath)
  if (mdIdentity.kind === 'unsafe') {
    targets.push({
      label: mdLabel,
      path: paths.routingMdPath,
      synced: false,
      exists: true,
      required: true,
      detail: localizeFsDetail(mdIdentity.message, locale)
    })
  } else if (
    isDirectSymlink(paths.orcaDir) ||
    isDirectSymlink(paths.routingMdPath) ||
    (mdIdentity.kind === 'file' && mdIdentity.isSymlink) ||
    !isPathInsideDir(resolveCanonicalPath(paths.orcaDir), homeReal) ||
    !isPathInsideDir(mdIdentity.realPath, homeReal)
  ) {
    targets.push({
      label: mdLabel,
      path: paths.routingMdPath,
      synced: false,
      exists: mdIdentity.kind === 'file',
      required: true,
      detail: localizeFsDetail(SYMLINK_REJECTED_DETAIL, locale)
    })
  } else if (mdIdentity.kind === 'missing') {
    targets.push({
      label: mdLabel,
      path: paths.routingMdPath,
      synced: false,
      exists: false,
      required: true,
      detail: pickText(locale, 'Not created yet; save to generate', '尚未生成，保存或同步后自动创建')
    })
  } else {
    try {
      const rawBuf = fs.readFileSync(mdIdentity.realPath)
      const decoded = decodeUtf8Strict(rawBuf)
      if (!decoded.ok) {
        targets.push({
          label: mdLabel,
          path: paths.routingMdPath,
          synced: false,
          exists: true,
          required: true,
          detail: localizeFsDetail(INVALID_UTF8_DETAIL, locale)
        })
      } else {
        const content = decoded.text
        const expectedMd = renderRoutingMarkdown(config)
        const stripUpdatedAt = (text: string): string =>
          text.replace(/^- \*\*(?:Updated At|更新时间)\*\*[：:].*$/m, '')
        const synced =
          content === expectedMd || stripUpdatedAt(content) === stripUpdatedAt(expectedMd)
        targets.push({
          label: mdLabel,
          path: paths.routingMdPath,
          synced,
          exists: true,
          required: true,
          ...(synced ? {} : { stale: true }),
          detail: synced
            ? pickText(locale, 'Synced with latest handbook', '已同步最新可读参考文档')
            : pickText(locale, 'Handbook is outdated; sync recommended', '文档内容已过期，建议重新同步')
        })
      }
    } catch (error) {
      targets.push({
        label: mdLabel,
        path: paths.routingMdPath,
        synced: false,
        exists: true,
        required: true,
        detail: pickText(
          locale,
          `Read failed: ${describeFsError(error, locale)}`,
          `读取文档失败：${describeFsError(error, locale)}`
        )
      })
    }
  }

  // 3-6. Global rule files
  const expectedBlock = renderManagedRuleBlock(config)
  for (const ruleTarget of paths.globalRuleTargets) {
    if (ruleTarget.hideWhenParentMissing && !parentDirectoryExists(ruleTarget.path)) {
      continue
    }
    targets.push(inspectSingleGlobalRuleTarget(ruleTarget, config, expectedBlock, homeReal, locale))
  }

  return targets
}

export function computeSyncState(params: {
  config: RoutingConfig
  syncTargets: readonly SyncTargetStatus[]
  configBlockedReason: string | null
  routingJsonExists: boolean
  isolated: boolean
  isolatedSeeded?: boolean
}): GlobalSyncState {
  if (params.configBlockedReason) {
    return 'corrupted'
  }
  if (params.isolated) {
    if (params.isolatedSeeded) {
      const hasStale = params.syncTargets.some(
        (target) => target.required && !target.synced && target.stale === true
      )
      if (hasStale) {
        return 'stale_rules'
      }
      return params.config.syncGlobalRules ? 'synced_global' : 'local_only'
    }
    return 'uninitialized'
  }
  if (!params.routingJsonExists) {
    return 'uninitialized'
  }

  const hasHardFailure = params.syncTargets.some(
    (target) => target.required && !target.synced && !target.stale
  )
  if (hasHardFailure) {
    return 'partial_failure'
  }

  const hasStale = params.syncTargets.some(
    (target) => target.required && !target.synced && target.stale === true
  )
  if (hasStale) {
    return 'stale_rules'
  }

  return params.config.syncGlobalRules ? 'synced_global' : 'local_only'
}

async function discoverModels(
  config: RoutingConfig,
  hermesConfigModels: readonly ModelOption[],
  options?: StorageSyncOptions
): Promise<{ models: ModelOption[]; openCodeProviders: string[] }> {
  const requiredByValue = new Map<string, ModelOption>()

  for (const stageId of STAGE_ORDER) {
    for (const entry of config.stages[stageId].models) {
      const activeModel = entry.model.trim()
      if (activeModel && validateModelId(activeModel).ok && !requiredByValue.has(activeModel)) {
        const supportedEfforts = getSupportedEffortsForModel(activeModel, hermesConfigModels)
        requiredByValue.set(activeModel, {
          value: activeModel,
          label: activeModel,
          family: inferModelFamily(activeModel),
          shortName: shortModelLabel(activeModel),
          fromConfigFallback: true,
          ...(supportedEfforts !== undefined ? { supportedEfforts } : {})
        })
      }
    }
  }

  const extraModels = new Map<string, ModelOption>()
  for (const item of hermesConfigModels) {
    const existingRequired = requiredByValue.get(item.value)
    if (existingRequired) {
      requiredByValue.set(item.value, {
        ...item,
        ...(item.supportedEfforts !== undefined
          ? { supportedEfforts: item.supportedEfforts }
          : existingRequired.supportedEfforts !== undefined
            ? { supportedEfforts: existingRequired.supportedEfforts }
            : {})
      })
    } else if (!extraModels.has(item.value)) {
      extraModels.set(item.value, item)
    }
  }

  let cliModels: readonly ModelOption[]
  if (options?.cliModelsOverride !== undefined) {
    cliModels = options.cliModelsOverride
  } else if (options?.probeMode === 'cached_only') {
    const cached = peekCliModelsCache(options?.now)
    cliModels = cached?.fresh ? cached.value : []
  } else {
    cliModels = await discoverCliModelsSnapshot(options)
  }

  const openCodeProviderSet = new Set<string>()
  for (const item of cliModels) {
    const parts = item.value.toLowerCase().split('/').filter(Boolean)
    if (
      (parts[0] === 'opencode' || parts[0] === 'opencode2') &&
      parts.length >= 3 &&
      parts[1] &&
      parts[1] !== 'opencode'
    ) {
      openCodeProviderSet.add(parts[1])
    }
    const existingRequired = requiredByValue.get(item.value)
    if (existingRequired) {
      const { fromConfigFallback: _dropped, ...rest } = existingRequired
      const keepEfforts =
        item.supportedEfforts !== undefined &&
        (!isOpenCodeModel(item.value) || item.supportedEfforts.length > 0)
      requiredByValue.set(item.value, {
        ...rest,
        ...(keepEfforts ? { supportedEfforts: item.supportedEfforts } : {})
      })
    } else if (!extraModels.has(item.value)) {
      extraModels.set(item.value, item)
    }
  }

  const openCodeProviders = Array.from(openCodeProviderSet).sort((a, b) => a.localeCompare(b, 'en'))
  const extraBudget = Math.max(0, MAX_DISCOVERED_MODELS - requiredByValue.size)
  const keptExtras = sortModelOptions(Array.from(extraModels.values())).slice(0, extraBudget)
  return {
    models: sortModelOptions([...requiredByValue.values(), ...keptExtras]),
    openCodeProviders
  }
}

function mergeSyncTargets(
  inspected: SyncTargetStatus[],
  overrides?: readonly SyncTargetStatus[]
): SyncTargetStatus[] {
  if (!overrides || overrides.length === 0) {
    return inspected
  }
  const byPath = new Map<string, SyncTargetStatus>()
  for (const item of overrides) {
    byPath.set(item.path, item)
  }
  return inspected.map((target) => {
    const override = byPath.get(target.path)
    if (override && !override.synced) {
      return { ...override }
    }
    return target
  })
}

function buildWarnings(
  config: RoutingConfig,
  hermesAccounts: HermesAccountHealth[],
  hermesTruncated: boolean,
  syncTargets: SyncTargetStatus[],
  syncState: GlobalSyncState,
  configBlockedReason: string | null,
  extraWarnings?: readonly string[]
): string[] {
  const locale = config.locale === 'zh' ? 'zh' : 'en'
  const warnings: string[] = []
  const pushUnique = (msg: string): void => {
    if (msg && !warnings.includes(msg)) {
      warnings.push(msg)
    }
  }

  if (configBlockedReason) {
    pushUnique(configBlockedReason)
  }

  if (syncState === 'stale_rules') {
    pushUnique(
      pickText(
        locale,
        'Global rule blocks or dispatch metadata are outdated; click "Sync Now" to update.',
        '检测到全局规则区块或配置派发字段已过期，点击「立即同步」即可更新'
      )
    )
  }

  if (hermesTruncated) {
    pushUnique(
      pickText(
        locale,
        'More than 20 Hermes accounts detected; showing the first 20 entries.',
        'Hermes 账号条目超过 20 个，仅展示前 20 条状态'
      )
    )
  }

  for (const crossWarning of evaluateCrossFamilyWarnings(config.stages, locale)) {
    pushUnique(crossWarning.message)
  }

  // Only emit Hermes pool warnings when user explicitly configured a hermes/* model
  if (anyStageUsesHermes(config.stages) && !hermesTruncated && hermesAccounts.length > 0) {
    const okCount = hermesAccounts.filter((account) => account.status === 'ok').length
    const total = hermesAccounts.length
    if (okCount === 0) {
      pushUnique(
        pickText(
          locale,
          `Hermes credential pool has 0/${total} accounts available. Re-authenticate or switch models.`,
          `Hermes 账号池当前无可用账号（0/${total} 可用），请重新登录或切换其他可用模型。`
        )
      )
    } else if (okCount < total) {
      pushUnique(
        pickText(
          locale,
          `Hermes credential pool is degraded (${okCount}/${total} available).`,
          `Hermes 账号池已降级（${okCount}/${total} 可用），部分账号已失效或限流。`
        )
      )
    }
  }

  const criticalDetails = new Set<string>([
    MALFORMED_MARKER_DETAIL,
    AMBIGUOUS_MARKER_DETAIL,
    UNCLOSED_FENCE_DETAIL,
    BROKEN_SYMLINK_DETAIL,
    SYMLINK_REJECTED_DETAIL,
    NON_REGULAR_FILE_DETAIL,
    INVALID_UTF8_DETAIL,
    OUTSIDE_TMPDIR_DETAIL,
    localizeMarkerDetail(MALFORMED_MARKER_DETAIL, 'zh'),
    localizeMarkerDetail(AMBIGUOUS_MARKER_DETAIL, 'zh'),
    localizeMarkerDetail(UNCLOSED_FENCE_DETAIL, 'zh'),
    localizeFsDetail(BROKEN_SYMLINK_DETAIL, 'zh'),
    localizeFsDetail(SYMLINK_REJECTED_DETAIL, 'zh'),
    localizeFsDetail(NON_REGULAR_FILE_DETAIL, 'zh'),
    localizeFsDetail(INVALID_UTF8_DETAIL, 'zh'),
    localizeFsDetail(OUTSIDE_TMPDIR_DETAIL, 'zh')
  ])

  for (const target of syncTargets) {
    if (!target.required || target.synced) {
      continue
    }
    if (criticalDetails.has(target.detail)) {
      pushUnique(`${target.label} (${target.path}): ${target.detail}`)
    } else if (target.detail.startsWith('Write failed: ') || target.detail.startsWith('写入失败：')) {
      pushUnique(`${target.label} (${target.path}): ${target.detail}`)
    }
  }

  if (extraWarnings) {
    for (const warning of extraWarnings) {
      pushUnique(warning)
    }
  }

  return warnings
}

export async function collectDiagnostics(
  config: RoutingConfig,
  options?: StorageSyncOptions
): Promise<EnvironmentDiagnostics> {
  const locale = config.locale === 'zh' ? 'zh' : 'en'
  const paths = resolvePaths(options?.homeDir, locale)
  const isolated = isIsolatedCheckOrTestHost(options)

  const diskReadResult: ReadDiskResult = isolated
    ? { kind: 'missing' }
    : (options?.diskReadResult ?? readFromDisk({ ...options, locale }))

  const configBlockedReason = diskReadResult.kind === 'error' ? diskReadResult.message : null
  const corruptFingerprint = diskReadResult.kind === 'error' ? diskReadResult.fingerprint : null
  const configSha256 = diskReadResult.kind === 'ok' ? (diskReadResult.rawSha256 ?? null) : null
  const routingJsonExists = diskReadResult.kind !== 'missing'

  const hermesConfigDiscovery = isolated
    ? { models: [], hasConfigFile: false }
    : discoverHermesConfigModels(paths.homeDir)

  const hermesDetected = !isolated && hasHermesEnvironment(paths, config)
  const [hermesHealth, accountQuotas, discovered] = isolated
    ? [
        { accounts: [], truncated: false, quotaSummary: null },
        { fetchState: 'skipped' as const, providers: [], hiddenUnconfiguredCount: 0, checkedAt: null },
        await discoverModels(config, hermesConfigDiscovery.models, options)
      ]
    : await Promise.all([
        hermesDetected
          ? collectHermesHealth(paths, { ...options, config })
          : Promise.resolve({ accounts: [], truncated: false, quotaSummary: null }),
        collectAccountQuotas(config, options),
        discoverModels(config, hermesConfigDiscovery.models, options)
      ])

  const hermesAccounts = hermesHealth.accounts
  const hermesPoolSummary = formatHermesPoolSummary(hermesAccounts, locale)
  const hermesQuotaSummary = hermesHealth.quotaSummary

  const rawSyncTargets = isolated
    ? buildIsolatedSyncTargets(paths, config, options?.isolatedStale)
    : inspectSyncTargets(config, paths, diskReadResult)
  const syncTargets = mergeSyncTargets(rawSyncTargets, options?.syncTargetsOverride)
  const discoveredModels = discovered.models
  const openCodeProviders = isolated ? [] : discovered.openCodeProviders
  const syncState = computeSyncState({
    config,
    syncTargets,
    configBlockedReason,
    routingJsonExists,
    isolated,
    isolatedSeeded: options?.isolatedSeeded
  })
  const warnings = buildWarnings(
    config,
    hermesAccounts,
    hermesHealth.truncated,
    syncTargets,
    syncState,
    configBlockedReason,
    options?.extraWarnings
  )

  const unavailablePrefixes = computeUnavailablePrefixes({ hermesAccounts }, { isolated })
  const routeAlerts = computeRouteAlerts(config, { hermesAccounts }, discoveredModels, { isolated })

  return {
    checkedAt: options?.now ?? Date.now(),
    routingJsonPath: paths.routingJsonPath,
    routingMdPath: paths.routingMdPath,
    syncState,
    configBlockedReason,
    corruptFingerprint,
    configSha256,
    ...(options?.configSource !== undefined ? { configSource: options.configSource } : {}),
    hermesDetected: hermesDetected || hermesConfigDiscovery.hasConfigFile || hermesAccounts.length > 0,
    hermesAccounts,
    hermesPoolSummary,
    hermesQuotaSummary,
    ...(openCodeProviders.length > 0 ? { openCodeProviders } : {}),
    accountQuotas,
    syncTargets,
    discoveredModels,
    warnings,
    routeAlerts,
    unavailablePrefixes
  }
}
