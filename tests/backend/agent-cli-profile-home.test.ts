// @vitest-environment node

import { afterEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ensureCliProfileHome } from '../../packages/agent/src/providers/cli-profile-home.js'

const originalStateDir = process.env.XYVA_AGENT_STATE_DIR
let temporaryRoot: string | undefined

afterEach(() => {
  if (originalStateDir === undefined) delete process.env.XYVA_AGENT_STATE_DIR
  else process.env.XYVA_AGENT_STATE_DIR = originalStateDir
  if (temporaryRoot) fs.rmSync(temporaryRoot, { recursive: true, force: true })
  temporaryRoot = undefined
})

describe('private native CLI profile home', () => {
  it.skipIf(process.platform === 'win32')('creates an owner-only profile without following symlinks', () => {
    temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xyva-cli-profile-home-'))
    process.env.XYVA_AGENT_STATE_DIR = path.join(temporaryRoot, 'state')

    const profileHome = ensureCliProfileHome('codex')
    expect(profileHome).toBe(path.join(fs.realpathSync(path.join(temporaryRoot, 'state')), 'provider-cli-codex'))
    expect(fs.lstatSync(profileHome).isDirectory()).toBe(true)
    expect(fs.lstatSync(profileHome).isSymbolicLink()).toBe(false)
    expect(fs.statSync(profileHome).mode & 0o777).toBe(0o700)

    const agyHome = ensureCliProfileHome('agy')
    expect(agyHome).toBe(path.join(fs.realpathSync(path.join(temporaryRoot, 'state')), 'provider-cli-agy'))
    expect(fs.lstatSync(agyHome).isDirectory()).toBe(true)
    expect(fs.statSync(agyHome).mode & 0o777).toBe(0o700)

    const linkedState = path.join(temporaryRoot, 'linked-state')
    fs.symlinkSync(path.join(temporaryRoot, 'state'), linkedState, 'dir')
    process.env.XYVA_AGENT_STATE_DIR = linkedState
    expect(() => ensureCliProfileHome('codex')).toThrow('not a private local directory')
  })
})
