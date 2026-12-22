// Safe filesystem primitives, environment/isolation detection, atomic TOCTOU-checked writes,
// and exclusive raw-byte backups for novarave.model-router (v1.0.0).
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DEFAULT_LOCALE, ModelRouterError, pickText, type UiLocale } from '../types'

const utf8StrictDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const UNSUPPORTED_FSYNC_ERRNOS = new Set(['EINVAL', 'ENOSYS', 'ENOTSUP', 'EOPNOTSUPP', 'EROFS'])

export const BACKUP_SUFFIX = '.bak-before-model-router'
export const CORRUPT_BACKUP_PREFIX = '.bak-corrupt-'

export const BROKEN_SYMLINK_DETAIL = 'Broken symlink detected; write skipped to protect files'
export const SYMLINK_REJECTED_DETAIL = 'Symlink or path outside home directory rejected to protect files'
export const NON_REGULAR_FILE_DETAIL = 'Target path is not a regular file; write skipped to protect files'
export const INVALID_UTF8_DETAIL = 'File is not valid UTF-8; write skipped to preserve original bytes'
export const OVERLAPPING_TARGETS_DETAIL =
  'Multiple managed targets resolve to the same real file; write skipped to prevent clobbering'
export const OUTSIDE_TMPDIR_DETAIL =
  'Target path resolves outside test tmpdir boundary; I/O blocked to protect host files'
export const CONCURRENT_FILE_MODIFIED_DETAIL =
  'Target file was modified externally during write; atomic overwrite aborted'

export function localizeFsDetail(detail: string, locale: UiLocale = DEFAULT_LOCALE): string {
  if (locale === 'en') return detail
  switch (detail) {
    case BROKEN_SYMLINK_DETAIL:
      return '检测到失效符号链接，已跳过写入以保护文件'
    case SYMLINK_REJECTED_DETAIL:
      return '检测到非法符号链接或超出主目录范围，已阻止操作以保护文件'
    case NON_REGULAR_FILE_DETAIL:
      return '目标路径不是普通文件，已跳过写入以保护文件'
    case INVALID_UTF8_DETAIL:
      return '文件不是有效的 UTF-8 编码，已跳过写入以保护原始字节'
    case OVERLAPPING_TARGETS_DETAIL:
      return '检测到多个受管目标指向同一真实文件，已跳过写入以防止互相覆盖'
    case OUTSIDE_TMPDIR_DETAIL:
      return '测试环境下检测到目标路径指向临时目录之外，已阻止读写以保护本机文件'
    case CONCURRENT_FILE_MODIFIED_DETAIL:
      return '目标文件在写入期间被外部修改，已中止覆盖'
    default:
      return detail
  }
}

export const MAX_READ_FILE_BYTES = 1024 * 1024

export interface GlobalRuleTarget {
  label: string
  path: string
  /** When true, omit from syncTargets when its parent directory does not exist (optional/uninstalled tool). */
  hideWhenParentMissing?: boolean
}

export interface RouterPaths {
  homeDir: string
  orcaDir: string
  routingJsonPath: string
  routingMdPath: string
  hermesAuthPath: string
  hermesConfigPath: string
  globalRuleTargets: readonly GlobalRuleTarget[]
}

export type PathIdentity =
  | { kind: 'missing'; filePath: string; realPath: string }
  | {
      kind: 'file'
      filePath: string
      realPath: string
      isSymlink: boolean
      mode: number
      size: number
      dev: number
      ino: number
      linkDev: number
      linkIno: number
    }
  | {
      kind: 'unsafe'
      reason: 'broken_symlink' | 'non_regular_file' | 'unreadable' | 'outside_tmpdir'
      message: string
    }

export interface EnvironmentCheckOptions {
  homeDir?: string
  readOnly?: boolean
  skipDiskWrites?: boolean
}

