// @vitest-environment jsdom
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

// src/quiet.ts keeps anything from listening for an animation going round again, so live indicators don't wake the
// page: something that did listen would never hear it, without a word. This says so first.

const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name)
  return statSync(path).isDirectory() ? files(path) : /\.tsx?$/.test(name) ? [path] : []
})

describe('the page sleeps while things on it animate', () => {
  it('has nothing in the app listening for an animation going round again', () => {
    const src = join(import.meta.dirname, '..', 'src')
    const listening = files(src).filter((path) => !path.endsWith('quiet.ts') && /onAnimationIteration|['"]animationiteration['"]/.test(readFileSync(path, 'utf8')))
    expect(listening).toEqual([])
  })

  it('isn’t told when one does', async () => {
    await import('../src/quiet')
    const element = document.createElement('div')
    let heard = 0
    element.addEventListener('animationiteration', () => heard++)
    element.addEventListener('click', () => heard++)
    element.dispatchEvent(new Event('animationiteration'))
    element.dispatchEvent(new Event('click'))
    expect(heard).toBe(1)
  })
})
