// Trusted Node.js worker entrypoint for novarave.model-router (v2.3.3).
// Thin lifecycle shell delegating state, RPC/command handlers, live monitoring, and external file watching to src/worker/*.
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol'
import type { LiveCommandRunner } from './live/collector'
import {
  handleExternalFileChange,
  registerWorkerHandlers,
  setOpenPanelRunner,
  startDesktopStartupSync,
  type OpenPanelRunner
} from './worker/handlers'
import {
  createLiveMonitorController,
  setLiveCommandRunnerForTest,
  shouldStartLiveMonitor
} from './worker/live-service'
import {
  CONFLICT_CREATED_ERROR_MSG,
  CONFLICT_ERROR_MSG,
  CONFLICT_REMOVED_ERROR_MSG,
  CONFLICT_STATE_CHANGED_ERROR_MSG,
  EXTERNAL_UPDATE_AFTER_WRITE_WARNING,
  OPEN_PANEL_FAILED_MSG,
  OPEN_PANEL_SKIPPED_MSG,
  OPEN_PANEL_SUCCESS_MSG,
  STALE_EPOCH_ERROR_MSG,
  STORAGE_CACHE_WRITE_WARNING,
  beginActivation,
  deactivateRuntime,
  setActiveDisposables,
  setActiveLiveController,
  setActiveWatcher,
  setDiagnosticsCollectorForTest,
  type DiagnosticsCollector
} from './worker/runtime'
import {
  createExternalFileWatcher,
  setWatcherFactoryForTest,
  shouldStartExternalWatcher,
  type FsWatcherFactory,
  type FsWatcherLike,
  type FsWatcherListener,
  type WatcherClockHooks
} from './worker/watcher'

export {
  CONFLICT_CREATED_ERROR_MSG,
  CONFLICT_ERROR_MSG,
  CONFLICT_REMOVED_ERROR_MSG,
  CONFLICT_STATE_CHANGED_ERROR_MSG,
  EXTERNAL_UPDATE_AFTER_WRITE_WARNING,
  OPEN_PANEL_FAILED_MSG,
  OPEN_PANEL_SKIPPED_MSG,
  OPEN_PANEL_SUCCESS_MSG,
  STALE_EPOCH_ERROR_MSG,
  STORAGE_CACHE_WRITE_WARNING,
  setDiagnosticsCollectorForTest,
  setLiveCommandRunnerForTest,
  setOpenPanelRunner,
  setWatcherFactoryForTest,
  type DiagnosticsCollector,
  type FsWatcherFactory,
  type FsWatcherLike,
  type FsWatcherListener,
  type LiveCommandRunner,
  type OpenPanelRunner,
  type WatcherClockHooks
}

export default function activate(orca: OrcaWorkerApi): void {
  const { epoch } = beginActivation()
  const liveController = createLiveMonitorController(orca, epoch)
  setActiveLiveController(liveController)
  setActiveDisposables(registerWorkerHandlers(orca, epoch, liveController))

  if (shouldStartExternalWatcher()) {
    setActiveWatcher(
      createExternalFileWatcher({
        onExternalChange: () => handleExternalFileChange(orca, epoch)
      })
    )
  }

  if (shouldStartLiveMonitor()) {
    liveController.start()
  }

  startDesktopStartupSync(orca, epoch)
}

export async function deactivate(): Promise<void> {
  await deactivateRuntime()
}
