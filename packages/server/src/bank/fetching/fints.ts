import type { IsoDate } from '@opengewerk/domain'
import {
  BankCommunicationError,
  type ClientResponse,
  type CustomerMessage,
  CustomerOrderMessage,
  type Dialog,
  FinTSClient,
  FinTSConfig,
  HttpClient,
  Message,
} from 'lib-fints'

import { codesIn, documentsIn, messageStart, textOf } from './raw-answer.js'

/**
 * The connection to a bank over FinTS (#1461, ADR 0019), and the one file
 * that knows the library for it.
 *
 * It asks for transactions and for nothing else, once, and says how that
 * ended. What leaves here is a kind and the codes of the bank: never a
 * sentence of the bank, never an error of the library and nothing it was
 * caused by, because a bank may write into its answer what it was sent, the
 * PIN included.
 */

export interface BankAccess {
  readonly url: string
  readonly bankCode: string
  readonly login: string
  readonly pin: string
  readonly iban: string
  /** The number the product is registered with at the German banks. */
  readonly productId: string
}

export type Answer =
  /** The documents byte for byte as the bank sent them; none where there are no transactions. */
  | {
      readonly kind: 'documents'
      readonly documents: readonly Uint8Array[]
      readonly systemId: string | null
    }
  /** The bank said no. With `lock` it must not be asked again with the same PIN. */
  | { readonly kind: 'refused'; readonly lock: boolean; readonly codes: readonly number[] }
  /** Something came that makes no sense. With `lock` it answered a login, which may be refused. */
  | { readonly kind: 'unreadable'; readonly lock: boolean }
  | { readonly kind: 'approval' | 'no_camt' | 'no_account' | 'unreachable' }

/**
 * The codes that speak of the PIN or of an access that is locked: 9942 PIN
 * wrong, 9910 and 9930 and 9931 access locked, 3938 locked for now. With any
 * of them the bank is not asked again, whatever else it says: one more wrong
 * try may lock the account for the owner as well.
 */
export const alwaysLock: ReadonlySet<number> = new Set([9942, 9910, 9930, 9931, 3938])

/** The whole message refused, and the dialog broken off: at a login that may be the PIN. */
const mayBeTheLogin = new Set([9000, 9800])

/** What says no more than that something else in the answer is an error. */
const pointsElsewhere = new Set([9000, 9050, 9800])

/** A strong login is wanted, which is an approval and no wrong PIN. */
const strongLogin = 9075

/** There are no transactions. */
const nothingThere = 3010

/** From here on a code is an error. */
const firstError = 9000

/** How long the bank has for one message, unless told otherwise. */
export const messageWaitMs = 30_000

/** The version of the product, which the banks take with five signs at most. */
const productVersion = '1'

const plainIban = (iban: string): string => iban.replaceAll(/\s/g, '').toUpperCase()

/** What became of one message to the bank. */
interface Exchange {
  /** Whether it signed in, so that a refusal may be about the PIN. */
  readonly login: boolean
  /** `nothing` where no answer came, or none of a bank: an error of the server, a page of the web. */
  outcome: 'nothing' | 'unreadable' | 'read'
  codes: readonly number[]
  /** How many documents each segment with transactions has. */
  documents: readonly number[]
}

/** Whether the bank took a login and said nothing that speaks against it. */
function loginTaken(exchanges: readonly Exchange[]): boolean {
  const login = exchanges.find((exchange) => exchange.login)

  return (
    login?.outcome === 'read' &&
    !login.codes.some((code) => code >= firstError || alwaysLock.has(code))
  )
}

/** The body of an answer byte for byte, or as much of it as came: its beginning says what it is. */
async function bodyOf(response: Response): Promise<{ body: string; whole: boolean }> {
  const chunks: Uint8Array[] = []
  let whole = true

  try {
    for await (const chunk of response.body ?? []) {
      chunks.push(chunk)
    }
  } catch {
    whole = false
  }

  return { body: Buffer.concat(chunks).toString('latin1').trim(), whole }
}

/**
 * The way to the bank, in place of the library's own, which tells an answer
 * it cannot read from none at all in no way, and keeps the codes in it to
 * itself. The library writes and reads the messages as before.
 */
class Connection extends HttpClient {
  exchanges: Exchange[] = []
  /** Called once before the question for the transactions, where the login before it was taken. */
  accepted: (() => Promise<void>) | null = null

