import { createHash } from 'node:crypto'
import { inflateSync } from 'node:zlib'

import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
} from '@cantoo/pdf-lib'
import type { DocumentContent, FileId, InstructionContent } from '@opengewerk/domain'
import { readRendererConfiguration, rendererFor } from '@opengewerk/platform-server'
import { describe, expect, it } from 'vitest'

import { durabilityLabelSvg } from './durability-label.js'
import { legalPage } from './legal-graphics.js'
import { checkLetterPaper, finishedPrint, withLetterPaper } from './letter-paper.js'
import { readLetterPaper } from './letter-paper-image.js'
import { printJob } from './template.js'
import { jpegPicture, pngChunk, pngPicture } from './test-pictures.js'
import { content, item } from './test-samples.js'

/**
 * The letter paper (#1411): which pictures are taken, that a picture comes
 * out as it went in, and how it lies under the pages of a print. The last
 * part runs against the real renderer, where one is set up, as in the CI job
 * "E-Rechnung gegen KoSIT und Mustang".
 */

const refusal = async (picture: Uint8Array): Promise<string> =>
  checkLetterPaper(picture).then(
    () => 'angenommen',
    (error: unknown) => (error as Error).message,
  )

/** The colours of a picture, three bytes a pixel, whatever form it is embedded in. */
async function colours(picture: Uint8Array): Promise<Uint8Array> {
  const read = await readLetterPaper(picture)
  const rows = inflateSync(read.data)
  const rowBytes = Math.ceil((read.width * read.components * read.bitsPerComponent) / 8)
  const step = Math.max(1, (read.components * read.bitsPerComponent) >> 3)
  const out = new Uint8Array(read.width * read.height * 3)
  let before = new Uint8Array(rowBytes)

  for (let y = 0; y < read.height; y += 1) {
    const at = y * (rowBytes + 1)
    const filter = rows[at]
    const row = Uint8Array.from(rows.subarray(at + 1, at + 1 + rowBytes))

    for (let index = 0; index < rowBytes; index += 1) {
      const left = index >= step ? (row[index - step] ?? 0) : 0
      const up = before[index] ?? 0
      const corner = index >= step ? (before[index - step] ?? 0) : 0
      const base = left + up - corner
      const [a, b, c] = [Math.abs(base - left), Math.abs(base - up), Math.abs(base - corner)]
      const guess = [0, left, up, (left + up) >> 1, a <= b && a <= c ? left : b <= c ? up : corner]

      row[index] = (row[index] ?? 0) + (guess[filter ?? 0] ?? 0)
    }

    for (let x = 0; x < read.width; x += 1) {
      const sample = (part: number) => {
        const bit = (x * read.components + part) * read.bitsPerComponent

        return read.bitsPerComponent >= 8
          ? (row[bit >> 3] ?? 0)
          : ((row[bit >> 3] ?? 0) >> (8 - read.bitsPerComponent - (bit & 7))) &
              (2 ** read.bitsPerComponent - 1)
      }

      for (let part = 0; part < 3; part += 1) {
        const value = sample(read.components === 3 ? part : 0)

        out[(y * read.width + x) * 3 + part] = read.palette
          ? (read.palette[value * 3 + part] ?? 0)
          : read.bitsPerComponent < 8
            ? Math.round((value * 255) / (2 ** read.bitsPerComponent - 1))
            : value
      }
    }

    before = row
  }

  return out
}

/** The same colours as the PDF library reads them, laid on white. */
async function expected(picture: Uint8Array): Promise<Uint8Array> {
  const document = await PDFDocument.create()
  const embedded = await document.embedPng(picture)
  await embedded.embed()
  const image = document.context.lookup(embedded.ref) as PDFRawStream
  const rgb = Uint8Array.from(decodePDFRawStream(image).decode())
  const mask = image.dict.lookup(PDFName.of('SMask'))

  if (!(mask instanceof PDFRawStream)) {
    return rgb
  }

  const alpha = decodePDFRawStream(mask).decode()

  return rgb.map((value, index) => {
    const share = alpha[Math.floor(index / 3)] ?? 255

    return Math.round((value * share + 255 * (255 - share)) / 255)
  })
}

