import {
  followingPagesTopProblem,
  followingPagesTopRange,
  largestLetterPaper,
  largestLetterPaperBytes,
  letterPaperMediaTypes,
  smallestLetterPaper,
} from '@opengewerk/domain'
import { Button, Confirm, Field, Panel } from '@opengewerk/platform-web'
import { RequestRefused } from '@opengewerk/platform-web/sync'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Check, Eye, Upload } from 'lucide-react'
import { useRef, useState } from 'react'

import { saveFile } from '../../app/save-file.js'
import { UncheckedFiles } from '../../app/unchecked-files.js'
import {
  changePaperLayout,
  decidePaper,
  type LetterheadView,
  type LetterPaperView,
  paperAddress,
  previewPaper,
  uploadPaper,
} from '../../session/letterhead.js'

const largestInMegabytes = String(largestLetterPaperBytes / 1_000_000)

function saidWhy(error: unknown, fallback: string): string {
  return error instanceof RequestRefused ? error.message : fallback
}

type Question = 'activate' | 'discard' | 'remove'

/** What each button that decides something asks before it does. */
const questions: Readonly<
  Record<Question, { title: string; confirm: string; text: string; tone: 'primary' | 'danger' }>
> = {
  activate: {
    title: 'Briefpapier aktivieren?',
    confirm: 'Aktivieren',
    text:
      'Alle Belege, die ab jetzt festgeschrieben werden, tragen es auf jeder Seite, statt Name ' +
      'und Logo. Was schon festgeschrieben ist, bleibt, wie es ist.',
    tone: 'primary',
  },
  discard: {
    title: 'Entwurf verwerfen?',
    confirm: 'Verwerfen',
    text: 'Das hochgeladene Bild und der eingestellte Raum gehen verloren. An neuen Belegen ändert sich nichts.',
    tone: 'danger',
  },
  remove: {
    title: 'Briefpapier entfernen?',
    confirm: 'Entfernen',
    text:
      'Neue Belege tragen oben dann wieder Name und Logo. Was schon festgeschrieben ist, behält ' +
      'sein Briefpapier.',
    tone: 'danger',
  },
}

/**
 * The letter paper of the business (#1411): a picture of an A4 page behind
 * every page of a document. What is uploaded or changed is a draft first,
 * with a preview, and in use only once the owner activates it, so that no
 * invoice goes out on something nobody looked at.
 *
 * Every button sends along the picture and the room that were on the screen;
 * changed by somebody else in the meantime, the server refuses it.
 */
