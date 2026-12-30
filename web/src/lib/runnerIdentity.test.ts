import { describe, expect, it } from 'vitest'
import { projectInstanceKey, remapRunnerInstanceKey } from './runnerIdentity'

describe('projectInstanceKey', () => {
  it('stays the same when a project gets its cloud ID', () => {
    const keys = remapRunnerInstanceKey(new Map(), 'local-project', '42')

    expect(projectInstanceKey(keys, '42')).toBe(projectInstanceKey(new Map(), 'local-project'))
    expect(projectInstanceKey(keys, '43')).not.toBe(projectInstanceKey(keys, '42'))
  })

  it('never gives two projects one name, however often a backup brings the old local ID back', () => {
    let keys = remapRunnerInstanceKey(new Map(), 'local-project', '42')
    const restored = projectInstanceKey(keys, 'local-project')
    expect(restored).not.toBe(projectInstanceKey(keys, '42'))

    keys = remapRunnerInstanceKey(keys, 'local-project', '43')
    expect(projectInstanceKey(keys, '43')).toBe(restored)
    const names = ['42', '43', 'local-project'].map((id) => projectInstanceKey(keys, id))
    expect(new Set(names).size).toBe(3)
  })

  it('never lets an ID from an edited backup equal another project\'s name', () => {
    const keys = remapRunnerInstanceKey(new Map(), 'x', '42')
    const names = ['42', 'x', 'x~', '1:x', '2:x'].map((id) => projectInstanceKey(keys, id))
    expect(new Set(names).size).toBe(5)
  })
})

describe('remapRunnerInstanceKey', () => {
  it('keeps an existing runner identity while a local project receives its cloud ID', () => {
    const keys = new Map([['local-project', 'original-runner']])

    const remapped = remapRunnerInstanceKey(keys, 'local-project', '42')

    expect(remapped.get('42')).toBe('original-runner')
    expect(remapped.has('local-project')).toBe(false)
    expect(keys.get('local-project')).toBe('original-runner')
  })

  it('uses the local project ID when no earlier runner identity was recorded', () => {
    const keys = new Map<string, string>()

    const remapped = remapRunnerInstanceKey(keys, 'local-project', '42')

    expect(remapped.get('42')).toBe(projectInstanceKey(keys, 'local-project'))
  })
})