export interface ExclusiveCreateTestHooks {
  forceLinkFallback?: boolean
  onFallbackWrite?: (fd: number, targetPath: string) => void
  onFallbackFsync?: (fd: number, targetPath: string) => void
}

export interface AtomicWriteExtraOptions {
  /** When set, enforces this exact mode (e.g. 0o600 for canonical files) even on existing files. */
  enforceMode?: number
  /** Invoked right after atomic commit succeeds with canonical realPath and written payload SHA-256. */
  onAtomicFileWritten?: (realPath: string, sha256: string) => void
  /** When set, rejects any write whose parent dir or real target escapes this root directory. */
  allowedRootDir?: string
  /** When true, rejects direct symlinks on target path or its parent directory before commit. */
  rejectDirectSymlink?: boolean
}

export interface BackupFenceOptions {
  /** Allowed root directory that backup parent directory & canonical target must remain inside. */
  allowedRootDir?: string
  /** Pre-flight parent directory stat.dev for TOCTOU directory-swap detection. */
  expectedParentDev?: number
  /** Pre-flight parent directory stat.ino for TOCTOU directory-swap detection. */
  expectedParentIno?: number
}

let beforeRenameHookForTest: ((targetPath: string) => void) | null = null
let beforeBackupPublishHookForTest: ((backupPath: string) => void) | null = null
let exclusiveCreateHooksForTest: ExclusiveCreateTestHooks | null = null

export function setBeforeRenameHookForTest(hook: ((targetPath: string) => void) | null): void {
  beforeRenameHookForTest = hook
}

export function setBeforeBackupPublishHookForTest(
  hook: ((backupPath: string) => void) | null
): void {
  beforeBackupPublishHookForTest = hook
}

export function setExclusiveCreateTestHooksForTest(hooks: ExclusiveCreateTestHooks | null): void {
  exclusiveCreateHooksForTest = hooks
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function getErrnoCode(error: unknown): string | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

export function isNodeErrno(error: unknown, code: string): boolean {
  return getErrnoCode(error) === code
}

export function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

export function decodeUtf8Strict(buffer: Buffer): { ok: true; text: string } | { ok: false } {
  try {
    return { ok: true, text: utf8StrictDecoder.decode(buffer) }
  } catch {
    return { ok: false }
  }
}

export function describeFsError(error: unknown, locale: UiLocale = DEFAULT_LOCALE): string {
  if (error instanceof ModelRouterError) {
    return localizeFsDetail(error.message, locale)
  }
  switch (getErrnoCode(error)) {
    case 'EACCES':
    case 'EPERM':
      return pickText(locale, 'Permission denied while accessing target file', '权限不足，无法读写目标文件')
    case 'ENOSPC':
      return pickText(locale, 'Insufficient disk space to write file', '磁盘空间不足，无法写入文件')
    case 'EROFS':
      return pickText(locale, 'Target filesystem is read-only', '目标文件系统处于只读状态')
    case 'EISDIR':
      return pickText(locale, 'Target path is a directory, not a regular file', '目标路径是目录而非普通文件')
    case 'ENOENT':
      return pickText(locale, 'Target file or parent directory does not exist', '目标文件或上级目录不存在')
    case 'ELOOP':
      return pickText(locale, 'Symlink loop detected', '检测到符号链接循环引用')
    case 'ENAMETOOLONG':
      return pickText(locale, 'File path exceeds system length limit', '文件路径长度超出系统限制')
    default:
      return pickText(
        locale,
        'File I/O failed; check directory permissions and disk status',
        '文件读写失败，请检查目录权限与磁盘状态'
      )
  }
}

export function resolveCanonicalPath(targetPath: string): string {
  const abs = path.resolve(targetPath)
  const pendingSegments: string[] = []
  let current = abs

  while (true) {
    try {
      const real = fs.realpathSync(current)
      return pendingSegments.length > 0 ? path.join(real, ...pendingSegments.reverse()) : real
    } catch {
      const parent = path.dirname(current)
      if (parent === current) {
        return abs
      }
      pendingSegments.push(path.basename(current))
      current = parent
    }
  }
}

export function isPathInsideDir(candidatePath: string, rootDir: string): boolean {
  try {
    const canonicalRoot = resolveCanonicalPath(rootDir)
    const canonicalCandidate = resolveCanonicalPath(candidatePath)
    const rel = path.relative(canonicalRoot, canonicalCandidate)
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
  } catch {
    return false
  }
}

export function isPathInsideTmpdir(candidatePath: string): boolean {
  try {
    const canonicalTmp = fs.realpathSync(os.tmpdir())
    const canonicalCandidate = resolveCanonicalPath(candidatePath)
    const rel = path.relative(canonicalTmp, canonicalCandidate)
    return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel)
  } catch {
    return false
  }
}