export function LetterPaperSection({
  paper: { active, draft },
  mayWrite,
}: {
  readonly paper: LetterheadView['paper']
  readonly mayWrite: boolean
}) {
  const queries = useQueryClient()
  const [trouble, setTrouble] = useState<string | null>(null)
  const [asking, setAsking] = useState<Question | null>(null)
  const picker = useRef<HTMLInputElement>(null)

  const done = {
    onSuccess: (saved: LetterheadView) => {
      setTrouble(null)
      setAsking(null)
      queries.setQueryData(['letterhead'], saved)
    },
    onError: (error: unknown) => {
      setAsking(null)
      setTrouble(saidWhy(error, 'Das Briefpapier ließ sich nicht ändern.'))

      // Changed by somebody else: show what is there now, beside the reason.
      if (error instanceof RequestRefused && error.status === 409) {
        void queries.invalidateQueries({ queryKey: ['letterhead'] })
      }
    },
  }

  const upload = useMutation({ mutationFn: uploadPaper, ...done })
  const layout = useMutation({
    mutationFn: ({ paper, top }: { paper: LetterPaperView; top: number }) =>
      changePaperLayout(paper, top),
    ...done,
  })
  const decide = useMutation({
    mutationFn: ({ what, paper }: { what: Question; paper: LetterPaperView }) =>
      decidePaper(what, paper),
    ...done,
  })
  const preview = useMutation({
    // The tab is opened by the press itself and filled later: one opened only
    // after the server answered is one a browser blocks.
    mutationFn: async (tab: Window | null) => {
      try {
        const file = await previewPaper()

        if (tab === null) {
          saveFile(file, 'Vorschau Briefpapier.pdf')
          return
        }

        const address = URL.createObjectURL(file.content)

        tab.location.href = address
        window.setTimeout(() => {
          URL.revokeObjectURL(address)
        }, 60_000)
      } catch (error) {
        tab?.close()
        throw error
      }
    },
    onSuccess: () => {
      setTrouble(null)
    },
    onError: (error) => {
      setTrouble(saidWhy(error, 'Die Vorschau kam nicht an.'))
    },
  })

  const shown = draft ?? active
  const busy = upload.isPending || layout.isPending || decide.isPending
  const question = asking === null ? null : questions[asking]

  return (
    <Panel title="Eigenes Briefpapier" roomy>
      <Confirm
        open={question !== null}
        title={question?.title ?? ''}
        confirm={question?.confirm ?? ''}
        tone={question?.tone ?? 'danger'}
        busy={decide.isPending}
        onConfirm={() => {
          const paper = asking === 'remove' ? active : draft

          if (asking !== null && paper !== null) {
            decide.mutate({ what: asking, paper })
          }
        }}
        onCancel={() => {
          setAsking(null)
        }}
      >
        {question?.text}
      </Confirm>

      <p className="mb-3 text-[13px] leading-[1.45] text-ink-muted">
        {active
          ? 'Neue Belege tragen dieses Briefpapier auf jeder Seite, statt Name und Logo.'
          : 'Eine A4-Seite als Bild, die neue Belege auf jeder Seite tragen, statt Name und Logo. Bis zum Aktivieren ändert sich nichts.'}{' '}
        Die Fußzeile mit den Pflichtangaben kommt weiter aus diesem Briefkopf.
      </p>

      <div className="flex flex-wrap items-start gap-[18px]">
        {active ? <Sheet which="active" paper={active} label="Aktiv" /> : null}
        {draft ? <Sheet which="draft" paper={draft} label="Entwurf, noch nicht aktiv" /> : null}
        {shown === null ? (
          <div className="flex h-[212px] w-[150px] shrink-0 items-center justify-center rounded-control border border-line bg-paper p-2">
            <p className="text-center text-[13px] leading-[1.4] text-ink-muted">
              Noch kein Briefpapier.
            </p>
          </div>
        ) : null}

        <div className="flex min-w-0 flex-1 basis-64 flex-col gap-3">
          {mayWrite && draft ? (
            <div className="flex flex-wrap gap-2">
              <Button
                tone="primary"
                icon={Check}
                disabled={busy}
                onClick={() => {
                  setAsking('activate')
                }}
              >
                Aktivieren
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  setAsking('discard')
                }}
              >
                Entwurf verwerfen
              </Button>
            </div>
          ) : null}

          {mayWrite ? (
            <div className="flex flex-wrap gap-2">
              {shown ? (
                <Button
                  icon={Eye}
                  disabled={preview.isPending || busy}
                  onClick={() => {
                    preview.mutate(window.open('', '_blank'))
                  }}
                >
                  {preview.isPending ? 'Vorschau entsteht' : 'Vorschau öffnen'}
                </Button>
              ) : null}
              <Button
                icon={Upload}
                disabled={busy}
                onClick={() => {
                  picker.current?.click()
                }}
              >
                {upload.isPending
                  ? 'Wird geprüft'
                  : shown
                    ? 'Anderes Bild wählen'
                    : 'Briefpapier wählen'}
              </Button>
              {active ? (
                <Button
                  disabled={busy}
                  onClick={() => {
                    setAsking('remove')
                  }}
                >
                  Briefpapier entfernen
                </Button>
              ) : null}
              <input
                ref={picker}
                type="file"
                tabIndex={-1}
                aria-hidden="true"
                aria-label="Bild des Briefpapiers"
                className="sr-only"
                accept={letterPaperMediaTypes.join(',')}
                onChange={(event) => {
                  const file = event.target.files?.[0]

                  event.target.value = ''

                  if (!file) {
                    return
                  }

                  // Said here: a proxy in front of the server turns a larger
                  // file away without a sentence.
                  if (file.size > largestLetterPaperBytes) {
                    setTrouble(
                      `Das Bild ist größer als ${largestInMegabytes} MB. Mit 300 dpi, oder als JPEG statt als PNG, wird die Datei kleiner.`,
                    )
                    return
                  }

                  upload.mutate(file)
                }}
              />
            </div>
          ) : null}

          {shown ? (
            <TopOfFollowingPages
              key={`${shown.sha256} ${String(shown.layout.followingPagesTopMm)}`}
              paper={shown}
              becomesDraft={draft === null}
              mayWrite={mayWrite}
              busy={busy}
              onChange={(top) => {
                layout.mutate({ paper: shown, top })
              }}
            />
          ) : null}

          <p className="text-[13px] text-ink-muted">
            PNG oder JPEG in RGB oder Graustufen, A4 im Hochformat mit{' '}
            {`${String(smallestLetterPaper.width)} × ${String(smallestLetterPaper.height)} bis ${String(largestLetterPaper.width)} × ${String(largestLetterPaper.height)}`}{' '}
            Pixeln, höchstens {largestInMegabytes} MB.
          </p>
          <UncheckedFiles asks={mayWrite} />
        </div>
      </div>

      {trouble ? (
        <p role="alert" className="mt-3 text-body font-semibold text-conflict">
          {trouble}
        </p>
      ) : null}
    </Panel>
  )
}

