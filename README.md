# Fietselfstedentocht-dashboard

Cloudflare Worker met trainingsdashboard voor de Fietselfstedentocht 2027
(235 km op 17 mei 2027, streef: gemiddeld 28 km/u).

Live op: https://trainingsplan.ronaldcolijn.workers.dev

## Wat doet de Worker

- Dashboard met cijfers, trends en categorieblokken: training, conditie,
  gewicht en slaap (elk met eigen grafiek).
- AI-coach (Mistral) als persoonlijke trainer: vaste trainingsprincipes
  (polarisatie, overload, voeding, slaap, herstel), per categorie een
  analyse met koers-badge en een concrete actie.
- Dagelijkse coachanalyse om 21:00 Nederlandse tijd (terugblik op vandaag +
  advies voor morgen), automatisch per mail naar de ingestelde adressen
  (Resend). Adressen zijn instelbaar op het dashboard (sectie Coach-e-mail).
- Het meest recente dagadvies staat automatisch op het dashboard.
- Strava-synchronisatie (OAuth, dagelijkse cron om 02:00 UTC en vóór de
  avondcoach).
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
