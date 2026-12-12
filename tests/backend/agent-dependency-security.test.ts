import fs from 'node:fs'
import path from 'node:path'

import { describe, expect, it } from 'vitest'

type LockPackage = {
  version?: string
  resolved?: string
  integrity?: string
}

type PackageLock = {
  packages: Record<string, LockPackage>
}

const repoRoot = process.cwd()
const manifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'),
) as { overrides?: Record<string, string> }
const lockfile = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
) as PackageLock

describe('agent production dependency security contract', () => {
  it('pins patched request parsers and websocket runtime dependencies', () => {
    expect(manifest.overrides?.['body-parser']).toBe('2.4.0')
    expect(lockfile.packages['node_modules/body-parser']).toMatchObject({
      version: '2.4.0',
    })
    expect(lockfile.packages['node_modules/ws']?.version).toBe('8.23.2')
    expect(lockfile.packages['node_modules/qs']?.version).toBe('6.17.2')
  })
})