  constructor(
    url: string,
    /** A moment of `performance.now()`, from which on nothing is sent any more. */
    private readonly deadline: number,
    private readonly waitMs: number,
  ) {
    super(url)
  }

  override async sendMessage(message: CustomerMessage): Promise<Message> {
    const body = Buffer.from(message.encode(), 'latin1').toString('base64')

    // The library sends the question only behind an answer to the login, which is read by then.
    if (message.findSegment('HKCAZ') !== undefined && loginTaken(this.exchanges)) {
      const { accepted } = this

      this.accepted = null
      await accepted?.()
    }

    if (performance.now() >= this.deadline) {
      throw new BankCommunicationError('The time for the bank is up.')
    }

    const exchange: Exchange = {
      login: message.findSegment('HKIDN') !== undefined,
      outcome: 'nothing',
      codes: [],
      documents: [],
    }

    this.exchanges.push(exchange)

    try {
      const response = await fetch(this.url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body,
        signal: AbortSignal.timeout(this.waitMs),
        // It would take the PIN to another address.
        redirect: 'manual',
      })

      const { body: sent, whole } = await bodyOf(response)
      const text = textOf(sent)
      const isMessage = text.startsWith(messageStart)

      exchange.codes = codesIn(text)

      if (response.ok ? isMessage : exchange.codes.length > 0) {
        exchange.outcome = 'unreadable'
      }

      // One without its Base64 is good for its codes alone: its documents may not be what they were.
      if (!response.ok || !whole || !isMessage || sent === text) {
        throw new Error('No message of a bank.')
      }

      exchange.documents = documentsIn(text)

      const answer = Message.decode(
        text,
        message instanceof CustomerOrderMessage && message.supportsPartedResponseSegments
          ? message.orderResponseSegId
          : undefined,
      )

      if (answer.getBankAnswers().length === 0) {
        throw new Error('No answer of a bank.')
      }

      exchange.outcome = 'read'

      return answer
    } catch {
      // Without what caused it, which may repeat what the bank wrote.
      throw new BankCommunicationError('The bank did not answer, or with nothing that can be read.')
    }
  }
}

/**
 * Lets every dialog of a client go over a connection. The library makes both
 * inside of itself, so the dialog is met where the client keeps it, a private
 * place, which the exact version in `package.json` holds still.
 */
function connect(client: FinTSClient, connection: Connection): void {
  let current: Dialog | undefined

  Object.defineProperty(client, 'currentDialog', {
    get: () => current,
    set: (dialog: Dialog) => {
      dialog.httpClient = connection
      current = dialog
    },
  })
}

/** The errors among the codes of a login, but for those that say no more than that it wants an approval. */
const errorsAtLogin = (codes: readonly number[]): readonly number[] =>
  codes.filter(
    (code) =>
      code >= firstError &&
      code !== strongLogin &&
      !(codes.includes(strongLogin) && pointsElsewhere.has(code)),
  )

/**
 * Whether the PIN may have been refused in a dialog, by what came over the
 * line and whatever the library made of it. Where that is not clear it
 * counts as refused: the same PIN is not sent once more to find out.
 */
function refusedPin(exchanges: readonly Exchange[], first: boolean): Answer | null {
  const said = [...new Set(exchanges.flatMap(({ codes }) => codes))]

  if (said.some((code) => alwaysLock.has(code))) {
    return {
      kind: 'refused',
      lock: true,
      codes: said.filter((code) => code >= firstError || alwaysLock.has(code)),
    }
  }

  const login = exchanges.find((exchange) => exchange.login)
  const errors = errorsAtLogin(login?.codes ?? [])

  // Behind a first login that was taken, a refusal of the second may be about something else.
  if (first ? errors.length > 0 : errors.some((code) => mayBeTheLogin.has(code))) {
    return { kind: 'refused', lock: true, codes: errors }
  }

  return login?.outcome === 'unreadable' ? { kind: 'unreadable', lock: true } : null
}