const small = { width: 1240, height: 1754 }

describe('a picture for a letter paper', () => {
  it.each([
    ['in colour', {}],
    ['in grey', { colour: 0 }],
    ['in grey of one bit', { colour: 0, depth: 1 }],
    ['with a palette', { colour: 3 }],
    ['with a palette of two bits', { colour: 3, depth: 2 }],
    ['with a palette partly transparent', { colour: 3, transparency: Buffer.from([0, 128]) }],
    ['of sixteen bits', { colour: 2, depth: 16 }],
    ['of grey in sixteen bits', { colour: 0, depth: 16 }],
    ['partly transparent', { colour: 6 }],
    ['partly transparent in sixteen bits', { colour: 6, depth: 16 }],
    ['of grey, partly transparent', { colour: 4 }],
    ['interlaced', { interlaced: true }],
    ['interlaced, with a palette of four bits', { colour: 3, depth: 4, interlaced: true }],
    ['interlaced, in grey of two bits', { colour: 0, depth: 2, interlaced: true }],
    ['interlaced, partly transparent', { colour: 6, interlaced: true }],
  ] as const)('is taken as a PNG %s, and looks the same in the PDF', async (_, kind) => {
    const picture = pngPicture({ ...small, ...kind })

    await checkLetterPaper(picture)

    const [ours, theirs] = [await colours(picture), await expected(picture)]
    let furthest = 0

    for (let at = 0; at < theirs.length; at += 1) {
      furthest = Math.max(furthest, Math.abs((ours[at] ?? 0) - (theirs[at] ?? 0)))
    }

    expect(ours.length).toBe(theirs.length)
    // One step of 255 apart at most, where the two round a share differently.
    expect(furthest).toBeLessThanOrEqual(1)
  })

  it('makes one colour transparent where a PNG says so', async () => {
    const key = Buffer.alloc(6)

    // The colour of the first pixel: 0, 60 and 120 of 255.
    key.writeUInt16BE(0, 0)
    key.writeUInt16BE(60, 2)
    key.writeUInt16BE(120, 4)

    const plain = await colours(pngPicture(small))
    const keyed = await colours(pngPicture({ ...small, transparency: key }))

    expect([...plain.subarray(0, 3)]).toEqual([0, 60, 120])
    expect([...keyed.subarray(0, 3)]).toEqual([255, 255, 255])
    expect([...keyed.subarray(96, 99)]).toEqual([...plain.subarray(96, 99)])
  })

  it.each([
    ['baseline', {}],
    ['progressive', { frame: 0xc2 }],
    ['in grey', { components: 1 }],
    ['that says it stands upright', { orientation: 1 }],
  ] as const)('is taken as a JPEG %s, byte for byte', async (_, kind) => {
    const picture = jpegPicture(kind)

    await checkLetterPaper(picture)

    // What follows the end of the picture stays out of the PDF.
    const { data } = await readLetterPaper(Buffer.concat([picture, Buffer.from('Anhang')]))

    expect(Buffer.compare(data, picture)).toBe(0)
  })

  it('has the size of A4 upright, between 150 and 300 dots per inch', async () => {
    for (const fits of [small, { width: 2481, height: 3508 }, { width: 2550, height: 3600 }]) {
      expect(await refusal(jpegPicture(fits))).toBe('angenommen')
      expect(await refusal(pngPicture({ ...fits, colour: 0, depth: 1 }))).toBe('angenommen')
    }

    const cases = [
      [{ width: 1239, height: 1754 }, '1239 × 1754 Pixel'],
      [{ width: 1240, height: 1753 }, '1240 × 1753 Pixel'],
      [{ width: 2551, height: 3608 }, '2551 × 3608 Pixel'],
      [{ width: 3508, height: 2480 }, 'liegt quer'],
      [{ width: 2480, height: 3200 }, 'Seitenverhältnis'],
      [{ width: 2000, height: 2860 }, 'Seitenverhältnis'],
    ] as const

    for (const [size, sentence] of cases) {
      expect(await refusal(jpegPicture(size))).toContain(sentence)
      expect(await refusal(pngPicture({ ...size, colour: 0, depth: 1 }))).toContain(sentence)
    }

    expect(await refusal(jpegPicture({ width: 1239 }))).toContain(
      'mindestens 1240 × 1754 und höchstens 2550 × 3600 Pixel',
    )
  })

  it('is refused with a sentence of its own for what it is', async () => {
    const cases: [Uint8Array, string][] = [
      [Buffer.from('%PDF-1.7'), 'PNG- oder JPEG-Bild'],
      [Buffer.from('<svg/>'), 'PNG- oder JPEG-Bild'],
      [Buffer.alloc(0), 'PNG- oder JPEG-Bild'],
      [jpegPicture({ components: 4 }), 'in RGB exportieren'],
      [jpegPicture({ orientation: 6 }), 'Drehvermerk'],
      [jpegPicture({ orientation: 3 }), 'Drehvermerk'],
      // Extended, lossless and arithmetic coding, and twelve bits.
      [jpegPicture({ frame: 0xc1 }), 'seltene Art'],
      [jpegPicture({ frame: 0xc3 }), 'seltene Art'],
      [jpegPicture({ frame: 0xc9 }), 'seltene Art'],
      [jpegPicture({ precision: 12 }), 'seltene Art'],
      [pngPicture({ ...small, extra: [pngChunk('acTL', Buffer.alloc(8))] }), 'animiert'],
    ]

    for (const [picture, sentence] of cases) {
      expect(await refusal(picture)).toContain(sentence)
    }
  })

  it('is refused when it ends too early, wherever that is', async () => {
    for (const whole of [
      pngPicture({ ...small, colour: 6 }),
      jpegPicture(small),
      jpegPicture({ ...small, frame: 0xc2 }),
    ]) {
      for (const share of [0.0005, 0.01, 0.5, 0.99]) {
        expect(await refusal(whole.subarray(0, Math.floor(whole.byteLength * share)))).toContain(
          'beschädigt oder unvollständig',
        )
      }

      expect(await refusal(whole.subarray(0, whole.byteLength - 1))).toContain('beschädigt')
    }
  })

  it('is refused when its data is not what its head says', async () => {
    const png = pngPicture(small)
    const flipped = Buffer.from(png)

    // One bit in the middle of the data: the checksum of the chunk is off.
    flipped[Math.floor(png.byteLength / 2)] = (flipped[Math.floor(png.byteLength / 2)] ?? 0) ^ 1

    for (const broken of [
      flipped,
      // Sound chunks around data that ends early, is too short or too long.
      pngPicture({ ...small, data: (data) => data.subarray(0, data.byteLength / 2) }),
      pngPicture({ ...small, rows: (rows) => rows.subarray(0, -1) }),
      pngPicture({ ...small, rows: (rows) => Buffer.concat([rows, Buffer.alloc(1)]) }),
      // Bytes behind the end of the data, which every PDF would carry along.
      pngPicture({ ...small, data: (data) => Buffer.concat([data, Buffer.from('Rest')]) }),
      // Unpacked it would be two hundred times what the head says.
      pngPicture({ ...small, colour: 0, depth: 1, rows: () => Buffer.alloc(60_000_000) }),
      // A filter there is not.
      pngPicture({ ...small, rows: (rows) => Buffer.concat([Buffer.from([7]), rows.subarray(1)]) }),
      pngPicture({ ...small, extra: [pngChunk('ABCD', Buffer.alloc(1))] }),
    ]) {
      expect(await refusal(broken)).toContain('beschädigt')
    }
  })
})

