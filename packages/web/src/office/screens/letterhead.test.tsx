import type { RoleKey } from '@opengewerk/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, within } from '@testing-library/react'
import { userEvent } from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { InRouter } from '../../app/in-router.js'
import { LetterheadScreen } from './letterhead.js'
import { aTenantChoice } from '../../session/test-tenants.js'

/**
 * The letterhead screen. Two people meet it: the owner, who changes it, and
 * the office, which reads it because it writes the documents it ends up on.
 * The second one must see the same letterhead and have nothing to press.
 */

interface Call {
  readonly path: string
  readonly method: string
  readonly body: unknown
}

let calls: Call[]
let answers: Map<string, { status: number; body: unknown }>

function serverSays(method: string, path: string, body: unknown, status = 200): void {
  answers.set(`${method} ${path}`, { status, body })
}

function inQueries(node: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })

  // In a router, for the links at the side of every settings screen (#219).
  return (
    <QueryClientProvider client={client}>
      <InRouter>{node}</InRouter>
    </QueryClientProvider>
  )
}

const stored = {
  companyName: null,
  street: 'Hafenstraße',
  houseNumber: '12',
  postalCode: '20457',
  city: 'Hamburg',
  country: 'DE',
  phone: null,
  email: null,
  website: null,
  taxNumber: '22/815/08154',
  vatId: null,
  iban: null,
  bic: null,
  bankName: null,
  registerCourt: null,
  registerNumber: null,
  managingDirectors: null,
  businessName: 'Elektro Nord GmbH',
  logo: null,
  paper: { active: null, draft: null },
}

function signedInAs(...roles: RoleKey[]) {
  serverSays('GET', '/api/auth/get-session', {
    user: { id: 'u-1', email: 'chefin@nord.example.de', name: 'Christa Chefin' },
    session: { activeTenantId: 't-1' },
  })
  serverSays('GET', '/auth/tenants', [aTenantChoice(roles)])
}

