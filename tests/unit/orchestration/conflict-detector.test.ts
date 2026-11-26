import { describe, expect, it } from 'vitest'
import {
  effectiveOwnership,
  findOwnershipConflict,
  normalizeOwnershipPattern,
  patternsOverlap,
} from '../../../electron/orchestration/conflict-detector'

describe('patternsOverlap', () => {
  it.each([
    ['src/a.ts', 'src/a.ts', true],
    ['src/a.ts', 'src/b.ts', false],
    ['src/a', 'src/a/deep/file.ts', true], // directory ownership
    ['src/**', 'src/x/y/z.ts', true],
    ['src/**/*.ts', 'src/a/b.ts', true],
    ['src/**/*.ts', 'src/a/b.css', true], // conservative: `src/a/b.css` may be a directory holding *.ts
    ['src/**/*.ts', 'docs/a.css', false],
    ['.github', '.github/workflows/ci.yml', true], // dot-directory owns its subtree
    ['dir.v2', 'dir.v2/x.ts', true],
    ['src/*.ts', 'src/a/b.ts', false], // `*` does not cross a path separator
    ['src/*', 'src/a/b.ts', true], // `src/*` may name the directory `src/a`
    ['src/views/', 'src/views/x.tsx', true], // explicit directory
    ['pkg/Makefile', 'pkg/Makefile/x', true], // dot-less literal: conservatively a directory
    ['src/a/**', 'src/b/**', false],
    ['src/views/*.tsx', 'src/views/*.css', false],
    ['src/views/*.tsx', 'src/views/App*', true],
    ['electron/**', 'src/**', false],
    ['**', 'anything/at/all.md', true],
    ['./src\\a.ts', 'src/a.ts', true], // normalisation
    ['SRC/A.ts', 'src/a.TS', true], // case-insensitive (Windows)
    ['src/{a,b}.ts', 'src/c.ts', true], // brace sets treated conservatively
    ['docs/*.md', 'src/*.md', false],
  ])('%s vs %s -> %s', (a, b, expected) => {
    expect(patternsOverlap(a, b)).toBe(expected)
    expect(patternsOverlap(b, a)).toBe(expected)
  })

  it('treats invalid / escaping patterns as conflicting with everything', () => {
    for (const bad of ['../outside', '/etc/passwd', 'C:/Windows', '', '   ', 'a/../../b']) {
      expect(normalizeOwnershipPattern(bad)).toBeNull()
      expect(patternsOverlap(bad, 'totally/unrelated.txt')).toBe(true)
    }
  })
})

describe('findOwnershipConflict', () => {
  it('reports the first overlapping pair', () => {
    const conflict = findOwnershipConflict(
      { taskId: 'a', fileOwnership: ['src/ui/**'] },
      [
        { taskId: 'b', fileOwnership: ['electron/**'] },
        { taskId: 'c', fileOwnership: ['src/ui/button.tsx'] },
      ]
    )
    expect(conflict).toEqual({ taskId: 'a', otherTaskId: 'c', pattern: 'src/ui/**', otherPattern: 'src/ui/button.tsx' })
  })

  it('writing tasks without declared ownership are exclusive; read-only tasks own nothing', () => {
    expect(effectiveOwnership({ taskId: 'a', taskType: 'coding', fileOwnership: [] })).toEqual(['**'])
    expect(effectiveOwnership({ taskId: 'a', taskType: 'research', fileOwnership: [] })).toEqual([])
    expect(effectiveOwnership({ taskId: 'a', taskType: 'testing', fileOwnership: [] })).toEqual(['**'])
    expect(effectiveOwnership({ taskId: 'a', taskType: 'integration', fileOwnership: [] })).toEqual(['**'])
    expect(findOwnershipConflict({ taskId: 'a', taskType: 'coding', fileOwnership: [] }, [{ taskId: 'b', fileOwnership: ['x.ts'] }])).not.toBeNull()
    expect(findOwnershipConflict({ taskId: 'a', taskType: 'review', fileOwnership: [] }, [{ taskId: 'b', fileOwnership: ['x.ts'] }])).toBeNull()
  })
})
