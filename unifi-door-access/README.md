# UniFi dørtilgang for Homey

Lås opp **hvilken som helst lås i Homey** (Ajax, Yale, andre) med ansiktsgjenkjenning fra **UniFi Protect
Alarm Manager** og fingeravtrykk/NFC fra **UniFi Access** – uten Flow.

## Oppsett
1. Installer appen (fra denne mappen):
   ```bash
   cd unifi-door-access
   npm install
   homey app install      # eller: homey app publish
   ```
   Appen ber om tilgang til Homeys API, slik at den kan styre låser fra andre apper.
2. Homey → Apper → UniFi dørtilgang → **Konfigurer app** → **Ny regel**:
   - **Person** og **metode** (ansikt, fingeravtrykk, NFC, PIN)
   - **Dører** som skal låses opp (én eller flere). Låsmoduler som vises som bryter/relé står i egen gruppe.
   - **Ukedager** regelen gjelder
   - **Av i tidsrom**, f.eks. 23:00–07:00 (Homeys tidssone)
   - **Bare når personen er hjemme**: Homey-brukerens tilstedeværelse, eller en bryter per person
3. Kopier regelens adresse inn i UniFi Protect → Alarm Manager → Action **Webhook** (POST).

## Tilgangslogg (også for Home Assistant)
Legg til enheten **Tilgangslogg**: Homey → + → Ny enhet → UniFi dørtilgang → Tilgangslogg. Den viser
**Låst opp av**, **Metode**, **Dør**, **Tidspunkt**, **Siste opplåsing** (alt i ett) og **Siste hendelse**
(også ignorerte forsøk, med årsak). Feltene er tekst, så integrasjoner som speiler Homey-enheter til Home
Assistant ser dem som sensorer, og Home Assistant lagrer historikken.

## Sikkerhet
- Hver regel har sin egen hemmelige nøkkel i adressen. Slett regelen for å trekke den tilbake.
- Låser ikke opp hvis UniFi oppgir en annen person enn regelen, et avvist forsøk (`BLOCKED`), utenfor valgte
  ukedager, i pausetidsrommet, når personen er borte (eller tilstedeværelsen ikke kan leses), eller for gjentak
  innen 30 sekunder.
- Flow-kort: «UniFi-hendelse mottatt» (alle webhooks, med utfall) og «Dør låst opp av regel».