/** A print of so many pages, each with something on it. */
async function printed(pages: number): Promise<Uint8Array> {
  const document = await PDFDocument.create()

  for (let page = 0; page < pages; page += 1) {
    document.addPage([595.92, 841.92]).drawRectangle({ x: 50, y: 50 + page, width: 9, height: 9 })
  }

  return document.save({ useObjectStreams: false })
}

/** The streams of each page, as they are stored. */
function streamsOf(document: PDFDocument): Uint8Array[][] {
  return document.getPages().map((page) => {
    const contents = page.node.get(PDFName.of('Contents'))
    const looked = contents instanceof PDFRef ? document.context.lookup(contents) : contents
    const streams = looked instanceof PDFArray ? looked.asArray() : [contents]

    return streams.map((entry) => (document.context.lookup(entry) as PDFRawStream).getContents())
  })
}

/** The picture under each page, or null for a page without. */
function picturesOf(document: PDFDocument): (PDFRawStream | null)[] {
  return document.getPages().map((page) => {
    const picture = page.node
      .Resources()
      ?.lookupMaybe(PDFName.of('XObject'), PDFDict)
      ?.lookup(PDFName.of('OpenGewerkPaper'))

    return picture instanceof PDFRawStream ? picture : null
  })
}

/** Every picture there is in a file, used or not. */
function pictureCount(document: PDFDocument): number {
  return document.context
    .enumerateIndirectObjects()
    .filter(
      ([, object]) =>
        object instanceof PDFRawStream &&
        object.dict.get(PDFName.of('Subtype')) === PDFName.of('Image'),
    ).length
}

