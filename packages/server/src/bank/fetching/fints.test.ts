import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { IsoDate } from '@opengewerk/domain'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import {
  aboutMessage,
  aboutOrder,
  type AnswerSegment,
  binary,
  practiceBankCode,
} from '../../preview/practice-bank/messages.js'
import {
  type Moment,
  plainPlay,
  type Play,
  type PracticeBank,
  practiceIban,
  practiceLogin,
  startPracticeBank,
} from '../../preview/practice-bank/practice-bank.js'
import { statementOf } from '../../preview/practice-bank/statements.js'
import type { CamtEntry } from '../test-camt.js'
import { type Answer, askBank } from './fints.js'

/** What comes out of the connection to a bank, for everything a bank may say. */

const pin = 'geheim-0815'
const paid: CamtEntry = {
  on: '2026-12-20',
  cents: 11_900,
  name: 'Käthe Müller',
  purpose: 'Rechnung RE-1, Straße 7',
}
const fee: CamtEntry = { on: '2026-12-21', cents: -1_290, purpose: 'Entgelt für Kontoführung' }

let bank: PracticeBank
/** How often somebody had signed in before the test. */
let before: number

beforeAll(async () => {
  bank = await startPracticeBank({ pin })
})

afterAll(async () => {
  await bank.stop()
})

beforeEach(() => {
  bank.play({ ...plainPlay, documents: [[paid, fee]] })
  before = bank.logins
})

const logins = () => bank.logins - before

function ask(
  play: Partial<Play> = {},
  change: {
    pin?: string
    url?: string
    iban?: string
    from?: (maxDays: number | null) => IsoDate
    bankMs?: number
    waitMs?: number
    accepted?: () => Promise<void>
  } = {},
): Promise<Answer> {
  bank.play(play)

  return askBank(
    {
      url: change.url ?? bank.address,
      bankCode: practiceBankCode,
      login: practiceLogin,
      pin: change.pin ?? pin,
      iban: change.iban ?? practiceIban,
      productId: 'UEBUNG',
    },
    change.from ?? (() => '2026-12-15' as IsoDate),
    performance.now() + (change.bankMs ?? 60_000),
    change.waitMs ?? 5_000,
    change.accepted,
  )
}

const refusedAt = (at: Moment, ...codes: readonly number[]) => ask({ refuses: { at, codes } })

describe('a bank that answers', () => {
  it('gives its documents byte for byte, whatever quotes their declaration has', async () => {
    for (const quote of ['"', "'"] as const) {
      const answer = await ask({ documents: [[paid], [fee]], quote })

      if (answer.kind !== 'documents') {
        throw new Error(answer.kind)
      }

      expect(answer.documents.map((bytes) => Buffer.from(bytes))).toEqual(
        bank.sent.map((bytes) => Buffer.from(bytes)),
      )
      expect(answer.documents).toHaveLength(2)
      expect(Buffer.from(answer.documents[0] ?? []).toString('utf8')).toContain('Käthe Müller')
      expect(answer.systemId).toMatch(/^UEBUNG/)
    }
  })

  it('gives the documents of every part', async () => {
    const answer = await ask({
      documents: [[paid], [fee], [{ ...paid, on: '2026-12-22' }]],
      parts: 3,
    })

    expect(answer).toMatchObject({ kind: 'documents', documents: { length: 3 } })
  })

  it('gives them where they name no balance, which the library takes for a failure', async () => {
    expect(await ask({ balances: 'none' })).toMatchObject({
      kind: 'documents',
      documents: { length: 1 },
    })
  })

  it('has nothing where it says that there is nothing', async () => {
    expect(await ask({ documents: [] })).toMatchObject({ kind: 'documents', documents: [] })
  })

  it('is asked from the day it is told, in summer and in winter', async () => {
    for (const day of ['2026-07-15', '2026-12-29', '2026-03-29', '2026-10-25']) {
      await ask({}, { from: () => day as IsoDate })
      expect(bank.lastFrom).toBe(day)
    }
  })

  it('says how many days back it lets anybody ask', async () => {
    const said: (number | null)[] = []

    await ask(
      { maxDays: 90 },
      {
        from: (maxDays) => {
          said.push(maxDays)

          return '2026-12-15' as IsoDate
        },
      },
    )

    expect(said).toEqual([90])
  })
})