/** What went wrong with an answer that says nothing against the PIN, or null where nothing did. */
function troubleIn(exchanges: readonly Exchange[], response: ClientResponse): Answer | null {
  const codes = response.bankAnswers.map((answer) => answer.code)
  const errors = codes.filter((code) => code >= firstError)

  // An approval counts as a success with the library, which has not looked at the rest then.
  if (response.requiresTan) {
    return { kind: 'approval' }
  }

  if (response.success) {
    // An error may still be among the codes, of the question for the accounts, which a bank may
    // refuse: what it adds is not needed.
    return null
  }

  if (codes.includes(strongLogin)) {
    return { kind: 'approval' }
  }

  if (errors.length > 0) {
    return { kind: 'refused', lock: errors.some((code) => mayBeTheLogin.has(code)), codes: errors }
  }

  if (codes.length > 0) {
    return null
  }

  return exchanges.at(-1)?.outcome === 'unreadable'
    ? { kind: 'unreadable', lock: false }
    : { kind: 'unreachable' }
}

/**
 * The library throws where a bank wants an approval and leaves out the
 * segment that belongs to it. Its other errors say that the answer makes no
 * sense to it.
 */
const thrown = (error: unknown): Answer =>
  error instanceof Error && error.message.startsWith('HITAN segment not found')
    ? { kind: 'approval' }
    : { kind: 'unreadable', lock: false }

/**
 * Asks a bank for the transactions of an account.
 *
 * `from` says from which day on, once the bank has said how many days back
 * it lets anybody ask. `deadline` is a moment of `performance.now()`: past
 * it nothing more is sent, so that all of it has come to its end `waitMs`
 * after it at the latest. `accepted` is called and waited for once the bank
 * took the last login, before the question for the transactions goes out.
 */
export async function askBank(
  access: BankAccess,
  from: (maxDays: number | null) => IsoDate,
  deadline: number,
  waitMs: number = messageWaitMs,
  accepted: () => Promise<void> = () => Promise.resolve(),
): Promise<Answer> {
  const config = FinTSConfig.forFirstTimeUse(
    access.productId,
    productVersion,
    access.url,
    access.bankCode,
    access.login,
    access.pin,
  )
  const client = new FinTSClient(config)
  const connection = new Connection(access.url, deadline, waitMs)

  connect(client, connection)

  let first = true

  try {
    const signedIn = await client.synchronize()
    const failedLogin =
      refusedPin(connection.exchanges, first) ?? troubleIn(connection.exchanges, signedIn)

    if (failedLogin !== null) {
      return failedLogin
    }

    if (!signedIn.success) {
      return { kind: 'unreadable', lock: false }
    }

    const account = config.bankingInformation.upd?.bankAccounts.find(
      ({ iban }) => iban !== undefined && plainIban(iban) === plainIban(access.iban),
    )

    if (account === undefined) {
      return { kind: 'no_account' }
    }

    // Asked here, because the library would go over to MT940 without a word.
    if (
      !config.isTransactionSupported('HKCAZ') ||
      !config.isAccountTransactionSupported(account, 'HKCAZ')
    ) {
      return { kind: 'no_camt' }
    }

    // The accounts are known by now. Asked for them once more in the next dialog, a bank that
    // refuses the question would end it before the transactions.
    for (const each of config.bankingInformation.upd?.bankAccounts ?? []) {
      each.isSepaAccount ??= true
    }

    if (performance.now() >= deadline) {
      return { kind: 'unreachable' }
    }

    const maxDays = config.getTransactionParameters<{ maxDays?: number }>('HKCAZ')?.maxDays || null
    // Midnight in UTC, because that is how the library writes the day down.
    const since = new Date(`${from(maxDays)}T00:00:00Z`)

    first = false
    connection.exchanges = []
    connection.accepted = accepted

    const answer = await client.getAccountStatements(account, since)
    const trouble =
      refusedPin(connection.exchanges, first) ?? troubleIn(connection.exchanges, answer)

    if (trouble !== null) {
      return trouble
    }

    // Also where the library could not read a document itself, as one without a balance.
    const documents = (answer.rawDocuments ?? []).map((document) => document.bytes)
    const came = connection.exchanges.flatMap((exchange) => exchange.documents)

    // The library leaves out what is beyond 99 in one segment, and a segment of a version it does
    // not know, without a word.
    // Taken as it is, that would be a success with transactions missing for good.
    if (came.reduce((sum, count) => sum + count, 0) !== documents.length) {
      return { kind: 'unreadable', lock: false }
    }

    return documents.length > 0 || answer.bankAnswers.some(({ code }) => code === nothingThere)
      ? {
          kind: 'documents',
          documents,
          systemId: config.bankingInformation.systemId || null,
        }
      : { kind: 'unreadable', lock: false }
  } catch (error) {
    return refusedPin(connection.exchanges, first) ?? thrown(error)
  }
}