describe('a letter paper under a print', () => {
  it('is drawn first, to the edges, on every page, and is in the file once', async () => {
    const original = await printed(3)
    const picture = jpegPicture()
    const before = streamsOf(await PDFDocument.load(original))
    const document = await PDFDocument.load(await withLetterPaper(original, picture))
    const after = streamsOf(document)

    expect(after.map((streams) => streams.slice(1))).toEqual(before)

    for (const [first] of after) {
      expect(Buffer.from(first ?? []).toString('latin1')).toBe(
        '/Artifact BMC\nq\n595.92 0 0 841.92 0 0 cm\n/OpenGewerkPaper Do\nQ\nEMC\n',
      )
    }

    const pictures = picturesOf(document)

    expect(new Set(pictures).size).toBe(1)
    expect(Buffer.compare(pictures[0]?.getContents() ?? Buffer.alloc(0), picture)).toBe(0)
    expect(pictureCount(document)).toBe(1)
  })

  it('needs neither interpolation nor transparency, which PDF/A holds against a file', async () => {
    for (const picture of [jpegPicture(), pngPicture({ ...small, colour: 6 })]) {
      const document = await PDFDocument.load(await withLetterPaper(await printed(1), picture))
      const [under] = picturesOf(document)

      expect(under?.dict.has(PDFName.of('Interpolate'))).toBe(false)
      expect(under?.dict.has(PDFName.of('SMask'))).toBe(false)
      expect(under?.dict.lookup(PDFName.of('BitsPerComponent'), PDFNumber).asNumber()).toBe(8)
    }
  })

  it('stops short of the pages at the end and of those behind a mark', async () => {
    const source = await PDFDocument.load(await printed(5))
    const marked = source.getPage(2)

    source.catalog.set(
      PDFName.of('Dests'),
      source.context.obj({ stelle: [marked.ref, 'XYZ', 0, 0, 0] }),
    )

    const pdf = await source.save()
    const papered = async (without: Parameters<typeof withLetterPaper>[2]) =>
      picturesOf(await PDFDocument.load(await withLetterPaper(pdf, jpegPicture(), without))).map(
        (picture) => picture !== null,
      )

    expect(await papered({ fromMark: null, last: 1 })).toEqual([true, true, true, true, false])
    expect(await papered({ fromMark: 'stelle', last: 1 })).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])
    await expect(papered({ fromMark: 'anderswo', last: 0 })).rejects.toThrow('fehlt die Stelle')
  })

  it('leaves a print without one untouched', async () => {
    const original = await printed(2)

    expect(await finishedPrint(original, null, null)).toBe(original)
  })
})

type Matrix = readonly [number, number, number, number, number, number]

/** One transformation after another, as a PDF puts them together. */
function after(first: Matrix, then: Matrix): Matrix {
  const [a, b, c, d, e, f] = first
  const [A, B, C, D, E, F] = then

  return [
    a * A + b * C,
    a * B + b * D,
    c * A + d * C,
    c * B + d * D,
    e * A + f * C + E,
    e * B + f * D + F,
  ]
}