describe('a bank that refuses', () => {
  it.each([9942, 9910, 9930, 9931, 3938])(
    'locks with %i, alone and with the end of the dialog, at every place',
    async (code) => {
      for (const at of ['first', 'accounts', 'second', 'order'] as const) {
        for (const codes of [[code], [9800, code]]) {
          const answer = await refusedAt(at, ...codes)

          // 3938 alone is no error to the library, which goes on: then more codes follow.
          expect([at, codes, answer]).toEqual([
            at,
            codes,
            { kind: 'refused', lock: true, codes: expect.arrayContaining(codes) as number[] },
          ])
        }
      }
    },
  )

  it('locks with any error at the first login, and asks no second time', async () => {
    expect(await refusedAt('first', 9010)).toEqual({ kind: 'refused', lock: true, codes: [9010] })
    expect(await refusedAt('first', 9800)).toEqual({ kind: 'refused', lock: true, codes: [9800] })
    expect(logins()).toBe(2)
  })

  it('locks at the second login where the answer does not say what was refused', async () => {
    expect(await refusedAt('second', 9942)).toMatchObject({ lock: true })

    for (const code of [9000, 9800]) {
      expect(await refusedAt('second', code)).toEqual({
        kind: 'refused',
        lock: true,
        codes: [code],
      })
    }
  })

  it('does not lock where it refuses the order alone', async () => {
    expect(await refusedAt('order', 9210)).toMatchObject({ kind: 'refused', lock: false })
  })

  it('wants an approval with 9075, which is no wrong PIN', async () => {
    for (const at of ['first', 'second', 'order'] as const) {
      expect(await refusedAt(at, 9075)).toEqual({ kind: 'approval' })
    }

    expect(await refusedAt('first', 9075, 9942)).toMatchObject({ kind: 'refused', lock: true })

    // What only says that something else is wrong is explained by it, and nothing beyond that.
    for (const at of ['first', 'second'] as const) {
      expect(await refusedAt(at, 9050, 9800, 9075)).toEqual({ kind: 'approval' })
      expect(await refusedAt(at, 9000, 9050, 9075)).toEqual({ kind: 'approval' })
      expect(await refusedAt(at, 9050, 9075, 9942)).toMatchObject({ kind: 'refused', lock: true })
    }

    expect(await refusedAt('first', 9050, 9075, 9010)).toMatchObject({ lock: true, codes: [9010] })
    expect(await refusedAt('first', 9050)).toMatchObject({ lock: true, codes: [9050] })
  })

  it('may refuse the question for the accounts, which is not needed', async () => {
    expect(await refusedAt('accounts', 9210)).toMatchObject({ kind: 'documents' })
    expect(await refusedAt('accounts', 9800)).toMatchObject({ kind: 'documents' })
  })

  it('locks with a wrong PIN, after one login', async () => {
    expect(await ask({}, { pin: 'falsch' })).toEqual({
      kind: 'refused',
      lock: true,
      codes: [9800, 9942],
    })
    expect(logins()).toBe(1)
  })
})

