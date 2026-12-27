# Fietselfstedentocht-dashboard

Cloudflare Worker met trainingsdashboard voor de Fietselfstedentocht 2027
(235 km op 17 mei 2027, streef: gemiddeld 28 km/u).

Live op: https://trainingsplan.ronaldcolijn.workers.dev

## Wat doet de Worker

- Dashboard met cijfers, trends en categorieblokken: training, conditie,
  gewicht en slaap (elk met eigen grafiek).
- AI-coach (Mistral) die per categorie feedback geeft plus een
  aanbeveling voor de komende week.
- Strava-synchronisatie (OAuth, dagelijkse cron om 02:00 UTC).
- Optionele Garmin-koppeling (slaap + gewicht ophalen; geen officiële
  Garmin-API voor particulieren, gebruikte route kan breken).
- Trainingsplan, gewicht en slaap handmatig invoerbaar.
- Logo uploadbaar vanaf het dashboard (opgeslagen in D1).

## Bestanden

- `index.js` — de volledige Worker (server + dashboard + client-script).
- `wrangler.jsonc` — Cloudflare-configuratie (naam, D1-binding, cron).
- `schema.sql` — D1-tabellen ter referentie; de Worker maakt ze zelf aan.

## Deploy

De repo is gekoppeld aan Cloudflare Workers Builds: elke push naar `main`
wordt automatisch gedeployd. Secrets (STRAVA_CLIENT_ID,
STRAVA_CLIENT_SECRET, MISTRAL_API_KEY) staan in het dashboard van
Cloudflare en zitten niet in deze repo.
