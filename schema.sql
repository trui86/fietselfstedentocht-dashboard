-- Fietselfstedentocht-dashboard — D1-schema (referentie)
-- De Worker maakt deze tabellen zelf automatisch aan (CREATE TABLE IF NOT EXISTS),
-- dit bestand dient alleen als documentatie.

CREATE TABLE IF NOT EXISTS activities (
  id INTEGER PRIMARY KEY,
  datum_lokaal TEXT,
  naam TEXT,
  sporttype TEXT,
  afstand_km REAL,
  fietstijd_uur REAL,
  gem_watt REAL,
  gem_hartslag REAL,
  hoogtemeters REAL,
  snelheid_km_u REAL,
  woonwerk INTEGER DEFAULT 0,
  genegeerd INTEGER DEFAULT 0,
  notitie TEXT DEFAULT '',
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS plan (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  datum TEXT,
  omschrijving TEXT,
  type TEXT,
  geplande_km REAL,
  geplande_uur REAL,
  opmerking TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS gewicht (
  datum TEXT PRIMARY KEY,
  gewicht_kg REAL,
  notitie TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS slaap (
  datum TEXT PRIMARY KEY,
  uren REAL,
  bedtijd TEXT,
  notitie TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS strava_tokens (
  athlete_id INTEGER PRIMARY KEY,
  access_token TEXT,
  refresh_token TEXT,
  expires_at INTEGER
);

CREATE TABLE IF NOT EXISTS garmin_tokens (
  email TEXT PRIMARY KEY,
  di_token TEXT,
  di_refresh_token TEXT,
  di_client_id TEXT,
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS logo (
  id INTEGER PRIMARY KEY,
  mime TEXT,
  data TEXT
);