describe('a bank that does not give what was asked for', () => {
  it('may want an approval, at each login and for the order, with its segment or without', async () => {
    for (const at of ['first', 'second', 'order'] as const) {
      for (const named of [true, false]) {
        expect([at, named, await ask({ wantsApproval: { at, named } })]).toEqual([
          at,
          named,
          { kind: 'approval' },
        ])
      }
    }
  })

  it('may want it with any code there is for it, and for the question for the accounts', async () => {
    for (const code of [3955, 3956, 3957]) {
      for (const at of ['first', 'second', 'order'] as const) {
        for (const named of [true, false]) {
          expect([code, at, named, await ask({ wantsApproval: { at, named, code } })]).toEqual([
            code,
            at,
            named,
            { kind: 'approval' },
          ])
        }
      }
    }

    // What the accounts add is not needed: with the segment the library goes on without it.
    expect(await ask({ wantsApproval: { at: 'accounts', named: true } })).toMatchObject({
      kind: 'documents',
    })
    expect(await ask({ wantsApproval: { at: 'accounts', named: false } })).toEqual({
      kind: 'approval',
    })
  })

  it('may know no CAMT at all, whatever it says of the account', async () => {
    const asked = bank.segments.length

    expect(await ask({ camtAnywhere: false })).toEqual({ kind: 'no_camt' })
    expect(bank.segments.slice(asked).filter((id) => /^HK[CK]AZ$/.test(id))).toEqual([])
    expect(logins()).toBe(1)
  })

  it('may break off between two parts, and then there is none of them', async () => {
    const two = { documents: [[paid], [fee]], parts: 2 }

    expect(await ask({ ...two, maintenanceAt: 'next' })).toEqual({ kind: 'unreachable' })
    bank.play({ maintenanceAt: null })
    expect(await ask({ ...two, refuses: { at: 'next', codes: [9210] } })).toMatchObject({
      kind: 'refused',
      lock: false,
    })
    expect(await ask({ ...two, refuses: { at: 'next', codes: [9942] } })).toMatchObject({
      kind: 'refused',
      lock: true,
    })
    bank.play({ refuses: null })
    expect(await ask({ ...two, wantsApproval: { at: 'next', named: true } })).toEqual({
      kind: 'approval',
    })
  })

  it('may answer with nothing at all, or be nowhere', async () => {
    for (const at of ['first', 'second', 'order'] as const) {
      expect([at, await ask({ emptyAt: at })]).toEqual([at, { kind: 'unreachable' }])
    }

    // A port that was free a moment ago. The first ports Node refuses by itself.
    const gone = await startPracticeBank({ pin })

    await gone.stop()
    expect(await ask({ emptyAt: null }, { url: gone.address })).toEqual({ kind: 'unreachable' })
  })

  it('may offer no CAMT for the account, and is not asked for anything else then', async () => {
    const asked = bank.segments.length

    expect(await ask({ camt: false })).toEqual({ kind: 'no_camt' })
    expect(bank.segments.slice(asked)).not.toContain('HKKAZ')
    expect(logins()).toBe(1)
  })

  it('may not know the account', async () => {
    expect(await ask({}, { iban: 'DE89370400440532013000' })).toEqual({ kind: 'no_account' })
    expect(logins()).toBe(1)
  })

  it('may not answer at any step, or with an error that is no message', async () => {
    for (const at of ['first', 'second', 'order'] as const) {
      expect(await ask({ silentAt: at }, { waitMs: 200 })).toEqual({ kind: 'unreachable' })
      bank.play({ silentAt: null })

      for (const status of [302, 404, 500, 503]) {
        expect(await ask({ instead: { at, status, segments: [] } })).toEqual({
          kind: 'unreachable',
        })
      }

      bank.play({ instead: null })
    }

    expect(await ask({}, { url: 'http://127.0.0.1:1/' })).toEqual({ kind: 'unreachable' })
  })

  it('is asked for no second login once the time is up', async () => {
    const { reached, release } = bank.hold('first')
    const answer = ask({}, { bankMs: 500 })

    await reached
    await new Promise((resolve) => setTimeout(resolve, 600))
    release()
    expect(await answer).toEqual({ kind: 'unreachable' })
    expect(logins()).toBe(1)
    // And for nothing at all where it was up before.
    expect(await ask({}, { bankMs: 0 })).toEqual({ kind: 'unreachable' })
    expect(logins()).toBe(1)
  })
})

