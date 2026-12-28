import type { RequestedFile } from '@opengewerk/platform-web/sync'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { aTab } from './test-tab.js'
import { openWaitingTab, showInTab } from './waiting-tab.js'

const file: RequestedFile = { content: new Blob(['%PDF']), name: 'Angebot.pdf' }

let turned: ReturnType<typeof vi.fn>
let lessMotion: boolean

beforeEach(() => {
  turned = vi.fn()
  lessMotion = false
  vi.stubGlobal('matchMedia', () => ({ matches: lessMotion }))
  Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: turned })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:pdf')
})

afterEach(() => {
  Reflect.deleteProperty(HTMLElement.prototype, 'animate')
  document.documentElement.style.colorScheme = ''
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const opened = () => {
  const tab = aTab()

  vi.stubGlobal('open', () => tab)

  return { tab, waiting: openWaitingTab() }
}

describe('a tab that waits for a PDF', () => {
  it('says so at once, in words, and turns a sign no reader hears', () => {
    document.documentElement.style.colorScheme = 'dark'

    const { document: page } = opened().tab

    expect(page.title).toBe('PDF wird erstellt …')
    expect(page.documentElement.lang).toBe('de')
    expect(page.documentElement.style.colorScheme).toBe('dark')
    expect(page.querySelector('[role="status"]')?.textContent).toBe('PDF wird erstellt …')
    expect(page.querySelectorAll('[aria-hidden="true"]')).toHaveLength(1)
    // The policy of the shells would drop either.
    expect(page.querySelector('style, script')).toBeNull()
    expect(turned).toHaveBeenCalledTimes(1)
  })

  it('stands still for somebody who asked for less motion', () => {
    lessMotion = true
    opened()

    expect(turned).not.toHaveBeenCalled()
  })

  it('goes on to the PDF once it is there, and not before', async () => {
    const { tab, waiting } = opened()
    let answer: (file: RequestedFile) => void = () => undefined
    const shown = showInTab(waiting, () => new Promise((resolve) => (answer = resolve)), 'PDF.pdf')

    expect(tab.location.href).toBe('')
    answer(file)
    await shown
    expect(tab.location.href).toBe('blob:pdf')
    expect(tab.close).not.toHaveBeenCalled()
  })

  it('closes where there is none, and hands the reason on', async () => {
    const { tab, waiting } = opened()

    await expect(
      showInTab(waiting, () => Promise.reject(new Error('Kein Renderer.')), 'PDF.pdf'),
    ).rejects.toThrow('Kein Renderer.')
    expect(tab.close).toHaveBeenCalledTimes(1)
  })

  it('is left alone where somebody closed it meanwhile', async () => {
    const { tab, waiting } = opened()

    tab.close()
    await showInTab(waiting, () => Promise.resolve(file), 'PDF.pdf')
    expect(tab.location.href).toBe('')
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })

  it('is not needed: where the browser blocked it, the PDF is saved', async () => {
    const saved: string[] = []

    vi.stubGlobal('open', () => null)
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download)
    })

    const waiting = openWaitingTab()

    expect(waiting).toBeNull()
    await showInTab(waiting, () => Promise.resolve(file), 'PDF.pdf')
    await showInTab(waiting, () => Promise.resolve({ ...file, name: null }), 'PDF.pdf')
    expect(saved).toEqual(['Angebot.pdf', 'PDF.pdf'])
  })
})
