import fs from 'node:fs'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import os from 'node:os'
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
const agentManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'packages/agent/package.json'), 'utf8'),
) as { version?: string; dependencies?: Record<string, string> }
const bridgeBrowserManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'packages/bridge-browser/package.json'), 'utf8'),
) as { version?: string; dependencies?: Record<string, string> }
const bridgeTypesManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'packages/bridge-types/package.json'), 'utf8'),
) as { version?: string; dependencies?: Record<string, string> }
const contractsManifest = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'packages/contracts/package.json'), 'utf8'),
) as { version?: string }
const releaseScript = fs.readFileSync(
  path.join(repoRoot, 'scripts/release/stage-next-chain.sh'),
  'utf8',
)
const releaseWorkflow = fs.readFileSync(
  path.join(repoRoot, '.github/workflows/npm-package-chain.yml'),
  'utf8',
)
const lockfile = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'),
) as PackageLock

describe('agent production dependency security contract', () => {
  it('pins patched request parsers and websocket runtime dependencies', () => {
    expect(manifest.overrides?.['body-parser']).toBe('2.4.0')
    expect(manifest.overrides?.qs).toBe('6.17.2')
    expect(agentManifest.dependencies).toMatchObject({
      'body-parser': '2.4.0',
      '@xyva/contracts': '0.1.2',
      '@xyva/bridge-types': '0.1.3',
      qs: '6.17.2',
      ws: '8.23.2',
    })

    const expectedLockEntries = {
      'node_modules/body-parser': {
        version: '2.4.0',
        resolved: 'https://registry.npmjs.org/body-parser/-/body-parser-2.4.0.tgz',
        integrity: 'sha512-Ifk1KcLrxaGt1occQagQNFNNOqRt1LFuehEnHHzB8Z6cRgIxRU1TBaiIsUiCdA+gy5PL7Y1IX31DNKkRmxtXjQ==',
      },
      'node_modules/ws': {
        version: '8.23.2',
        resolved: 'https://registry.npmjs.org/ws/-/ws-8.23.2.tgz',
        integrity: 'sha512-k8Zc7HsqpROHbKpQHKLrwhmxCjtQjinQaM0+9KTmMvwl+kKvLKS3DZWvJYcBVcc1bRX0lo9T0zgVwmmclQ9V7g==',
      },
      'node_modules/qs': {
        version: '6.17.2',
        resolved: 'https://registry.npmjs.org/qs/-/qs-6.17.2.tgz',
        integrity: 'sha512-bvpC1/FAyCs9N4zOou5SfKHfyzEnDadNuspMmBKFU7enxU6Mx2DMtDhXavBs2G3SC1SpyDhJkOk5InIIMMEksw==',
      },
    }

    for (const [name, expected] of Object.entries(expectedLockEntries)) {
      const packageName = name.slice('node_modules/'.length)
      const matchingEntries = Object.entries(lockfile.packages).filter(([packagePath]) =>
        new RegExp(`(^|/)node_modules/${packageName}$`).test(packagePath),
      )
      expect(matchingEntries.length).toBeGreaterThan(0)
      for (const [, lockEntry] of matchingEntries) {
        expect(lockEntry).toMatchObject(expected)
      }
    }
  })

  it('keeps stale agent artifacts out of staging and requires a separate human release', () => {
    expect(contractsManifest.version).toBe('0.1.2')
    expect(bridgeTypesManifest).toMatchObject({
      version: '0.1.3',
      dependencies: { '@xyva/contracts': '0.1.2' },
    })
    expect(bridgeBrowserManifest).toMatchObject({
      version: '0.1.2',
      dependencies: { '@xyva/bridge-types': '0.1.3' },
    })
    expect(agentManifest.version).toBe('0.1.30')
    expect(releaseScript).toContain('npm stage publish')
    expect(releaseScript).not.toMatch(/^\s*npm\s+publish\b/m)
    expect(releaseScript).toContain('exact prerequisite version')
    expect(releaseScript).toContain('Blocked: approve and publish')
    expect(releaseScript).toContain('Usage: stage-next-chain.sh contracts|bridge-types|bridge-browser|platform')
    expect(releaseScript).not.toContain('@xyva/agent')
    expect(releaseWorkflow).toContain('STAGE_NEXT_CHAIN')
    expect(releaseWorkflow).toContain('package_target:')
    expect(releaseWorkflow).toContain('stage-next-chain.sh "$PACKAGE_TARGET"')
    expect(releaseWorkflow).not.toContain('PUBLISH_NEXT_CHAIN')
    expect(releaseWorkflow).not.toContain('inputs.publish_mode')
    expect(releaseWorkflow).toContain("if: inputs.stage_mode == 'bootstrap'")
    expect(releaseWorkflow).toContain("if: inputs.stage_mode == 'oidc'")
    expect(releaseWorkflow).not.toContain('["agent", "@xyva/agent"')
  })

  it('stages new candidates when npm view succeeds with an empty version response', () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-npm-stage-test-'))
    const mockBin = path.join(temporaryRoot, 'bin')
    const stageLog = path.join(temporaryRoot, 'stage.log')
    fs.mkdirSync(mockBin)

    try {
      const mockNpm = path.join(mockBin, 'npm')
      fs.writeFileSync(
        mockNpm,
        '#!/bin/sh\nif [ "$1" = "view" ]; then exit 0; fi\nif [ "$1" = "stage" ]; then printf "%s\\n" "$*" >> "$STAGE_LOG"; exit 0; fi\nexit 9\n',
      )
      fs.chmodSync(mockNpm, 0o755)
      const mockShasum = path.join(mockBin, 'shasum')
      fs.writeFileSync(
        mockShasum,
        '#!/bin/sh\nif [ "$1" = "-a" ] && [ "$2" = "256" ] && [ "$3" = "-c" ] && [ "$4" = "SHA256SUMS" ]; then exit 0; fi\nif [ "$1" = "-a" ] && [ "$2" = "1" ]; then printf "%s  %s\\n" "$PUBLISHED_SHA1" "$3"; exit 0; fi\nexit 9\n',
      )
      fs.chmodSync(mockShasum, 0o755)

      const artifacts = [
        'xyva-contracts-0.1.2.tgz',
        'xyva-bridge-types-0.1.3.tgz',
        'xyva-bridge-browser-0.1.2.tgz',
        'xyva-platform-0.2.0.tgz',
      ]
      for (const artifact of artifacts) {
        fs.writeFileSync(path.join(temporaryRoot, artifact), `${artifact}\n`)
      }
      fs.writeFileSync(path.join(temporaryRoot, 'SHA256SUMS'), 'mock artifact checksums\n')

      const result = spawnSync('/bin/bash', [path.join(repoRoot, 'scripts/release/stage-next-chain.sh'), 'contracts'], {
        cwd: temporaryRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: mockBin,
          STAGE_LOG: stageLog,
        },
      })

      expect(result.status).toBe(0)
      expect(fs.readFileSync(stageLog, 'utf8').trim().split('\n')).toHaveLength(1)
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true })
    }
  })

  it('blocks a dependent candidate until its exact prerequisite version is published', () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-npm-order-test-'))
    const mockBin = path.join(temporaryRoot, 'bin')
    const stageLog = path.join(temporaryRoot, 'stage.log')
    fs.mkdirSync(mockBin)
    try {
      const mockNpm = path.join(mockBin, 'npm')
      fs.writeFileSync(
        mockNpm,
        '#!/bin/sh\nif [ "$1" = "view" ] && [ "$2" = "@xyva/contracts@0.1.2" ] && [ "$3" = "version" ]; then if [ -n "$PREREQUISITE_VERSION" ]; then printf "%s\\n" "$PREREQUISITE_VERSION"; exit 0; else echo "npm ERR! code E404" >&2; exit 1; fi; fi\nif [ "$1" = "view" ]; then echo "npm ERR! code E404" >&2; exit 1; fi\nif [ "$1" = "stage" ]; then printf "%s\\n" "$*" >> "$STAGE_LOG"; exit 0; fi\nexit 9\n',
      )
      fs.chmodSync(mockNpm, 0o755)
      const mockShasum = path.join(mockBin, 'shasum')
      fs.writeFileSync(mockShasum, '#!/bin/sh\nif [ "$1" = "-a" ] && [ "$2" = "256" ] && [ "$3" = "-c" ]; then exit 0; fi\nexit 9\n')
      fs.chmodSync(mockShasum, 0o755)
      fs.writeFileSync(path.join(temporaryRoot, 'xyva-bridge-types-0.1.3.tgz'), 'candidate')
      fs.writeFileSync(path.join(temporaryRoot, 'SHA256SUMS'), 'mock artifact checksums\n')

      const result = spawnSync('/bin/bash', [path.join(repoRoot, 'scripts/release/stage-next-chain.sh'), 'bridge-types'], {
        cwd: temporaryRoot,
        encoding: 'utf8',
        env: { ...process.env, PATH: mockBin, STAGE_LOG: stageLog, PREREQUISITE_VERSION: '' },
      })

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('@xyva/contracts@0.1.2 before staging @xyva/bridge-types@0.1.3')
      expect(fs.existsSync(stageLog)).toBe(false)
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true })
    }
  })

  it('blocks a published prerequisite whose bytes differ from the reviewed tarball', () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-npm-integrity-test-'))
    const mockBin = path.join(temporaryRoot, 'bin')
    const stageLog = path.join(temporaryRoot, 'stage.log')
    fs.mkdirSync(mockBin)
    try {
      const mockNpm = path.join(mockBin, 'npm')
      fs.writeFileSync(
        mockNpm,
        '#!/bin/sh\nif [ "$1" = "view" ] && [ "$3" = "version" ]; then printf "%s\\n" "${2##*@}"; exit 0; fi\nif [ "$1" = "view" ] && [ "$3" = "dist.shasum" ]; then printf "%s\\n" "different-bytes"; exit 0; fi\nif [ "$1" = "stage" ]; then printf "%s\\n" "$*" >> "$STAGE_LOG"; exit 0; fi\nexit 9\n',
      )
      fs.chmodSync(mockNpm, 0o755)
      const mockShasum = path.join(mockBin, 'shasum')
      fs.writeFileSync(
        mockShasum,
        '#!/bin/sh\nif [ "$1" = "-a" ] && [ "$2" = "256" ] && [ "$3" = "-c" ]; then exit 0; fi\nif [ "$1" = "-a" ] && [ "$2" = "1" ]; then printf "%s  %s\\n" "$LOCAL_SHA1" "$3"; exit 0; fi\nexit 9\n',
      )
      fs.chmodSync(mockShasum, 0o755)
      fs.writeFileSync(path.join(temporaryRoot, 'xyva-contracts-0.1.2.tgz'), 'reviewed-contracts')
      fs.writeFileSync(path.join(temporaryRoot, 'xyva-bridge-types-0.1.3.tgz'), 'candidate-types')
      fs.writeFileSync(path.join(temporaryRoot, 'SHA256SUMS'), 'mock artifact checksums\n')

      const result = spawnSync('/bin/bash', [path.join(repoRoot, 'scripts/release/stage-next-chain.sh'), 'bridge-types'], {
        cwd: temporaryRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: mockBin,
          STAGE_LOG: stageLog,
          LOCAL_SHA1: createHash('sha1').update('reviewed-contracts').digest('hex'),
        },
      })

      expect(result.status).toBe(1)
      expect(result.stderr).toContain('published bytes for @xyva/contracts@0.1.2 do not match')
      expect(fs.existsSync(stageLog)).toBe(false)
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true })
    }
  })

  it('fails closed on npm registry authorization errors without staging', () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-npm-auth-error-test-'))
    const mockBin = path.join(temporaryRoot, 'bin')
    const stageLog = path.join(temporaryRoot, 'stage.log')
    fs.mkdirSync(mockBin)
    try {
      const mockNpm = path.join(mockBin, 'npm')
      fs.writeFileSync(mockNpm, '#!/bin/sh\nif [ "$1" = "view" ]; then echo "npm ERR! code E401" >&2; exit 1; fi\nif [ "$1" = "stage" ]; then printf "%s\\n" "$*" >> "$STAGE_LOG"; exit 0; fi\nexit 9\n')
      fs.chmodSync(mockNpm, 0o755)
      const mockShasum = path.join(mockBin, 'shasum')
      fs.writeFileSync(mockShasum, '#!/bin/sh\nif [ "$1" = "-a" ] && [ "$2" = "256" ] && [ "$3" = "-c" ]; then exit 0; fi\nexit 9\n')
      fs.chmodSync(mockShasum, 0o755)
      fs.writeFileSync(path.join(temporaryRoot, 'xyva-contracts-0.1.2.tgz'), 'candidate')
      fs.writeFileSync(path.join(temporaryRoot, 'SHA256SUMS'), 'mock artifact checksums\n')

      const result = spawnSync('/bin/bash', [path.join(repoRoot, 'scripts/release/stage-next-chain.sh'), 'contracts'], {
        cwd: temporaryRoot,
        encoding: 'utf8',
        env: { ...process.env, PATH: mockBin, STAGE_LOG: stageLog },
      })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('npm registry query failed')
      expect(fs.existsSync(stageLog)).toBe(false)
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true })
    }
  })

  it('accepts a matching published artifact with shasum-only tools', () => {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-npm-existing-test-'))
    const mockBin = path.join(temporaryRoot, 'bin')
    const stageLog = path.join(temporaryRoot, 'stage.log')
    fs.mkdirSync(mockBin)

    try {
      const mockNpm = path.join(mockBin, 'npm')
      fs.writeFileSync(
        mockNpm,
        '#!/bin/sh\nif [ "$1" = "view" ] && [ "$3" = "version" ]; then printf "%s\\n" "${2##*@}"; exit 0; fi\nif [ "$1" = "view" ] && [ "$3" = "dist.shasum" ]; then printf "%s\\n" "$PUBLISHED_SHA1"; exit 0; fi\nif [ "$1" = "stage" ]; then printf "%s\\n" "$*" >> "$STAGE_LOG"; exit 0; fi\nexit 9\n',
      )
      fs.chmodSync(mockNpm, 0o755)
      const mockShasum = path.join(mockBin, 'shasum')
      fs.writeFileSync(
        mockShasum,
        '#!/bin/sh\nif [ "$1" = "-a" ] && [ "$2" = "256" ] && [ "$3" = "-c" ] && [ "$4" = "SHA256SUMS" ]; then exit 0; fi\nif [ "$1" = "-a" ] && [ "$2" = "1" ]; then printf "%s  %s\\n" "$PUBLISHED_SHA1" "$3"; exit 0; fi\nexit 9\n',
      )
      fs.chmodSync(mockShasum, 0o755)

      const artifacts = [
        'xyva-contracts-0.1.2.tgz',
        'xyva-bridge-types-0.1.3.tgz',
        'xyva-bridge-browser-0.1.2.tgz',
        'xyva-platform-0.2.0.tgz',
      ]
      for (const artifact of artifacts) {
        fs.writeFileSync(path.join(temporaryRoot, artifact), 'shared artifact\n')
      }
      fs.writeFileSync(path.join(temporaryRoot, 'SHA256SUMS'), 'mock artifact checksums\n')

      const result = spawnSync('/bin/bash', [path.join(repoRoot, 'scripts/release/stage-next-chain.sh'), 'contracts'], {
        cwd: temporaryRoot,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: mockBin,
          PUBLISHED_SHA1: createHash('sha1').update('shared artifact\n').digest('hex'),
          STAGE_LOG: stageLog,
        },
      })

      expect(result.status).toBe(0)
      expect(result.stdout).toContain('already-published-and-matching @xyva/contracts@0.1.2')
      expect(fs.existsSync(stageLog)).toBe(false)
    } finally {
      fs.rmSync(temporaryRoot, { recursive: true, force: true })
    }
  })
})