describe('a login whose outcome is not clear', () => {
  const no = aboutMessage({ code: 9800, text: 'Abbruch' }, { code: 9942, text: 'PIN ungültig' })
  const approve = aboutOrder(3, { code: 30, text: 'Freigabe' })
  const hitan: AnswerSegment = { id: 'HITAN', version: 7, to: 3, content: '4++X+Y' }
  const broken: AnswerSegment = { id: 'HIBPA', version: 3, content: 'x' }
  const said = (at: Moment, segments: readonly AnswerSegment[], status = 200) =>
    ask({ instead: { at, status, segments } })

  it.each<[string, readonly AnswerSegment[], number]>([
    ['with 0030 and no segment for it', [no, approve], 200],
    ['with 3955 and no segment for it', [no, aboutOrder(3, { code: 3955, text: 'App' })], 200],
    ['with an approval and its segment', [no, approve, hitan], 200],
    ['beside a segment nobody can read', [no, broken], 200],
    ['beside another one', [no, { id: 'HIUPD', version: 6, content: 'x' }], 200],
    ['behind one', [broken, no], 200],
    ['with an error of the server', [no], 500],
  ])('locks with a code for the PIN %s', async (_, segments, status) => {
    for (const at of ['first', 'second'] as const) {
      expect(await said(at, segments, status)).toEqual({
        kind: 'refused',
        lock: true,
        codes: [9800, 9942],
      })
    }
  })

  it('locks with any error at the first login, also where an approval is wanted', async () => {
    const wrong = aboutMessage({ code: 9010, text: 'Fehler' })
    const strong = aboutMessage({ code: 9075, text: 'Starke Anmeldung' })

    expect(await said('first', [wrong, approve, hitan])).toMatchObject({
      lock: true,
      codes: [9010],
    })
    expect(await said('first', [wrong, approve])).toMatchObject({ lock: true, codes: [9010] })
    expect(await said('first', [strong, approve, hitan])).toEqual({ kind: 'approval' })
    expect(await said('first', [strong, approve])).toEqual({ kind: 'approval' })
  })

  it('locks where an answer came that nobody can read, and not where it is the order', async () => {
    for (const at of ['first', 'second'] as const) {
      const unclear = { kind: 'unreadable', lock: true }

      expect(await said(at, [broken])).toEqual(unclear)
      expect(await said(at, [aboutMessage({ code: 20, text: 'Gut' }), broken])).toEqual(unclear)
      expect(await ask({ instead: { at, status: 200, segments: [no], cut: true } })).toEqual(
        unclear,
      )
      // Nor may it come without the Base64 it has to come in, whatever it says.
      expect(await ask({ instead: null, bare: true })).toEqual(unclear)
      bank.play({ bare: false })
    }

    expect(await said('order', [broken])).toEqual({ kind: 'unreadable', lock: false })
  })

  it('reads the code for the PIN also without the Base64', async () => {
    expect(await ask({ bare: true, refuses: { at: 'first', codes: [9800, 9942] } })).toEqual({
      kind: 'refused',
      lock: true,
      codes: [9800, 9942],
    })
  })

  it('does not lock with a page of the web, which says nothing about a login', async () => {
    for (const at of ['first', 'second', 'order'] as const) {
      expect(await ask({ maintenanceAt: at })).toEqual({ kind: 'unreachable' })
    }
  })
})

describe('the login before the question', () => {
  /** What had been asked for whenever it was said that the last login was taken. */
  const acceptedAt = async (play: Partial<Play>) => {
    const already = bank.segments.length
    const asked: (readonly string[])[] = []

    await ask(play, {
      accepted: () => {
        asked.push(bank.segments.slice(already))

        return Promise.resolve()
      },
    })

    return asked
  }

  it('is taken once the bank has said so, which is told before the question goes out', async () => {
    const asked = await acceptedAt({ documents: [[paid], [fee]], parts: 2 })

    expect(asked).toHaveLength(1)
    expect(asked[0]?.filter((segment) => segment === 'HKIDN')).toHaveLength(2)
    expect(asked[0]).not.toContain('HKCAZ')
  })

  it('is not taken where the bank says anything against it, or nothing', async () => {
    const strange = aboutMessage({ code: 9010, text: 'Fehler' })

    for (const at of ['first', 'second'] as const) {
      expect(await acceptedAt({ refuses: { at, codes: [9800, 9942] } })).toEqual([])
      expect(await acceptedAt({ refuses: { at, codes: [9075] } })).toEqual([])
      expect(await acceptedAt({ refuses: { at, codes: [3938] } })).toEqual([])
      bank.play({ refuses: null })
      expect(await acceptedAt({ instead: { at, status: 200, segments: [strange] } })).toEqual([])
      expect(await acceptedAt({ instead: { at, status: 503, segments: [] } })).toEqual([])
      bank.play({ instead: null })
      expect(await acceptedAt({ wantsApproval: { at, named: true } })).toEqual([])
      bank.play({ wantsApproval: null })
    }
  })
})

describe('many documents', () => {
  const many = (count: number) =>
    Array.from({ length: count }, (_, index) => [{ ...paid, cents: 100 + index }])

  it('are all there with 99 in one segment, and none with more, which the library cuts', async () => {
    for (const [count, parts] of [
      [98, 1],
      [99, 1],
      [198, 2],
      [297, 3],
    ] as const) {
      const answer = await ask({ documents: many(count), parts })

      // Every one of them, byte for byte, and not only as many.
      expect(
        answer.kind === 'documents' && answer.documents.map((each) => Buffer.from(each)),
      ).toEqual(bank.sent.map((each) => Buffer.from(each)))
      expect(bank.sent).toHaveLength(count)
    }

    bank.play({ parts: 1 })

    for (const count of [100, 120]) {
      expect(await ask({ documents: many(count) })).toEqual({ kind: 'unreadable', lock: false })
    }
  })

  it('are all there where they are divided among messages', async () => {
    expect(await ask({ documents: many(101), parts: 101 })).toMatchObject({
      documents: { length: 101 },
    })
    expect(await ask({ documents: many(250), parts: 5 })).toMatchObject({
      documents: { length: 250 },
    })
    expect(await ask({ documents: many(240), parts: 2 })).toEqual({
      kind: 'unreadable',
      lock: false,
    })
  })
})