beforeEach(() => {
  calls = []
  answers = new Map()

  serverSays('GET', '/settings/letterhead', stored)

  vi.stubGlobal('fetch', (path: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'

    calls.push({
      path,
      method,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : init?.body,
    })

    const answer = answers.get(`${method} ${path}`) ?? { status: 200, body: {} }

    return Promise.resolve(
      new Response(JSON.stringify(answer.body), {
        status: answer.status,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the letterhead screen for the owner', () => {
  it('starts from what is stored, with the name of the business in view', async () => {
    signedInAs('owner')
    render(inQueries(<LetterheadScreen />))

    const street = await screen.findByLabelText('Straße')
    expect((street as HTMLInputElement).value).toBe('Hafenstraße')

    // An empty name prints the name of the business, and the placeholder
    // says so before anybody wonders.
    const name = screen.getByLabelText('Name auf den Belegen') as HTMLInputElement
    expect(name.value).toBe('')
    expect(name.placeholder).toBe('Elektro Nord GmbH')

    const business = screen.getByLabelText('Name des Betriebs') as HTMLInputElement
    expect(business.value).toBe('Elektro Nord GmbH')
    expect(business.readOnly).toBe(false)
  })

  it('sends the whole letterhead when it is saved, and says that it was', async () => {
    signedInAs('owner')
    serverSays('PUT', '/settings/letterhead', { ...stored, iban: 'DE89 3704 0044 0532 0130 00' })
    render(inQueries(<LetterheadScreen />))

    const person = userEvent.setup()
    await person.type(await screen.findByLabelText('IBAN'), 'DE89 3704 0044 0532 0130 00')
    await person.click(await screen.findByRole('button', { name: 'Briefkopf speichern' }))

    expect(await screen.findByText('Gespeichert.')).toBeTruthy()

    const sent = calls.find((call) => call.method === 'PUT')?.body as Record<string, string>
    expect(sent['iban']).toBe('DE89 3704 0044 0532 0130 00')
    expect(sent['street']).toBe('Hafenstraße')
    expect(sent['companyName']).toBe('')
    expect(sent['businessName']).toBe('Elektro Nord GmbH')
  })

  /**
   * The name of the business, which only the first run wrote before (#276).
   * After saving, the list of memberships is asked again, because the top bar
   * and "Betrieb wählen" read the name from there.
   */
  it('renames the business, and asks for the list the top bar shows again', async () => {
    signedInAs('owner')
    serverSays('PUT', '/settings/letterhead', { ...stored, businessName: 'Elektro Nord' })
    render(inQueries(<LetterheadScreen />))

    const person = userEvent.setup()
    const business = await screen.findByLabelText('Name des Betriebs')
    await person.clear(business)
    await person.type(business, 'Elektro Nord')

    // The name for the documents falls back to it, and says so as it is typed.
    const printed = screen.getByLabelText('Name auf den Belegen') as HTMLInputElement
    expect(printed.placeholder).toBe('Elektro Nord')

    const asked = () =>
      calls.filter((call) => call.method === 'GET' && call.path === '/auth/tenants').length
    const before = asked()

    await person.click(screen.getByRole('button', { name: 'Briefkopf speichern' }))
    expect(await screen.findByText('Gespeichert.')).toBeTruthy()

    const sent = calls.find((call) => call.method === 'PUT')?.body as Record<string, string>
    expect(sent['businessName']).toBe('Elektro Nord')
    await vi.waitFor(() => {
      expect(asked()).toBeGreaterThan(before)
    })
  })

  it('says at the field that the name is missing, and sends nothing without one', async () => {
    signedInAs('owner')
    render(inQueries(<LetterheadScreen />))

    const person = userEvent.setup()
    await person.clear(await screen.findByLabelText('Name des Betriebs'))

    expect(await screen.findByText('Der Name des Betriebs fehlt.')).toBeTruthy()

    await person.click(screen.getByRole('button', { name: 'Briefkopf speichern' }))

    expect(calls.some((call) => call.method === 'PUT')).toBe(false)
  })

  it('shows the reason the server gives when it refuses', async () => {
    signedInAs('owner')
    serverSays(
      'PUT',
      '/settings/letterhead',
      { message: 'Die IBAN stimmt nicht, ihre Länge oder ihre Prüfziffern passen nicht.' },
      400,
    )
    render(inQueries(<LetterheadScreen />))

    await userEvent
      .setup()
      .click(await screen.findByRole('button', { name: 'Briefkopf speichern' }))

    expect((await screen.findByRole('alert')).textContent).toContain('Prüfziffern')
  })
})

describe('the letterhead screen for the office', () => {
  it('shows the same letterhead, and nothing that would change it', async () => {
    signedInAs('office')
    render(inQueries(<LetterheadScreen />))

    const street = (await screen.findByLabelText('Straße')) as HTMLInputElement
    expect(street.value).toBe('Hafenstraße')
    expect(street.readOnly).toBe(true)

    const business = screen.getByLabelText('Name des Betriebs') as HTMLInputElement
    expect(business.value).toBe('Elektro Nord GmbH')
    expect(business.readOnly).toBe(true)

    expect(await screen.findByText('Ändern kann den Briefkopf nur der Inhaber.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Briefkopf speichern' })).toBeNull()
    expect(screen.queryByText('Logo wählen')).toBeNull()
  })
})

/**
 * The letter paper (#1411): what is uploaded or changed is a draft, and every
 * button sends along the picture and the room that were on the screen.
 */
describe('the letter paper', () => {
  const paper = (letter: string, followingPagesTopMm = 45) => ({
    sha256: letter.repeat(64),
    mediaType: 'image/png',
    sizeBytes: 1000,
    layout: { version: 1, followingPagesTopMm },
  })
  const withPaper = (active: unknown, draft: unknown) => ({ ...stored, paper: { active, draft } })
  const seen = (letter: string, followingPagesTopMm = 45) => ({
    seen: { sha256: letter.repeat(64), followingPagesTopMm },
  })
  const root = '/settings/letterhead/paper'

  const show = async (view: unknown, ...roles: RoleKey[]) => {
    signedInAs(...(roles.length > 0 ? roles : (['owner'] as const)))
    serverSays('GET', '/settings/letterhead', view)
    render(inQueries(<LetterheadScreen />))
    await screen.findByRole('region', { name: 'Eigenes Briefpapier' })

    return userEvent.setup()
  }
  const button = (name: string) => screen.queryByRole('button', { name })
  const picker = () => screen.getByLabelText<HTMLInputElement>('Bild des Briefpapiers')

  it('offers only to choose one while there is none', async () => {
    await show(stored)

    expect(await screen.findByRole('button', { name: 'Briefpapier wählen' })).toBeTruthy()
    expect(screen.getByText('Noch kein Briefpapier.')).toBeTruthy()

    for (const name of [
      'Aktivieren',
      'Entwurf verwerfen',
      'Briefpapier entfernen',
      'Vorschau öffnen',
    ]) {
      expect(button(name)).toBeNull()
    }
  })

  it('uploads a picture as a draft, and turns one over 2 MB away before it is sent', async () => {
    const person = await show(stored)

    await screen.findByRole('button', { name: 'Briefpapier wählen' })
    serverSays('PUT', `${root}/draft`, withPaper(null, paper('a')))

    await person.upload(
      picker(),
      new File([new Uint8Array(2_000_001)], 'gross.png', { type: 'image/png' }),
    )
    expect((await screen.findByRole('alert')).textContent).toContain('größer als 2 MB')
    expect(calls.some((call) => call.method === 'PUT')).toBe(false)

    await person.upload(
      picker(),
      new File([new Uint8Array(2_000_000)], 'passt.png', { type: 'image/png' }),
    )
    expect(await screen.findByText('Entwurf, noch nicht aktiv')).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('activates the draft that is shown, after asking', async () => {
    const person = await show(withPaper(paper('a'), paper('b', 60)))

    serverSays('POST', `${root}/activate`, withPaper(paper('b', 60), null))
    await person.click(await screen.findByRole('button', { name: 'Aktivieren' }))

    const dialog = await screen.findByRole('alertdialog')

    expect(calls.some((call) => call.method === 'POST')).toBe(false)
    await person.click(within(dialog).getByRole('button', { name: 'Aktivieren' }))
    await vi.waitFor(() => {
      expect(screen.queryByText('Entwurf, noch nicht aktiv')).toBeNull()
    })
    expect(calls.find((call) => call.method === 'POST')).toMatchObject({
      path: `${root}/activate`,
      body: seen('b', 60),
    })
  })

  it('drops the draft, and takes the paper in use away, each for the one it shows', async () => {
    const person = await show(withPaper(paper('a'), paper('b')))

    serverSays('POST', `${root}/discard`, withPaper(paper('a'), null))
    serverSays('POST', `${root}/remove`, stored)

    await person.click(await screen.findByRole('button', { name: 'Entwurf verwerfen' }))
    await person.click(await screen.findByRole('button', { name: 'Verwerfen' }))
    await vi.waitFor(() => {
      expect(button('Entwurf verwerfen')).toBeNull()
    })

    await person.click(screen.getByRole('button', { name: 'Briefpapier entfernen' }))
    await person.click(await screen.findByRole('button', { name: 'Entfernen' }))
    expect(await screen.findByText('Noch kein Briefpapier.')).toBeTruthy()

    expect(calls.filter((call) => call.method === 'POST')).toMatchObject([
      { path: `${root}/discard`, body: seen('b') },
      { path: `${root}/remove`, body: seen('a') },
    ])
  })

  it('takes a room of 15 to 80 mm, and says that a change of the paper in use is a draft', async () => {
    const person = await show(withPaper(paper('a'), null))
    const room = await screen.findByLabelText('Raum oben auf Folgeseiten')

    expect(await screen.findByText(/Eine Änderung wird zuerst ein Entwurf/)).toBeTruthy()
    serverSays('PUT', `${root}/layout`, withPaper(paper('a'), paper('a', 80)))

    for (const refused of ['14', '81', 'viel']) {
      await person.clear(room)
      await person.type(room, refused)
      expect(screen.getByText(/zwischen 15 und 80 mm/)).toBeTruthy()
    }

    await person.clear(room)
    await person.type(room, '80')
    await person.click(screen.getByRole('button', { name: 'Raum übernehmen' }))
    expect(await screen.findByText('Entwurf, noch nicht aktiv')).toBeTruthy()
    expect(calls.filter((call) => call.method === 'PUT')).toMatchObject([
      { path: `${root}/layout`, body: { ...seen('a'), followingPagesTopMm: 80 } },
    ])
  })

  it('keeps what is typed in the letterhead when the paper changes', async () => {
    const person = await show(withPaper(null, paper('a')))

    serverSays('POST', `${root}/discard`, stored)
    await person.type(await screen.findByLabelText('IBAN'), 'DE89')
    await person.click(await screen.findByRole('button', { name: 'Entwurf verwerfen' }))
    await person.click(await screen.findByRole('button', { name: 'Verwerfen' }))
    expect(await screen.findByText('Noch kein Briefpapier.')).toBeTruthy()

    expect(screen.getByLabelText<HTMLInputElement>('IBAN').value).toBe('DE89')
  })

  it('says why nothing was activated, and shows what is there now', async () => {
    const person = await show(withPaper(null, paper('a')))

    serverSays('POST', `${root}/activate`, { message: 'Es wurde inzwischen geändert.' }, 409)
    await person.click(await screen.findByRole('button', { name: 'Aktivieren' }))
    serverSays('GET', '/settings/letterhead', withPaper(null, paper('b')))
    await person.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Aktivieren' }),
    )

    expect((await screen.findByRole('alert')).textContent).toContain('inzwischen geändert')
    await vi.waitFor(() => {
      expect(screen.getByAltText<HTMLImageElement>('Der Entwurf des Briefpapiers').src).toContain(
        'b'.repeat(64),
      )
    })
  })

  it('opens the preview in a tab, and closes it again with the reason when there is none', async () => {
    const person = await show(withPaper(null, paper('a')))
    const tab = { location: { href: '' }, close: vi.fn() }

    vi.stubGlobal('open', () => tab)
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:vorschau')

    await person.click(await screen.findByRole('button', { name: 'Vorschau öffnen' }))
    await vi.waitFor(() => {
      expect(tab.location.href).toBe('blob:vorschau')
    })
    expect(tab.close).not.toHaveBeenCalled()

    serverSays('GET', `${root}/preview`, { message: 'Der Renderer antwortet nicht.' }, 503)
    await person.click(await screen.findByRole('button', { name: 'Vorschau öffnen' }))
    expect((await screen.findByRole('alert')).textContent).toContain('Der Renderer antwortet nicht')
    expect(tab.close).toHaveBeenCalled()
  })

  it('is shown to the office with nothing to press', async () => {
    await show(withPaper(paper('a'), paper('b')), 'office')

    expect(await screen.findByText('Ändern kann den Briefkopf nur der Inhaber.')).toBeTruthy()
    expect(screen.getByAltText('Das aktive Briefpapier')).toBeTruthy()
    expect(screen.getByLabelText<HTMLInputElement>('Raum oben auf Folgeseiten').readOnly).toBe(true)

    for (const name of ['Aktivieren', 'Vorschau öffnen', 'Anderes Bild wählen']) {
      expect(button(name)).toBeNull()
    }
  })
})
