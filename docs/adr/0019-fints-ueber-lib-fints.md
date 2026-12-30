---
status: vorgeschlagen
date: 2026-12-30
decision-makers: Projektleitung OpenGewerk
consulted: Feature-Gliederung v2.141, ADR 0009, Issue #1461
informed: Mitwirkende der Organisation opengewerk
---

# FinTS über lib-fints

## Kontext und Problemstellung

OpenGewerk liest Kontoauszüge im Format CAMT ein (#333), die jemand vorher bei der Bank heruntergeladen hat. Der nächste Schritt ist, die Umsätze selbst zu holen (#1461). Deutsche Banken und Sparkassen bieten dafür FinTS 3.0 an: Segmente in einem eigenen Textformat, in Base64 über HTTPS, in Dialogen mit Anmeldung, PIN und Freigabe.

Daraus folgt die Frage: Womit spricht OpenGewerk FinTS, und wie weit reicht diese Abhängigkeit in den Code?

## Entscheidungstreiber

- Wer eine Instanz betreibt, soll keinen weiteren Dienst brauchen und keinem Dritten seine Umsätze geben.
- Die Dateien der Bank sollen unverändert ankommen, damit derselbe Leser, dieselben Grenzen und dasselbe Archiv gelten wie beim eingelesenen Kontoauszug.
- PIN und Anmeldename dürfen weder in ein Protokoll noch in eine Fehlermeldung geraten, auch dann nicht, wenn die Bank sie in ihrer Antwort wiederholt.
- Eine falsche PIN soll nie zweimal gesendet werden. Nach wenigen Versuchen sperrt die Bank den Zugang des Betriebs.
- Die Lizenz muss zur AGPL-3.0 passen.
- Was wenig gepflegt ist, muss sich austauschen lassen.

## Betrachtete Optionen

1. `lib-fints` in TypeScript, im Server von OpenGewerk.
2. `hbci4java` als eigener Dienst neben dem Server.
3. FinTS selbst schreiben.
4. Ein Anbieter für Kontoinformationen, der die Umsätze über seine Schnittstelle liefert.

## Entscheidung

Vorgeschlagen: **Option 1**. Option 2 braucht einen weiteren Container mit einer Java-Laufzeit, der die PIN ebenfalls sieht. Option 3 kostet am meisten und bringt die Fehler zurück, die eine Bibliothek schon hinter sich hat. Option 4 gibt die Umsätze des Betriebs an einen Dritten.

- **Genau eine Fassung.** In `packages/server/package.json` steht `1.7.0` ohne `^`. Eine neue Fassung ist eine bewusste Änderung mit einem Blick in den Quelltext und den Tests gegen die Übungsbank.
- **Eine Datei kennt die Bibliothek**, `packages/server/src/bank/fetching/fints.ts`. Hinaus gehen nur die Dateien der Bank oder eine Art von Ausgang mit den Codes der Bank, nie ein Satz der Bank und nie ein Fehler der Bibliothek.
- **OpenGewerk schickt die Nachrichten selbst.** Die Bibliothek schreibt und liest sie, der Weg zur Bank ist eine eigene Klasse auf ihrem `HttpClient`. Die Bibliothek sagt nämlich nicht, ob keine Antwort kam oder eine, die sie nicht lesen konnte, und behält deren Codes für sich. Eingesetzt wird die Klasse an einer Stelle, die die Bibliothek nicht nach außen gibt (`currentDialog`). Das ist nur mit der festen Fassung vertretbar, und Tests werden rot, wenn die Stelle fehlt.
- **Hat die Bank eine PIN abgelehnt oder etwas Unklares dazu geantwortet, geht dieselbe PIN nicht noch einmal hinaus.** Es sperrt ein Code zur PIN irgendwo in der Antwort, auch neben dem Wunsch nach einer Freigabe, und bei der ersten Anmeldung jeder Fehler außer 9075. Die Sammelcodes 9000, 9050 und 9800 zählen neben 9075 nicht. Vorsorglich sperrt eine Antwort mit HTTP 200, die als FinTS-Nachricht beginnt (`HNHBK`) und sich nicht lesen lässt. Eine Webseite, ein HTTP-Fehler ohne Code der Bank oder gar keine Antwort sperrt nicht.
- **Vor dem Senden steht in der Datenbank, dass eine Anmeldung offen ist** (`login_open`), und zwar, bis die Bank die letzte Anmeldung angenommen hat. Stürzt der Server vorher ab oder ist die Datenbank weg, bleibt das stehen, und der Zugang gilt als gesperrt, bis jemand eine PIN speichert.
- **OpenGewerk zählt nach, ob alle Dokumente angekommen sind.** Die Bibliothek liest höchstens 99 je Segment und lässt den Rest ohne Meldung weg, ebenso ein Umsatzsegment in einer Version, die sie nicht kennt. Weicht die Zahl der gelieferten Dokumente von der in der Antwort ab, gilt die Antwort als nicht lesbar, und nichts davon wird übernommen.
- **Umleitungen der Bank auf eine andere Adresse bleiben aus** (`followBankEndpoint`).
- **Der CAMT-Leser bleibt der eigene.** `lib-fints` bringt mit `fast-xml-parser` einen zweiten XML-Leser mit, für den die Grenzen von OpenGewerk nicht gelten. OpenGewerk nimmt nur die unveränderten Bytes und liest sie selbst.

### Konsequenzen

- Gut, weil der Abruf im selben Prozess läuft und niemand außer der Bank beteiligt ist.
- Gut, weil ein abgerufenes Dokument denselben Weg nimmt wie ein hochgeladenes, samt Virenscanner und Archiv.
- Gut, weil sich die Bibliothek ersetzen lässt, ohne dass Route, Tabelle oder Seite davon wissen.
- Schlecht, weil hinter `lib-fints` im Wesentlichen ein Entwickler steht. Hört er auf, muss OpenGewerk die Fassung selbst pflegen oder wechseln.
- Schlecht, weil acht weitere Pakete mitkommen, darunter der zweite XML-Leser, der Antworten der Bank trotzdem zu sehen bekommt.
- Schlecht, weil ein Absturz während der Anmeldung sperrt, obwohl die PIN vielleicht stimmt.
- Schlecht, weil dieselbe PIN mehrfach hinausgeht, wenn die Antwort der Bank nach dem Senden ausbleibt (siehe unten).
- Schlecht, weil eine Installation eine eigene Registrierungsnummer für das Produkt braucht, die es noch nicht gibt.

Die Lizenz LGPL-2.1-or-later erlaubt die Verwendung in einem Programm unter AGPL-3.0. Die Bibliothek wird unverändert und als eigenes Paket geladen.

### Bedingung vor einer echten Bank

Bleibt die Antwort nach dem Senden aus, sperrt nichts, und der nächste Klick meldet sich wieder an. Gemessen mit einer falschen PIN und einer Bank, die zu spät antwortet: drei Klicks, drei Anmeldungen. Eine echte Bank kann den Zugang danach sperren. Bevor OpenGewerk eine echte Bank fragt, muss das gelöst sein. Bis dahin lehnt der Server jede Adresse außer 127.0.0.1 ab, gleich welche Regel ihm gegeben wird. Vorgeschlagen ist, Fehler vor und nach dem Senden zu trennen: Kam keine Verbindung zustande, bleibt ein neuer Klick möglich. War die PIN schon unterwegs, gibt es höchstens einen neuen Versuch, danach ist gesperrt. Dasselbe gilt für HTTP-Fehler ohne Code der Bank (500, 502, 504), für eine Webseite und für eine leere Antwort, auch mit HTTP 200.

Zur selben Bedingung gehört ein zweiter Fall. Die Bank nimmt beide Anmeldungen an, `login_open` wird gelöscht, und erst auf die Umsatzabfrage antwortet sie mit einem Code zur PIN. Nimmt die Datenbank die Sperre in diesem Moment nicht an, steht sie nur im Speicher des Servers. Startet er neu, bevor jemand wieder abruft, ist sie vergessen, und dieselbe PIN geht noch einmal hinaus.

### Bestätigung

Die Tests sprechen über das Netz mit einer Übungsbank, die FinTS eigenständig umsetzt und `lib-fints` nicht verwendet. Sie halten fest, dass die Dateien Byte für Byte ankommen, dass nach einer Ablehnung, die ankommt und sich speichern lässt, keine weitere Anmeldung hinausgeht, und dass die PIN in keiner Antwort, keinem Protokoll und keiner Zeile der Datenbank steht. Eine echte Bank hat noch niemand gefragt.

## Mehr Informationen

Quelltext der Bibliothek: <https://github.com/robocode13/lib-fints>. In einer Installation ist der Abruf noch nicht erreichbar; Einrichtung des Zugangs und Freigabe in der App der Bank folgen mit #1462.