export function isAutomatedTestRuntime(): boolean {
  return Boolean(process.env.ORCA_PLUGIN_TEST_ROOT?.trim()) || Boolean(process.env.NODE_TEST_CONTEXT)
}

export function isOutsideTestTmpdirBoundary(candidatePath: string): boolean {
  if (!isAutomatedTestRuntime()) {
    return false
  }
  return !isPathInsideTmpdir(candidatePath)
}

export function resolveHomeDir(explicitHomeDir?: string): string {
  if (explicitHomeDir && explicitHomeDir.trim().length > 0) {
    return path.resolve(explicitHomeDir.trim())
  }
  const envHome = process.env.ORCA_MODEL_ROUTER_HOME?.trim()
  if (envHome) {
    return path.resolve(envHome)
  }
  return os.homedir()
}

export function isPluginCheckEnvironment(): boolean {
  if (
    process.env.ORCA_PLUGIN_CHECK_PANELS &&
    process.env.ORCA_PLUGIN_CHECK_PANELS.trim().length > 0
  ) {
    return true
  }
  const flag = process.env.ORCA_PLUGIN_CHECK?.trim().toLowerCase() ?? ''
  return flag === '1' || flag === 'true'
}

export function isIsolatedCheckOrTestHost(options?: EnvironmentCheckOptions): boolean {
  if (isPluginCheckEnvironment()) {
    return true
  }
  if (isAutomatedTestRuntime()) {
    const explicitHome = options?.homeDir?.trim() || process.env.ORCA_MODEL_ROUTER_HOME?.trim()
    if (!explicitHome) {
      return true
    }
    return !isPathInsideTmpdir(explicitHome)
  }
  return false
}

export function isReadOnlyEnvironment(options?: EnvironmentCheckOptions): boolean {
  if (options?.readOnly === true || options?.skipDiskWrites === true) {
    return true
  }
  return isIsolatedCheckOrTestHost(options)
}

export function resolvePaths(homeDirInput?: string, locale: UiLocale = DEFAULT_LOCALE): RouterPaths {
  const homeDir = resolveHomeDir(homeDirInput)
  const orcaDir = path.join(homeDir, '.orca')
  return {
    homeDir,
    orcaDir,
    routingJsonPath: path.join(orcaDir, 'model-routing.json'),
    routingMdPath: path.join(orcaDir, 'model-routing.md'),
    hermesAuthPath: path.join(homeDir, '.hermes', 'auth.json'),
    hermesConfigPath: path.join(homeDir, '.hermes', 'config.yaml'),
    globalRuleTargets: [
      {
        label: pickText(locale, 'Antigravity / Gemini Global Rules', 'Antigravity / Gemini 全局规则'),
        path: path.join(homeDir, '.gemini', 'GEMINI.md')
      },
      {
        label: pickText(locale, 'Codex Global Rules', 'Codex 全局规则'),
        path: path.join(homeDir, '.codex', 'AGENTS.md')
      },
      {
        label: pickText(locale, 'OpenCode Global Rules', 'OpenCode 全局规则'),
        path: path.join(homeDir, '.config', 'opencode', 'AGENTS.md'),
        hideWhenParentMissing: true
      },
      {
        label: pickText(locale, 'Hermes Global Rules', 'Hermes 全局规则'),
        path: path.join(homeDir, '.hermes', 'SOUL.md'),
        hideWhenParentMissing: true
      }
    ]
  }
}

