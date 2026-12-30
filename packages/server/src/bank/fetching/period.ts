import { addDays, type IsoDate } from '@opengewerk/domain'

/**
 * How many days before the last success a fetch begins again. A bank books
 * some transactions with a day that is over; one that is there already is
 * known by its number.
 */
const overlapDays = 10

/**
 * From which day on the bank is asked: the start day, a few days before the
 * last success, or as far back as the bank lets anybody ask, whichever is
 * the latest. `gap` says that between what was fetched before and this day
 * there are days nobody asked for. Null where the start day is still to come,
 * and there is nothing to ask for.
 */
export function fetchFrom({
  startDay,
  lastSuccess,
  today,
  maxDays,
}: {
  readonly startDay: IsoDate
  readonly lastSuccess: IsoDate | null
  readonly today: IsoDate
  readonly maxDays: number | null
}): { readonly from: IsoDate; readonly gap: boolean } | null {
  if (startDay > today) {
    return null
  }

  const from = [
    startDay,
    ...(lastSuccess === null ? [] : [addDays(lastSuccess, -overlapDays)]),
    ...(maxDays === null ? [] : [addDays(today, -maxDays)]),
  ].reduce((latest, day) => (day > latest ? day : latest))

  return { from, gap: from > (lastSuccess ?? startDay) }
}
