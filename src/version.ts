// Single source of truth for plugin version, read dynamically from orca-plugin.json.
import manifest from '../orca-plugin.json' with { type: 'json' }

export const PLUGIN_VERSION: string = manifest.version
