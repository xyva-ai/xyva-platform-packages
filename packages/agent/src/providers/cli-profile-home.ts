import fs from 'node:fs'
import path from 'node:path'

import { getAgentDataRoot } from '../utils/platform.js'
import { loadWindowsSecureStore } from '../windows-secure-store.js'
import type { CliProviderId } from './cli-types.js'

/**
 * Creates a provider-owned native profile without copying credentials from the
 * user's normal CLI profile. Profile state remains on this local machine.
 */
export function ensureCliProfileHome(providerId: CliProviderId): string {
  const requestedRoot = path.resolve(getAgentDataRoot())
  const leaf = `provider-cli-${providerId}`

  if (process.platform === 'win32') {
    const secureStore = loadWindowsSecureStore()
    const trustedRoot = secureStore.ensureTrustedRoot(requestedRoot)
    try { secureStore.openPrivateDirectory(trustedRoot, leaf) }
    catch (error) {
      if (typeof error !== 'object' || error === null || (error as { code?: unknown }).code !== 'XYVA_NOT_FOUND') throw error
      secureStore.createPrivateDirectory(trustedRoot, leaf)
      secureStore.openPrivateDirectory(trustedRoot, leaf)
    }
    return path.join(requestedRoot, leaf)
  }

  const currentUid = process.getuid?.()
  if (currentUid === undefined) throw new Error('CLI profile ownership cannot be verified on this platform')
  fs.mkdirSync(requestedRoot, { recursive: true, mode: 0o700 })
  const requestedStat = fs.lstatSync(requestedRoot)
  if (!requestedStat.isDirectory() || requestedStat.isSymbolicLink() || requestedStat.uid !== currentUid) {
    throw new Error('CLI profile root is not a private local directory')
  }
  const root = fs.realpathSync(requestedRoot)
  const rootStat = fs.statSync(root)
  if (!rootStat.isDirectory() || rootStat.uid !== currentUid) throw new Error('CLI profile root is not a private local directory')
  fs.chmodSync(root, 0o700)
  const profileHome = path.join(root, leaf)
  try { fs.mkdirSync(profileHome, { mode: 0o700 }) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const profileStat = fs.lstatSync(profileHome)
  if (!profileStat.isDirectory() || profileStat.isSymbolicLink() || profileStat.uid !== currentUid) {
    throw new Error('CLI profile directory is not a private local directory')
  }
  fs.chmodSync(profileHome, 0o700)
  return profileHome
}