export function parentDirectoryExists(targetPath: string): boolean {
  const parentDir = path.dirname(targetPath)
  try {
    return fs.statSync(parentDir).isDirectory()
  } catch {
    return false
  }
}

export function isDirectSymlink(targetPath: string): boolean {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink()
  } catch {
    return false
  }
}

export function inspectParentDirectory(
  parentDir: string
): { ok: true } | { ok: false; message: string } {
  try {
    const lstat = fs.lstatSync(parentDir)
    if (lstat.isSymbolicLink()) {
      try {
        const stat = fs.statSync(parentDir)
        if (!stat.isDirectory()) {
          return { ok: false, message: NON_REGULAR_FILE_DETAIL }
        }
        const realParent = fs.realpathSync(parentDir)
        if (isOutsideTestTmpdirBoundary(realParent)) {
          return { ok: false, message: OUTSIDE_TMPDIR_DETAIL }
        }
        return { ok: true }
      } catch {
        return { ok: false, message: BROKEN_SYMLINK_DETAIL }
      }
    }
    if (!lstat.isDirectory()) {
      return { ok: false, message: NON_REGULAR_FILE_DETAIL }
    }
    const realParent = fs.realpathSync(parentDir)
    if (isOutsideTestTmpdirBoundary(realParent)) {
      return { ok: false, message: OUTSIDE_TMPDIR_DETAIL }
    }
    return { ok: true }
  } catch (error) {
    if (isNodeErrno(error, 'ENOENT')) {
      if (isOutsideTestTmpdirBoundary(resolveCanonicalPath(parentDir))) {
        return { ok: false, message: OUTSIDE_TMPDIR_DETAIL }
      }
      return { ok: true }
    }
    return { ok: false, message: describeFsError(error, 'en') }
  }
}

export function inspectManagedFilePath(filePath: string): PathIdentity {
  const parentCheck = inspectParentDirectory(path.dirname(filePath))
  if (!parentCheck.ok) {
    return {
      kind: 'unsafe',
      reason:
        parentCheck.message === OUTSIDE_TMPDIR_DETAIL
          ? 'outside_tmpdir'
          : parentCheck.message === BROKEN_SYMLINK_DETAIL
            ? 'broken_symlink'
            : 'non_regular_file',
      message: parentCheck.message
    }
  }

  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(filePath)
  } catch (error) {
    if (isNodeErrno(error, 'ENOENT') || isNodeErrno(error, 'ENOTDIR')) {
      const projectedRealPath = resolveCanonicalPath(filePath)
      if (isOutsideTestTmpdirBoundary(projectedRealPath)) {
        return {
          kind: 'unsafe',
          reason: 'outside_tmpdir',
          message: OUTSIDE_TMPDIR_DETAIL
        }
      }
      return {
        kind: 'missing',
        filePath,
        realPath: projectedRealPath
      }
    }
    return {
      kind: 'unsafe',
      reason: 'unreadable',
      message: describeFsError(error, 'en')
    }
  }

  const isSymlink = lstat.isSymbolicLink()
  if (isSymlink) {
    let stat: fs.Stats
    let realPath: string
    try {
      stat = fs.statSync(filePath)
      realPath = fs.realpathSync(filePath)
    } catch {
      return {
        kind: 'unsafe',
        reason: 'broken_symlink',
        message: BROKEN_SYMLINK_DETAIL
      }
    }
    if (isOutsideTestTmpdirBoundary(realPath)) {
      return {
        kind: 'unsafe',
        reason: 'outside_tmpdir',
        message: OUTSIDE_TMPDIR_DETAIL
      }
    }
    if (!stat.isFile()) {
      return {
        kind: 'unsafe',
        reason: 'non_regular_file',
        message: NON_REGULAR_FILE_DETAIL
      }
    }
    return {
      kind: 'file',
      filePath,
      realPath,
      isSymlink: true,
      mode: stat.mode & 0o777,
      size: stat.size,
      dev: stat.dev,
      ino: stat.ino,
      linkDev: lstat.dev,
      linkIno: lstat.ino
    }
  }

  if (!lstat.isFile()) {
    return {
      kind: 'unsafe',
      reason: 'non_regular_file',
      message: NON_REGULAR_FILE_DETAIL
    }
  }

  let realPath: string
  try {
    realPath = fs.realpathSync(filePath)
  } catch (error) {
    return {
      kind: 'unsafe',
      reason: 'unreadable',
      message: describeFsError(error, 'en')
    }
  }

  if (isOutsideTestTmpdirBoundary(realPath)) {
    return {
      kind: 'unsafe',
      reason: 'outside_tmpdir',
      message: OUTSIDE_TMPDIR_DETAIL
    }
  }

  return {
    kind: 'file',
    filePath,
    realPath,
    isSymlink: false,
    mode: lstat.mode & 0o777,
    size: lstat.size,
    dev: lstat.dev,
    ino: lstat.ino,
    linkDev: lstat.dev,
    linkIno: lstat.ino
  }
}