/** What each glyph of a font stands for, out of its ToUnicode table. */
function lettersOf(font: PDFDict): ReadonlyMap<string, string> {
  const table = font.lookup(PDFName.of('ToUnicode')) as PDFRawStream
  const text = Buffer.from(decodePDFRawStream(table).decode()).toString('latin1')
  const letters = new Map<string, string>()
  const hex = (value: number) => value.toString(16).toUpperCase().padStart(4, '0')
  const unicode = (code: string) =>
    String.fromCharCode(...(code.match(/.{4}/g) ?? []).map((unit) => Number.parseInt(unit, 16)))

  for (const [, body] of text.matchAll(/beginbfchar(.*?)endbfchar/gs)) {
    for (const [, glyph, code] of (body ?? '').matchAll(/<(\w+)> <(\w+)>/g)) {
      letters.set(glyph ?? '', unicode(code ?? ''))
    }
  }

  for (const [, body] of text.matchAll(/beginbfrange(.*?)endbfrange/gs)) {
    for (const [, from, to, code] of (body ?? '').matchAll(/<(\w+)> <(\w+)> <(\w+)>/g)) {
      const first = Number.parseInt(from ?? '', 16)

      for (let glyph = first; glyph <= Number.parseInt(to ?? '', 16); glyph += 1) {
        letters.set(hex(glyph), unicode(hex(Number.parseInt(code ?? '', 16) + glyph - first)))
      }
    }
  }

  return letters
}

/**
 * The pieces of text on a page, from its top down, each with how many
 * millimetres its base line lies under the edge of the sheet. Reads the few
 * operators Chromium writes text with, and nothing else of a PDF.
 */
function textOf(document: PDFDocument, index: number): { text: string; under: number }[] {
  const page = document.getPage(index)
  const fonts = page.node.Resources()?.lookup(PDFName.of('Font'), PDFDict)
  const letters = new Map(
    (fonts?.keys() ?? []).map((name) => [
      name.asString(),
      lettersOf(fonts?.lookup(name, PDFDict) as PDFDict),
    ]),
  )
  const contents = page.node.Contents()
  const streams = (contents instanceof PDFArray ? contents.asArray() : [contents])
    .map((entry) => document.context.lookup(entry) as PDFRawStream)
    .map((stream) => Buffer.from(decodePDFRawStream(stream).decode()).toString('latin1'))
  const pieces: { text: string; under: number }[] = []
  const kept: Matrix[] = []
  let current: Matrix = [1, 0, 0, 1, 0, 0]
  let font = ''

  for (const line of streams.join('\n').split('\n')) {
    const words = line.trim().split(' ')
    const six = () => words.slice(0, 6).map(Number) as unknown as Matrix

    if (line === 'q') {
      kept.push(current)
    } else if (line === 'Q') {
      current = kept.pop() ?? current
    } else if (line.endsWith(' cm')) {
      current = after(six(), current)
    } else if (line.endsWith(' Tf')) {
      font = words[0] ?? ''
    } else if (line.endsWith(' Tm')) {
      const down = after(six(), current)[5]

      pieces.push({ text: '', under: ((page.getHeight() - down) / 72) * 25.4 })
    }

    for (const [, glyphs] of line.matchAll(/<(\w+)> Tj/g)) {
      const piece = pieces.at(-1)

      for (const glyph of glyphs?.match(/.{4}/g) ?? []) {
        if (piece) {
          piece.text += letters.get(font)?.get(glyph) ?? '?'
        }
      }
    }
  }

  return pieces
    .filter((piece) => piece.text.trim() !== '')
    .sort((one, other) => one.under - other.under)
}