describe('what the library does not hand over', () => {
  const document = binary(
    statementOf([paid], '0', {
      iban: practiceIban,
      from: null,
      references: 'same',
      balances: 'right',
      quote: '"',
    }) ?? '',
  )
  const about = `${practiceIban}:UEBUNGDEXXX:202051::280:${practiceBankCode}+camt`
  const segment = (booked: string, version = 1): AnswerSegment => ({
    id: 'HICAZ',
    version,
    to: 3,
    content: `${about}+${booked}`,
  })
  const answered = (code: number, ...segments: readonly AnswerSegment[]) =>
    ask({
      instead: {
        at: 'order',
        status: 200,
        segments: [
          aboutMessage({ code: 10, text: 'Gut' }),
          aboutOrder(3, { code, text: 'Gut' }),
          ...segments,
        ],
      },
    })
  const unreadable = { kind: 'unreadable', lock: false }

  it('is noticed, and nothing is taken where a document is missing', async () => {
    // It leaves out a segment of a version it does not know, without a word.
    expect(await answered(20, segment(document), segment(document, 2))).toEqual(unreadable)
    expect(await answered(20, segment(document, 2))).toEqual(unreadable)
    expect(await answered(3010, segment(document, 2))).toEqual(unreadable)
    // Nobody knows where such a version has its documents.
    expect(await answered(20, segment(document), segment(`+${document}`, 2))).toEqual(unreadable)
  })

  it('is nothing where all of them are there, or there are none', async () => {
    const documents = (length: number) => ({ kind: 'documents', documents: { length } })

    expect(await answered(20, segment(document))).toMatchObject(documents(1))
    expect(await answered(20, segment(`${document}:${document}`), segment(document))).toMatchObject(
      documents(3),
    )
    expect(await answered(20, segment(document), segment(':'))).toMatchObject(documents(1))
    expect(await answered(20, segment(document), segment('', 2))).toMatchObject(documents(1))
    // What is announced alone does not count, however much there is.
    expect(await answered(20, segment(`${document}+${document}:${document}`))).toMatchObject(
      documents(1),
    )
    expect(await answered(3010)).toMatchObject(documents(0))
    expect(await answered(3010, segment(':'))).toMatchObject(documents(0))
  })
})

describe('the connection to a bank', () => {
  it('sends what signs in, asks and signs out, and nothing that moves money', () => {
    // Everything this file has sent so far.
    expect(new Set(bank.segments)).toEqual(
      new Set(['HKIDN', 'HKVVB', 'HKSYN', 'HKSPA', 'HKCAZ', 'HKEND']),
    )
  })

  it('lets nothing out that the bank wrote, the PIN least of all', async () => {
    const answers = [
      await ask({ repeatsPin: true }, { pin: 'falsch-4711' }),
      await ask({ repeatsPin: true, refuses: { at: 'second', codes: [9800, 9942] } }),
      await ask({ repeatsPin: true, refuses: { at: 'order', codes: [9210] } }),
    ]

    expect(answers.map(({ kind }) => kind)).toEqual(['refused', 'refused', 'refused'])
    expect(JSON.stringify(answers)).not.toMatch(/falsch-4711|geheim-0815|PIN/)
  })

  it('is the only place that knows the library', () => {
    const source = fileURLToPath(new URL('../../', import.meta.url))
    const files = readdirSync(source, { recursive: true, encoding: 'utf8' }).filter(
      (file) => file.endsWith('.ts') && !file.endsWith('.test.ts'),
    )

    expect(
      files
        .filter((file) =>
          /['"]lib-fints(\/[^'"]*)?['"]/.test(readFileSync(join(source, file), 'utf8')),
        )
        .map((file) => relative(source, join(source, file)).replaceAll('\\', '/')),
    ).toEqual(['bank/fetching/fints.ts'])
  })
})