export function identitiesMatchBeforeRename(
  expected: Extract<PathIdentity, { kind: 'missing' | 'file' }>,
  current: PathIdentity
): boolean {
  if (expected.kind === 'missing') {
    return current.kind === 'missing' && current.realPath === expected.realPath
  }
  if (current.kind !== 'file') {
    return false
  }
  return (
    current.realPath === expected.realPath &&
    current.isSymlink === expected.isSymlink &&
    current.dev === expected.dev &&
    current.ino === expected.ino &&
    current.linkDev === expected.linkDev &&
    current.linkIno === expected.linkIno
  )
}

export function writeBackupExclusive(
  backupPath: string,
  rawBytes: Buffer,
  originalMode: number | null,
  fence?: BackupFenceOptions
): boolean {
  const parentDir = path.dirname(backupPath)

  const verifyBackupFence = (): string => {
    if (isDirectSymlink(backupPath)) {
      throw new ModelRouterError('unsafe_path', SYMLINK_REJECTED_DETAIL)
    }
    const parentCheck = inspectParentDirectory(parentDir)
    if (!parentCheck.ok) {
      throw new ModelRouterError('unsafe_path', parentCheck.message)
    }
    let parentStat: fs.Stats
    let parentReal: string
    try {
      parentStat = fs.statSync(parentDir)
      parentReal = fs.realpathSync(parentDir)
    } catch (error) {
      throw new ModelRouterError('unsafe_path', describeFsError(error, 'en'))
    }
    if (!parentStat.isDirectory()) {
      throw new ModelRouterError('unsafe_path', NON_REGULAR_FILE_DETAIL)
    }
    const canonicalBackupPath = path.join(parentReal, path.basename(backupPath))
    if (isOutsideTestTmpdirBoundary(canonicalBackupPath)) {
      throw new ModelRouterError('unsafe_path', OUTSIDE_TMPDIR_DETAIL)
    }
    if (fence?.allowedRootDir) {
      if (
        !isPathInsideDir(parentReal, fence.allowedRootDir) ||
        !isPathInsideDir(canonicalBackupPath, fence.allowedRootDir)
      ) {
        throw new ModelRouterError('unsafe_path', SYMLINK_REJECTED_DETAIL)
      }
    }
    if (
      fence?.expectedParentDev !== undefined &&
      fence?.expectedParentIno !== undefined &&
      (parentStat.dev !== fence.expectedParentDev || parentStat.ino !== fence.expectedParentIno)
    ) {
      throw new ModelRouterError('unsafe_path', SYMLINK_REJECTED_DETAIL)
    }
    return parentReal
  }

  const realParentDir = verifyBackupFence()

  const backupMode = (originalMode ?? 0o600) & 0o600
  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const tmpPath = path.join(realParentDir, `.${path.basename(backupPath)}.tmp-${unique}`)
  if (isOutsideTestTmpdirBoundary(resolveCanonicalPath(tmpPath))) {
    throw new ModelRouterError('unsafe_path', OUTSIDE_TMPDIR_DETAIL)
  }

  let tmpFd: number | null = null
  try {
    tmpFd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      backupMode
    )
    fs.writeFileSync(tmpFd, rawBytes)
    try {
      fs.fchmodSync(tmpFd, backupMode)
    } catch {
      // ignore fchmod failures on restricted filesystems
    }
    try {
      fs.fsyncSync(tmpFd)
    } catch (fsyncError) {
      const fsyncCode = getErrnoCode(fsyncError)
      if (!fsyncCode || !UNSUPPORTED_FSYNC_ERRNOS.has(fsyncCode)) {
        throw fsyncError
      }
    }
    fs.closeSync(tmpFd)
    tmpFd = null

    beforeBackupPublishHookForTest?.(backupPath)

    // Re-verify fence immediately before atomic publish
    verifyBackupFence()

    try {
      if (exclusiveCreateHooksForTest?.forceLinkFallback) {
        const simulated = new Error(
          'Simulated ENOTSUP for backup linkSync fallback test'
        ) as NodeJS.ErrnoException
        simulated.code = 'ENOTSUP'
        throw simulated
      }
      fs.linkSync(tmpPath, backupPath)
      return true
    } catch (linkError) {
      if (isNodeErrno(linkError, 'EEXIST')) {
        return false
      }
      const errCode = getErrnoCode(linkError)
      if (
        errCode === 'EXDEV' ||
        errCode === 'EPERM' ||
        errCode === 'ENOTSUP' ||
        errCode === 'EACCES'
      ) {
        let fallbackFd: number | null = null
        let createdTarget = false
        let createdStat: fs.Stats | null = null
        try {
          fallbackFd = fs.openSync(
            backupPath,
            fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
            backupMode
          )
          createdTarget = true
          createdStat = fs.fstatSync(fallbackFd)
          exclusiveCreateHooksForTest?.onFallbackWrite?.(fallbackFd, backupPath)
          fs.writeFileSync(fallbackFd, rawBytes)
          try {
            fs.fchmodSync(fallbackFd, backupMode)
          } catch {
            // ignore fchmod failures
          }
          try {
            if (exclusiveCreateHooksForTest?.onFallbackFsync) {
              exclusiveCreateHooksForTest.onFallbackFsync(fallbackFd, backupPath)
            } else {
              fs.fsyncSync(fallbackFd)
            }
          } catch (fsyncError) {
            const fsyncCode = getErrnoCode(fsyncError)
            if (!fsyncCode || !UNSUPPORTED_FSYNC_ERRNOS.has(fsyncCode)) {
              throw fsyncError
            }
          }
          return true
        } catch (openError) {
          if (fallbackFd !== null) {
            try {
              fs.closeSync(fallbackFd)
            } catch {
              // ignore close error
            }
            fallbackFd = null
          }
          if (createdTarget && createdStat) {
            try {
              const currentStat = fs.lstatSync(backupPath)
              if (
                currentStat.isFile() &&
                currentStat.dev === createdStat.dev &&
                currentStat.ino === createdStat.ino
              ) {
                fs.unlinkSync(backupPath)
              }
            } catch {
              // ignore cleanup error
            }
          }
          if (isNodeErrno(openError, 'EEXIST')) {
            return false
          }
          throw openError
        } finally {
          if (fallbackFd !== null) {
            try {
              fs.closeSync(fallbackFd)
            } catch {
              // ignore close error
            }
          }
        }
      }
      throw linkError
    }
  } finally {
    if (tmpFd !== null) {
      try {
        fs.closeSync(tmpFd)
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath)
      }
    } catch {
      // ignore cleanup error
    }
  }
}