describe.runIf(process.env['RENDERER_URL'])('a letter paper under what Chromium prints', () => {
  const picture = jpegPicture()
  const render = rendererFor(readRendererConfiguration())
  const guarantee = { halfYears: 7, producer: 'Muster Geräte', model: 'MG 1' }
  const instruction = (title: string, graphic: string | null): InstructionContent => ({
    title,
    text: 'Sie haben das Recht, diesen Vertrag zu widerrufen.',
    withDocument: true,
    model: null,
    variant: 'service',
    graphic,
  })

  function onPaper(document: DocumentContent, followingPagesTopMm = 80): DocumentContent {
    const paper = {
      fileId: 'papier' as FileId,
      sha256: createHash('sha256').update(picture).digest('hex'),
      mediaType: 'image/jpeg',
      layout: { version: 1 as const, followingPagesTopMm },
    }

    return { ...document, issuer: { ...document.issuer, paper } }
  }

  it('begins the text of the following pages where it is set, and leaves the first page as it is', async () => {
    const long = content(
      { number: 'RE-2026-0040' },
      {
        lines: Array.from({ length: 40 }, (_, index) =>
          item(`Steckdose setzen, Raum ${String(index + 1)}`, 2000, 3850),
        ),
      },
    )
    const print = async (invoice: DocumentContent, paper: Uint8Array | null) =>
      PDFDocument.load(
        await finishedPrint(
          await render(printJob(invoice, { logo: null, durabilityLabel: null })),
          paper,
          invoice,
        ),
      )
    const plain = textOf(await print(long, null), 0)
    const senderOf = (texts: ReturnType<typeof textOf>) =>
      texts.find((piece) => piece.text.startsWith('Elektro Nord GmbH ·'))?.under ?? Number.NaN

    // Without letter paper the name of the business stands right under the
    // margin of 15 mm, and the sender 30 mm further down.
    expect(plain[0]?.text).toBe('Elektro Nord GmbH')
    expect(plain[0]?.under).toBeGreaterThan(15)
    expect(plain[0]?.under).toBeLessThan(21)
    expect(senderOf(plain)).toBeGreaterThan(45)
    expect(senderOf(plain)).toBeLessThan(49)

    for (const top of [45, 62]) {
      const pdf = await print(onPaper(long, top), picture)
      const [first, second] = [textOf(pdf, 0), textOf(pdf, 1)]

      // The base line of the head of the table, whose cells have 1.5 mm of room.
      expect(second[0]?.text).toBe('Pos.')
      expect(second[0]?.under).toBeGreaterThan(top + 1.5)
      expect(second[0]?.under).toBeLessThan(top + 6)

      // Where it stands without letter paper, but for the pixel by which
      // Chromium rounds a margin of the page and one of the print job apart.
      expect(Math.abs(senderOf(first) - senderOf(plain))).toBeLessThan(0.5)
      expect(first[0]?.under).toBeCloseTo(senderOf(first), 5)

      // The footer, as text on both pages.
      for (const page of [first, second]) {
        const footer = page.filter((piece) => piece.under > 265).map((piece) => piece.text)

        for (const detail of [
          'Hafenstraße 12',
          '20457 Hamburg',
          'Steuernummer 22/815/08154',
          'Deutsche Kreditbank',
          'IBAN DE02 1203 0000 0000 2020 51',
        ]) {
          expect(footer).toContain(detail)
        }
      }
    }
  }, 60_000)

  it('spares the labels of a guarantee and the notice of the Commission', async () => {
    const graphic = 'guarantee-notice-de-2025-09-25'
    const quote = onPaper({
      ...content(
        { kind: 'quote', number: 'AN-2026-0001', serviceFrom: null, serviceUntil: null },
        {
          lines: [
            item('Wärmepumpentrockner', 1000, 89_000, { durability: guarantee }),
            item('Waschmaschine', 1000, 79_000, { durability: { ...guarantee, model: 'MG 2' } }),
          ],
        },
      ),
      instructions: [
        instruction('Widerrufsbelehrung', null),
        instruction('Mitteilung zur Gewährleistung', graphic),
      ],
    })
    const pdf = await PDFDocument.load(
      await finishedPrint(
        await render(printJob(quote, { logo: null, durabilityLabel: durabilityLabelSvg })),
        picture,
        quote,
      ),
    )

    // The quote, its instruction, two labels and the notice.
    expect(picturesOf(pdf).map((under) => under !== null)).toEqual([
      true,
      true,
      false,
      false,
      false,
    ])

    // The notice is the page of the Commission, stream for stream.
    const official = streamsOf(await PDFDocument.load(await legalPage(graphic)))

    expect(streamsOf(pdf).at(-1)).toEqual(official[0])
  }, 60_000)
})
