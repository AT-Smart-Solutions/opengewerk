import type { TenantId } from '@opengewerk/domain'
import type { SecretKey, TenantTransaction } from '@opengewerk/platform-server'
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm'

import { bankAccesses } from '../../database/schema/index.js'
import { keepSecret, readSecret } from '../../secrets/store.js'

/**
 * The access of a business to its bank (#1461), one for each business: whom
 * to ask, with which login, and how the last fetch ended. The PIN is not
 * here, it lies sealed with the other credentials.
 */
export type BankAccessRow = typeof bankAccesses.$inferSelect

/**
 * A fetch that has the place of its business. The place ends by itself at
 * `until`, so that one whose server went away does not hold it for good; the
 * same moment says whose place it is.
 */
export interface Run {
  readonly accessId: BankAccessRow['id']
  readonly tenantId: TenantId
  readonly until: Date
}

/** Why a fetch brought nothing. No sentence of the bank is kept, only one of these. */
export type FetchFailure = NonNullable<BankAccessRow['lastFailure']>

/**
 * Whether the bank must not be asked with the PIN that is kept: it refused
 * it, or a fetch is over without anybody having written down what became of
 * its login.
 */
export const isLocked = (access: BankAccessRow, now: Date): boolean =>
  access.lockedAt !== null ||
  (access.loginOpen && (access.runningUntil === null || access.runningUntil <= now))

/** Whether the last fetch is over without anybody having written how: its server went away, or the database. */
export const isUnfinished = (access: BankAccessRow, now: Date): boolean =>
  access.runningUntil !== null && access.runningUntil <= now

export async function readAccess(tx: TenantTransaction): Promise<BankAccessRow | null> {
  const [row] = await tx.select().from(bankAccesses).where(isNull(bankAccesses.deletedAt))

  return row ?? null
}

/**
 * Seals the PIN of the access and lifts its lock, both or neither. The only
 * way a lock ends: the bank refused this PIN, and asking it again with the
 * same one may cost the account.
 */
export async function keepBankPin(
  tx: TenantTransaction,
  key: SecretKey,
  tenantId: TenantId,
  pin: string,
): Promise<void> {
  // The row first, as in `lockAccess`: what is late there waits here, and reads the new PIN then.
  await tx
    .update(bankAccesses)
    .set({ lockedAt: null, loginOpen: false })
    .where(eq(bankAccesses.tenantId, tenantId))
  await keepSecret(tx, key, tenantId, 'bank_pin', pin)
}

/**
 * Takes the place for a fetch until `until`, or null where the access is
 * locked or a fetch has it. One statement with its conditions: of several at
 * once the database lets one through. From here on the login counts as open,
 * before anything is sent: whatever happens to this server, nobody signs in
 * with the same PIN until somebody has written down how it ended.
 */
export async function claimRun(tx: TenantTransaction, now: Date, until: Date): Promise<Run | null> {
  const [row] = await tx
    .update(bankAccesses)
    .set({ runningUntil: until, loginOpen: true })
    .where(
      and(
        eq(bankAccesses.loginOpen, false),
        isNull(bankAccesses.deletedAt),
        isNull(bankAccesses.lockedAt),
        or(isNull(bankAccesses.runningUntil), lte(bankAccesses.runningUntil, now)),
      ),
    )
    .returning({ accessId: bankAccesses.id, tenantId: bankAccesses.tenantId })

  return row === undefined ? null : { ...row, until }
}

/** The row of a fetch, as long as the place is still its own. */
const ownPlace = (run: Run) =>
  and(eq(bankAccesses.id, run.accessId), eq(bankAccesses.runningUntil, run.until))

/**
 * Writes down that the bank took the last login of a fetch. From here on
 * nobody has to wonder about the PIN where the server goes away.
 */
export async function closeLogin(tx: TenantTransaction, run: Run): Promise<void> {
  await tx.update(bankAccesses).set({ loginOpen: false }).where(ownPlace(run))
}

/**
 * Keeps the place for longer once the bank has answered, its login being no
 * question any more, or null where the place is lost: then nothing may be
 * written any more.
 */
export async function keepRun(tx: TenantTransaction, run: Run, until: Date): Promise<Run | null> {
  const kept = await tx
    .update(bankAccesses)
    .set({ runningUntil: until, loginOpen: false })
    .where(ownPlace(run))
    .returning({ id: bankAccesses.id })

  return kept.length === 0 ? null : { ...run, until }
}

/**
 * Writes down that the bank refused the login, also late and also where the
 * place is lost: what counts is that this PIN was refused. Not where another
 * PIN was kept meanwhile, which nobody has tried yet.
 */
export async function lockAccess(
  tx: TenantTransaction,
  key: SecretKey,
  run: Run,
  refusedPin: string,
  now: Date,
): Promise<boolean> {
  await tx
    .select({ id: bankAccesses.id })
    .from(bankAccesses)
    .where(eq(bankAccesses.id, run.accessId))
    .for('update')

  const kept = await readSecret(tx, key, run.tenantId, 'bank_pin')

  if (kept.state === 'readable' && kept.value !== refusedPin) {
    return false
  }

  await tx
    .update(bankAccesses)
    .set({ lockedAt: sql`coalesce(${bankAccesses.lockedAt}, ${now.toISOString()}::timestamptz)` })
    .where(eq(bankAccesses.id, run.accessId))

  return true
}

export type RunResult =
  | { readonly failure: FetchFailure }
  | {
      readonly failure: null
      readonly added: number
      /** Null where the bank said nothing to tell it by: what was known before stays. */
      readonly balanceDiffers: boolean | null
      readonly gap: boolean
      readonly systemId: string | null
    }

/**
 * Writes how a fetch ended and gives its place back, or nothing where the
 * place is lost. A refused login is written in the same transaction, before.
 */
export async function finishRun(
  tx: TenantTransaction,
  run: Run,
  result: RunResult,
  now: Date,
): Promise<boolean> {
  const finished = await tx
    .update(bankAccesses)
    .set({
      runningUntil: null,
      loginOpen: false,
      lastEndedAt: now,
      lastFailure: result.failure,
      ...(result.failure === null
        ? {
            lastSucceededAt: now,
            lastAdded: result.added,
            lastGap: result.gap,
            ...(result.balanceDiffers === null
              ? {}
              : { lastBalanceDiffers: result.balanceDiffers }),
            ...(result.systemId === null ? {} : { systemId: result.systemId }),
          }
        : {}),
    })
    .where(ownPlace(run))
    .returning({ id: bankAccesses.id })

  return finished.length > 0
}
