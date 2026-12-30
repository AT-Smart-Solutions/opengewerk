import {
  type BeforeApplicationShutdown,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common'
import {
  type BankFetchNote,
  bankFetchNote,
  bankFetchSentences,
  type IsoDate,
  largestFileBytes,
  type TenantId,
} from '@opengewerk/domain'
import {
  Database,
  fileRowFor,
  type SecretKey,
  type TenantTransaction,
} from '@opengewerk/platform-server'

import { SECRETS } from '../../api/handed-in.js'
import type { RequestIdentity } from '../../api/identity.js'
import { IncomingFiles } from '../../api/incoming-file.js'
import { readSecret } from '../../secrets/store.js'
import { todayInGermany } from '../../today.js'
import { keepStatements } from '../bank.js'
import { balancesFit } from '../read-balances.js'
import { type ReadStatement, readStatements, UnreadableStatement } from '../read-camt.js'
import {
  type BankAccessRow,
  claimRun,
  closeLogin,
  type FetchFailure,
  finishRun,
  isLocked,
  isUnfinished,
  keepRun,
  lockAccess,
  readAccess,
  type Run,
  type RunResult,
} from './access.js'
import { alwaysLock, type Answer, askBank, messageWaitMs } from './fints.js'
import { fetchFrom } from './period.js'

/**
 * What fetching transactions from a bank takes (#1461). An instance hands in
 * none, and then there is no route for it and no word of it on the page.
 */
export interface BankFetching {
  /** The number the product is registered with at the German banks. */
  readonly productId: string
  /** Why an address is not one the login may be sent to, or null where it is. */
  readonly addressProblem: (address: string) => string | null
  /** How long a message, the bank as a whole and the checks of all documents may take. Shorter in tests. */
  readonly limits?: {
    readonly messageMs: number
    readonly bankMs: number
    readonly scanMs: number
  }
}

/** What `ApiModule` was handed in for it. */
export const BANK_FETCHING = Symbol('BankFetching')

const usualLimits = { messageMs: messageWaitMs, bankMs: 120_000, scanMs: 600_000 }

/**
 * How long the place is kept for the bank: longer than it has, the last
 * message it may take its time with among it.
 */
const placeForBankMs = 180_000

/**
 * How long it is kept from one document to the next. A single one may wait
 * for a place on the virus scanner and then be scanned for minutes.
 */
const placeForDocumentMs = 360_000

/** How the bank page is told that and how transactions are fetched. */
export interface FetchingView {
  readonly running: boolean
  /** The bank refused the login or may have, and is not asked again until there is another PIN. */
  readonly locked: boolean
  /** The last fetch that worked. */
  readonly last: { readonly at: string; readonly added: number } | null
  /** How the last one ended, where it brought nothing. */
  readonly failure: FetchFailure | null
  readonly balanceDiffers: boolean
}

/** Ends a fetch with a kind and nothing else: there is no sentence in it that could be written anywhere. */
class FetchFailed extends Error {
  constructor(
    readonly failure: FetchFailure,
    readonly codes: readonly number[] = [],
    /** Whether the bank must not be asked with this PIN any more. */
    readonly lock = false,
  ) {
    super(failure)
  }
}

/** The place went to another fetch, or its time is up: nothing may be written. */
class PlaceLost extends Error {}

/** One of the sentences of a fetch, with what to do now. */
const sentenceOf = (note: BankFetchNote): string => {
  const { said, advice } = bankFetchSentences[note]

  return advice === null ? said : `${said} ${advice}`
}

/**
 * How the last fetch ended, for whoever is told. Of one nobody wrote the end
 * of that is not known, and what stands there is about the one before it.
 */
const failureOf = (access: BankAccessRow, now: Date): FetchFailure | null =>
  isUnfinished(access, now) ? 'failed' : access.lastFailure

/**
 * Why no bank is asked at an address, whatever the rule says that was handed
 * in: until a login without an answer counts (#1461, step 1c), the same PIN
 * goes out with every click, which costs nothing at the practice bank on this
 * machine and may cost the account at a real one.
 */
const elsewhereProblem = (address: string): string | null =>
  URL.canParse(address) && new URL(address).hostname === '127.0.0.1'
    ? null
    : 'OpenGewerk ruft bisher nur von der Übungsbank ab.'

const clock = new Intl.DateTimeFormat('de-DE', {
  timeZone: 'Europe/Berlin',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
})

/** "Abruf 2026-12-29 1432 (1).xml", by the clock of Germany. */
const nameOf = (at: Date, number: number): string =>
  `Abruf ${todayInGermany(at)} ${clock.format(at).replace(':', '')} (${String(number)}).xml`

const plainIban = (iban: string): string => iban.replaceAll(/\s/g, '').toUpperCase()

/**
 * Fetches the transactions of a business from its bank (#1461). A click
 * starts it and is answered at once; the page asks for how it stands. What
 * comes in goes the way of a statement read in by hand: counted, through the
 * virus scanner, read, stored byte for byte, each transaction once. Either
 * all of it is there afterwards or nothing.
 */
@Injectable()
export class BankFetches implements BeforeApplicationShutdown {
  private readonly logger = new Logger(BankFetches.name)
  private readonly running = new Set<Promise<unknown>>()
  /** Refusals the database did not take, by business: written before anybody is asked again. */
  private readonly unwritten = new Map<TenantId, { readonly run: Run; readonly pin: string }>()
  private readonly limits: NonNullable<BankFetching['limits']>

  constructor(
    private readonly database: Database,
    private readonly files: IncomingFiles,
    @Inject(SECRETS) private readonly key: SecretKey | null,
    @Inject(BANK_FETCHING) private readonly fetching: BankFetching,
  ) {
    this.limits = fetching.limits ?? usualLimits
  }

  /** The clock; a test moves it by replacing this. */
  now: () => Date = () => new Date()

  /** Waits for every fetch that runs. */
  async settled(): Promise<void> {
    while (this.running.size > 0) {
      await Promise.allSettled([...this.running])
    }
  }

  /** Lets what runs come to its end, but no longer than a bank has for it. */
  async beforeApplicationShutdown(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.limits.bankMs)
    })

    await Promise.race([this.settled(), enough])
    clearTimeout(timer)
  }

  /** How it stands, or null where the business has no access to a bank. */
  async view(tx: TenantTransaction): Promise<FetchingView | null> {
    const access = await readAccess(tx)

    return access === null
      ? null
      : {
          running: access.runningUntil !== null && access.runningUntil > this.now(),
          locked: isLocked(access, this.now()),
          last:
            access.lastSucceededAt === null
              ? null
              : { at: access.lastSucceededAt.toISOString(), added: access.lastAdded ?? 0 },
          failure: failureOf(access, this.now()),
          balanceDiffers: access.lastBalanceDiffers ?? false,
        }
  }

  /** Starts a fetch, or says why there is none. Nobody has been asked anything by then. */
  async start(identity: RequestIdentity): Promise<void> {
    const { key } = this

    if (key === null) {
      throw new ServiceUnavailableException(
        'Dieser Instanz fehlt der Schlüssel für hinterlegte Zugangsdaten.',
      )
    }

    const now = this.now()
    const late = this.unwritten.get(identity.tenantId)

    if (late !== undefined) {
      await this.database.forTenant(identity, (tx) => lockAccess(tx, key, late.run, late.pin, now))
      this.unwritten.delete(identity.tenantId)
    }

    const begun = await this.database.forTenant(identity, async (tx) => {
      const access = await readAccess(tx)

      if (access === null) {
        throw new NotFoundException('Für diesen Betrieb ist kein Bankzugang eingerichtet.')
      }

      const problem = elsewhereProblem(access.url) ?? this.fetching.addressProblem(access.url)

      if (problem !== null) {
        throw new UnprocessableEntityException(problem)
      }

      if (access.startDay > todayInGermany(now)) {
        throw new UnprocessableEntityException('Der Tag, ab dem abgerufen wird, kommt erst noch.')
      }

      const run = await claimRun(tx, now, new Date(now.getTime() + placeForBankMs))

      if (run === null) {
        // Read again: what stands in the way may have come since.
        const inTheWay = await readAccess(tx)

        throw new ConflictException(
          inTheWay !== null && isLocked(inTheWay, now)
            ? sentenceOf(bankFetchNote(true, failureOf(inTheWay, now)) ?? 'locked_unclear')
            : 'Es läuft schon ein Abruf.',
        )
      }

      const pin = await readSecret(tx, key, identity.tenantId, 'bank_pin')

      if (pin.state !== 'readable') {
        throw new UnprocessableEntityException(
          'Zu diesem Bankzugang ist keine PIN hinterlegt, die sich lesen lässt.',
        )
      }

      return { access, run, pin: pin.value }
    })

    this.track(this.fetch(identity, key, begun.access, begun.run, begun.pin, now))
  }

  private track(work: Promise<unknown>): void {
    const running = work.finally(() => {
      this.running.delete(running)
    })

    running.catch(() => undefined)
    this.running.add(running)
  }

  /** One fetch from its place to its end, which it writes whatever happens in between. */
  private async fetch(
    identity: RequestIdentity,
    key: SecretKey,
    access: BankAccessRow,
    claimed: Run,
    pin: string,
    startedAt: Date,
  ): Promise<void> {
    // The place as it was kept last, which is what the end of it is written to.
    const place = { run: claimed }

    try {
      await this.bringIn(identity, access, place, pin, startedAt)
    } catch (error) {
      if (error instanceof PlaceLost) {
        this.logger.warn('A fetch from a bank lost its place and wrote nothing.')

        return
      }

      const { failure, codes, lock } =
        error instanceof FetchFailed
          ? error
          : { failure: 'failed' as const, codes: [], lock: false }

      // The kind and the codes. The sentence of an error may be the bank's own.
      this.logger.warn(
        `A fetch from a bank ended with ${failure}` +
          (codes.length === 0 ? '.' : ` (${codes.join(', ')}).`),
      )

      try {
        // Both or neither: a place given back without the lock would let the same PIN out again.
        await this.database.forTenant(identity, async (tx) => {
          if (lock) {
            await lockAccess(tx, key, place.run, pin, this.now())
          }

          await finishRun(tx, place.run, { failure }, this.now())
        })
      } catch {
        // The login may stay open in the row, and nobody sends this PIN again. Where it was closed
        // already, the refusal came with the question, and is remembered here.
        if (lock) {
          this.unwritten.set(identity.tenantId, { run: place.run, pin })
        }

        this.logger.error('The end of a fetch from a bank could not be written.')
      }
    }
  }

  private async bringIn(
    identity: RequestIdentity,
    access: BankAccessRow,
    place: { run: Run },
    pin: string,
    startedAt: Date,
  ): Promise<void> {
    let gap = false
    // Whether the bank had taken the login, so that what it refuses then is the question.
    let signedIn = false
    const today = todayInGermany(startedAt)
    const lastSuccess =
      access.lastSucceededAt === null ? null : todayInGermany(access.lastSucceededAt)
    const taken = () => {
      signedIn = true
    }
    const answer = await this.asked(identity, access, place.run, pin, taken, (maxDays) => {
      const period = fetchFrom({ startDay: access.startDay, lastSuccess, today, maxDays })

      if (period === null) {
        throw new Error('A fetch began before its first day.')
      }

      gap = period.gap

      return period.from
    })

    if (answer.kind === 'refused') {
      // Locked for a refusal that does not speak of the PIN: whether the login is good is not clear.
      const unclear = answer.lock && signedIn && !answer.codes.some((code) => alwaysLock.has(code))

      throw new FetchFailed(unclear ? 'failed' : 'refused', answer.codes, answer.lock)
    }

    if (answer.kind === 'unreadable') {
      throw new FetchFailed('unreadable', [], answer.lock)
    }

    if (answer.kind !== 'documents') {
      throw new FetchFailed(answer.kind)
    }

    const keepPlace = async (): Promise<void> => {
      const kept = await this.database.forTenant(identity, (tx) =>
        keepRun(tx, place.run, new Date(this.now().getTime() + placeForDocumentMs)),
      )

      if (kept === null) {
        throw new PlaceLost()
      }

      place.run = kept
    }

    await keepPlace()

    const until = performance.now() + this.limits.scanMs
    const files = await this.checked(identity, access, answer.documents, async () => {
      if (performance.now() > until) {
        throw new FetchFailed('failed')
      }

      await keepPlace()
    })
    const fits = answer.documents.map(balancesFit)

    await this.database.forTenant(identity, async (tx) => {
      let added = 0

      for (const [index, { file, blob, accepted }] of files.entries()) {
        await fileRowFor(tx, identity.tenantId, blob, file.mediaType)

        const read = await keepStatements(
          tx,
          identity.tenantId,
          { sha256: file.sha256, name: nameOf(startedAt, index + 1) },
          sinceDay(accepted, access.startDay),
        )

        added += read.added
      }

      const finished = await finishRun(
        tx,
        place.run,
        {
          failure: null,
          added,
          gap,
          systemId: answer.systemId,
          // One that does not fit is enough; none that could be told leaves it as it was.
          balanceDiffers: fits.includes(false) ? true : fits.includes(true) ? false : null,
        } satisfies RunResult,
        this.now(),
      )

      // Thrown, so that what was just written goes with it.
      if (!finished) {
        throw new PlaceLost()
      }
    })
  }

  /**
   * Asks the bank, without a transaction open. Waited for to its very end,
   * also past the time the bank has: the place is given back with what became
   * of the login and not before.
   */
  private asked(
    identity: RequestIdentity,
    access: BankAccessRow,
    run: Run,
    pin: string,
    taken: () => void,
    from: (maxDays: number | null) => IsoDate,
  ): Promise<Answer> {
    const { bankMs, messageMs } = this.limits

    return askBank(
      {
        url: access.url,
        bankCode: access.bankCode,
        login: access.login,
        pin,
        iban: access.iban,
        productId: this.fetching.productId,
      },
      from,
      performance.now() + bankMs,
      messageMs,
      async () => {
        taken()

        try {
          await this.database.forTenant(identity, (tx) => closeLogin(tx, run))
        } catch {
          // It stays open then until the bank has answered, which is the safe side.
          this.logger.warn('That a bank took a login could not be written.')
        }
      },
    )
  }

  /** Everything the documents have to be before one of them is kept. */
  private async checked(
    identity: RequestIdentity,
    access: BankAccessRow,
    documents: readonly Uint8Array[],
    afterEach: () => Promise<void>,
  ) {
    const bytes = documents.reduce((sum, document) => sum + document.byteLength, 0)

    try {
      if (bytes > largestFileBytes) {
        throw new PayloadTooLargeException()
      }

      return await this.files.takeFetched(
        identity,
        documents,
        'application/xml',
        async (document) => {
          const statements = readStatements(document.bytes)

          if (statements.some(({ iban }) => iban !== plainIban(access.iban))) {
            throw new FetchFailed('unreadable')
          }

          await afterEach()

          return statements
        },
      )
    } catch (error) {
      if (error instanceof UnreadableStatement) {
        throw new FetchFailed('unreadable')
      }

      // Too large, a virus, or a scanner that did not answer: the task of a virus is written.
      throw error instanceof HttpException ? new FetchFailed('failed') : error
    }
  }
}

/**
 * What of the statements begins with the start day. Taken out only after
 * they were read, because two that look alike are counted within a day. What
 * the bank sent stays whole in the store.
 */
const sinceDay = (statements: readonly ReadStatement[], startDay: IsoDate): ReadStatement[] =>
  statements.map((statement) => ({
    ...statement,
    transactions: statement.transactions.filter(({ bookedOn }) => bookedOn >= startDay),
  }))