export function createCorruptBackupExclusive(
  routingJsonPath: string,
  rawBytes: Buffer,
  originalMode: number | null,
  timestamp: number,
  fence?: BackupFenceOptions
): string {
  const base = `${routingJsonPath}${CORRUPT_BACKUP_PREFIX}${timestamp}`
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const candidate = attempt === 0 ? base : `${base}-${attempt}`
    if (writeBackupExclusive(candidate, rawBytes, originalMode, fence)) {
      return candidate
    }
  }
  throw new ModelRouterError(
    'backup_failed',
    'Unable to create exclusive raw-byte backup of corrupted config; overwrite aborted'
  )
}

export function writeFileAtomicChecked(
  expectedIdentity: Extract<PathIdentity, { kind: 'missing' | 'file' }>,
  content: string,
  newFileMode: number,
  expectedRawSha256?: string | null,
  exclusiveCreate = false,
  writeOptions?: AtomicWriteExtraOptions
): void {
  const targetRealPath = expectedIdentity.realPath
  if (isOutsideTestTmpdirBoundary(targetRealPath)) {
    throw new ModelRouterError('unsafe_path', OUTSIDE_TMPDIR_DETAIL)
  }

  const verifyCommitFences = (latestId?: PathIdentity): void => {
    if (writeOptions?.rejectDirectSymlink) {
      if (
        isDirectSymlink(expectedIdentity.filePath) ||
        isDirectSymlink(path.dirname(expectedIdentity.filePath))
      ) {
        throw new ModelRouterError('unsafe_path', SYMLINK_REJECTED_DETAIL)
      }
    }
    if (writeOptions?.allowedRootDir) {
      const parentReal = resolveCanonicalPath(path.dirname(expectedIdentity.filePath))
      const currentReal =
        latestId && latestId.kind !== 'unsafe'
          ? latestId.realPath
          : resolveCanonicalPath(expectedIdentity.filePath)
      if (
        !isPathInsideDir(parentReal, writeOptions.allowedRootDir) ||
        !isPathInsideDir(currentReal, writeOptions.allowedRootDir)
      ) {
        throw new ModelRouterError('unsafe_path', SYMLINK_REJECTED_DETAIL)
      }
    }
  }

  verifyCommitFences(expectedIdentity)

  const dir = path.dirname(targetRealPath)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })

  const baselineSha256 =
    expectedIdentity.kind === 'file'
      ? (expectedRawSha256 ?? sha256Hex(fs.readFileSync(targetRealPath)))
      : null

  const finalMode =
    writeOptions?.enforceMode !== undefined
      ? writeOptions.enforceMode & 0o777
      : expectedIdentity.kind === 'file'
        ? expectedIdentity.mode & 0o777
        : newFileMode & 0o600

  const unique = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const tmpPath = path.join(dir, `.${path.basename(targetRealPath)}.tmp-${unique}`)
  if (isOutsideTestTmpdirBoundary(resolveCanonicalPath(tmpPath))) {
    throw new ModelRouterError('unsafe_path', OUTSIDE_TMPDIR_DETAIL)
  }

  const payloadBytes = Buffer.from(content, 'utf8')
  const payloadSha256 = sha256Hex(payloadBytes)
  let fd: number | null = null
  try {
    fd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
      finalMode
    )
    fs.writeFileSync(fd, payloadBytes)
    try {
      fs.fchmodSync(fd, finalMode)
    } catch {
      // ignore fchmod failures on restricted filesystems
    }
    fs.closeSync(fd)
    fd = null

    beforeRenameHookForTest?.(expectedIdentity.filePath)

    if (exclusiveCreate) {
      verifyCommitFences()
      try {
        if (exclusiveCreateHooksForTest?.forceLinkFallback) {
          const simulated = new Error(
            'Simulated ENOTSUP for linkSync fallback test'
          ) as NodeJS.ErrnoException
          simulated.code = 'ENOTSUP'
          throw simulated
        }
        fs.linkSync(tmpPath, targetRealPath)
      } catch (linkError) {
        if (isNodeErrno(linkError, 'EEXIST')) {
          throw new ModelRouterError(
            'conflict',
            'Config file was created externally or by another panel; refresh before saving'
          )
        }
        const errCode = getErrnoCode(linkError)
        if (
          errCode === 'EXDEV' ||
          errCode === 'EPERM' ||
          errCode === 'ENOTSUP' ||
          errCode === 'EACCES'
        ) {
          let createFd: number | null = null
          let createdTarget = false
          let createdStat: fs.Stats | null = null
          try {
            createFd = fs.openSync(
              targetRealPath,
              fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL,
              finalMode
            )
            createdTarget = true
            createdStat = fs.fstatSync(createFd)
            exclusiveCreateHooksForTest?.onFallbackWrite?.(createFd, targetRealPath)
            fs.writeFileSync(createFd, payloadBytes)
            try {
              fs.fchmodSync(createFd, finalMode)
            } catch {
              // ignore fchmod failures
            }
            try {
              if (exclusiveCreateHooksForTest?.onFallbackFsync) {
                exclusiveCreateHooksForTest.onFallbackFsync(createFd, targetRealPath)
              } else {
                fs.fsyncSync(createFd)
              }
            } catch (fsyncError) {
              const fsyncCode = getErrnoCode(fsyncError)
              if (!fsyncCode || !UNSUPPORTED_FSYNC_ERRNOS.has(fsyncCode)) {
                throw fsyncError
              }
            }
          } catch (openError) {
            if (createFd !== null) {
              try {
                fs.closeSync(createFd)
              } catch {
                // ignore close error
              }
              createFd = null
            }
            if (createdTarget && createdStat) {
              try {
                const currentStat = fs.lstatSync(targetRealPath)
                if (
                  currentStat.isFile() &&
                  currentStat.dev === createdStat.dev &&
                  currentStat.ino === createdStat.ino
                ) {
                  fs.unlinkSync(targetRealPath)
                }
              } catch {
                // ignore cleanup error
              }
            }
            if (isNodeErrno(openError, 'EEXIST')) {
              throw new ModelRouterError(
                'conflict',
                'Config file was created externally or by another panel; refresh before saving'
              )
            }
            throw openError
          } finally {
            if (createFd !== null) {
              try {
                fs.closeSync(createFd)
              } catch {
                // ignore close error
              }
            }
          }
        } else {
          throw linkError
        }
      } finally {
        try {
          if (fs.existsSync(tmpPath)) {
            fs.unlinkSync(tmpPath)
          }
        } catch {
          // ignore cleanup error
        }
      }
    } else {
      const latestIdentity = inspectManagedFilePath(expectedIdentity.filePath)
      verifyCommitFences(latestIdentity)
      if (!identitiesMatchBeforeRename(expectedIdentity, latestIdentity)) {
        throw new ModelRouterError(
          'unsafe_path',
          'Target path or symlink changed before commit; atomic replace aborted'
        )
      }

      if (
        expectedIdentity.kind === 'file' &&
        latestIdentity.kind === 'file' &&
        baselineSha256 !== null
      ) {
        const currentRawBytes = fs.readFileSync(latestIdentity.realPath)
        if (sha256Hex(currentRawBytes) !== baselineSha256) {
          throw new ModelRouterError('conflict', CONCURRENT_FILE_MODIFIED_DETAIL)
        }
      }

      fs.renameSync(tmpPath, targetRealPath)
    }
  } catch (error) {
    if (fd !== null) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore close error
      }
    }
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath)
      }
    } catch {
      // ignore cleanup error
    }
    throw error
  }

  writeOptions?.onAtomicFileWritten?.(targetRealPath, payloadSha256)
}