/** A letter paper as the small sheet it is, on white in both grounds. */
function Sheet({
  which,
  paper,
  label,
}: {
  readonly which: 'active' | 'draft'
  readonly paper: LetterPaperView
  readonly label: string
}) {
  return (
    <figure className="m-0 w-[150px] shrink-0">
      <img
        src={paperAddress(which, paper)}
        alt={which === 'active' ? 'Das aktive Briefpapier' : 'Der Entwurf des Briefpapiers'}
        className="block h-[212px] w-[150px] rounded-control border border-line bg-paper object-contain"
      />
      <figcaption className="mt-1.5 text-[13px] font-semibold">{label}</figcaption>
    </figure>
  )
}

/** How far down the text starts from the second page on, with a button of its own to keep it. */
function TopOfFollowingPages({
  paper,
  becomesDraft,
  mayWrite,
  busy,
  onChange,
}: {
  readonly paper: LetterPaperView
  /** The paper is in use: a change makes a draft of it. */
  readonly becomesDraft: boolean
  readonly mayWrite: boolean
  readonly busy: boolean
  readonly onChange: (top: number) => void
}) {
  const kept = String(paper.layout.followingPagesTopMm)
  const [typed, setTyped] = useState(kept)
  const top = /^\d+$/.test(typed.trim()) ? Number(typed) : Number.NaN
  const problem = typed === kept ? null : followingPagesTopProblem(top)

  return (
    <form
      className="flex flex-col items-start gap-2"
      onSubmit={(event) => {
        event.preventDefault()

        if (typed !== kept && problem === null) {
          onChange(top)
        }
      }}
    >
      <Field
        label="Raum oben auf Folgeseiten"
        name="followingPagesTopMm"
        inputMode="numeric"
        autoComplete="off"
        numeric
        unit="mm"
        className="max-w-24"
        readOnly={!mayWrite}
        value={typed}
        problem={problem ?? undefined}
        hint={
          `Ab Seite 2 beginnt der Text so weit unter dem Blattrand, ${String(followingPagesTopRange.from)} bis ${String(followingPagesTopRange.to)} mm.` +
          (becomesDraft && mayWrite ? ' Eine Änderung wird zuerst ein Entwurf.' : '')
        }
        onChange={(event) => {
          setTyped(event.target.value)
        }}
      />
      {mayWrite && typed !== kept ? (
        <Button type="submit" disabled={busy || problem !== null}>
          Raum übernehmen
        </Button>
      ) : null}
    </form>
  )
}
