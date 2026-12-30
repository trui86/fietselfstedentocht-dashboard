# Fietselfstedentocht-dashboard

Cloudflare Worker met trainingsdashboard voor de Fietselfstedentocht 2027
(235 km op 17 mei 2027, streef: gemiddeld 28 km/u).

Live op: https://trainingsplan.ronaldcolijn.workers.dev

## Wat doet de Worker

- Dashboard met cijfers, trends en categorieblokken: training, conditie,
  gewicht en slaap (elk met eigen grafiek).
- Doelradar direct onder de navigatie: één oogopslag hoe je op koers ligt
  (punt in het midden = op koers, aan de rand = ver van het doel).
- AI-coach (Mistral) als persoonlijke trainer: vaste trainingsprincipes
  (polarisatie, overload, voeding, slaap, herstel), per categorie een
  analyse met koers-badge en een concrete actie.
- Dagelijkse coachanalyse om 21:00 Nederlandse tijd (terugblik op vandaag +
  advies voor morgen), automatisch per mail naar de ingestelde adressen
  (Resend). Adressen zijn instelbaar op het dashboard (sectie Coach-e-mail).
- Het meest recente dagadvies staat automatisch op het dashboard.
- Strava-synchronisatie (OAuth, dagelijkse cron om 02:00 UTC en vóór de
  avondcoach; handmatig via het sync-pictogram in de navigatie).
- Optionele Garmin-koppeling (slaap + gewicht ophalen; geen officiële
  Garmin-API voor particulieren, gebruikte route kan breken).
- Trainingsplan, gewicht en slaap handmatig invoerbaar.
- Logo uploadbaar vanaf het dashboard (opgeslagen in D1).

## Crons

- `0 2 * * *` — Strava- en Garmin-sync (nachtelijk).
- `0 19 * * *` en `0 20 * * *` — de worker controleert of het 21:00 is
  in Europe/Amsterdam (zomer- respectievelijk wintertijd) en draait dan de
  coachanalyse + mail.

## Bestanden

- `index.js` — de volledige Worker (server + dashboard + client-script).
- `wrangler.jsonc` — Cloudflare-configuratie (naam, D1-binding, crons).
- `schema.sql` — D1-tabellen ter referentie; de Worker maakt ze zelf aan.

## Deploy

De repo is gekoppeld aan Cloudflare Workers Builds: elke push naar `main`
wordt automatisch gedeployd. Secrets (STRAVA_CLIENT_ID,
STRAVA_CLIENT_SECRET, MISTRAL_API_KEY, RESEND_API_KEY en optioneel
COACH_MAIL_FROM) staan in het dashboard van Cloudflare en zitten niet in
deze repo. Zonder eigen geverifieerd domein verstuurt Resend alleen vanaf
onboarding@resend.dev naar het eigen accountadres; met een geverifieerd
domein (COACH_MAIL_FROM, bijv. coach@jouwdomein.nl) gaat alles naar
willekeurige adressen.

## v17 - Voedingsregistratie (29 december 2026)

- Nieuwe pagina op /voeding, direct bereikbaar via de navigatie bovenaan (Dashboard | Voeding | Coach).
- Barcodescanner in de browser (BarcodeDetector op Android/Chrome, html5-qrcode via CDN als fallback op iPhone/Safari), plus handmatige EAN-invoer.
- Productenlookup op EAN via Open Food Facts (per 100 g-waarden), resultaat wordt gecached in D1-tabel producten.
- Vrije tekst ("boterham met kaas") wordt door mistral-small-latest geschat op basis van Nederlandse porties (endpoint /api/voeding/schat).
- Nieuwe D1-tabellen voeding en producten (worden automatisch aangemaakt door ensureSchema).
- Dagtotalen (kcal, eiwit, koolhydraten, vet) per geselecteerde datum, daglijst met verwijderen, en kcal/eiwit-balken van de laatste 7 dagen.
- De dagelijkse coach (21:00) krijgt nu de geregistreerde voeding van de laatste 3 dagen mee in zijn context.

## v19 - Pictogrammen in de navigatie + doelradar (30 december 2026)

- De tekstknoppen bovenaan zijn vervangen door pictogrammen met tooltip:
  Dashboard (grafieksymbool), Voeding (boterham + glas water), Beheer
  (tandwiel), Uitloggen (pijl uit blok).
- Nieuw sync-pictogram bovenaan (rondgaande sync-pijlen) dat direct een
  Strava-synchronisatie start; tijdens de sync draait het icoon rond.
  De oude losse "Strava nu synchroniseren"-knop op het dashboard is komen te
  vervallen. Gastgebruikers zien het sync-pictogram niet (sync is alleen
  voor de hoofdtoegangscode).
- Nieuw doelradar-blok direct onder de navigatie op het dashboard: een
  radardiagram met het doel in het midden. Hoe dichter een punt bij het
  midden ligt, hoe beter je op koers zit; een slechte score staat aan de
  buitenkant. Assen (meetbare onderdelen van de pagina): Training (week-km
  t.o.v. schema), Snelheid (gem. 30 dagen t.o.v. 28 km/u), Lange rit (langste
  rit t.o.v. verwachte tussenstand richting 235 km), Gewicht (voortgang van
  97 kg richting 89 kg) en Slaap (gem. 7 nachten t.o.v. 7,5 uur). Per as
  staat de actuele waarde naast het diagram; zonder data ligt de as op de
  rand ("geen data").

## Versie 21: tellerpagina + opgeschoonde hoofdpagina (30 december 2026)
- Commit op main (index.js); auto-deploy via Cloudflare Workers Builds.
- Hoofdpagina: KPI-rij (totaal gereden, ritten, fietstijd, gem. snelheid) verwijderd; trends herleid tot alleen "Deze maand"; de weekdelta (pijl ▲/▼) staat nu als trendpijl binnen het Trainingsblok bij "deze week".
- Nieuwe pagina /teller (nav-icoon tussen Dashboard en Voeding, ook zichtbaar voor gastcode): vier oranje tellerblokken (Totaal gereden, Fietstijd, Ritten, Afgelopen jaar) met mechanische odometers: cijferstrips 0-9 die van 0 naar de stand doorrollen (tijdens de overgang half oud/half nieuw cijfer in beeld), decimalen als statisch cijfer achter de komma, ritten als 3-cijferige teller (037).
- Client-init per pagina nu expliciet: beheer / teller / overige (inzicht); voeding loopt niet meer door de dashboard-init (eerdere latente crash-gevoeligheid weg).
