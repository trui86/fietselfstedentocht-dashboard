// gewicht, slaap), AI-coach, Strava-sync en opgevouwen detaillijsten.

// ---------- Database-schema (wordt automatisch aangemaakt/controleerd) ----------

let SCHEMA_KLAAR = false;

async function ensureSchema(env) {
  if (SCHEMA_KLAAR) return;
  const stmts = [
    'CREATE TABLE IF NOT EXISTS activities (id INTEGER PRIMARY KEY, datum_lokaal TEXT, naam TEXT, sporttype TEXT, ' +
    'afstand_km REAL, fietstijd_uur REAL, gem_watt REAL, gem_hartslag REAL, hoogtemeters REAL, snelheid_km_u REAL, ' +
    'woonwerk INTEGER DEFAULT 0, genegeerd INTEGER DEFAULT 0, notitie TEXT DEFAULT \'\', updated_at TEXT)',
    'CREATE TABLE IF NOT EXISTS plan (id INTEGER PRIMARY KEY AUTOINCREMENT, datum TEXT, omschrijving TEXT, ' +
    'type TEXT, geplande_km REAL, geplande_uur REAL, opmerking TEXT DEFAULT \'\')',
    'CREATE TABLE IF NOT EXISTS gewicht (datum TEXT PRIMARY KEY, gewicht_kg REAL, notitie TEXT DEFAULT \'\')',
    'CREATE TABLE IF NOT EXISTS slaap (datum TEXT PRIMARY KEY, uren REAL, bedtijd TEXT, notitie TEXT DEFAULT \'\')',
    'CREATE TABLE IF NOT EXISTS strava_tokens (athlete_id INTEGER PRIMARY KEY, access_token TEXT, refresh_token TEXT, expires_at INTEGER)',
    'CREATE TABLE IF NOT EXISTS garmin_tokens (email TEXT PRIMARY KEY, di_token TEXT, di_refresh_token TEXT, di_client_id TEXT, updated_at TEXT)',
    'CREATE TABLE IF NOT EXISTS logo (id INTEGER PRIMARY KEY, mime TEXT, data TEXT)',
    'CREATE TABLE IF NOT EXISTS coach_advies (datum TEXT PRIMARY KEY, samenvatting TEXT, blokken TEXT, slot TEXT, quote TEXT, created_at TEXT)',
    'CREATE TABLE IF NOT EXISTS instellingen (key TEXT PRIMARY KEY, waarde TEXT)'
,
    'CREATE TABLE IF NOT EXISTS voeding (id INTEGER PRIMARY KEY AUTOINCREMENT, datum TEXT, tijdstip TEXT, ' +
    'omschrijving TEXT, bron TEXT DEFAULT \'handmatig\', ean TEXT DEFAULT \'\', portie TEXT DEFAULT \'\', ' +
    'kcal REAL DEFAULT 0, eiwit REAL DEFAULT 0, koolhydraten REAL DEFAULT 0, vet REAL DEFAULT 0, vezels REAL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS producten (ean TEXT PRIMARY KEY, naam TEXT, merk TEXT, portie TEXT, portie_g REAL, ' +
    'kcal100 REAL, eiwit100 REAL, koolhydraten100 REAL, vet100 REAL, vezels100 REAL, bron TEXT, updated_at TEXT)'
  ];
  try {
    await env.DB.batch(stmts.map(function(q) { return env.DB.prepare(q); }));
    try { await env.DB.prepare('ALTER TABLE coach_advies ADD COLUMN quote TEXT').run(); } catch (e2) { /* kolom bestaat al */ }
    SCHEMA_KLAAR = true;
  } catch (e) { /* volgende request probeert opnieuw */ }
}

// ---------- Fitdays-import: .xlsx (zip + XML) in de Worker zelf uitlezen ----------

async function zipBestand(buf, naam) {
  const b = new Uint8Array(buf);
  const dv = function (o) { return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000; };
  let eocd = -1;
  for (let i = b.length - 22; i >= 0 && i >= b.length - 66000; i--) {
    if (b[i] === 0x50 && b[i + 1] === 0x4b && b[i + 2] === 0x05 && b[i + 3] === 0x06) { eocd = i; break; }
  }
  if (eocd < 0) return null;
  const n = b[eocd + 10] | (b[eocd + 11] << 8);
  let p = dv(eocd + 16);
  for (let i = 0; i < n; i++) {
    if (dv(p) !== 0x02014b50) return null;
    const meth = b[p + 10] | (b[p + 11] << 8);
    const csize = dv(p + 20);
    const naamLen = b[p + 28] | (b[p + 29] << 8);
    const extraLen = b[p + 30] | (b[p + 31] << 8);
    const commLen = b[p + 32] | (b[p + 33] << 8);
    const lho = dv(p + 42);
    const dezeNaam = new TextDecoder().decode(b.slice(p + 46, p + 46 + naamLen));
    if (dezeNaam === naam) {
      const lNaam = b[lho + 26] | (b[lho + 27] << 8);
      const lExtra = b[lho + 28] | (b[lho + 29] << 8);
      const start = lho + 30 + lNaam + lExtra;
      const data = b.slice(start, start + csize);
      if (meth === 0) return data; // niet gecomprimeerd
      const uit = await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer();
      return new Uint8Array(uit);
    }
    p += 46 + naamLen + extraLen + commLen;
  }
  return null;
}

function parseSharedStrings(xml) {
  const lijst = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = siRe.exec(xml))) {
    let s = '';
    const tRe = /<t[^>]*>([\s\S]*?)<\/t>/g;
    let t;
    while ((t = tRe.exec(m[1]))) s += t[1];
    lijst.push(s);
  }
  return lijst;
}

function celWaarde(celXml) {
  const vm = celXml.match(/<v>([\s\S]*?)<\/v>/);
  if (vm) return vm[1];
  const im = celXml.match(/<is>[\s\S]*?<t[^>]*>([\s\S]*?)<\/t>/);
  if (im) return im[1];
  const sm = celXml.match(/<t[^>]*>([\s\S]*?)<\/t>/);
  if (sm) return sm[1];
  return '';
}

function sheetRijen(xml, shared) {
  const rijen = [];
  const rowRe = /<row[^>]*>([\s\S]*?)<\/row>/g;
  let rm;
  while ((rm = rowRe.exec(xml))) {
    const rij = {};
    const celRe = /<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cm;
    while ((cm = celRe.exec(rm[1]))) {
      const rRef = cm[1].match(/r="([A-Z]+)\d+"/);
      if (!rRef) continue;
      const t = (cm[1].match(/ t="([^"]+)"/) || [])[1];
      let waarde = celWaarde(cm[2] || '');
      if (t === 's') waarde = shared[Number(waarde)] || '';
      rij[rRef[1]] = waarde;
    }
    rijen.push(rij);
  }
  return rijen;
}

// ---------- Strava helpers ----------

async function getAccessToken(env, db) {
  const row = await db.prepare('SELECT * FROM strava_tokens').first();
  if (!row) return null;
  if (row.expires_at && row.expires_at > Math.floor(Date.now()/1000) + 60) return row.access_token;
  const res = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      client_id: env.STRAVA_CLIENT_ID,
      client_secret: env.STRAVA_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: row.refresh_token
    })
  });
  if (!res.ok) throw new Error('Strava token refresh mislukt: ' + res.status);
  const t = await res.json();
  await db.prepare('UPDATE strava_tokens SET access_token=?, refresh_token=?, expires_at=? WHERE athlete_id=?')
    .bind(t.access_token, t.refresh_token, t.expires_at, row.athlete_id).run();
  return t.access_token;
}

async function fetchAllActivities(token, sinceEpoch) {
  const acts = [];
  let page = 1;
  while (true) {
    const url = 'https://www.strava.com/api/v3/athlete/activities?after=' + Math.floor(sinceEpoch) + '&per_page=200&page=' + page;
    const res = await fetch(url, {headers: {Authorization: 'Bearer ' + token}});
    if (!res.ok) throw new Error('Strava activities mislukt: ' + res.status);
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    acts.push(...batch);
    if (batch.length < 200) break;
    page++;
  }
  return acts;
}

async function syncStrava(env) {
  const db = env.DB;
  let token = null;
  try { token = await getAccessToken(env, db); }
  catch (e) { return {ok: false, melding: 'Strava-token vernieuwen mislukt: ' + (e && e.message ? e.message : String(e))}; }
  if (!token) return {ok: false, melding: 'Nog geen Strava-verbinding. Open /auth om te koppelen.'};
  // Sync vanaf 1 januari 2026; zet dit aan naar eigen voorkeur.
  const sinceEpoch = Date.UTC(2026, 0, 1) / 1000;
  let acts = [];
  try {
    acts = (await fetchAllActivities(token, sinceEpoch))
      .filter(a => a.sport_type === 'Ride' || a.sport_type === 'VirtualRide' || a.type === 'Ride' || a.type === 'VirtualRide');
  } catch (e) { return {ok: false, melding: 'Strava-activiteiten ophalen mislukt: ' + (e && e.message ? e.message : String(e))}; }
  const fouten = [];
  for (const a of acts) {
    const duur = (a.moving_time || 0) / 3600;
    const afstand = (a.distance || 0) / 1000;
    try {
      await db.prepare(
      'INSERT INTO activities (id, datum_lokaal, naam, sporttype, afstand_km, fietstijd_uur, ' +
      'gem_watt, gem_hartslag, hoogtemeters, snelheid_km_u, woonwerk, updated_at) ' +
      'VALUES (?,?,?,?,?,?,?,?,?,?,0,datetime(\'now\')) ' +
      'ON CONFLICT(id) DO UPDATE SET ' +
      'datum_lokaal=excluded.datum_lokaal, naam=excluded.naam, sporttype=excluded.sporttype, ' +
      'afstand_km=excluded.afstand_km, fietstijd_uur=excluded.fietstijd_uur, ' +
      'gem_watt=excluded.gem_watt, gem_hartslag=excluded.gem_hartslag, ' +
      'hoogtemeters=excluded.hoogtemeters, snelheid_km_u=excluded.snelheid_km_u, ' +
      'updated_at=datetime(\'now\')'
    ).bind(
      a.id, a.start_date_local ? a.start_date_local.slice(0,10) : null, a.name,
      a.sport_type || a.type, afstand, duur,
      a.average_watts ?? null, a.average_heartrate ?? null,
      a.total_elevation_gain ?? null,
      duur > 0 ? afstand / duur : null
    ).run();
    } catch (e) {
      fouten.push((a.start_date_local ? a.start_date_local.slice(0,10) : String(a.id)) + ' ' + (a.name || '') + ': ' + (e && e.message ? e.message : String(e)));
    }
  }
  return {ok: true, aantal: acts.length, fouten};
}



// ---------- Garmin Connect (officieuze koppeling) ----------

const GARMIN_SSO = 'https://sso.garmin.com';
const GARMIN_IOS_SERVICE = 'https://mobile.integration.garmin.com/gcm/ios';
const GARMIN_IOS_CLIENT = 'GCM_IOS_DARK';
const GARMIN_IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148';
const GARMIN_DI_URL = 'https://diauth.garmin.com/di-oauth2-service/oauth/token';
const GARMIN_DI_GRANT = 'https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket';
const GARMIN_DI_CLIENTS = ['GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2', 'GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4', 'GARMIN_CONNECT_MOBILE_ANDROID_DI', 'GARMIN_CONNECT_MOBILE_IOS_DI'];
const GARMIN_API_UA = 'GCM-Android-5.23';

function garminWacht(ms) { return new Promise(function(r) { setTimeout(r, ms); }); }

function garminCookies(res) {
  let lijst = [];
  try { lijst = res.headers.getSetCookie ? res.headers.getSetCookie() : []; } catch (e) { lijst = []; }
  if (!lijst.length) { const c = res.headers.get('set-cookie'); if (c) lijst = c.split(/,(?=[^;]+=)/); }
  return lijst.map(function(c) { return c.split(';')[0]; }).join('; ');
}

async function garminLogin(env, email, wachtwoord) {
  const signinUrl = GARMIN_SSO + '/mobile/sso/en_US/sign-in?clientId=' + GARMIN_IOS_CLIENT + '&service=' + encodeURIComponent(GARMIN_IOS_SERVICE);
  const page = await fetch(signinUrl, { headers: {
    'User-Agent': GARMIN_IOS_UA,
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'Accept-Language': 'en-US,en;q=0.9'
  }});
  if (page.status === 403) return {ok: false, melding: 'Garmin blokkeerde de inlogpagina (403, anti-bot). Probeer het over een uur opnieuw.'};
  if (page.status === 429) return {ok: false, melding: 'Garmin tempo-limiet (429). Wacht 10 minuten en probeer opnieuw.'};
  const cookie = garminCookies(page);
  await garminWacht(3000);
  const res = await fetch(GARMIN_SSO + '/mobile/api/login?clientId=' + GARMIN_IOS_CLIENT + '&locale=en-US&service=' + encodeURIComponent(GARMIN_IOS_SERVICE), {
    method: 'POST',
    headers: {
      'User-Agent': GARMIN_IOS_UA,
      'Accept': 'application/json, text/plain, */*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Content-Type': 'application/json',
      'Origin': GARMIN_SSO,
      'Referer': signinUrl,
      'Cookie': cookie
    },
    body: JSON.stringify({ username: email, password: wachtwoord, rememberMe: true, captchaToken: '' })
  });
  if (res.status === 403) return {ok: false, melding: 'Garmin blokkeerde de login (403, anti-bot). Stuur me dit nummer even, dan kijken we verder.'};
  if (res.status === 429) return {ok: false, melding: 'Garmin tempo-limiet (429). Wacht 10 minuten en probeer opnieuw.'};
  let data = null;
  try { data = await res.json(); } catch (e) { return {ok: false, melding: 'Onverwacht antwoord van Garmin (HTTP ' + res.status + ').'}; }
  const type = data && data.responseStatus ? data.responseStatus.type : null;
  if (type === 'MFA_REQUIRED') return {ok: false, melding: 'Je Garmin-account heeft tweestapsverificatie aanstaan. Stuur me even een bericht, dan voeg ik de code-stap toe.'};
  if (type === 'INVALID_USERNAME_PASSWORD') return {ok: false, melding: 'E-mailadres of wachtwoord onjuist.'};
  if (type !== 'SUCCESSFUL' || !data.serviceTicketId) return {ok: false, melding: 'Inloggen mislukt (' + (type || 'HTTP ' + res.status) + '). Stuur me dit even door.'};

  let laatste = null;
  for (const cid of GARMIN_DI_CLIENTS) {
    const r = await fetch(GARMIN_DI_URL, {
      method: 'POST',
      headers: {
        'User-Agent': GARMIN_API_UA,
        'Authorization': 'Basic ' + btoa(cid + ':'),
        'Accept': 'application/json,text/html;q=0.9,*/*;q=0.8',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cache-Control': 'no-cache'
      },
      body: 'client_id=' + encodeURIComponent(cid) + '&service_ticket=' + encodeURIComponent(data.serviceTicketId) +
            '&grant_type=' + encodeURIComponent(GARMIN_DI_GRANT) + '&service_url=' + encodeURIComponent(GARMIN_IOS_SERVICE)
    });
    laatste = r.status;
    if (r.ok) {
      const t = await r.json().catch(function() { return null; });
      if (t && t.access_token) {
        await env.DB.prepare(
          'INSERT INTO garmin_tokens (email, di_token, di_refresh_token, di_client_id, updated_at) VALUES (?,?,?,?,datetime(\'now\')) ' +
          'ON CONFLICT(email) DO UPDATE SET di_token=excluded.di_token, di_refresh_token=excluded.di_refresh_token, ' +
          'di_client_id=excluded.di_client_id, updated_at=datetime(\'now\')'
        ).bind(email, t.access_token, t.refresh_token || '', cid).run();
        return {ok: true};
      }
    }
  }
  return {ok: false, melding: 'Login gelukt, maar de token-uitwisseling mislukte (HTTP ' + laatste + '). Stuur me dit nummer even.'};
}

async function garminVervers(env, row) {
  if (!row.di_refresh_token) return false;
  const r = await fetch(GARMIN_DI_URL, {
    method: 'POST',
    headers: {
      'User-Agent': GARMIN_API_UA,
      'Authorization': 'Basic ' + btoa(row.di_client_id + ':'),
      'Accept': 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: 'grant_type=refresh_token&client_id=' + encodeURIComponent(row.di_client_id) + '&refresh_token=' + encodeURIComponent(row.di_refresh_token)
  });
  if (!r.ok) return false;
  const t = await r.json().catch(function() { return null; });
  if (!t || !t.access_token) return false;
  await env.DB.prepare('UPDATE garmin_tokens SET di_token=?, di_refresh_token=? WHERE email=?')
    .bind(t.access_token, t.refresh_token || row.di_refresh_token, row.email).run();
  return true;
}

async function garminApiGet(env, path, opnieuw) {
  let row = null;
  try { row = await env.DB.prepare('SELECT * FROM garmin_tokens LIMIT 1').first(); } catch (e) { return {ok: false, melding: 'Garmin-tabel bestaat nog niet. Draai eerst de CREATE TABLE in de D1-console.'}; }
  if (!row) return {ok: false, melding: 'Garmin nog niet gekoppeld.'};
  const res = await fetch('https://connectapi.garmin.com' + path, { headers: {
    'User-Agent': GARMIN_API_UA,
    'Authorization': 'Bearer ' + row.di_token,
    'Accept': 'application/json',
    'Accept-Language': 'en-US,en;q=0.9'
  }});
  if (res.status === 401 && !opnieuw) {
    if (await garminVervers(env, row)) return garminApiGet(env, path, true);
  }
  if (!res.ok) return {ok: false, melding: 'Garmin API HTTP ' + res.status + ' voor ' + path};
  return {ok: true, data: await res.json().catch(function() { return null; })};
}

function garminZoek(obj, key) {
  if (!obj || typeof obj !== 'object') return null;
  if (key in obj) return obj[key];
  for (const k of Object.keys(obj)) {
    const v = garminZoek(obj[k], key);
    if (v != null) return v;
  }
  return null;
}

async function syncGarmin(env) {
  const dagen = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    dagen.push(d.toISOString().slice(0, 10));
  }
  let slaapN = 0, gewichtN = 0, fouten = [];
  for (const dag of dagen) {
    const sl = await garminApiGet(env, '/wellness-service/sleep/daily/' + dag);
    if (sl.ok && sl.data) {
      const sec = garminZoek(sl.data, 'sleepTimeSeconds');
      if (sec > 0) {
        const uren = Math.round(sec / 360) / 10;
        const startMs = garminZoek(sl.data, 'sleepStartTimestampGMT');
        let bedtijd = '';
        if (startMs) {
          try { bedtijd = new Intl.DateTimeFormat('nl-NL', {hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam'}).format(new Date(startMs)); } catch (e) { bedtijd = ''; }
        }
        await env.DB.prepare(
          'INSERT INTO slaap (datum, uren, bedtijd, notitie) VALUES (?,?,?,\'Garmin-sync\') ' +
          'ON CONFLICT(datum) DO UPDATE SET uren=excluded.uren, bedtijd=excluded.bedtijd, notitie=\'Garmin-sync\' ' +
          'WHERE slaap.notitie LIKE \'Garmin%\''
        ).bind(dag, uren, bedtijd).run();
        slaapN++;
      }
    } else if (!sl.ok) {
      fouten.push('slaap ' + dag.slice(5) + ': ' + sl.melding);
    }
  }
  const gw = await garminApiGet(env, '/weight-service/weight/dateRange?startDate=' + dagen[0] + '&endDate=' + dagen[6]);
  if (gw.ok && gw.data) {
    const lijst = garminZoek(gw.data, 'dailyWeightSummaries') || [];
    for (const s of (Array.isArray(lijst) ? lijst : [])) {
      const datum = s.calendarDate || s.date;
      const kg = s.weight != null ? s.weight : garminZoek(s, 'weight');
      if (datum && kg) {
        await env.DB.prepare(
          'INSERT INTO gewicht (datum, gewicht_kg, notitie) VALUES (?,?,\'Garmin-sync\') ' +
          'ON CONFLICT(datum) DO UPDATE SET gewicht_kg=excluded.gewicht_kg, notitie=\'Garmin-sync\' ' +
          'WHERE gewicht.notitie LIKE \'Garmin%\''
        ).bind(datum, kg).run();
        gewichtN++;
      }
    }
  } else if (!gw.ok) {
    fouten.push('gewicht: ' + gw.melding);
  }
  return {ok: slaapN > 0 || gewichtN > 0, slaap: slaapN, gewicht: gewichtN, melding: fouten.join(' | ').slice(0, 300)};
}

// ---------- Toegangscodes ----------
// Twee codes: de hoofdcodes (secret WACHTWOORD, standaard '1010') geeft volledige
// toegang; de gastcode (secret GASTCODE, standaard '0000') geeft alleen-lezen toegang
// zonder gewichtsgegevens. De cookie fietstoken bevat een SHA-256-hash van de code.

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(d), function(b) { return b.toString(16).padStart(2, '0'); }).join('');
}

async function toegang(request, env) {
  const c = request.headers.get('Cookie') || '';
  const m = c.match(/(?:^|;\s*)fietstoken=([^;]+)/);
  if (!m) return null;
  const t = decodeURIComponent(m[1]);
  if (t === await sha256hex('fietselfstedentocht2027:' + (env.WACHTWOORD || '1010').trim())) return 'vol';
  if (t === await sha256hex('fietselfstedentocht2027:' + (env.GASTCODE || '0000').trim())) return 'gast';
  return null;
}

function cookieHeader(hash) {
  return 'fietstoken=' + encodeURIComponent(hash) + '; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax';
}

function loginPagina(fout) {
  const html = [
    '<!DOCTYPE html><html lang="nl"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<title>Fietselfstedentocht 2027</title>',
    '<link rel="icon" href="/logo.jpg">',
    '<style>',
    'body{font-family:-apple-system,system-ui,sans-serif;margin:0;background:#0f172a;color:#fff;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}',
    '.kaart{background:#fff;color:#1e293b;border-radius:16px;padding:28px;width:100%;max-width:340px;box-shadow:0 10px 40px rgba(0,0,0,.4);text-align:center}',
    'img{width:64px;height:64px;border-radius:14px;object-fit:cover;margin-bottom:12px}',
    'h1{font-size:18px;margin:0 0 4px}',
    'p{font-size:13px;color:#64748b;margin:0 0 16px}',
    'input{width:100%;padding:12px;border:1px solid #cbd5e1;border-radius:10px;font-size:16px;text-align:center;letter-spacing:.2em;margin-bottom:12px;box-sizing:border-box}',
    'button{width:100%;padding:12px;border:none;border-radius:10px;background:#0f172a;color:#fff;font-size:15px;font-weight:700;cursor:pointer}',
    '.fout{color:#dc2626;font-size:13px;margin-bottom:10px;display:' + (fout ? 'block' : 'none') + '}',
    '</style></head><body>',
    '<div class="kaart">',
    '<img src="/logo.jpg" alt="Logo">',
    '<h1>Fietselfstedentocht 2027</h1>',
    '<p>Vul je toegangscode in</p>',
    '<div class="fout">Onjuiste code, probeer het opnieuw.</div>',
    '<form method="post" action="/login">',
    '<input type="password" name="code" inputmode="numeric" autocomplete="off" placeholder="code" autofocus>',
    '<button type="submit">Inloggen</button>',
    '</form>',
    '</div></body></html>'
  ].join('');
  return new Response(html, {headers: {'Content-Type': 'text/html; charset=utf-8'}});
}

async function handleLogin(request, env) {
  if (request.method === 'POST') {
    const body = await request.text();
    const code = (new URLSearchParams(body).get('code') || '').trim();
    const hoofdcodes = (env.WACHTWOORD || '1010').trim();
    const gastcode = (env.GASTCODE || '0000').trim();
    if (code && (code === hoofdcodes || code === gastcode)) {
      const hash = await sha256hex('fietselfstedentocht2027:' + code);
      return new Response(null, {status: 302, headers: {'Location': '/', 'Set-Cookie': cookieHeader(hash)}});
    }
    return loginPagina(true);
  }
  return loginPagina(false);
}



async function handleApi(request, env, url, niveau) {
  const db = env.DB;
  const path = url.pathname;
  const gast = niveau === 'gast';

  // De gastcode is alleen-lezen
  if (gast && request.method !== 'GET') {
    return json({ok: false, melding: 'Met deze code kun je alleen kijken.'}, 403);
  }

  if (path === '/api/dashboard') {
    const tot = await db.prepare(
      'SELECT COUNT(*) aantal, COALESCE(SUM(afstand_km),0) km, COALESCE(SUM(fietstijd_uur),0) uur ' +
      'FROM activities WHERE genegeerd=0'
    ).first();
    const per = (van, totD) => db.prepare(
      'SELECT COUNT(*) aantal, COALESCE(SUM(afstand_km),0) km, COALESCE(SUM(fietstijd_uur),0) uur ' +
      'FROM activities WHERE genegeerd=0 AND datum_lokaal >= date(\'now\',' + van + ') AND datum_lokaal < date(\'now\',' + totD + ')'
    ).first();
    const week = await per('\'-6 day\'', '\'+1 day\'');
    const vweek = await per('\'-13 day\'', '\'-6 day\'');
    const maand = await per('\'-29 day\'', '\'+1 day\'');
    const vmaand = await per('\'-59 day\'', '\'-29 day\'');
    const jaar = await per('\'-364 day\'', '\'+1 day\'');
    const planweek = await db.prepare(
      'SELECT COALESCE(SUM(geplande_km),0) km FROM plan WHERE datum >= date(\'now\',\'-6 day\') AND datum <= date(\'now\')'
    ).first();
    const conditie = await db.prepare(
      'SELECT AVG(snelheid_km_u) snelheid, AVG(gem_watt) watt, MAX(afstand_km) langste ' +
      'FROM activities WHERE genegeerd=0 AND woonwerk=0 AND sporttype IN (\'Ride\',\'VirtualRide\',\'Gravel\',\'MountainBikeRide\') ' +
      'AND datum_lokaal >= date(\'now\',\'-29 day\')'
    ).first();
    const snelreeks = await db.prepare(
      'SELECT datum_lokaal, snelheid_km_u FROM activities ' +
      'WHERE genegeerd=0 AND woonwerk=0 AND sporttype IN (\'Ride\',\'VirtualRide\',\'Gravel\',\'MountainBikeRide\') ' +
      'AND snelheid_km_u IS NOT NULL AND datum_lokaal >= date(\'now\',\'-89 day\') ' +
      'ORDER BY datum_lokaal DESC LIMIT 15'
    ).all();
    let gw = null, g7 = null, g30 = null;
    if (!gast) {
      gw = await db.prepare('SELECT datum, gewicht_kg FROM gewicht ORDER BY datum DESC LIMIT 30').all();
      g7 = await db.prepare('SELECT gewicht_kg FROM gewicht WHERE datum <= date(\'now\',\'-6 day\') ORDER BY datum DESC LIMIT 1').first();
      g30 = await db.prepare('SELECT gewicht_kg FROM gewicht WHERE datum <= date(\'now\',\'-27 day\') ORDER BY datum DESC LIMIT 1').first();
    }
    const sl = await db.prepare('SELECT AVG(uren) gem, MAX(bedtijd) laatst FROM (SELECT uren, bedtijd FROM slaap ORDER BY datum DESC LIMIT 7)').first();
    let ftpRow = null;
    try { ftpRow = await db.prepare("SELECT waarde FROM instellingen WHERE key = 'ftp'").first(); } catch (e) { ftpRow = null; }
    const gbereik = await getGrafiek(db);
    const komende = await db.prepare(
      'SELECT datum, omschrijving, type, geplande_km, geplande_uur FROM plan WHERE datum > date(\'now\') ORDER BY datum LIMIT 3'
    ).all();
    return json({
      totaal: {aantal: tot.aantal, km: tot.km, uur: tot.uur, snelheid: tot.uur > 0 ? tot.km / tot.uur : 0},
      week: {km: week.km, uur: week.uur, aantal: week.aantal, delta: week.km - vweek.km},
      maand: {km: maand.km, uur: maand.uur, aantal: maand.aantal, delta: maand.km - vmaand.km},
      jaar: {km: jaar.km, uur: jaar.uur, aantal: jaar.aantal},
      planweek_km: planweek.km,
      conditie: {
        snelheid: conditie.snelheid,
        watt: conditie.watt,
        langste: conditie.langste,
        reeks: snelreeks.results.slice().reverse()
      },
      gewicht: gast ? {
        demo: true,
        nu: 85.5,
        doel: 80,
        delta7: -1.5,
        delta30: -1.5,
        reeks: [
          {datum: '2026-12-06', gewicht_kg: 85.5},
          {datum: '2026-12-13', gewicht_kg: 85.0},
          {datum: '2026-12-20', gewicht_kg: 84.5},
          {datum: '2026-12-27', gewicht_kg: 84.0}
        ]
      } : {
        nu: gw.results.length ? gw.results[0].gewicht_kg : null,
        delta7: gw.results.length && g7 ? gw.results[0].gewicht_kg - g7.gewicht_kg : null,
        delta30: gw.results.length && g30 ? gw.results[0].gewicht_kg - g30.gewicht_kg : null,
        reeks: gw.results.slice().reverse()
      },
      slaap: {gem7: sl ? sl.gem : null, laatst: sl ? sl.laatst : null},
      ftp: ftpRow ? Number(ftpRow.waarde) : 200,
      grafiek: {gewicht: {min: gbereik.gewicht_onder, max: gbereik.gewicht_boven}, snelheid: {min: gbereik.snelheid_onder, max: gbereik.snelheid_boven}},
      radar: await getRadarInstellingen(db),
      komende: komende.results
    });
  }

  if (path === '/api/activities') {
    const result = await db.prepare('SELECT * FROM activities ORDER BY datum_lokaal DESC').all();
    return json(result.results);
  }

  if (path === '/api/plan') {
    const result = await db.prepare('SELECT * FROM plan ORDER BY datum').all();
    return json(result.results);
  }

  // Acties op activiteiten (bewerken / negeren / woon-werk)
  if (request.method === 'POST' && path === '/api/activiteit') {
    const b = await request.json();
    if (b.actie === 'negeren' || b.actie === 'activeren') {
      await db.prepare('UPDATE activities SET genegeerd=? WHERE id=?')
        .bind(b.actie === 'negeren' ? 1 : 0, b.id).run();
      return json({ok: true});
    }
    if (b.actie === 'woonwerk') {
      await db.prepare('UPDATE activities SET woonwerk = CASE woonwerk WHEN 1 THEN 0 ELSE 1 END WHERE id=?')
        .bind(b.id).run();
      return json({ok: true});
    }
    if (b.actie === 'notitie') {
      await db.prepare('UPDATE activities SET notitie=? WHERE id=?').bind(b.notitie || '', b.id).run();
      return json({ok: true});
    }
    return json({ok: false, melding: 'Onbekende actie'}, 400);
  }

  // Trainingsschema-regels toevoegen / bewerken / verwijderen
  if (request.method === 'POST' && path === '/api/plan') {
    const b = await request.json();
    if (b.actie === 'verwijder') {
      await db.prepare('DELETE FROM plan WHERE id=?').bind(b.id).run();
      return json({ok: true});
    }
    if (b.actie === 'opslaan') {
      if (b.id) {
        await db.prepare('UPDATE plan SET datum=?, omschrijving=?, type=?, geplande_km=?, geplande_uur=?, opmerking=? WHERE id=?')
          .bind(b.datum, b.omschrijving, b.type, +b.geplande_km || 0, +b.geplande_uur || 0, b.opmerking || '', b.id).run();
      } else {
        await db.prepare('INSERT INTO plan (datum, omschrijving, type, geplande_km, geplande_uur, opmerking) VALUES (?,?,?,?,?,?)')
          .bind(b.datum, b.omschrijving, b.type, +b.geplande_km || 0, +b.geplande_uur || 0, b.opmerking || '').run();
      }
      return json({ok: true});
    }
    return json({ok: false}, 400);
  }

  // Gewicht: uitlezen en opslaan
  if (path === '/api/gewicht') {
    if (gast) {
      if (request.method !== 'GET') return json({ok: false, melding: 'Gewicht niet beschikbaar met deze code.'}, 403);
      return json({demo: true, rows: [
        {datum: '2026-12-06', gewicht_kg: 85.5, notitie: ''},
        {datum: '2026-12-13', gewicht_kg: 85.0, notitie: ''},
        {datum: '2026-12-20', gewicht_kg: 84.5, notitie: ''},
        {datum: '2026-12-27', gewicht_kg: 84.0, notitie: ''}
      ]});
    }
    if (request.method === 'POST') {
      const b = await request.json();
      if (b.actie === 'verwijder') {
        await db.prepare('DELETE FROM gewicht WHERE datum=?').bind(b.datum).run();
        return json({ok: true});
      }
      await db.prepare(
        'INSERT INTO gewicht (datum, gewicht_kg, notitie) VALUES (?,?,?) ' +
        'ON CONFLICT(datum) DO UPDATE SET gewicht_kg=excluded.gewicht_kg, notitie=excluded.notitie'
      ).bind(b.datum, +b.gewicht_kg, b.notitie || '').run();
      return json({ok: true});
    }
    const result = await db.prepare('SELECT * FROM gewicht ORDER BY datum DESC').all();
    return json(result.results);
  }

  // Fitdays-import: geuploade .xlsx met weegschaal-metingen in de gewicht-tabel.
  // Per dag wordt alleen de laatste meting overgehouden; bestaande dagen worden
  // niet gedupliceerd (upsert per datum) en foutieve metingen (bv een kind op
  // de weegschaal, buiten 40-250 kg) worden overgeslagen.
  if (request.method === 'POST' && path === '/api/gewicht/import') {
    let form;
    try { form = await request.formData(); } catch (e) { return json({ok: false, melding: 'Kon het bestand niet lezen.'}, 400); }
    const bestand = form.get('bestand');
    if (!bestand || typeof bestand === 'string') return json({ok: false, melding: 'Kies een .xlsx-export van de weegschaal.'}, 400);
    const bytes = await bestand.arrayBuffer();
    const sheetBytes = await zipBestand(bytes, 'xl/worksheets/sheet1.xml');
    if (!sheetBytes) return json({ok: false, melding: 'Dit lijkt geen geldig .xlsx-bestand.'}, 400);
    const sharedBytes = await zipBestand(bytes, 'xl/sharedStrings.xml');
    const shared = sharedBytes ? parseSharedStrings(new TextDecoder().decode(sharedBytes)) : [];
    const rijen = sheetRijen(new TextDecoder().decode(sheetBytes), shared);
    if (!rijen.length) return json({ok: false, melding: 'Geen metingen gevonden in het bestand.'}, 400);
    const kop = rijen[0];
    let kolTijd = null, kolGewicht = null;
    for (const k in kop) {
      if (kop[k] === 'Tijd') kolTijd = k;
      if (kop[k] === 'Gewicht') kolGewicht = k;
    }
    if (!kolTijd || !kolGewicht) return json({ok: false, melding: 'Kolommen Tijd/Gewicht niet gevonden (verwacht een Fitdays-export).'}, 400);
    const perDag = {};
    for (let i = 1; i < rijen.length; i++) {
      const r = rijen[i];
      const m = String(r[kolTijd] || '').match(/(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2}))?/);
      const kg = parseFloat(String(r[kolGewicht] || '').replace(',', '.'));
      if (!m || !isFinite(kg) || kg < 40 || kg > 250) continue;
      const datum = m[3] + '-' + m[2] + '-' + m[1];
      const tijd = (m[4] != null) ? String(m[4]).padStart(2, '0') + ':' + m[5] : '00:00';
      if (!perDag[datum] || tijd >= perDag[datum].tijd) perDag[datum] = {tijd: tijd, kg: kg};
    }
    const datums = Object.keys(perDag);
    if (!datums.length) return json({ok: false, melding: 'Geen geldige metingen in het bestand.'}, 400);
    const bestaand = {};
    const ex = await db.prepare('SELECT datum, gewicht_kg FROM gewicht').all();
    for (const r of ex.results) bestaand[r.datum] = r.gewicht_kg;
    let toegevoegd = 0, bijgewerkt = 0, ongewijzigd = 0;
    const stmts = [];
    for (const d of datums) {
      const kg = perDag[d].kg;
      if (!(d in bestaand)) {
        toegevoegd++;
        stmts.push(db.prepare("INSERT INTO gewicht (datum, gewicht_kg, notitie) VALUES (?,?,'Fitdays-import')").bind(d, kg));
      } else if (Math.abs((bestaand[d] || 0) - kg) > 0.001) {
        bijgewerkt++;
        stmts.push(db.prepare('UPDATE gewicht SET gewicht_kg=? WHERE datum=?').bind(kg, d));
      } else ongewijzigd++;
    }
    if (stmts.length) await db.batch(stmts);
    return json({ok: true, dagen: datums.length, toegevoegd: toegevoegd, bijgewerkt: bijgewerkt,
      ongewijzigd: ongewijzigd, overslagen: rijen.length - 1 - datums.length});
  }

  // Slaap: uitlezen en opslaan (Garmin heeft geen persoonlijke API, dus handmatig)
  if (path === '/api/slaap') {
    if (request.method === 'POST') {
      const b = await request.json();
      if (b.actie === 'verwijder') {
        await db.prepare('DELETE FROM slaap WHERE datum=?').bind(b.datum).run();
        return json({ok: true});
      }
      await db.prepare(
        'INSERT INTO slaap (datum, uren, bedtijd, notitie) VALUES (?,?,?,?) ' +
        'ON CONFLICT(datum) DO UPDATE SET uren=excluded.uren, bedtijd=excluded.bedtijd, notitie=excluded.notitie'
      ).bind(b.datum, +b.uren || 0, b.bedtijd || '', b.notitie || '').run();
      return json({ok: true});
    }
    const result = await db.prepare('SELECT * FROM slaap ORDER BY datum DESC').all();
    return json(result.results);
  }

  // Coach: analyse via Mistral (handmatig en dagelijks om 21:00 via de cron)
  if (request.method === 'POST' && path === '/api/coach') {
    const advies = await draaiCoach(env);
    if (advies.ok === false || !advies.blokken) return json(advies);
    await slaCoachAdviesOp(env, advies);
    return json({ok: true, samenvatting: advies.samenvatting, blokken: advies.blokken, slot: advies.slot, quote: advies.quote || null});
  }
  if (path === '/api/coachadvies') {
    if (gast) return json({ok: false, melding: 'Coachanalyse niet beschikbaar met deze code.'}, 403);
    const row = await db.prepare('SELECT datum, samenvatting, blokken, slot, quote FROM coach_advies ORDER BY datum DESC LIMIT 1').first();
    if (!row) return json({ok: true, leeg: true});
    let blokken = [];
    try { blokken = JSON.parse(row.blokken || '[]'); } catch (e) { blokken = []; }
    let quote = null;
    try { quote = row.quote ? JSON.parse(row.quote) : null; } catch (e) { quote = null; }
    return json({ok: true, datum: row.datum, samenvatting: row.samenvatting, blokken: blokken, slot: row.slot, quote: quote});
  }
  if (path === '/api/coachmail') {
    if (request.method === 'POST') {
      const b = await request.json();
      const adressen = String(b.adressen || '').split(',').map(function(s){ return s.trim(); }).filter(Boolean).join(', ');
      await db.prepare(
        "INSERT INTO instellingen (key, waarde) VALUES ('coach_email', ?) " +
        "ON CONFLICT(key) DO UPDATE SET waarde = excluded.waarde"
      ).bind(adressen).run();
      return json({ok: true, adressen: adressen});
    }
    const row = await db.prepare("SELECT waarde FROM instellingen WHERE key = 'coach_email'").first();
    return json({ok: true, adressen: row ? row.waarde : ''});
  }
  if (request.method === 'POST' && path === '/api/coachmail/test') {
    const advies = await draaiCoach(env);
    if (advies.ok === false || !advies.blokken) return json(advies);
    await slaCoachAdviesOp(env, advies);
    const m = await stuurCoachMail(env, advies);
    return json({ok: m.verstuurd, melding: m.verstuurd ? 'Testmail verstuurd naar de ingestelde adressen.' : ('Niet verstuurd: ' + (m.reden || ('Resend-status ' + m.status)))});
  }

  // FTP-instelling (voor .erg workoutbestanden)
  if (path === '/api/ftp') {
    if (request.method === 'POST') {
      const b = await request.json();
      const ftp = Math.max(80, Math.round(Number(b.ftp) || 200));
      await db.prepare(
        "INSERT INTO instellingen (key, waarde) VALUES ('ftp', ?) " +
        "ON CONFLICT(key) DO UPDATE SET waarde = excluded.waarde"
      ).bind(String(ftp)).run();
      return json({ok: true, ftp: ftp});
    }
    return json({ok: true, ftp: await getFtp(env)});
  }

  // Grafiekbereiken per diagram (instelbaar op de beheerpagina)
  if (path === '/api/grafiek') {
    if (request.method === 'POST') {
      const b = await request.json();
      for (const v of ['gewicht_boven', 'gewicht_onder', 'snelheid_boven', 'snelheid_onder']) {
        const n = Number(b[v]);
        if (b[v] != null && b[v] !== '' && isFinite(n)) {
          await db.prepare(
            "INSERT INTO instellingen (key, waarde) VALUES ('grafiek_" + v + "', ?) ON CONFLICT(key) DO UPDATE SET waarde = excluded.waarde"
          ).bind(String(n)).run();
        } else {
          await db.prepare("DELETE FROM instellingen WHERE key = 'grafiek_" + v + "'").run();
        }
      }
      return json({ok: true});
    }
    return json(Object.assign({ok: true}, await getGrafiek(db)));
  }

  // Radarschalen per onderdeel (doelradar, beheerpagina)
  if (path === '/api/radar') {
    if (request.method === 'POST') {
      const b = await request.json();
      for (const onderdeel of ['training', 'ftp', 'langste', 'gewicht', 'slaap']) {
        for (const kant of ['van', 'doel']) {
          const k = 'radar_' + onderdeel + '_' + kant, val = b[k];
          const n = Number(val);
          if (val != null && val !== '' && isFinite(n)) {
            await db.prepare(
              "INSERT INTO instellingen (key, waarde) VALUES ('" + k + "', ?) ON CONFLICT(key) DO UPDATE SET waarde = excluded.waarde"
            ).bind(String(n)).run();
          } else {
            await db.prepare("DELETE FROM instellingen WHERE key = '" + k + "'").run();
          }
        }
      }
      return json({ok: true});
    }
    return json(Object.assign({ok: true}, await getRadarInstellingen(db)));
  }

  // Workoutbestand (.erg / .mrc / .zwo) voor een geplande training
  if (request.method === 'GET' && path === '/api/workout') {
    const url2 = new URL(request.url);
    const id = Number(url2.searchParams.get('id'));
    const formaat = String(url2.searchParams.get('formaat') || 'erg').toLowerCase();
    if (!id) return json({ok: false, melding: 'Onbekende training.'}, 400);
    const p = await db.prepare('SELECT datum, omschrijving, type, geplande_km, geplande_uur FROM plan WHERE id = ?').bind(id).first();
    if (!p) return json({ok: false, melding: 'Training niet gevonden.'}, 404);
    const bestand = maakWorkoutBestand(p, formaat, await getFtp(env));
    if (!bestand) return json({ok: false, melding: 'Voor type ' + p.type + ' wordt geen workoutbestand gemaakt (alleen interval, sweetspot, drempel, duur en herstel).'}, 400);
    const mime = formaat === 'zwo' ? 'application/xml' : 'text/plain';
    return new Response(bestand.bestand, {headers: {
      'Content-Type': mime + '; charset=utf-8',
      'Content-Disposition': 'attachment; filename="training-' + p.datum + '-' + formaat + '.' + formaat + '"'
    }});
  }

  // Handmatige synchronisatie + status
  if (path === '/api/sync') {
    if (request.method === 'POST') {
      let r;
      try { r = await syncStrava(env); }
      catch (e) { return json({ok: false, melding: 'Sync mislukt: ' + (e && e.message ? e.message : String(e))}, 500); }
      return json(r);
    }
    const row = await db.prepare('SELECT COUNT(*) n FROM activities').first();
    const tok = await db.prepare('SELECT athlete_id, expires_at FROM strava_tokens').first();
    return json({activiteiten: row.n, gekoppeld: !!tok, token_verloopt: tok ? tok.expires_at : null});
  }

  // Garmin: verbinden, synchroniseren en status
  if (request.method === 'POST' && path === '/api/garmin/login') {
    const b = await request.json();
    if (!b.email || !b.password) return json({ok: false, melding: 'Vul e-mailadres en wachtwoord in.'});
    const r = await garminLogin(env, b.email, b.password);
    if (r.ok) {
      const s = await syncGarmin(env);
      return json({ok: true, melding: 'Verbonden. Direct gesynchroniseerd: ' + s.slaap + ' nachten slaap, ' + s.gewicht + ' gewichtsmetingen.'});
    }
    return json(r);
  }
  if (path === '/api/garmin/sync') {
    if (request.method === 'POST') {
      const s = await syncGarmin(env);
      return json(s);
    }
    let row = null;
    try { row = await db.prepare('SELECT email, updated_at FROM garmin_tokens LIMIT 1').first(); } catch (e) { row = null; }
    return json({gekoppeld: !!row, email: row ? row.email : null, laatste_sync: row ? row.updated_at : null});
  }

  // Logo uploaden (wordt in de D1-tabel logo opgeslagen)
  if (request.method === 'POST' && path === '/api/logo') {
    const b = await request.json();
    if (!b.data) return json({ok: false, melding: 'Kies eerst een afbeelding.'});
    if ((b.data || '').length > 400000) return json({ok: false, melding: 'Afbeelding te groot (max ca. 300 KB). Verklein hem eerst.'});
    await db.prepare(
      'INSERT INTO logo (id, mime, data) VALUES (1,?,?) ' +
      'ON CONFLICT(id) DO UPDATE SET mime=excluded.mime, data=excluded.data'
    ).bind(b.mime || 'image/jpeg', b.data).run();
    return json({ok: true});
  }


  // ---------- Voeding (v17): registratie per dag, EAN-lookup en AI-schatting ----------
  if (path === '/api/voeding') {
    if (request.method === 'POST') {
      const b = await request.json();
      if (b.actie === 'verwijder') {
        await db.prepare('DELETE FROM voeding WHERE id=?').bind(b.id).run();
        return json({ok: true});
      }
      if (b.actie === 'opslaan') {
        if (!b.omschrijving) return json({ok: false, melding: 'Vul een omschrijving in.'}, 400);
        const tijdstip = new Intl.DateTimeFormat('nl-NL', {hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'Europe/Amsterdam'}).format(new Date());
        await db.prepare(
          'INSERT INTO voeding (datum, tijdstip, omschrijving, bron, ean, portie, kcal, eiwit, koolhydraten, vet, vezels) ' +
          'VALUES (?,?,?,?,?,?,?,?,?,?,?)'
        ).bind(b.datum || null, tijdstip, String(b.omschrijving).slice(0, 200), b.bron || 'handmatig', b.ean || '', b.portie || '',
          +b.kcal || 0, +b.eiwit || 0, +b.koolhydraten || 0, +b.vet || 0, +b.vezels || 0).run();
        return json({ok: true});
      }
      return json({ok: false}, 400);
    }
    const datum = url.searchParams.get('datum');
    const entries = await db.prepare(
      "SELECT * FROM voeding WHERE datum = COALESCE(?, date('now')) ORDER BY id DESC"
    ).bind(datum).all();
    const tot = await db.prepare(
      "SELECT COALESCE(SUM(kcal),0) kcal, COALESCE(SUM(eiwit),0) eiwit, COALESCE(SUM(koolhydraten),0) koolhydraten, " +
      "COALESCE(SUM(vet),0) vet, COALESCE(SUM(vezels),0) vezels FROM voeding WHERE datum = COALESCE(?, date('now'))"
    ).bind(datum).first();
    const week = await db.prepare(
      "SELECT datum, SUM(kcal) kcal, SUM(eiwit) eiwit FROM voeding WHERE datum >= date('now','-6 days') GROUP BY datum ORDER BY datum"
    ).all();
    return json({ok: true, entries: entries.results, totaal: tot, week: week.results});
  }

  // Product opzoeken op barcode (EAN): eerst D1-cache, daarna Open Food Facts
  if (request.method === 'GET' && path.indexOf('/api/product/') === 0) {
    const ean = path.slice(13).replace(/\D/g, '');
    if (!ean) return json({ok: false, melding: 'Geen geldige barcode.'}, 400);
    const cache = await db.prepare('SELECT * FROM producten WHERE ean = ?').bind(ean).first();
    if (cache) return json({ok: true, bron: cache.bron || 'cache', product: cache});
    let d = null;
    try {
      const off = await fetch('https://world.openfoodfacts.org/api/v2/product/' + ean + '.json?fields=product_name,product_name_nl,brands,serving_size,serving_quantity,nutriments', {
        headers: {'User-Agent': 'trainingsplan-dashboard/1.0 (https://trainingsplan.ronaldcolijn.workers.dev)'}
      });
      if (off.ok) d = await off.json();
    } catch (e) { d = null; }
    if (!d || !d.status || !d.product) return json({ok: false, melding: 'Barcode niet gevonden bij Open Food Facts. Vul het product handmatig of via de AI-schatting in.'}, 404);
    const p = d.product;
    const n = p.nutriments || {};
    let kcal = n['energy-kcal_100g'];
    if (kcal == null && n['energy_100g'] != null) kcal = n['energy_100g'] / 4.184;
    const naam = p.product_name_nl || p.product_name || '';
    if (!naam || kcal == null) return json({ok: false, melding: 'Product gevonden, maar zonder voedingswaarden. Vul handmatig in.'}, 404);
    const r1 = function(v) { return v == null ? 0 : Math.round(v * 10) / 10; };
    const portieG = p.serving_quantity ? Math.round(Number(p.serving_quantity)) : null;
    const product = {
      ean: ean, naam: naam, merk: p.brands || '', portie: p.serving_size || '', portie_g: portieG,
      kcal100: r1(kcal), eiwit100: r1(n['proteins_100g']), koolhydraten100: r1(n['carbohydrates_100g']),
      vet100: r1(n['fat_100g']), vezels100: r1(n['fiber_100g']), bron: 'openfoodfacts'
    };
    await db.prepare(
      'INSERT INTO producten (ean, naam, merk, portie, portie_g, kcal100, eiwit100, koolhydraten100, vet100, vezels100, bron, updated_at) ' +
      "VALUES (?,?,?,?,?,?,?,?,?,?,?,datetime('now')) " +
      'ON CONFLICT(ean) DO UPDATE SET naam=excluded.naam, merk=excluded.merk, portie=excluded.portie, portie_g=excluded.portie_g, ' +
      'kcal100=excluded.kcal100, eiwit100=excluded.eiwit100, koolhydraten100=excluded.koolhydraten100, vet100=excluded.vet100, ' +
      'vezels100=excluded.vezels100, bron=excluded.bron, updated_at=excluded.updated_at'
    ).bind(product.ean, product.naam, product.merk, product.portie, product.portie_g, product.kcal100, product.eiwit100,
      product.koolhydraten100, product.vet100, product.vezels100, product.bron).run();
    return json({ok: true, bron: 'openfoodfacts', product: product});
  }

  // Vrije tekst ("boterham met kaas") laten schatten door Mistral
  if (request.method === 'POST' && path === '/api/voeding/schat') {
    const b = await request.json();
    const tekst = String(b.tekst || '').trim();
    if (!tekst) return json({ok: false, melding: 'Vul eerst in wat je hebt gegeten.'}, 400);
    if (!env.MISTRAL_API_KEY) return json({ok: false, melding: 'MISTRAL_API_KEY ontbreekt.'}, 500);
    const sys = 'Je bent een Nederlandse voedingsdeskundige. Iemand beschrijft wat hij heeft gegeten, bijvoorbeeld "boterham met kaas" of "2 boterhammen met hagelslag en een glas melk" of "bord pasta bolognese". Schat de voedingswaarden van het GEHELE genoemde met realistische Nederlandse porties (1 boterham = 35 g bruin brood, plak kaas = 30 g, glas melk = 200 ml, bord pasta = 250 g bereid). Antwoord UITSLUITEND met geldige JSON (geen markdown): {"omschrijving":"korte naam","portie":"korte portiebeschrijving","gram":190,"kcal":250,"eiwit":12.5,"koolhydraten":30,"vet":8,"vezels":4,"onderdelen":["2 sneetjes bruin brood","1 plak kaas 30 g"]}. Gram en portie moeten bij de schatting passen; kcal op hele getallen, de rest op 1 decimaal.';
    const aiRes = await fetch('https://api.mistral.ai/v1/chat/completions', {
      method: 'POST',
      headers: {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + env.MISTRAL_API_KEY},
      body: JSON.stringify({
        model: 'mistral-small-latest',
        messages: [{role: 'system', content: sys}, {role: 'user', content: tekst}],
        max_tokens: 500,
        temperature: 0.2,
        response_format: {type: 'json_object'}
      })
    });
    if (!aiRes.ok) return json({ok: false, melding: 'Mistral API fout: ' + aiRes.status}, 500);
    const ai = await aiRes.json();
    const bronTekst = ai.choices && ai.choices[0] && ai.choices[0].message ? ai.choices[0].message.content : '';
    try {
      const schat = JSON.parse(bronTekst);
      return json({ok: true, schatting: schat});
    } catch (e) {
      return json({ok: false, melding: 'Kon de schatting niet verwerken, probeer het opnieuw.'}, 500);
    }
  }

  return json({ok: false, melding: 'Onbekend endpoint'}, 404);
}

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: {'Content-Type': 'application/json; charset=utf-8'}
  });
}

// ---------- Coach: dagelijkse analyse via Mistral (knop + cron) ----------

function escHtml(s) {
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function draaiCoach(env) {
  if (!env.MISTRAL_API_KEY) return {ok: false, melding: 'Voeg eerst een secret MISTRAL_API_KEY toe (van console.mistral.ai).'};
  const db = env.DB;
  const activiteiten = await db.prepare(
    'SELECT datum_lokaal, naam, afstand_km, fietstijd_uur, gem_watt, gem_hartslag, snelheid_km_u ' +
    'FROM activities WHERE genegeerd = 0 ORDER BY datum_lokaal DESC LIMIT 40'
  ).all();
  const gewicht = await db.prepare('SELECT datum, gewicht_kg FROM gewicht ORDER BY datum DESC LIMIT 14').all();
  const gewicht30 = await db.prepare(
    "SELECT datum, gewicht_kg FROM gewicht WHERE datum >= date('now','-30 days') ORDER BY datum"
  ).all();
  const slaap = await db.prepare('SELECT datum, uren, bedtijd FROM slaap ORDER BY datum DESC LIMIT 14').all();

  const voeding3 = await db.prepare(
    "SELECT datum, SUM(kcal) kcal, SUM(eiwit) eiwit, SUM(koolhydraten) koolhydraten FROM voeding WHERE datum >= date('now','-2 days') GROUP BY datum ORDER BY datum"
  ).all();
  const schema = await db.prepare(
    "SELECT datum, omschrijving, type, geplande_km FROM plan WHERE datum >= date('now') ORDER BY datum LIMIT 10"
  ).all();
  const planWeek = await db.prepare(
    "SELECT COALESCE(SUM(geplande_km),0) km FROM plan WHERE datum >= date('now','-6 days') AND datum < date('now')"
  ).first();
  const rit7 = await db.prepare(
    "SELECT COALESCE(SUM(afstand_km),0) km, COALESCE(SUM(fietstijd_uur),0) uur FROM activities WHERE genegeerd = 0 AND datum_lokaal >= date('now','-6 days') AND datum_lokaal < date('now')"
  ).first();
  const rit28 = await db.prepare(
    "SELECT COALESCE(SUM(fietstijd_uur),0)/4.0 uur FROM activities WHERE genegeerd = 0 AND datum_lokaal >= date('now','-27 days') AND datum_lokaal < date('now')"
  ).first();

  const dagenTot = Math.max(0, Math.round((new Date('2027-05-17').getTime() - Date.now()) / 86400000));
  const weekNr = Math.floor((Date.now() - new Date('2026-12-28').getTime()) / (7 * 86400000)) + 1;
  const herstelweek = weekNr > 0 && weekNr % 4 === 0;
  function slaapGem(arr) { return arr.length ? Math.round(arr.reduce(function(t, s){ return t + (s.uren || 0); }, 0) / arr.length * 10) / 10 : null; }
  const s7 = slaapGem(slaap.results.slice(0, 7));
  const sV = slaapGem(slaap.results.slice(7, 14));
  let kgPerWeek = null;
  const gOud = gewicht30.results[0];
  const gNieuw = gewicht30.results[gewicht30.results.length - 1];
  if (gOud && gNieuw && gNieuw.datum !== gOud.datum) {
    const dagen = (new Date(gNieuw.datum).getTime() - new Date(gOud.datum).getTime()) / 86400000;
    if (dagen >= 7) kgPerWeek = Math.round((gNieuw.gewicht_kg - gOud.gewicht_kg) / dagen * 7 * 100) / 100;
  }
  const acwr = rit28.uur > 0.3 ? Math.round(rit7.uur / rit28.uur * 100) / 100 : null;

  const regels = [
    'Athlete-gegevens en context:',
    '- Hoofddoel: fit worden en blijven, en afvallen richting 88-90 kg. Tussenstation: Fietselfstedentocht op 17 mei 2027, 235 km, gemiddeld 28 km/u.',
    '- Traint 3x per week: dinsdag kwaliteit, donderdag herstel, zondag lange rit.',
    '- Trainingsplan-weeknummer: ' + weekNr + ' van 20' + (herstelweek ? ' (herstelweek!)' : '') + ', dagen tot de tocht: ' + dagenTot + '.',
    '- Gereden afgelopen 7 dagen: ' + Math.round(rit7.km) + ' km in ' + (Math.round(rit7.uur * 10) / 10) + ' uur; geplande km zelfde periode: ' + Math.round(planWeek.km) + ' km.',
    '- Belastingsverhouding (laatste 7 dagen vs. 28-daags gemiddelde; 0,8-1,3 is gebalanceerd): ' + (acwr === null ? 'te weinig data' : acwr) + '.',
    '- Gewichtstrend laatste 30 dagen: ' + (kgPerWeek === null ? 'te weinig data' : kgPerWeek + ' kg per week (doel: -0,5 tot -0,7 kg/week richting 88-90 kg)') + '.',
    '- Slaap: gemiddeld ' + (s7 === null ? 'geen data' : s7 + ' u laatste 7 nachten') + (sV === null ? '' : ' versus ' + sV + ' u de week ervoor (norm: 7,5-9 u)') + '.',
    '- Slaap registratie (datum, uren, bedtijd): ' + slaap.results.map(function(s){ return s.datum + ' ' + s.uren + 'u ' + s.bedtijd; }).join('; '),
    '- Voeding geregistreerd (datum: kcal / eiwit g / koolhydraten g): ' + (voeding3.results.length ? voeding3.results.map(function(v){ return v.datum + ': ' + Math.round(v.kcal) + '/' + Math.round(v.eiwit) + '/' + Math.round(v.koolhydraten); }).join('; ') : 'nog niets geregistreerd') + '. Eiwitnorm 1,6-2,4 g/kg; 60-90 g kh/uur op ritten > 2 uur.',
    '- Gewicht (datum, kg): ' + gewicht.results.map(function(g){ return g.datum + ' ' + g.gewicht_kg; }).join('; '),
    '- Ritten (recentste eerst): ' + activiteiten.results.map(function(a){
        return a.datum_lokaal + ' ' + Math.round(a.afstand_km) + 'km ' + (Math.round(a.fietstijd_uur * 10) / 10) + 'u ' +
        Math.round(a.snelheid_km_u) + 'km/u' + (a.gem_watt ? ' ' + Math.round(a.gem_watt) + 'W' : '') + (a.gem_hartslag ? ' ' + Math.round(a.gem_hartslag) + 'bpm' : '');
      }).join('; '),
    '- Komende trainingen: ' + schema.results.map(function(p){ return p.datum + ' ' + p.type + ' ' + p.geplande_km + 'km'; }).join('; '),
    '',
    'Opdracht: dit is de DAGELIJKSE coachanalyse van 21:00. Geef een korte terugblik op vandaag en concreet advies voor MORGEN, met de geplande training van morgen (indien in de lijst) als uitgangspunt.'
  ].join('\n');

  const systeem = 'Je bent de persoonlijke fitcoach van Ronald (geboren oktober 1996, 1.96 m, ongeveer 97 kg, hoofddoel fit worden en afvallen richting 88-90 kg, rustpols 56, woont in Giessen, getrouwd, twee kinderen, biljart op donderdagavond, zoon voetbalt op zaterdag). Hij heeft een vermogensmeter en een smarttrainer (wattages betrouwbaar), zijn FTP is nog niet getest (test rond 19 januari, hertest rond 16 maart 2027) zijn HOOFDDOEL is fit worden en blijven (conditie opbouwen, gewicht richting 88-90 kg, goede voeding en slaap); de Fietselfstedentocht (235 km op 17 mei 2027, doel gemiddeld 28 km/u) is daarin een tussenstation en mijlpaal, 3 trainingen per week (dinsdag kwaliteit, donderdag herstelrit, zondag lange rit). Jouw vaste trainingsprincipes: 1) polarisatie: 80% van de kilometers rustig (zone 1-2, praattempo), 20% hard; 2) progressieve overload met elke 4e week een herstelweek; adaptatie gebeurt tijdens herstel, niet op de fiets; 3) voeding: afvallen maximaal 0,5-1,0% lichaamsgewicht per week richting 88-90 kg; eiwit 1,6-2,4 g/kg per dag verdeeld over de dag; op ritten langer dan 2 uur 60-90 g koolhydraten per uur (glucose + fructose mengsel); vol eten op harde trainingsdagen, tekort op lichte dagen; 4) slaap: 7,5-9 uur is de norm; bij slaaptekort voor een kwaliteitssessie de belasting omlaag; 5) herstel: bij dalende prestaties, verslechterende slaap of duidelijke vermoeidheid schroeven, niet doorduwen; alcohol matig rond trainingen. Regels: baseer ALLES op de aangeleverde gegevens en citeer de cijfers die je gebruikt (bijv. je sliep gemiddeld 6,8 uur); verzin geen cijfers; wees concreet met maximaal 1-2 acties per onderwerp; toon betrokken, direct en motiverend; je bent een enthousiaste, energieke coach die Ronald elke dag scherp houdt op zijn doelen (fit worden, 88-90 kg, betere conditie en slaap) en successen benoemt; geen medische diagnoses. Voeg elke dag precies één inspirerende quote toe van een bekende (ervarings)expert (sporter, coach of wetenschapper) die past bij het onderwerp van die dag, in het JSON-veld quote. Antwoord UITSLUITEND met geldige JSON (geen markdown) met precies deze structuur: {"samenvatting": "terugblik op vandaag + belangrijkste advies voor morgen, max 2 zinnen", "blokken": [{"categorie": "training", "koers": "op koers of achter op koers of te weinig data", "tekst": "analyse van training met gebruikte cijfers", "aanbeveling": "een concrete actie voor morgen"}, {"categorie": "conditie", "koers": "op koers of achter op koers of te weinig data", "tekst": "analyse van conditie, snelheid en vermogen richting 28 km/u", "aanbeveling": "een concrete actie"}, {"categorie": "voeding", "koers": "op koers of achter op koers of te weinig data", "tekst": "analyse van gewichtstrend en voeding richting 88-90 kg", "aanbeveling": "een concrete actie"}, {"categorie": "slaap", "koers": "op koers of achter op koers of te weinig data", "tekst": "analyse van slaapduur en bedtijd (hij gaat vaak te laat naar bed)", "aanbeveling": "een concrete actie"}], "slot": "korte motiverende afsluiter van 1 zin", "quote": {"tekst": "een inspirerende quote van een bekende expert", "auteur": "naam van de expert", "onderwerp": "training of conditie of voeding of slaap"}}. De categorieen zijn altijd precies training, conditie, voeding en slaap in deze volgorde. Houd elke tekst maximaal 45 woorden en elke aanbeveling maximaal 25 woorden.';

  const aiRes = await fetch('https://api.mistral.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + env.MISTRAL_API_KEY
    },
    body: JSON.stringify({
      model: 'mistral-small-latest',
      messages: [
        {role: 'system', content: systeem},
        {role: 'user', content: regels}
      ],
      max_tokens: 1200,
      response_format: {type: 'json_object'}
    })
  });
  if (!aiRes.ok) return {ok: false, melding: 'Mistral API fout: ' + aiRes.status + '. Controleer de MISTRAL_API_KEY.'};
  const ai = await aiRes.json();
  let tekst = ai.choices && ai.choices[0] && ai.choices[0].message ? ai.choices[0].message.content : '';
  let geparseerd = null;
  try {
    geparseerd = JSON.parse(tekst);
  } catch (e) {
    try {
      const a = tekst.indexOf('{');
      const b = tekst.lastIndexOf('}');
      if (a >= 0 && b > a) geparseerd = JSON.parse(tekst.slice(a, b + 1));
    } catch (e2) { geparseerd = null; }
  }
  if (geparseerd && Array.isArray(geparseerd.blokken)) {
    return {ok: true, samenvatting: geparseerd.samenvatting || '', blokken: geparseerd.blokken, slot: geparseerd.slot || '', quote: geparseerd.quote || null};
  }
  return {ok: true, tekst: tekst};
}

async function slaCoachAdviesOp(env, advies) {
  try {
    await env.DB.prepare(
      "INSERT INTO coach_advies (datum, samenvatting, blokken, slot, quote, created_at) " +
      "VALUES (date('now'), ?, ?, ?, ?, datetime('now')) " +
      "ON CONFLICT(datum) DO UPDATE SET samenvatting=excluded.samenvatting, blokken=excluded.blokken, slot=excluded.slot, quote=excluded.quote, created_at=excluded.created_at"
    ).bind(advies.samenvatting || '', JSON.stringify(advies.blokken || []), advies.slot || '', advies.quote ? JSON.stringify(advies.quote) : '').run();
  } catch (e) { /* opslaan mag de coach niet breken */ }
}

async function stuurCoachMail(env, advies) {
  let row = null;
  try { row = await env.DB.prepare("SELECT waarde FROM instellingen WHERE key = 'coach_email'").first(); } catch (e) { row = null; }
  const adressen = (row && row.waarde ? row.waarde : '').split(',').map(function(s){ return s.trim(); }).filter(Boolean);
  if (!adressen.length || !env.RESEND_API_KEY) {
    return {verstuurd: false, reden: !adressen.length ? 'geen e-mailadressen ingesteld' : 'RESEND_API_KEY ontbreekt'};
  }
  const namen = {training: 'Training', conditie: 'Conditie', voeding: 'Voeding', slaap: 'Slaap'};
  const kleuren = {training: '#2563eb', conditie: '#16a34a', voeding: '#9333ea', slaap: '#ea580c'};
  let html = '<div style="font-family:-apple-system,Arial,sans-serif;max-width:600px;margin:0 auto;color:#1e293b">';
  html += '<p style="font-size:16px"><b>' + escHtml(advies.samenvatting || '') + '</b></p>';
  (advies.blokken || []).forEach(function(b) {
    const cat = (b.categorie || '').toLowerCase();
    html += '<div style="border-left:4px solid ' + (kleuren[cat] || '#2563eb') + ';padding:10px 14px;margin:12px 0;background:#f8fafc;border-radius:8px">';
    html += '<h3 style="margin:0 0 6px;color:' + (kleuren[cat] || '#2563eb') + '">' + escHtml(namen[cat] || b.categorie) + (b.koers ? ' &middot; ' + escHtml(b.koers) : '') + '</h3>';
    html += '<p style="margin:0 0 6px">' + escHtml(b.tekst || '') + '</p>';
    if (b.aanbeveling) html += '<p style="margin:0"><b>Morgen:</b> ' + escHtml(b.aanbeveling) + '</p>';
    html += '</div>';
  });
  if (advies.quote && advies.quote.tekst) html += '<p style="margin:16px 0 8px;padding:10px 14px;background:#f1f5f9;border-radius:8px;font-style:italic">&quot;' + escHtml(advies.quote.tekst) + '&quot;' + (advies.quote.auteur ? ' <span style="font-style:normal;font-weight:bold">' + escHtml(advies.quote.auteur) + '</span>' : '') + '</p>';
  html += (advies.slot ? '<p style="color:#64748b">' + escHtml(advies.slot) + '</p>' : '') +
    '<p style="color:#94a3b8;font-size:12px">Fitcoach &middot; dagelijkse coachanalyse</p></div>';
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + env.RESEND_API_KEY
    },
    body: JSON.stringify({
      from: env.COACH_MAIL_FROM || 'Fitcoach <onboarding@resend.dev>',
      to: adressen,
      subject: 'Coach advies ' + new Intl.DateTimeFormat('nl-NL', {timeZone: 'Europe/Amsterdam', day: 'numeric', month: 'long', year: 'numeric'}).format(new Date()),
      html: html
    })
  });
  return {verstuurd: res.ok, status: res.status};
}

async function getRadarInstellingen(db) {
  const def = {
    training: {van: null, doel: null}, ftp: {van: 0, doel: 260},
    langste: {van: null, doel: null}, gewicht: {van: 100, doel: 88}, slaap: {van: 0, doel: 7.5}
  };
  try {
    const rows = await db.prepare("SELECT key, waarde FROM instellingen WHERE key LIKE 'radar_%'").all();
    for (const r of rows.results) {
      const d = r.key.slice(6).split('_');
      const n = Number(r.waarde);
      if (isFinite(n) && def[d[0]]) def[d[0]][d[1]] = n;
    }
  } catch (e) {}
  return def;
}

async function getGrafiek(db) {
  const g = {gewicht_boven: 100, gewicht_onder: 88, snelheid_boven: null, snelheid_onder: null};
  try {
    const rows = await db.prepare("SELECT key, waarde FROM instellingen WHERE key LIKE 'grafiek_%'").all();
    for (const r of rows.results) {
      const n = Number(r.waarde);
      if (isFinite(n)) g[r.key.slice(8)] = n;
    }
  } catch (e) {}
  return g;
}

async function getFtp(env) {
  let row = null;
  try { row = await env.DB.prepare("SELECT waarde FROM instellingen WHERE key = 'ftp'").first(); } catch (e) { row = null; }
  const v = row ? Number(row.waarde) : 0;
  return v >= 80 ? Math.round(v) : 200;
}

function workoutSegmenten(type, uren) {
  const s = [];
  const op = function(sec, pct) { s.push({sec: Math.round(sec), pct: pct}); };
  if (type === 'interval') {
    op(600, 0.55); op(120, 0.75);
    for (var i = 0; i < 5; i++) { op(240, 1.05); op(180, 0.60); }
    op(600, 0.50);
  } else if (type === 'sweetspot') {
    op(600, 0.55); op(120, 0.80);
    op(1200, 0.90); op(300, 0.60);
    op(1200, 0.90);
    op(600, 0.50);
  } else if (type === 'drempel') {
    op(600, 0.55); op(120, 0.85);
    for (var j = 0; j < 3; j++) { op(720, 1.00); op(180, 0.60); }
    op(600, 0.50);
  } else if (type === 'herstel') {
    op((uren || 1) * 3600, 0.55);
  } else if (type === 'duur') {
    op(600, 0.55);
    op(Math.max(1800, ((uren || 1.75) - 0.33) * 3600), 0.75);
    op(600, 0.50);
  } else {
    return null;
  }
  return s;
}

function maakWorkoutBestand(p, formaat, ftp) {
  const type = String(p.type || '').toLowerCase();
  const seg = workoutSegmenten(type, p.geplande_uur);
  if (!seg) return null;
  const naam = p.datum + ' ' + (p.omschrijving || p.type);
  if (formaat === 'erg' || formaat === 'mrc') {
    const isPct = formaat === 'mrc';
    const regels = [
      '[COURSE HEADER]',
      'VERSION = 2',
      'UNITS = ENGLISH',
      'FILE NAME = ' + p.datum + '-' + type + '.' + formaat,
      'DESCRIPTION = ' + naam + ' (FTP ' + ftp + 'W, Fietselfstedentocht 2027)',
      isPct ? 'MINUTES PERCENT' : 'MINUTES WATTS',
      '[END COURSE HEADER]',
      '[COURSE DATA]'
    ];
    let t = 0;
    for (var i = 0; i < seg.length; i++) {
      t += seg[i].sec;
      regels.push((Math.round(t / 6) / 10).toFixed(1) + '\t' + (isPct ? Math.round(seg[i].pct * 100) : Math.round(seg[i].pct * ftp)));
    }
    regels.push('[END COURSE DATA]');
    return {bestand: regels.join('\r\n')};
  }
  if (formaat === 'zwo') {
    const regels = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<workout_file>',
      '  <name>' + escHtml(naam) + '</name>',
      '  <description>Fietselfstedentocht 2027, type ' + escHtml(p.type) + ', FTP ' + ftp + 'W</description>',
      '  <sportType>bike</sportType>',
      '  <workout>'
    ];
    for (var k = 0; k < seg.length; k++) {
      regels.push('    <SteadyState Duration="' + seg[k].sec + '" Power="' + seg[k].pct + '"/>');
    }
    regels.push('  </workout>');
    regels.push('</workout_file>');
    return {bestand: regels.join('\n')};
  }
  return null;
}

// ---------- Logo uit D1 ----------

async function serveerLogo(env) {
  let row = null;
  try { row = await env.DB.prepare('SELECT mime, data FROM logo WHERE id=1').first(); } catch (e) { row = null; }
  if (!row || !row.data) return new Response('', {status: 404});
  const bytes = Uint8Array.from(atob(row.data), function(c) { return c.charCodeAt(0); });
  return new Response(bytes, {headers: {
    'Content-Type': row.mime || 'image/jpeg',
    'Cache-Control': 'public, max-age=86400'
  }});
}

// ---------- OAuth ----------

async function handleAuth(request, env, url) {
  const redirectUri = url.origin + '/auth';
  const code = url.searchParams.get('code');
  if (!code) {
    const authUrl = 'https://www.strava.com/oauth/authorize?client_id=' + env.STRAVA_CLIENT_ID +
      '&response_type=code&redirect_uri=' + encodeURIComponent(redirectUri) +
      '&approval_prompt=force&scope=read_all,profile:read_all,activity:read_all';
    return Response.redirect(authUrl, 302);
  }
  const res = await fetch('https://www.strava.com/oauth/token', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({
      client_id: env.STRAVA_CLIENT_ID,
      client_secret: env.STRAVA_CLIENT_SECRET,
      code: code, grant_type: 'authorization_code'
    })
  });
  if (!res.ok) return new Response('Strava-koppeling mislukt: ' + res.status, {status: 502});
  const t = await res.json();
  await env.DB.prepare(
    'INSERT INTO strava_tokens (athlete_id, access_token, refresh_token, expires_at) VALUES (?,?,?,?) ' +
    'ON CONFLICT(athlete_id) DO UPDATE SET access_token=excluded.access_token, ' +
    'refresh_token=excluded.refresh_token, expires_at=excluded.expires_at'
  ).bind(t.athlete.id, t.access_token, t.refresh_token, t.expires_at).run();
  await syncStrava(env);
  return Response.redirect(url.origin + '/', 302);
}

// ---------- Dashboard (mobiel) ----------

const CSS = [
  ':root{color-scheme:light}',
  '*{box-sizing:border-box}',
  'body{font-family:-apple-system,system-ui,sans-serif;margin:0;background:#f4f7fb;color:#1e293b;padding-bottom:calc(50px + env(safe-area-inset-bottom))}',
  'header{position:sticky;top:0;background:#0f172a;padding:12px 16px;z-index:5;color:#fff;box-shadow:0 2px 10px rgba(2,6,23,.30);display:flex;align-items:center;gap:12px}',
  'header img{width:46px;height:46px;border-radius:10px;object-fit:cover}',
  'main{padding:14px;max-width:760px;margin:0 auto}',
  '.hero{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:12px}',
  '.kpi{background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:14px;box-shadow:0 1px 4px rgba(30,41,59,.06)}',
  '.kpi .v{font-size:26px;font-weight:800;color:#2563eb;line-height:1.1}',
  '.kpi .l{font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;margin-top:3px}',
  '.banner{background:linear-gradient(135deg,#2563eb,#60a5fa);color:#ffffff;border-radius:16px;padding:16px;margin-bottom:12px;box-shadow:0 4px 14px rgba(37,99,235,.25)}',
  '.banner h3{margin:0 0 6px;font-size:15px}',
  '.banner .t{font-size:13px;opacity:.92}',
  '.balk{height:10px;background:rgba(255,255,255,.35);border-radius:5px;margin-top:10px;overflow:hidden}',
  '.balk>div{height:100%;background:#ffffff;border-radius:5px}',
  '.trends{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin-bottom:12px}',
  '.trend{background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:12px 14px;box-shadow:0 1px 4px rgba(30,41,59,.06)}',
  '.trend .p{font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.05em}',
  '.trend .v{font-size:22px;font-weight:800;color:#1e293b;margin-top:2px}',
  '.d{font-size:12px;font-weight:600;margin-top:3px}',
  '.d.goed{color:#16a34a}.d.slecht{color:#dc2626}.d.neutraal{color:#64748b}',
  '.tellers{display:grid;grid-template-columns:1fr;gap:12px;margin-bottom:12px}',
  '@media(min-width:600px){.tellers{grid-template-columns:1fr 1fr}}',
  '.odo{display:flex;align-items:flex-start;gap:5px;margin-top:8px;flex-wrap:wrap}',
  '.odo .cijfer{height:64px;min-width:44px;overflow:hidden;background:#1e293b;border-radius:9px;box-shadow:inset 0 -3px 8px rgba(0,0,0,.45)}',
  '.odo .strip{display:flex;flex-direction:column;transform:translateY(0);transition:transform 1.2s cubic-bezier(.25,.7,.2,1)}',
  '.odo .strip span{height:64px;min-width:44px;display:block;text-align:center;line-height:64px;font-size:40px;font-weight:800;color:#f8fafc;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}',
  '.odo .komma{height:64px;line-height:74px;font-size:30px;font-weight:800;color:#ea580c;font-family:ui-monospace,monospace}',
  '.odo .komma b{color:#64748b;font-weight:800}',
  '.odo .eenheid{align-self:flex-end;padding-bottom:6px;line-height:1;font-size:20px;font-weight:800;color:#64748b;font-family:ui-monospace,monospace}',
  '.blokken{display:grid;grid-template-columns:1fr;gap:12px;margin-bottom:12px}',
  '@media(min-width:600px){.blokken{grid-template-columns:1fr 1fr}}',
  '.blok{background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:14px;box-shadow:0 1px 4px rgba(30,41,59,.06)}',
  '.blok h3{margin:0 0 10px;font-size:11px;color:#ffffff;display:inline-block;padding:4px 10px;border-radius:6px;text-transform:uppercase;letter-spacing:.08em;font-weight:800}',
  '.blok.blauw{border-top:4px solid #2563eb}',
  '.blok.groen{border-top:4px solid #16a34a}',
  '.blok.paars{border-top:4px solid #7c3aed}',
  '.blok.oranje{border-top:4px solid #ea580c}',
  '.blok.blauw h3{background:#2563eb}',
  '.blok.groen h3{background:#16a34a}',
  '.blok.paars h3{background:#7c3aed}',
  '.blok.oranje h3{background:#ea580c}',
  '.metrics{display:grid;grid-template-columns:1fr 1fr;gap:10px}',
  '.m .v{font-size:19px;font-weight:800;color:#1e293b}',
  '.m .l{font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.04em}',
  '.mini{background:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;padding:8px 10px;margin-top:8px;font-size:13px;color:#1e293b}',
  '.mini .kop{font-size:11px;color:#64748b;text-transform:uppercase;letter-spacing:.04em;margin-bottom:4px}',
  '#gewichtchart{width:100%;height:110px;margin-top:10px}',
  '.chart{margin-top:10px}',
  '.chartwrap{display:flex;align-items:stretch;gap:4px}',
  '.ylabels{display:flex;flex-direction:column;justify-content:space-between;font-size:10px;color:#94a3b8;min-width:24px;text-align:right;height:100px}',
  '.plot{flex:1}',
  '.plot svg{width:100%;height:100px;display:block}',
  '.gridline{stroke:#e2e8f0;stroke-width:1}',
  '.ideallijn{stroke:#a78bfa;stroke-width:1.5;stroke-dasharray:5 4}',
  '.xlabels{display:flex;justify-content:space-between;font-size:10px;color:#94a3b8;margin-left:28px;margin-top:2px}',
  '.legende{font-size:11px;color:#64748b;margin-top:4px}',
  'button{background:#eef2f7;color:#1e293b;border:1px solid #dbe3ee;border-radius:10px;padding:9px 12px;font-size:13px;font-weight:600;min-height:36px;-webkit-tap-highlight-color:transparent}',
  'button.ign{background:#fef2f2;color:#b91c1c;border-color:#fecaca}button.ign.aan{background:#dc2626;color:#ffffff;border-color:#dc2626}',
  'button.ww{background:#ecfdf5;color:#047857;border-color:#a7f3d0}button.ww.aan{background:#0d9488;color:#ffffff;border-color:#0d9488}',
  'button.sync{background:#2563eb;color:#ffffff;border-color:#2563eb;font-weight:700}',
  '.coachknop{width:100%}',
  '#coachtekst{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px;font-size:14px;line-height:1.55;white-space:pre-wrap;margin-top:10px;display:none}',
  '#coachtekst .blok{box-shadow:none}',
  '.coachgrid{display:grid;grid-template-columns:1fr;gap:8px;margin-top:8px}',
  '@media(min-width:600px){.coachgrid{grid-template-columns:1fr 1fr}}',
  '.coachkop{font-weight:800;font-size:14px;color:#1e293b}',
  '.coachtekstblok{font-size:13px;line-height:1.5;margin-top:6px}',
  '.coachslot{margin-top:10px;font-size:12px;color:#64748b;text-align:center}',
'.koersbadge{display:inline-block;font-size:11px;font-weight:700;padding:2px 8px;border-radius:10px;background:#e2e8f0;color:#334155;margin-left:6px;vertical-align:middle}',
'.ictknop{background:none;border:none;padding:5px;cursor:pointer;color:#2563eb;line-height:0}',
'.ictknop.prullen{color:#dc2626}',
'.ictknop:hover{background:#e2e8f0;border-radius:8px}',
'.topnav{display:flex;gap:6px;margin-left:auto;align-items:center}',
'.topnav a{padding:6px 9px;border-radius:10px;background:rgba(255,255,255,.15);color:#fff;text-decoration:none;font-size:14px;font-weight:700;display:inline-flex;align-items:center;line-height:0}',
'.topnav a.aan{background:#fff;color:#1e293b}',
'.topnav a.uit{background:none;font-weight:600;opacity:.75;padding:6px 8px;display:inline-flex;align-items:center;line-height:0}',
'.topnav .topnav-sync{border:none;border-radius:10px;background:rgba(255,255,255,.15);color:#fff;cursor:pointer;padding:6px 9px;display:inline-flex;align-items:center;line-height:0}',
'.topnav .topnav-sync:hover{background:rgba(255,255,255,.3)}',
'.topnav .topnav-sync.draait svg{animation:syncdraai 1s linear infinite}',
'@keyframes syncdraai{to{transform:rotate(360deg)}}',
'.radarwrap{margin:0 -14px -14px;width:calc(100% + 28px)}',
'.radarlegenda{font-size:12px;color:#64748b;text-align:center;margin-top:6px}',
'.radarlegenda b{color:#1e293b}',
'body.gast .form, body.gast .sync, body.gast #coachblok{display:none}',
  'details{background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;margin-bottom:10px;box-shadow:0 1px 4px rgba(30,41,59,.06);overflow:hidden}',
  'summary{cursor:pointer;font-weight:700;font-size:14px;padding:14px;-webkit-tap-highlight-color:transparent;list-style-position:inside}',
  'details[open] summary{border-bottom:1px solid #e2e8f0}',
  '.inhoud{padding:12px 14px 14px}',
  '.row{background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:10px 12px;margin-bottom:8px;display:flex;flex-wrap:wrap;gap:6px;align-items:center}',
  '.row.ignored{opacity:.4}',
  '.datum{font-size:12px;color:#64748b;min-width:88px}',
  '.naam{flex:1;min-width:120px;font-size:14px;color:#1e293b}',
  '.km{font-size:13px;font-weight:600;color:#1e293b}',
  '.form{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:10px}',
  '.form input,.form select{background:#ffffff;color:#1e293b;border:1px solid #dbe3ee;border-radius:10px;padding:9px;font-size:16px;-webkit-appearance:none;appearance:none}',
  '.klein{font-size:12px;color:#64748b}',
  '.toast{position:fixed;bottom:16px;left:50%;transform:translateX(-50%);background:#2563eb;color:#ffffff;padding:10px 18px;border-radius:22px;font-size:13px;font-weight:600;display:none;box-shadow:0 4px 12px rgba(37,99,235,.35)}'
,
  '#scanoverlay{position:fixed;inset:0;background:rgba(2,6,23,.94);z-index:100;display:none;align-items:center;justify-content:center;flex-direction:column;gap:12px;color:#fff;padding:20px}',
  '#scanoverlay .klein{color:#cbd5e1;text-align:center}',
  '#scanoverlay #scanvideo{width:min(92vw,420px);height:min(45vh,420px);border-radius:12px;overflow:hidden;background:#000}',
  '#scanoverlay video{width:100%;height:100%;object-fit:cover}'
].join('\n');

// Client-JavaScript bewust zonder backticks en ${}, zodat dit bestand
// als gewone JS-string geplakt kan worden zonder template-conflicten.
const CLIENT_JS = [
  "var $ = function(id){ return document.getElementById(id); };",
  "function esc(s){ return String(s == null ? '' : s).replace(/[&<>\\\"]/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','\\\"':'&quot;'}[c]; }); }",
  "function fmt(n){ return (n == null ? 0 : n).toLocaleString('nl-NL', {maximumFractionDigits:1}); }",
  "function fmt0(n){ return (n == null ? 0 : n).toLocaleString('nl-NL', {maximumFractionDigits:0}); }",
  "function kpi(v, l){ return '<div class=\"kpi\"><div class=\"v\">' + v + '</div><div class=\"l\">' + l + '</div></div>'; }",
  "function trend(p, v, d, goedBijStijging){",
  "  var cls = 'neutraal', pijl = '\\u25b6  ' + fmt(d) + ' km';",
  "  if (d > 0.5) { cls = goedBijStijging ? 'goed' : 'slecht'; pijl = '\\u25b2 ' + fmt(d) + ' km'; }",
  "  if (d < -0.5) { cls = goedBijStijging ? 'slecht' : 'goed'; pijl = '\\u25bc ' + fmt(Math.abs(d)) + ' km'; }",
  "  if (d == null || isNaN(d)) { cls = 'neutraal'; pijl = '-'; }",
  "  return '<div class=\"trend\"><div class=\"p\">' + p + '</div><div class=\"v\">' + v + '</div><div class=\"d ' + cls + '\">' + pijl + '</div></div>';",
  "}",
  "function trendPijl(d, goedBijStijging){",
  "  if (d == null || isNaN(d)) return '';",
  "  var cls = 'neutraal', pijl = '▲ ' + fmt(d) + ' km';",
  "  if (d > 0.5) { cls = goedBijStijging ? 'goed' : 'slecht'; pijl = '▲ ' + fmt(d) + ' km'; }",
  "  if (d < -0.5) { cls = goedBijStijging ? 'slecht' : 'goed'; pijl = '▼ ' + fmt(Math.abs(d)) + ' km'; }",
  "  return '<div class=\"d ' + cls + '\">' + pijl + '</div>';",
  "}",
  "function metric(v, l){ return '<div class=\"m\"><div class=\"v\">' + v + '</div><div class=\"l\">' + l + '</div></div>'; }",
  "function odZet(el, v, eenheid, dec, min){",
  "  var s = String(Math.floor(v));",
  "  while (s.length < min) s = '0' + s;",
  "  var r = Math.round(v * 10), d0 = ((r % 10) + 10) % 10;",
  "  var html = '';",
  "  for (var i = 0; i < s.length; i++) {",
  "    html += '<div class=\"cijfer\" data-c=\"' + s.charAt(i) + '\"><div class=\"strip\">';",
  "    for (var j = 0; j < 10; j++) html += '<span>' + j + '</span>';",
  "    html += '</div></div>';",
  "  }",
  "  if (dec) html += '<div class=\"komma\">,<b>' + d0 + '</b></div>';",
  "  if (eenheid) html += '<div class=\"eenheid\">' + eenheid + '</div>';",
  "  el.innerHTML = html;",
  "}",
  "function rollTeller(){",
  "  var cs = document.querySelectorAll('.odo .cijfer');",
  "  for (var i = 0; i < cs.length; i++) {",
  "    var st = cs[i].querySelector('.strip');",
  "    var c = parseInt(cs[i].getAttribute('data-c'), 10) || 0;",
  "    st.style.transform = 'translateY(' + (-c * 64) + 'px)';",
  "  }",
  "}",
  "function laadTeller(){",
  "  fetch('/api/dashboard').then(function(r){ return r.json(); }).then(function(d){",
  "    odZet($('odo_km'), Math.round(d.totaal.km), 'km', false, 4);",
  "    odZet($('odo_uur'), Math.round(d.totaal.uur), 'u', false, 2);",
  "    odZet($('odo_ritten'), d.totaal.aantal, '', false, 3);",
  "    odZet($('odo_jaar'), Math.round(d.jaar.km), 'km', false, 4);",
  "    setTimeout(rollTeller, 120);",
  "  });",
  "}",
  "function laadDash(){",
  "  fetch('/api/dashboard').then(function(r){ return r.json(); }).then(function(d){",
  "    var b = $('banner');",
  "    if (d.planweek_km > 0) {",
  "      var pct = Math.min(100, Math.round(d.week.km / d.planweek_km * 100));",
  "      b.innerHTML = '<h3>Op de goede weg?</h3>' +",
  "        '<div class=\"t\">Deze week: <b>' + fmt(d.week.km) + ' km</b> gereden van <b>' + fmt(d.planweek_km) + ' km</b> gepland (' + pct + '%)</div>' +",
  "        '<div class=\"balk\"><div style=\"width:' + pct + '%\"></div></div>';",
  "    } else {",
  "      b.innerHTML = '<h3>Op de goede weg?</h3>' +",
  "        '<div class=\"t\">Deze week staan geen trainingen in het schema. Plan je ritten en je ziet hier je voortgang.</div>';",
  "    }",
  "    var k = '';",
  "    for (var i = 0; i < d.komende.length; i++) {",
  "      var p = d.komende[i];",
  "      k += '<div class=\"row\"><div class=\"datum\">' + esc(p.datum) + '</div>' +",
  "        '<div class=\"naam\">' + esc(p.omschrijving) + '<div class=\"klein\">' + esc(p.type) + '</div></div>' +",
  "        '<div class=\"km\">' + fmt(p.geplande_km) + ' km</div></div>';",
  "    }",
  "    var langste = d.conditie.langste || 0;",
  "    var lp = Math.min(100, Math.round(langste / 235 * 100));",
  "    $('blokTraining').innerHTML =",
  "      '<div class=\"metrics\">' +",
  "      '<div class=\"m\"><div class=\"v\">' + fmt(d.week.km) + ' km</div><div class=\"l\">deze week</div>' + trendPijl(d.week.delta, true) + '</div>' +",
  "      metric(fmt(d.week.uur) + ' u', 'fietstijd week') +",
  "      '<div class=\"m\"><div class=\"v\">' + fmt(d.maand.km) + ' km</div><div class=\"l\">deze maand</div>' + trendPijl(d.maand.delta, true) + '</div>' +",
  "      '</div>' +",
  "      '<div class=\"mini\"><div class=\"kop\">Komende trainingen</div>' + (k || '<span class=\"klein\">Geen gepland</span>') + '</div>' +",
  "      '<div class=\"mini\"><div class=\"kop\">Langste rit t.o.v. 235 km</div>' +",
  "      fmt(langste) + ' km (' + lp + '%)<div class=\"balk\" style=\"background:#e2e8f0\"><div style=\"width:' + lp + '%;background:linear-gradient(90deg,#2563eb,#60a5fa)\"></div></div></div>';",
  "    $('blokConditie').innerHTML =",
  "      '<div class=\"metrics\">' +",
  "      metric(fmt(d.conditie.snelheid) + ' km/u', 'gem. snelheid (30 d)') +",
  "      metric(d.conditie.watt ? fmt0(d.conditie.watt) + ' W' : '-', 'gem. vermogen (30 d)') + '</div>' +",
  "      '<div class=\"mini\"><div class=\"kop\">Eigen records</div>Langste rit: ' + fmt(langste) + ' km<br>Doel: 235 km aan 28 km/u</div>';",
  "    var g = d.gewicht;",
  "    if (!g) {",
  "      /* gewicht verborgen voor de gastcode */",
  "    } else if (g.nu != null) {",
  "      var d7 = g.delta7 == null ? '-' : (g.delta7 > 0 ? '+' : '') + fmt(Math.round(g.delta7*10)/10), d30 = g.delta30 == null ? '-' : (g.delta30 > 0 ? '+' : '') + fmt(Math.round(g.delta30*10)/10);",
  "      var c7 = g.delta7 == null ? 'neutraal' : (g.delta7 <= 0 ? 'goed' : 'slecht');",
  "      var c30 = g.delta30 == null ? 'neutraal' : (g.delta30 <= 0 ? 'goed' : 'slecht');",
  "      $('blokGewicht').innerHTML =",
  "        '<div class=\"metrics\">' +",
  "        metric(fmt(g.nu) + ' kg', 'huidige gewicht') +",
  "        (g.demo ? metric(fmt(g.doel) + ' kg', 'doel gewicht') : metric(fmt(88 + (g.nu - 90)) + ' kg', 'doel gewicht 88-90')) + '</div>' +",
  "        '<div class=\"d ' + c7 + '\">\\u25b6 ' + d7 + ' kg in 7 dagen</div>' +",
  "        '<div class=\"d ' + c30 + '\">\\u25b6 ' + d30 + ' kg in 30 dagen</div>' +",
  "        grafiekGewicht(g.reeks, g.demo ? g.doel : 89, (d.grafiek && d.grafiek.gewicht) || null);",
  "    } else {",
  "      $('blokGewicht').innerHTML = '<div class=\"klein\">Nog geen metingen. Vul dagelijks je gewicht in onder Gewicht historie.</div>';",
  "    }",
  "    if (d.slaap.gem7 != null) {",
  "      $('blokSlaap').innerHTML =",
  "        '<div class=\"metrics\">' +",
  "        metric(fmt(Math.round(d.slaap.gem7*10)/10) + ' u', 'gem. laatste 7 nachten') +",
  "        metric(d.slaap.laatst ? esc(d.slaap.laatst) : '-', 'laatst naar bed om') + '</div>' +",
  "        '<div class=\"mini\"><div class=\"kop\">Doel</div>7,5-8 uur en vóór 23:00 naar bed</div>';",
  "    } else {",
  "      $('blokSlaap').innerHTML = '<div class=\"klein\">Nog geen slaapregistraties. Vul ze dagelijks in onder Slaap historie.</div>';",
  "    }",
  "    try { tekenRadar(d); } catch (e) { /* radar mag de rest van het dashboard niet breken */ }",
  "  });",
  "}",
  "function clampPct(v){ return Math.max(0, Math.min(100, v)); }",
  "function radarscores(d){",
  "  var start = Date.parse('2026-12-28T00:00:00Z'), einde = Date.parse('2027-05-17T00:00:00Z'), nu = Date.now();",
  "  var weeks = Math.max(0, (nu - start) / (7 * 24 * 3600 * 1000));",
  "  var verwachtLang = Math.max(30, 235 * Math.min(weeks, 20) / 20);",
  "  var langste = d.conditie.langste || 0;",
  "  var rb = d.radar || {}, sc = function(o, van, doel){ var x = rb[o] || {}; return {van: x.van != null ? x.van : van, doel: x.doel != null ? x.doel : doel}; };",
  "  var pct = function(w, s){ return (s.doel == null || s.van == null || s.doel == s.van) ? null : clampPct((w - s.van) / (s.doel - s.van) * 100); };",
  "  var st = sc('training', 0, d.planweek_km), sf = sc('ftp', 0, 260), slr = sc('langste', 0, verwachtLang), sg = sc('gewicht', 100, 88), ss = sc('slaap', 0, 7.5);",
  "  var scores = [",
  "    { naam: 'Training', score: d.planweek_km > 0 ? pct(d.week.km, st) : null,",
  "      tekst: d.planweek_km > 0 ? fmt(d.week.km) + ' / ' + fmt(st.doel) + ' km' : 'geen schema' },",
  "    { naam: 'FTP', score: d.ftp ? pct(d.ftp, sf) : null,",
  "      tekst: d.ftp ? fmt0(d.ftp) + ' / ' + fmt0(sf.doel) + ' W' : 'geen FTP' },",
  "    { naam: 'Lange rit', score: langste > 0 ? pct(langste, slr) : null,",
  "      tekst: langste > 0 ? fmt(langste) + ' / ' + fmt(Math.round(slr.doel)) + ' km' : 'geen ritten' },",
  "    { naam: 'Gewicht', score: (d.gewicht && d.gewicht.nu != null) ? pct(d.gewicht.nu, sg) : null,",
  "      tekst: (d.gewicht && d.gewicht.nu != null) ? fmt(d.gewicht.nu) + ' / ' + fmt(sg.doel) + ' kg' : 'geen metingen' },",
  "    { naam: 'Slaap', score: d.slaap.gem7 != null ? pct(d.slaap.gem7, ss) : null,",
  "      tekst: d.slaap.gem7 != null ? fmt(Math.round(d.slaap.gem7 * 10) / 10) + ' / ' + fmt(Math.round(ss.doel * 10) / 10) + ' u' : 'geen metingen' }",
  "  ];",
  "  for (var i = 0; i < scores.length; i++) { scores[i].waarde = scores[i].score == null ? null : 100 - scores[i].score; }",
  "  return scores;",
  "}",
  "function tekenRadar(d){",
  "  var el = $('radar'); if (!el) return;",
  "  var sc = radarscores(d);",
  "  var n = sc.length, W = 430, H = 340, cx = W / 2, cy = 150, R = 92;",
  "  var punt = function(i, frac){ var a = -Math.PI / 2 + i * 2 * Math.PI / n; return [cx + Math.cos(a) * R * frac, cy + Math.sin(a) * R * frac]; };",
  "  var s = '<svg viewBox=\"0 0 ' + W + ' ' + H + '\" style=\"width:100%;height:auto\" role=\"img\" aria-label=\"Doelradar\">';",
  "  for (var ring = 1; ring <= 4; ring++) {",
  "    var f = ring / 4, poly = '';",
  "    for (var i = 0; i < n; i++) { var p = punt(i, f); poly += (i ? ' ' : '') + p[0].toFixed(1) + ',' + p[1].toFixed(1); }",
  "    s += '<polygon points=\"' + poly + '\" fill=\"' + (ring % 2 ? '#f4f6f4' : '#ffffff') + '\" stroke=\"#d8ded8\" stroke-width=\"1\"/>';",
  "  }",
  "  for (var i = 0; i < n; i++) {",
  "    var p = punt(i, 1);",
  "    s += '<line x1=\"' + cx + '\" y1=\"' + cy + '\" x2=\"' + p[0].toFixed(1) + '\" y2=\"' + p[1].toFixed(1) + '\" stroke=\"#d8ded8\" stroke-width=\"1\"/>';",
  "  }",
  "  var kleuren = ['#8fb39a','#b1bf9a','#d3c793','#d3ab8a','#c69588'];",
  "  var poly = '';",
  "  for (var i = 0; i < n; i++) {",
  "    var f = sc[i].waarde == null ? 1 : sc[i].waarde / 100;",
  "    var p = punt(i, f); poly += (i ? ' ' : '') + p[0].toFixed(1) + ',' + p[1].toFixed(1);",
  "    s += '<circle cx=\"' + p[0].toFixed(1) + '\" cy=\"' + p[1].toFixed(1) + '\" r=\"4\" fill=\"' + kleuren[Math.min(4, Math.floor(f * 5))] + '\" stroke=\"#fff\" stroke-width=\"1.5\"/>';",
  "  }",
  "  s += '<polygon points=\"' + poly + '\" fill=\"rgba(122,146,132,.14)\" stroke=\"#7a9284\" stroke-width=\"1.5\" stroke-linejoin=\"round\"/>';",
  "  s += '<circle cx=\"' + cx + '\" cy=\"' + cy + '\" r=\"3\" fill=\"#7a9284\"/>';",
  "  for (var i = 0; i < n; i++) {",
  "    var p = punt(i, 1.22), anker = 'middle', dx = 0;",
  "    if (p[0] < cx - 8) { anker = 'end'; dx = -8; } else if (p[0] > cx + 8) { anker = 'start'; dx = 8; }",
  "    var naamY = p[1] - 2;",
  "    if (i === 0) naamY = p[1] - 8;",
  "    s += '<text x=\"' + (p[0] + dx).toFixed(1) + '\" y=\"' + naamY.toFixed(1) + '\" text-anchor=\"' + anker + '\" font-size=\"12\" font-weight=\"700\" fill=\"#3f5448\">' + esc(sc[i].naam) + '</text>';",
  "    s += '<text x=\"' + (p[0] + dx).toFixed(1) + '\" y=\"' + (naamY + 14).toFixed(1) + '\" text-anchor=\"' + anker + '\" font-size=\"10.5\" fill=\"#6b7d71\">' + esc(sc[i].tekst) + '</text>';",
  "  }",
  "  var sch = [\"Op koers\", \"Ver van doel\"], sy = H - 26, sw = 34, sx = cx - (5 * sw) / 2;",
  "  for (var k = 0; k < 5; k++) {",
  "    s += '<rect x=\"' + (sx + k * sw).toFixed(1) + '\" y=\"' + sy + '\" width=\"' + sw + '\" height=\"9\" rx=\"2\" fill=\"' + kleuren[k] + '\"/>';",
  "  }",
  "  s += '<text x=\"' + (sx - 8) + '\" y=\"' + (sy + 8.5) + '\" text-anchor=\"end\" font-size=\"10.5\" fill=\"#3f5448\" font-weight=\"700\">' + sch[0] + '</text>';",
  "  s += '<text x=\"' + (sx + 5 * sw + 8) + '\" y=\"' + (sy + 8.5) + '\" text-anchor=\"start\" font-size=\"10.5\" fill=\"#3f5448\" font-weight=\"700\">' + sch[1] + '</text>';",
  "  s += '</svg>';",
  "  el.innerHTML = s;",
  "}",
  "function grafiekGewicht(reeks, doel, bereik){",
  "  if (!reeks || reeks.length < 2) return '';",
  "  var dagMs = function(d){ return Date.parse(d + 'T00:00:00Z'); };",
  "  var x0 = dagMs(reeks[0].datum), x1 = Date.parse('2027-05-17T00:00:00Z');",
  "  var huidig = reeks[reeks.length - 1].gewicht_kg;",
  "  var doelw = doel || 89; var min = doelw - 1, max = huidig, i;",
  "  if (bereik && bereik.min != null && bereik.max != null && bereik.max > bereik.min) { min = bereik.min; max = bereik.max; for (i = 0; i < reeks.length; i++) { var v = reeks[i].gewicht_kg; if (v < min) min = v; if (v > max) max = v; } } else { for (i = 0; i < reeks.length; i++) { var v = reeks[i].gewicht_kg; if (v < min) min = v; if (v > max) max = v; } var marge = (max - min) * 0.15 || 1; min -= marge; max += marge; }",
  "  var W = 300, H = 100;",
  "  var X = function(x){ return 4 + (W - 8) * (x - x0) / (x1 - x0); };",
  "  var Y = function(v){ return 6 + (H - 12) * (1 - (v - min) / (max - min)); };",
  "  var pts = '', grid = '', ylabels = '', i2;",
  "  for (i = 0; i < reeks.length; i++) pts += X(dagMs(reeks[i].datum)).toFixed(1) + ',' + Y(reeks[i].gewicht_kg).toFixed(1) + ' ';",
  "  for (i2 = 0; i2 <= 2; i2++) { var gv = max - (max - min) * i2 / 2; grid += '<line class=\"gridline\" x1=\"0\" y1=\"' + Y(gv).toFixed(1) + '\" x2=\"' + W + '\" y2=\"' + Y(gv).toFixed(1) + '\"/>'; ylabels += '<span>' + fmt(Math.round(gv)) + '</span>'; }",
  "  var nu = Date.now(); if (nu < x0) nu = x0; if (nu > x1) nu = x1;",
  "  var doellijn = Math.max(min, Math.min(max, doelw));",
  "  var ideal = '<line class=\"ideallijn\" x1=\"' + X(nu).toFixed(1) + '\" y1=\"' + Y(Math.max(min, Math.min(max, huidig))).toFixed(1) + '\" x2=\"' + W + '\" y2=\"' + Y(doellijn).toFixed(1) + '\"/>';",
  "  return '<div class=\"chart\"><div class=\"chartwrap\"><div class=\"ylabels\">' + ylabels + '</div><div class=\"plot\"><svg viewBox=\"0 0 ' + W + ' ' + H + '\" preserveAspectRatio=\"none\">' + grid + ideal + '<polyline points=\"' + pts + '\" fill=\"none\" stroke=\"#7c3aed\" stroke-width=\"2\"/></svg></div></div>' +",
  "    '<div class=\"xlabels\"><span>' + esc(reeks[0].datum.slice(5)) + '</span><span>17-05</span></div>' +",
  "    '<div class=\"legende\"><span style=\"color:#a78bfa\">- -</span> ideaaltraject naar ' + fmt(doelw) + ' kg op 17 mei 2027</div></div>';",
  "}",
  "function grafiekSnelheid(reeks, bereik){",
  "  if (!reeks || reeks.length < 2) return '';",
  "  var min = Infinity, max = -Infinity, i;",
  "  for (i = 0; i < reeks.length; i++) { var v = reeks[i].snelheid_km_u; if (v < min) min = v; if (v > max) max = v; }",
  "  if (bereik && bereik.min != null && bereik.max != null && bereik.max > bereik.min) { min = bereik.min; max = bereik.max; for (i = 0; i < reeks.length; i++) { var v2 = reeks[i].snelheid_km_u; if (v2 < min) min = v2; if (v2 > max) max = v2; } } else { min = Math.min(min, 28); max = Math.max(max, 28); var marge = (max - min) * 0.15 || 2; min -= marge; max += marge; }",
  "  var W = 300, H = 100, n = reeks.length;",
  "  var X = function(i){ return 4 + (W - 8) * i / (n - 1); };",
  "  var Y = function(v){ return 6 + (H - 12) * (1 - (v - min) / (max - min)); };",
  "  var pts = '', grid = '', ylabels = '', i2;",
  "  for (i = 0; i < n; i++) pts += X(i).toFixed(1) + ',' + Y(reeks[i].snelheid_km_u).toFixed(1) + ' ';",
  "  for (i2 = 0; i2 <= 2; i2++) { var gv = max - (max - min) * i2 / 2; grid += '<line class=\"gridline\" x1=\"0\" y1=\"' + Y(gv).toFixed(1) + '\" x2=\"' + W + '\" y2=\"' + Y(gv).toFixed(1) + '\"/>'; ylabels += '<span>' + fmt(Math.round(gv)) + '</span>'; }",
  "  var ideal = '<line class=\"ideallijn\" x1=\"0\" y1=\"' + Y(28).toFixed(1) + '\" x2=\"' + W + '\" y2=\"' + Y(28).toFixed(1) + '\"/>';",
  "  return '<div class=\"chart\"><div class=\"chartwrap\"><div class=\"ylabels\">' + ylabels + '</div><div class=\"plot\"><svg viewBox=\"0 0 ' + W + ' ' + H + '\" preserveAspectRatio=\"none\">' + grid + ideal + '<polyline points=\"' + pts + '\" fill=\"none\" stroke=\"#16a34a\" stroke-width=\"2\"/></svg></div></div>' +",
  "    '<div class=\"xlabels\"><span>' + esc(reeks[0].datum_lokaal.slice(5)) + '</span><span>' + esc(reeks[n-1].datum_lokaal.slice(5)) + '</span></div>' +",
  "    '<div class=\"legende\"><span style=\"color:#a78bfa\">- -</span> doel: 28 km/u gemiddeld</div></div>';",
  "}",
  "function laadPlan(){",
  "  fetch('/api/plan').then(function(r){ return r.json(); }).then(function(plan){",
  "    var html = '';",
  "    for (var j = 0; j < plan.length; j++) {",
  "      var p = plan[j];",
  "      html += '<div class=\"row\"><div class=\"datum\">' + esc(p.datum) + '</div>' +",
  "        '<div class=\"naam\">' + esc(p.omschrijving) + '<div class=\"klein\">' + esc(p.type) +",
  "        (p.opmerking ? ' &middot; ' + esc(p.opmerking) : '') + '</div></div>' +",
  "        '<div class=\"km\">' + fmt(p.geplande_km) + ' km<br><span class=\"klein\">' + fmt(p.geplande_uur) + ' u</span></div>' +",
  "        (['interval','sweetspot','drempel','duur','herstel'].indexOf((p.type || '').toLowerCase()) >= 0 ? '<button class=\"ictknop\" title=\"Workoutbestand downloaden\" onclick=\"workoutMenu(event, ' + p.id + ')\">' + DLICOON + '</button>' : '') +",
  "        '<button class=\"ictknop prullen\" title=\"Verwijderen\" onclick=\"planWeg(' + p.id + ')\">' + PRULLENICOON + '</button></div>';",
  "    }",
  "    $('plan').innerHTML = html || '<div class=\"klein\">Nog geen trainingen gepland.</div>';",
  "    $('aantalPlan').textContent = plan.length;",
  "  });",
  "}",
  "function laadRitten(){",
  "  fetch('/api/activities').then(function(r){ return r.json(); }).then(function(acts){",
  "    $('aantalRitten').textContent = acts.length;",
  "    var max = Math.min(15, acts.length);",
  "    var html = '';",
  "    for (var i = 0; i < max; i++) {",
  "      var a = acts[i];",
  "      html += '<div class=\"row' + (a.genegeerd ? ' ignored' : '') + '\">' +",
  "        '<div class=\"datum\">' + esc(a.datum_lokaal) + '</div>' +",
  "        '<div class=\"naam\">' + esc(a.naam) + '<div class=\"klein\">' + esc(a.sporttype) +",
  "          (a.gem_watt ? ' &middot; ' + Math.round(a.gem_watt) + ' W' : '') +",
  "          (a.gem_hartslag ? ' &middot; ' + Math.round(a.gem_hartslag) + ' bpm' : '') +",
  "          (a.notitie ? ' &middot; ' + esc(a.notitie) : '') + '</div></div>' +",
  "        '<div class=\"km\">' + fmt(a.afstand_km) + ' km<br><span class=\"klein\">' + fmt(a.snelheid_km_u) + ' km/u</span></div>' +",
  "        '<button class=\"ww' + (a.woonwerk ? ' aan' : '') + '\" onclick=\"act(' + a.id + ',\\'woonwerk\\')\">WW</button>' +",
  "        '<button class=\"ign' + (a.genegeerd ? ' aan' : '') + '\" onclick=\"act(' + a.id + ',\\'' + (a.genegeerd ? 'activeren' : 'negeren') + '\\')\">' + (a.genegeerd ? 'Terug' : 'Negeren') + '</button>' +",
  "        '<button onclick=\"notitie(' + a.id + ')\">Notitie</button></div>';",
  "    }",
  "    if (acts.length > max) html += '<button class=\"sync\" style=\"width:100%\" onclick=\"meerRitten()\">Toon alle ' + acts.length + ' ritten</button>';",
  "    window.alleRitten = acts;",
  "    $('ritten').innerHTML = html || '<div class=\"klein\">Nog geen ritten. Koppel Strava via /auth.</div>';",
  "  });",
  "}",
  "function meerRitten(){",
  "  var acts = window.alleRitten || [];",
  "  var html = '';",
  "  for (var i = 0; i < acts.length; i++) {",
  "    var a = acts[i];",
  "    html += '<div class=\"row' + (a.genegeerd ? ' ignored' : '') + '\">' +",
  "      '<div class=\"datum\">' + esc(a.datum_lokaal) + '</div>' +",
  "      '<div class=\"naam\">' + esc(a.naam) + '<div class=\"klein\">' + esc(a.sporttype) + '</div></div>' +",
  "      '<div class=\"km\">' + fmt(a.afstand_km) + ' km<br><span class=\"klein\">' + fmt(a.snelheid_km_u) + ' km/u</span></div>' +",
  "      '<button class=\"ww' + (a.woonwerk ? ' aan' : '') + '\" onclick=\"act(' + a.id + ',\\'woonwerk\\')\">WW</button>' +",
  "      '<button class=\"ign' + (a.genegeerd ? ' aan' : '') + '\" onclick=\"act(' + a.id + ',\\'' + (a.genegeerd ? 'activeren' : 'negeren') + '\\')\">' + (a.genegeerd ? 'Terug' : 'Negeren') + '</button>' +",
  "      '<button onclick=\"notitie(' + a.id + ')\">Notitie</button></div>';",
  "  }",
  "  $('ritten').innerHTML = html;",
  "}",
  "function laadGewicht(){",
  "  fetch('/api/gewicht').then(function(r){ return r.json(); }).then(function(g){",
  "    var demo = g && g.demo, lijst = demo ? g.rows : g;",
  "    var html = '';",
  "    for (var i = 0; i < Math.min(lijst.length, 10); i++) {",
  "      html += '<div class=\"row\"><div class=\"datum\">' + lijst[i].datum + '</div>' +",
  "        '<div class=\"naam\">' + fmt(lijst[i].gewicht_kg) + ' kg' +",
  "        (lijst[i].notitie ? '<div class=\"klein\">' + esc(lijst[i].notitie) + '</div>' : '') + '</div>' +",
  "        (demo ? '' : '<button onclick=\"gewichtWeg(\\'' + lijst[i].datum + '\\')\">Verwijder</button>') + '</div>';",
  "    }",
  "    $('gewichtlijst').innerHTML = html;",
  "  });",
  "}",
  "function laadSlaap(){",
  "  fetch('/api/slaap').then(function(r){ return r.json(); }).then(function(s){",
  "    var html = '';",
  "    var tot = 0, n = Math.min(s.length, 10);",
  "    for (var i = 0; i < n; i++) {",
  "      if (i < 7) tot += (s[i].uren || 0);",
  "      html += '<div class=\"row\"><div class=\"datum\">' + s[i].datum + '</div>' +",
  "        '<div class=\"naam\">' + fmt(s[i].uren) + ' uur' +",
  "        (s[i].bedtijd ? ' &middot; naar bed om ' + esc(s[i].bedtijd) : '') +",
  "        (s[i].notitie ? '<div class=\"klein\">' + esc(s[i].notitie) + '</div>' : '') + '</div>' +",
  "        '<button onclick=\"slaapWeg(\\'' + s[i].datum + '\\')\">Verwijder</button></div>';",
  "    }",
  "    if (n >= 7) html += '<div class=\"klein\">Gemiddeld afgelopen 7 nachten: ' + fmt(Math.round(tot/7*10)/10) + ' uur</div>';",
  "    $('slaaplijst').innerHTML = html;",
  "  });",
  "}",
  "function planOpslaan(){",
  "  var b = {datum: $('p_datum').value, omschrijving: $('p_omschrijving').value, type: $('p_type').value,",
  "    geplande_km: $('p_km').value, geplande_uur: $('p_uur').value, actie:'opslaan'};",
  "  if (!b.datum) return toast('Vul een datum in');",
  "  fetch('/api/plan', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(b)}).then(function(){ laadPlan(); laadDash(); });",
  "}",
  "function planWeg(id){",
  "  if (!confirm('Deze training verwijderen?')) return;",
  "  fetch('/api/plan', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id, actie:'verwijder'})}).then(function(){ laadPlan(); laadDash(); });",
  "}",
  "function gewichtOpslaan(){",
  "  var b = {datum: $('g_datum').value, gewicht_kg: $('g_waarde').value, notitie: $('g_notitie').value, actie:'opslaan'};",
  "  if (!b.datum || !b.gewicht_kg) return toast('Vul datum en gewicht in');",
  "  fetch('/api/gewicht', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(b)}).then(function(){ laadGewicht(); laadDash(); });",
  "}",
  "function fitdaysImport(){",
  "  var f = $('g_file').files[0];",
  "  if (!f) return toast('Kies eerst het Fitdays-exportbestand (.xlsx)');",
  "  var fd = new FormData(); fd.append('bestand', f);",
  "  toast('Bezig met importeren...');",
  "  fetch('/api/gewicht/import', {method:'POST', body: fd}).then(function(r){ return r.json(); }).then(function(res){",
  "    if (!res.ok) return toast(res.melding || 'Import mislukt');",
  "    toast('Import klaar: ' + res.toegevoegd + ' nieuw, ' + res.bijgewerkt + ' bijgewerkt, ' + res.ongewijzigd + ' bestond al' + (res.overslagen ? (', ' + res.overslagen + ' ongeldig') : ''));",
  "    $('g_file').value = '';",
  "    laadGewicht(); laadDash();",
  "  }).catch(function(){ toast('Import mislukt'); });",
  "}",
  "function gewichtWeg(datum){",
  "  if (!confirm('Meting van ' + datum + ' verwijderen?')) return;",
  "  fetch('/api/gewicht', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({datum: datum, actie:'verwijder'})}).then(function(){ laadGewicht(); laadDash(); });",
  "}",
  "function slaapOpslaan(){",
  "  var b = {datum: $('s_datum').value, uren: $('s_uren').value, bedtijd: $('s_bedtijd').value, notitie: $('s_notitie').value, actie:'opslaan'};",
  "  if (!b.datum || !b.uren) return toast('Vul datum en uren in');",
  "  fetch('/api/slaap', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(b)}).then(function(){ laadSlaap(); laadDash(); });",
  "}",
  "function slaapWeg(datum){",
  "  if (!confirm('Slaapregistratie van ' + datum + ' verwijderen?')) return;",
  "  fetch('/api/slaap', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({datum: datum, actie:'verwijder'})}).then(function(){ laadSlaap(); laadDash(); });",
  "}",
  "function act(id, actie){",
  "  fetch('/api/activiteit', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id, actie:actie})}).then(function(){ laadRitten(); laadDash(); });",
  "}",
  "function notitie(id){",
  "  var t = prompt('Notitie bij deze rit (bijv. \\'dubbel geregistreerd\\'):');",
  "  if (t === null) return;",
  "  fetch('/api/activiteit', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id:id, actie:'notitie', notitie: t})}).then(function(){ laadRitten(); laadDash(); });",
  "}",
  "function syncNow(){",
  "  var knop = document.querySelector('.topnav-sync');",
  "  if (knop) knop.classList.add('draait');",
  "  toast('Synchroniseren\\u2026');",
  "  fetch('/api/sync', {method:'POST'}).then(function(r){ return r.json(); }).then(function(r){",
  "    toast(r.ok ? r.aantal + ' ritten gesynchroniseerd' + (r.fouten && r.fouten.length ? ' — fouten: ' + r.fouten[0] : '') : (r.melding || 'Sync mislukt'));",
  "    if (knop) knop.classList.remove('draait');",
  "    laadRitten(); laadDash();",
  "  }).catch(function(){ if (knop) knop.classList.remove('draait'); });",
  "}",
  "function renderCoach(r, el){",
  "  if (!r.ok) { el.textContent = r.melding || 'Analyse mislukt'; return; }",
  "  if (!r.blokken) { el.textContent = r.tekst || ''; return; }",
  "  var kleuren = {training: 'blauw', conditie: 'groen', voeding: 'paars', slaap: 'oranje'};",
  "  var namen = {training: 'Training', conditie: 'Conditie', voeding: 'Voeding', slaap: 'Slaap'};",
  "  var html = '<div class=\"coachkop\">' + esc(r.samenvatting) + '</div>' + (r.datum ? '<div class=\"klein\" style=\"margin-top:4px\">Analyse van ' + esc(r.datum) + '</div>' : '') + '<div class=\"coachgrid\">';",
  "  for (var i = 0; i < r.blokken.length; i++) {",
  "    var b = r.blokken[i];",
  "    var cat = (b.categorie || '').toLowerCase();",
  "    var k = kleuren[cat] || 'blauw';",
  "    html += '<div class=\"blok ' + k + '\"><h3>' + esc(namen[cat] || b.categorie || 'Coach') + (b.koers ? ' <span class=\"koersbadge\">' + esc(b.koers) + '</span>' : '') + '</h3>' +",
  "      '<div class=\"coachtekstblok\">' + esc(b.tekst || '') + '</div>' +",
  "      (b.aanbeveling ? '<div class=\"mini\"><div class=\"kop\">Morgen</div>' + esc(b.aanbeveling) + '</div>' : '') +",
  "      '</div>';",
  "  }",
  "  html += '</div>' + (r.slot ? '<div class=\"coachslot\">' + esc(r.slot) + '</div>' : '') + (r.quote && r.quote.tekst ? '<div class=\"coachslot\" style=\"font-style:italic\">&quot;' + esc(r.quote.tekst) + '&quot;' + (r.quote.auteur ? ' &middot; ' + esc(r.quote.auteur) : '') + '</div>' : '');",
  "  el.innerHTML = html;",
  "}",
  "function coach(){",
  "  var el = $('coachtekst');",
  "  el.style.display = 'block';",
  "  el.innerHTML = '<div class=\"klein\">Je coach analyseert je gegevens...</div>';",
  "  fetch('/api/coach', {method:'POST'}).then(function(r){ return r.json(); }).then(function(r){",
  "    renderCoach(r, el);",
  "  }).catch(function(){ el.textContent = 'Analyse mislukt, probeer het opnieuw.'; });",
  "}",
  "function laadCoachAdvies(){",
  "  var el = $('coachtekst');",
  "  if (!el) return;",
  "  fetch('/api/coachadvies').then(function(r){ return r.json(); }).then(function(r){",
  "    if (r.ok && r.blokken && r.blokken.length) { el.style.display = 'block'; renderCoach(r, el); }",
  "  });",
  "}",
  "function coachMailOpslaan(){",
  "  fetch('/api/coachmail', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({adressen: $('cm_adressen').value})}).then(function(r){ return r.json(); }).then(function(r){",
  "    toast(r.ok ? 'E-mailadressen opgeslagen' : 'Opslaan mislukt');",
  "    laadCoachMail();",
  "  });",
  "}",
    "function bereikOpslaan(){",
  "  var radarBody = {radar_training_van: $('rd_tr_van').value, radar_training_doel: $('rd_tr_doel').value, radar_ftp_van: $('rd_ftp_van').value, radar_ftp_doel: $('rd_ftp_doel').value, radar_langste_van: $('rd_lr_van').value, radar_langste_doel: $('rd_lr_doel').value, radar_gewicht_van: $('rd_gw_van').value, radar_gewicht_doel: $('rd_gw_doel').value, radar_slaap_van: $('rd_sl_van').value, radar_slaap_doel: $('rd_sl_doel').value};",
  "  fetch('/api/radar', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(radarBody)}).then(function(r){ return r.json(); });",
  "  fetch('/api/grafiek', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({gewicht_boven: $('gb_gw_boven').value, gewicht_onder: $('gb_gw_onder').value, snelheid_boven: '', snelheid_onder: ''})}).then(function(r){ return r.json(); }).then(function(r){",
  "    toast(r.ok ? 'Diagraminstellingen opgeslagen' : 'Opslaan mislukt');",
  "    laadBereik();",
  "  });",
  "}",
  "function laadBereik(){",
  "  fetch('/api/grafiek').then(function(r){ return r.json(); }).then(function(r){",
  "    if ($('gb_gw_boven')) $('gb_gw_boven').value = r.gewicht_boven != null ? r.gewicht_boven : '';",
  "    if ($('gb_gw_onder')) $('gb_gw_onder').value = r.gewicht_onder != null ? r.gewicht_onder : '';",
  "    if ($('gb_status')) $('gb_status').textContent = 'Gewicht: ' + ((r.gewicht_boven != null && r.gewicht_onder != null) ? r.gewicht_onder + ' t/m ' + r.gewicht_boven + ' kg' : 'automatisch');",
  "    fetch('/api/radar').then(function(r2){ return r2.json(); }).then(function(r2){",
  "      var zet = function(id, v){ var el = $(id); if (el) el.value = (v != null) ? v : ''; };",
  "      zet('rd_tr_van', r2.training ? r2.training.van : null); zet('rd_tr_doel', r2.training ? r2.training.doel : null);",
  "      zet('rd_ftp_van', r2.ftp ? r2.ftp.van : null); zet('rd_ftp_doel', r2.ftp ? r2.ftp.doel : null);",
  "      zet('rd_lr_van', r2.langste ? r2.langste.van : null); zet('rd_lr_doel', r2.langste ? r2.langste.doel : null);",
  "      zet('rd_gw_van', r2.gewicht ? r2.gewicht.van : null); zet('rd_gw_doel', r2.gewicht ? r2.gewicht.doel : null);",
  "      zet('rd_sl_van', r2.slaap ? r2.slaap.van : null); zet('rd_sl_doel', r2.slaap ? r2.slaap.doel : null);",
  "    });",
  "  });",
  "}",
  "function ftpOpslaan(){",
  "  fetch('/api/ftp', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({ftp: $('ftp_waarde').value})}).then(function(r){ return r.json(); }).then(function(r){",
  "    toast(r.ok ? 'FTP opgeslagen' : 'Opslaan mislukt');",
  "    laadFtp();",
  "  });",
  "}",
  "function laadFtp(){",
  "  fetch('/api/ftp').then(function(r){ return r.json(); }).then(function(r){",
  "    if ($('ftp_waarde')) $('ftp_waarde').value = r.ftp || 200;",
  "    if ($('ftp_status')) $('ftp_status').textContent = 'FTP: ' + (r.ftp || 200) + ' watt';",
  "  });",
  "}",
  "var DLICOON = '<svg width=\"16\" height=\"16\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><path d=\"M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4\"/><polyline points=\"7 10 12 15 17 10\"/><line x1=\"12\" y1=\"15\" x2=\"12\" y2=\"3\"/></svg>';",
  "var PRULLENICOON = '<svg width=\"16\" height=\"16\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" stroke-width=\"2\" stroke-linecap=\"round\" stroke-linejoin=\"round\"><polyline points=\"3 6 5 6 21 6\"/><path d=\"M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2\"/></svg>';",
  "function workoutMenu(ev, id){",
  "  ev.stopPropagation();",
  "  var bestaande = document.getElementById('wmenu');",
  "  if (bestaande) { bestaande.remove(); return; }",
  "  var m = document.createElement('div');",
  "  m.id = 'wmenu';",
  "  m.style.cssText = 'position:absolute;z-index:50;background:#fff;border:1px solid #e2e8f0;border-radius:10px;box-shadow:0 4px 12px rgba(0,0,0,.15);padding:6px;display:flex;flex-direction:column;gap:2px';",
  "  ['erg','mrc','zwo'].forEach(function(f){",
  "    var a = document.createElement('a');",
  "    a.href = '/api/workout?id=' + id + '&formaat=' + f;",
  "    a.textContent = (f === 'erg' ? 'ERG (watts)' : (f === 'mrc' ? 'MRC (%FTP)' : 'ZWO (Zwift)'));",
  "    a.style.cssText = 'padding:6px 12px;text-decoration:none;color:#1e293b;font-size:13px;font-weight:600';",
  "    m.appendChild(a);",
  "  });",
  "  document.body.appendChild(m);",
  "  var r = (ev.currentTarget && ev.currentTarget.getBoundingClientRect) ? ev.currentTarget.getBoundingClientRect() : ev.target.getBoundingClientRect();",
  "  m.style.left = Math.max(8, r.left - 130) + 'px';",
  "  m.style.top = (r.bottom + 4 + window.scrollY) + 'px';",
  "  setTimeout(function(){ document.addEventListener('click', function sluit(){ m.remove(); document.removeEventListener('click', sluit); }); }, 10);",
  "}",
  "function coachMailTest(){",
  "  var el = $('cm_status');",
  "  if (el) el.textContent = 'Coach draait en testmail wordt verstuurd...';",
  "  fetch('/api/coachmail/test', {method:'POST'}).then(function(r){ return r.json(); }).then(function(r){",
  "    toast(r.melding || (r.ok ? 'Testmail verstuurd' : 'Test mislukt'));",
  "    if ($('cm_status')) $('cm_status').textContent = r.melding || '';",
  "    laadCoachAdvies();",
  "  }).catch(function(){ if ($('cm_status')) $('cm_status').textContent = 'Test mislukt, probeer het opnieuw.'; });",
  "}",
  "function laadCoachMail(){",
  "  fetch('/api/coachmail').then(function(r){ return r.json(); }).then(function(r){",
  "    if ($('cm_adressen')) $('cm_adressen').value = r.adressen || '';",
  "    if ($('cm_status')) $('cm_status').textContent = r.adressen ? 'Ontvangers: ' + r.adressen : 'Nog geen adressen ingesteld.';",
  "  });",
  "}",
  "function toast(t){ var el = $('toast'); el.textContent = t; el.style.display='block'; setTimeout(function(){ el.style.display='none'; }, 3000); }",
  "var Pagina = document.body.getAttribute('data-pagina') || 'inzicht';",
  "if (Pagina === 'beheer') { laadFtp(); laadCoachMail(); laadGarmin(); laadBereik(); }",
  "else if (Pagina === 'teller') { laadTeller(); }",
  "else if (Pagina !== 'voeding') {",
  "  var vandaag = new Date();",
  "  var d = vandaag.getFullYear() + '-' + ('0' + (vandaag.getMonth()+1)).slice(-2) + '-' + ('0' + vandaag.getDate()).slice(-2);",
  "  $('g_datum').value = d;",
  "  $('s_datum').value = d;",
  "  laadDash();",
  "  laadPlan();",
  "  laadRitten();",
  "  laadGewicht();",
  "  laadSlaap();",
  "  laadCoachAdvies();",
  "}",
  "function laadGarmin(){",
  "  fetch('/api/garmin/sync').then(function(r){ return r.json(); }).then(function(g){",
  "    $('garminstatus').innerHTML = g.gekoppeld ? 'Verbonden als <b>' + esc(g.email) + '</b> (laatste sync: ' + esc(g.laatste_sync) + ')' : 'Nog niet gekoppeld. Vul je Garmin e-mailadres en wachtwoord in en tik op Verbinden.';",
  "  });",
  "}",
  "function garminVerbind(){",
  "  var b = {email: $('gt_email').value, wachtwoord: $('gt_ww').value};",
  "  if (!b.email || !b.wachtwoord) return toast('Vul e-mailadres en wachtwoord in');",
  "  $('garminstatus').textContent = 'Verbinden met Garmin... dit duurt enkele seconden';",
  "  fetch('/api/garmin/login', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email: b.email, password: b.wachtwoord})}).then(function(r){ return r.json(); }).then(function(r){",
  "    toast(r.ok ? 'Garmin verbonden' : (r.melding || 'Mislukt'));",
  "    $('garminstatus').textContent = r.melding || '';",
  "    $('gt_ww').value = '';",
  "    if (r.ok) { laadSlaap(); laadGewicht(); laadDash(); }",
  "    laadGarmin();",
  "  }).catch(function(){ $('garminstatus').textContent = 'Verbinden mislukt, probeer het opnieuw.'; });",
  "}",
  "function garminSync(){",
  "  toast('Garmin synchroniseren...');",
  "  fetch('/api/garmin/sync', {method:'POST'}).then(function(r){ return r.json(); }).then(function(r){",
  "    toast(r.ok ? r.slaap + ' nachten + ' + r.gewicht + ' metingen gesynchroniseerd' : (r.melding || 'Sync mislukt'));",
  "    laadSlaap(); laadGewicht(); laadDash(); laadGarmin();",
  "  });",
  "}",
  "function logoOpslaan(){",
  "  var f = $('lg_bestand').files[0];",
  "  if (!f) return toast('Kies eerst een afbeelding');",
  "  var fr = new FileReader();",
  "  fr.onload = function(){",
  "    var img = new Image();",
  "    img.onload = function(){",
  "      var max = 512;",
  "      var schaal = Math.min(1, max / Math.max(img.width, img.height));",
  "      var c = document.createElement('canvas');",
  "      c.width = Math.round(img.width * schaal);",
  "      c.height = Math.round(img.height * schaal);",
  "      var ctx = c.getContext('2d');",
  "      ctx.drawImage(img, 0, 0, c.width, c.height);",
  "      var data = c.toDataURL('image/jpeg', 0.85).split(',')[1];",
  "      fetch('/api/logo', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({mime: 'image/jpeg', data: data})}).then(function(x){ return x.json(); }).then(function(x){",
  "        if (x.ok) { toast('Logo verkleind en opgeslagen'); logoVervers(); }",
  "        else toast(x.melding || 'Mislukt');",
  "      });",
  "    };",
  "    img.src = fr.result;",
  "  };",
  "  fr.readAsDataURL(f);",
  "}",
  "function logoVervers(){",
  "  var v = '/logo.jpg?v=' + Date.now();",
  "  var img = $('lg_voorbeeld'); img.src = v;",
  "  img.onload = function(){ img.style.display = 'block'; };",
  "  img.onerror = function(){ img.style.display = 'none'; };",
  "  var h = document.querySelector('header img');",
  "  if (h) h.src = v;",
  "}",
  "var lgv = $('lg_voorbeeld');",
  "if (lgv) { lgv.onload = function(){ if (lgv.naturalWidth > 0) lgv.style.display = 'block'; }; lgv.onerror = function(){ lgv.style.display = 'none'; }; }"
].join('\n');

const VOEDING_JS = `
var vPer100 = null;
function vandaagStr(){
  var d = new Date();
  return d.getFullYear() + '-' + ('0' + (d.getMonth()+1)).slice(-2) + '-' + ('0' + d.getDate()).slice(-2);
}
function laadVoeding(){
  var datum = $('v_datum').value || vandaagStr();
  fetch('/api/voeding?datum=' + encodeURIComponent(datum)).then(function(r){ return r.json(); }).then(function(v){
    if (!v.ok) return;
    var t = v.totaal || {};
    $('voedingsdag').innerHTML = '<div class="metrics">' +
      metric(fmt0(t.kcal) + ' kcal', 'kilocalorien') +
      metric(fmt(t.eiwit) + ' g', 'eiwit') + '</div>' +
      '<div class="metrics" style="margin-top:10px">' +
      metric(fmt(t.koolhydraten) + ' g', 'koolhydraten') +
      metric(fmt(t.vet) + ' g', 'vet') + '</div>' +
      '<div class="mini"><div class="kop">Normen coach</div>Eiwit 1,6-2,4 g/kg per dag &middot; op ritten langer dan 2 uur: 60-90 g koolhydraten per uur</div>';
    var html = '';
    for (var i = 0; i < v.entries.length; i++) {
      var e = v.entries[i];
      html += '<div class="row"><div class="datum">' + esc(e.tijdstip || '') + '</div>' +
        '<div class="naam">' + esc(e.omschrijving) +
        (e.portie ? '<div class="klein">' + esc(e.portie) + '</div>' : '') +
        '<div class="klein">' + fmt0(e.kcal) + ' kcal &middot; E ' + fmt(e.eiwit) + ' &middot; KH ' + fmt(e.koolhydraten) + ' &middot; V ' + fmt(e.vet) + ' &middot; ' + esc(e.bron) + '</div></div>' +
        '<button class="ictknop prullen" title="Verwijderen" onclick="voedingWeg(' + e.id + ')">' + PRULLENICOON + '</button></div>';
    }
    $('voedingslijst').innerHTML = html || '<div class="klein">Nog niets geregistreerd op deze dag.</div>';
    var wk = '', maxK = 1;
    for (var j = 0; j < v.week.length; j++) { if (v.week[j].kcal > maxK) maxK = v.week[j].kcal; }
    for (var j2 = 0; j2 < v.week.length; j2++) {
      var w = v.week[j2];
      var pct = Math.max(2, Math.round(w.kcal / maxK * 100));
      wk += '<div class="mini"><div class="kop">' + esc(String(w.datum).slice(5)) + ': ' + fmt0(w.kcal) + ' kcal &middot; eiwit ' + fmt(w.eiwit) + ' g</div>' +
        '<div class="balk" style="background:#e2e8f0"><div style="width:' + pct + '%;background:linear-gradient(90deg,#7c3aed,#a78bfa)"></div></div></div>';
    }
    $('voedingsweek').innerHTML = wk || '<div class="klein">Nog geen voedingsdata.</div>';
  });
}
function vfHerbereken(){
  if (!vPer100) return;
  var g = Number($('vf_gram').value) || 0;
  $('vf_kcal').value = Math.round(vPer100.kcal100 * g / 10) / 10;
  $('vf_eiwit').value = Math.round(vPer100.eiwit100 * g / 10) / 10;
  $('vf_kh').value = Math.round(vPer100.koolhydraten100 * g / 10) / 10;
  $('vf_vet').value = Math.round(vPer100.vet100 * g / 10) / 10;
  $('vf_vezels').value = Math.round(vPer100.vezels100 * g / 10) / 10;
  $('vf_portie').value = g + ' g';
}
function vfToon(naam, portie, gram, kcal, eiwit, kh, vet, vezels, bronTekst){
  $('v_form').style.display = 'block';
  $('vf_naam').value = naam || '';
  $('vf_portie').value = portie || '';
  $('vf_gram').value = gram == null ? '' : gram;
  $('vf_kcal').value = kcal; $('vf_eiwit').value = eiwit; $('vf_kh').value = kh; $('vf_vet').value = vet; $('vf_vezels').value = vezels;
  $('vf_bron').textContent = bronTekst || '';
  $('vf_naam').focus();
}
function eanOpzoeken(ean){
  ean = String(ean || '').replace(/\D/g, '');
  if (!ean) return toast('Vul een barcode (EAN) in of scan er een');
  toast('Product opzoeken...');
  fetch('/api/product/' + ean).then(function(r){ return r.json(); }).then(function(p){
    if (!p.ok) {
      toast(p.melding || 'Niet gevonden');
      vPer100 = null;
      vfToon('', '', '', '', '', '', '', '', (p.melding || 'Onbekend product') + ' - vul zelf de waarden in');
      return;
    }
    var pr = p.product;
    vPer100 = pr;
    var g = pr.portie_g || 100;
    var h = function(v100){ return Math.round(v100 * g / 10) / 10; };
    vfToon(pr.naam, pr.portie || (g + ' g'), g,
      h(pr.kcal100), h(pr.eiwit100), h(pr.koolhydraten100), h(pr.vet100), h(pr.vezels100),
      'Per 100 g: ' + fmt(pr.kcal100) + ' kcal / E ' + fmt(pr.eiwit100) + ' / KH ' + fmt(pr.koolhydraten100) + ' / V ' + fmt(pr.vet100) + (pr.merk ? ' / ' + pr.merk : '') + ' (' + p.bron + '). Pas de gram aan, de waarden rekenen mee.');
    toast('Gevonden: ' + pr.naam);
  }).catch(function(){ toast('Opzoeken mislukt'); });
}
function voedingSchat(){
  var t = $('v_tekst').value;
  if (!t) return toast('Typ eerst wat je hebt gegeten');
  toast('AI schat de voedingswaarden...');
  fetch('/api/voeding/schat', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({tekst: t})})
    .then(function(r){ return r.json(); }).then(function(s){
      if (!s.ok) return toast(s.melding || 'Schatting mislukt');
      var sc = s.schatting;
      vPer100 = null;
      vfToon(sc.omschrijving || t, sc.portie || '', sc.gram || '', sc.kcal, sc.eiwit, sc.koolhydraten, sc.vet, sc.vezels,
        (sc.onderdelen && sc.onderdelen.length ? 'AI-schatting: ' + sc.onderdelen.join(' + ') : 'AI-schatting, pas gerust aan'));
      $('v_tekst').value = '';
    }).catch(function(){ toast('Schatting mislukt'); });
}
function voedingOpslaan(){
  var b = {actie: 'opslaan', datum: $('v_datum').value || vandaagStr(), omschrijving: $('vf_naam').value,
    bron: vPer100 ? 'barcode' : 'schatting', ean: vPer100 ? vPer100.ean : '', portie: $('vf_portie').value,
    kcal: $('vf_kcal').value, eiwit: $('vf_eiwit').value, koolhydraten: $('vf_kh').value, vet: $('vf_vet').value, vezels: $('vf_vezels').value};
  if (!b.omschrijving) return toast('Vul een omschrijving in');
  if (!b.kcal) return toast('Vul kcal in');
  fetch('/api/voeding', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(b)}).then(function(r){ return r.json(); }).then(function(r){
    if (r.ok) { toast('Toegevoegd'); vPer100 = null; $('v_form').style.display = 'none'; laadVoeding(); }
    else toast(r.melding || 'Opslaan mislukt');
  });
}
function voedingWeg(id){
  if (!confirm('Dit item verwijderen?')) return;
  fetch('/api/voeding', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({id: id, actie: 'verwijder'})}).then(function(){ laadVoeding(); });
}
function scanSluit(){
  var ov = $('scanoverlay');
  if (window.__vStream) { try { window.__vStream.getTracks().forEach(function(t){ t.stop(); }); } catch (e) {} window.__vStream = null; }
  if (window.__vScanner) { try { window.__vScanner.stop().catch(function(){}); } catch (e) {} window.__vScanner = null; }
  if (ov) ov.remove();
}
function scanGevonden(code){
  scanSluit();
  if (navigator.vibrate) try { navigator.vibrate(80); } catch (e) {}
  toast('Barcode: ' + code);
  $('v_ean').value = code;
  eanOpzoeken(code);
}
function laadScannerScript(cb){
  if (window.Html5Qrcode) return cb();
  var s = document.createElement('script');
  s.src = 'https://unpkg.com/html5-qrcode@2.3.8/html5-qrcode.min.js';
  s.onload = cb;
  s.onerror = function(){ scanSluit(); toast('Scanner kon niet laden'); };
  document.head.appendChild(s);
}
function scanBarcode(){
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { toast('Camera niet beschikbaar'); return; }
  scanSluit();
  var ov = document.createElement('div');
  ov.id = 'scanoverlay';
  ov.innerHTML = '<div style="font-weight:800;font-size:16px">Houd de barcode in beeld</div>' +
    '<video id="scanvideo" playsinline muted></video>' +
    '<button class="sync" style="width:60%" onclick="scanSluit()">Annuleren</button>' +
    '<div class="klein">Werkt het niet? Typ de cijfers onder de streepjescode dan in het EAN-veld.</div>';
  document.body.appendChild(ov);
  ov.style.display = 'flex';
  if ('BarcodeDetector' in window) {
    navigator.mediaDevices.getUserMedia({video: {facingMode: {ideal: 'environment'}}}).then(function(stream){
      window.__vStream = stream;
      var video = $('scanvideo');
      video.srcObject = stream;
      video.setAttribute('playsinline', 'true');
      video.play();
      var detector = new BarcodeDetector({formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128']});
      var scanLoop = function(){
        if (!window.__vStream) return;
        detector.detect(video).then(function(barcodes){
          if (barcodes && barcodes.length) return scanGevonden(barcodes[0].rawValue);
          setTimeout(scanLoop, 250);
        }).catch(function(){ setTimeout(scanLoop, 400); });
      };
      scanLoop();
    }).catch(function(){ scanSluit(); toast('Geen toegang tot de camera'); });
    return;
  }
  laadScannerScript(function(){
    try {
      var vid = $('scanvideo'), div = document.createElement('div');
      div.id = 'scanvideo';
      vid.replaceWith(div);
      var scanner = new Html5Qrcode('scanvideo', {formatsToSupport: [
        Html5QrcodeSupportedFormats.EAN_13, Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.UPC_A, Html5QrcodeSupportedFormats.UPC_E
      ], verbose: false});
      window.__vScanner = scanner;
      scanner.start({facingMode: 'environment'}, {fps: 10}, function(text){ scanGevonden(text); })
        .catch(function(){ scanSluit(); toast('Scanner kon niet starten'); });
    } catch (e) { scanSluit(); toast('Scanner niet beschikbaar'); }
  });
}
if (document.body.getAttribute('data-pagina') === 'voeding') {
  $('v_datum').value = vandaagStr();
  laadVoeding();
}
`;

const UITLOGICOON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>';

// Pictogrammen voor de navigatie (v19): dashboard = grafiek, voeding = boterham + glas water,
// beheer = tandwiel, Strava-sync = sync-pijlen.
const SVG_OPEN = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">';
const DASHICOON = SVG_OPEN + '<line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>';
const TELLERICOON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="0.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="7.5" width="18" height="9" rx="2"/><path d="M9 7.5v9M15 7.5v9"/><path d="M5.4 12h.9M11.4 12h.9M17.4 12h.9"/></svg>';
const VOEDINGICOON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="0.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5"/><g stroke-width="1.25" transform="translate(4.8 4.8) scale(0.6)"><path d="M3 2v7c0 1.1.9 2 2 2h4a2 2 0 0 0 2-2V2"/><path d="M7 2v20"/><path d="M21 15V2a5 5 0 0 0-5 5v6c0 1.1.9 2 2 2h3z"/><path d="M21 15v7"/></g></svg>';
const BEHEERICOON = SVG_OPEN + '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>';
const SYNCICOON = SVG_OPEN + '<polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10"/><path d="M20.49 15a9 9 0 0 1-14.85 3.36L1 14"/></svg>';

function page(mode, niveau) {
  mode = mode || 'inzicht';
  const beheerRegels = [
    '<details><summary>Logo</summary><div class="inhoud">',
    '<div class="klein" style="margin-bottom:8px">Kies je logo-afbeelding (bijv. je RC-teken). Hij wordt automatisch verkleind naar maximaal 512 px en als JPEG opgeslagen, bovenaan het dashboard en als tabblad-icoon.</div>',
    '<div class="form">',
    '<input type="file" id="lg_bestand" accept="image/*" style="flex:1;min-width:180px">',
    '<button onclick="logoOpslaan()">Opslaan</button>',
    '</div>',
    '<img id="lg_voorbeeld" src="/logo.jpg" alt="huidige logo" style="max-height:120px;border-radius:10px;display:none">',
    '</div></details>',
    '<details><summary>FTP &amp; workoutbestanden</summary><div class="inhoud">',
    '<div class="klein" style="margin-bottom:8px">Je FTP in watt; de .erg-bestanden rekenen hiermee, na je FTP-test van 19 januari pas je hem aan. Download per training in het trainingsschema: ERG (watts), MRC (%FTP) en ZWO (Zwift en andere apps). Voor Wahoo: bestand inladen via de ELEMNT-app of USB-map plans. Voor Tacx: bestand via intervals.icu of TrainingPeaks naar Garmin Connect laten syncen, dan verschijnt de training in de Tacx Training app.</div>',
    '<div class="form">',
    '<input type="number" id="ftp_waarde" placeholder="FTP in watt" style="width:120px">',
    '<button onclick="ftpOpslaan()">Opslaan</button>',
    '</div>',
    '<div class="klein" id="ftp_status" style="margin-top:6px"></div>',
    '</div></details>',
    '<details><summary>Diagraminstellingen</summary><div class="inhoud">',
    '<div class="klein" style="margin-bottom:8px">Gewichtgrafiek: asbereik van (boven) t/m (onder), in kg. Doelradar: per onderdeel van (buitenrand) naar doel (midden). Leeg = automatisch.</div>',
    '<div class="form">',
    '<span class="klein" style="min-width:70px">Gewicht</span>',
    '<input type="number" step="0.1" id="gb_gw_boven" placeholder="van (100)" style="width:110px">',
    '<input type="number" step="0.1" id="gb_gw_onder" placeholder="t/m (88)" style="width:110px">',
    '</div>',
    '<div class="klein" style="margin:10px 0 6px">Doelradar: van (buitenrand) naar doel (midden). Training en Lange rit leeg = automatisch (geplande weekkm resp. verwachte tussenstand).</div>',
    '<div class="form">',
    '<span class="klein" style="min-width:70px">Training</span>',
    '<input type="number" step="0.1" id="rd_tr_van" placeholder="van (leeg = 0)" style="width:110px">',
    '<input type="number" step="0.1" id="rd_tr_doel" placeholder="doel (leeg = auto)" style="width:110px">',
    '</div>',
    '<div class="form" style="margin-top:6px">',
    '<span class="klein" style="min-width:70px">FTP</span>',
    '<input type="number" step="0.1" id="rd_ftp_van" placeholder="van (0)" style="width:110px">',
    '<input type="number" step="0.1" id="rd_ftp_doel" placeholder="doel (260)" style="width:110px">',
    '</div>',
    '<div class="form" style="margin-top:6px">',
    '<span class="klein" style="min-width:70px">Lange rit</span>',
    '<input type="number" step="0.1" id="rd_lr_van" placeholder="van (leeg = 0)" style="width:110px">',
    '<input type="number" step="0.1" id="rd_lr_doel" placeholder="doel (leeg = auto)" style="width:110px">',
    '</div>',
    '<div class="form" style="margin-top:6px">',
    '<span class="klein" style="min-width:70px">Gewicht</span>',
    '<input type="number" step="0.1" id="rd_gw_van" placeholder="van (100)" style="width:110px">',
    '<input type="number" step="0.1" id="rd_gw_doel" placeholder="doel (88)" style="width:110px">',
    '</div>',
    '<div class="form" style="margin-top:6px">',
    '<span class="klein" style="min-width:70px">Slaap</span>',
    '<input type="number" step="0.1" id="rd_sl_van" placeholder="van (0)" style="width:110px">',
    '<input type="number" step="0.1" id="rd_sl_doel" placeholder="doel (7,5)" style="width:110px">',
    '</div>',
    '<div class="form" style="margin-top:6px">',
    '<button onclick="bereikOpslaan()">Opslaan</button>',
    '</div>',
    '<div class="klein" id="gb_status" style="margin-top:6px"></div>',
    '</div></details>',
    '<details><summary>Coach-e-mail</summary><div class="inhoud">',
    '<div class="klein" style="margin-bottom:8px">Komma-gescheiden lijst van adressen die elke dag om 21:00 de coachanalyse ontvangen.</div>',
    '<div class="form">',
    '<input id="cm_adressen" placeholder="bijv. r_colijn@hotmail.com, ander@example.com" style="flex:1;min-width:200px">',
    '<button onclick="coachMailOpslaan()">Opslaan</button>',
    '<button onclick="coachMailTest()">Verstuur testmail</button>',
    '</div>',
    '<div class="klein" id="cm_status" style="margin-top:6px"></div>',
    '</div></details>',
    '<details><summary>Garmin-koppeling</summary><div class="inhoud">',
    '<div class="klein" id="garminstatus" style="margin-bottom:8px">Status laden...</div>',
    '<div class="form">',
    '<input id="gt_email" placeholder="Garmin e-mailadres" style="flex:1;min-width:160px">',
    '<input type="password" id="gt_ww" placeholder="Garmin wachtwoord" style="flex:1;min-width:140px">',
    '<button onclick="garminVerbind()">Verbinden</button>',
    '</div>',
    '<button class="sync" style="width:100%" onclick="garminSync()">Garmin nu synchroniseren</button>',
    '<div class="klein" style="margin-top:8px">Haalt automatisch de slaap van de afgelopen 7 nachten en je gewichtsmetingen op (ook elke nacht om 03:00 via de cron). Je wachtwoord wordt alleen gebruikt om te verbinden en wordt niet opgeslagen. Handmatig ingevoerde metingen worden nooit overschreven.</div>',
    '</div></details>',
  ];

  const voedingRegels = [
    '<div class="form" style="margin-bottom:12px">',
    '<input type="date" id="v_datum" onchange="laadVoeding()" style="flex:1;min-width:140px">',
    '</div>',
    '<div class="blok paars"><h3>Vandaag</h3><div id="voedingsdag"></div></div>',
    '<div class="form" style="margin-bottom:10px">',
    '<button class="sync" style="flex:1;min-width:120px" onclick="scanBarcode()">Scan barcode</button>',
    '<input id="v_ean" inputmode="numeric" placeholder="EAN handmatig" style="width:130px">',
    '<button onclick="eanOpzoeken($(\'v_ean\').value)">Zoek</button>',
    '</div>',
    '<div class="blok" style="border-top:4px solid #7c3aed">',
    '<h3 style="background:#7c3aed">Toevoegen</h3>',
    '<div class="form">',
    '<input id="v_tekst" placeholder="bijv. boterham met kaas" style="flex:1;min-width:180px" onkeydown="if(event.key===\'Enter\')voedingSchat()">',
    '<button onclick="voedingSchat()">Schat met AI</button>',
    '</div>',
    '<div class="klein">Omschrijf wat je at; de AI schat de voedingswaarden op basis van Nederlandse porties. Verpakte producten: scan de barcode (of typ de EAN), waarden komen uit Open Food Facts.</div>',
    '<div id="v_form" style="display:none;margin-top:10px">',
    '<div class="form"><input id="vf_naam" placeholder="Omschrijving" style="flex:1;min-width:160px"></div>',
    '<div class="form"><input id="vf_portie" placeholder="Portie (bijv. 30 g)" style="flex:1;min-width:140px"><input type="number" id="vf_gram" placeholder="gram" style="width:90px" oninput="vfHerbereken()"></div>',
    '<div class="form">',
    '<input type="number" id="vf_kcal" placeholder="kcal" style="width:90px">',
    '<input type="number" step="0.1" id="vf_eiwit" placeholder="eiwit g" style="width:90px">',
    '<input type="number" step="0.1" id="vf_kh" placeholder="kh g" style="width:90px">',
    '<input type="number" step="0.1" id="vf_vet" placeholder="vet g" style="width:90px">',
    '<input type="number" step="0.1" id="vf_vezels" placeholder="vezels g" style="width:90px">',
    '<button class="sync" onclick="voedingOpslaan()">Opslaan</button>',
    '</div>',
    '<div class="klein" id="vf_bron"></div>',
    '</div>',
    '</div>',
    '<div class="blok" style="border-top:4px solid #2563eb"><h3 style="background:#2563eb">Daglijst</h3><div id="voedingslijst"></div></div>',
    '<div class="blok" style="border-top:4px solid #16a34a"><h3 style="background:#16a34a">Laatste 7 dagen</h3><div id="voedingsweek"></div></div>',
  ];

  const tellerRegels = [
    '<div class="tellers">',
    '<div class="blok oranje"><h3>Totaal gereden</h3><div class="odo" id="odo_km"></div></div>',
    '<div class="blok oranje"><h3>Fietstijd</h3><div class="odo" id="odo_uur"></div></div>',
    '<div class="blok oranje"><h3>Ritten</h3><div class="odo" id="odo_ritten"></div></div>',
    '<div class="blok oranje"><h3>Afgelopen jaar</h3><div class="odo" id="odo_jaar"></div></div>',
    '</div>',
];

const hoofdRegels = [
    '<div class="blok" style="border-top:4px solid #2563eb"><h3 style="background:#2563eb">Doelradar</h3><div class="inhoud">',
    '<div class="radarwrap" id="radar"></div>',
    '</div></div>',
    '<div class="banner" id="banner"></div>',
    '<div class="blokken">',
    '<div class="blok blauw"><h3>Training</h3><div id="blokTraining"></div></div>',
    '<div class="blok groen"><h3>Conditie</h3><div id="blokConditie"></div></div>',
    '<div class="blok paars gblok"><h3>Gewicht</h3><div id="blokGewicht"></div></div>',
    '<div class="blok oranje"><h3>Slaap</h3><div id="blokSlaap"></div></div>',
    '</div>',
    '<div class="blok" id="coachblok" style="border-top:4px solid #2563eb">',
    '<h3 style="background:#2563eb">Coach</h3>',
    '<button class="sync coachknop" onclick="coach()">Vraag nieuwe coachanalyse op</button>',
    '<div id="coachtekst"></div>',
    '</div>',
    '<details><summary>Trainingsschema (<span id="aantalPlan">0</span>)</summary><div class="inhoud">',
    '<div id="plan"></div>',
    '<div class="form" style="margin-top:10px">',
    '<input type="date" id="p_datum" placeholder="Datum">',
    '<input id="p_omschrijving" placeholder="Omschrijving" style="flex:1;min-width:140px">',
    '<select id="p_type">',
    '<option>Duur</option><option>Interval</option><option>Sweetspot</option>',
    '<option>Drempel</option><option>Herstel</option><option>Woon-werk</option><option>Wedstrijd</option>',
    '</select>',
    '<input type="number" id="p_km" placeholder="km" style="width:70px">',
    '<input type="number" id="p_uur" placeholder="uur" style="width:70px">',
    '<button onclick="planOpslaan()">Toevoegen</button>',
    '</div></div></details>',
    '<details id="dGewicht"><summary>Gewicht historie</summary><div class="inhoud">',
    '<div class="form">',
    '<input type="date" id="g_datum" placeholder="Datum">',
    '<input type="number" step="0.1" id="g_waarde" placeholder="kg" style="width:80px">',
    '<input id="g_notitie" placeholder="Notitie (optioneel)" style="flex:1;min-width:120px">',
    '<button onclick="gewichtOpslaan()">Opslaan</button>',
    '</div>',
    '<div class="form">',
    '<input type="file" id="g_file" accept=".xlsx" title="Fitdays-export" style="flex:1;min-width:150px">',
    '<button onclick="fitdaysImport()" title="Excel-export van de Fitdays-weegschaal importeren">Importeer Fitdays</button>',
    '</div>',
    '<div id="gewichtlijst"></div></div></details>',
    '<details><summary>Slaap historie</summary><div class="inhoud">',
    '<div class="form">',
    '<input type="date" id="s_datum" placeholder="Datum">',
    '<input type="number" step="0.5" id="s_uren" placeholder="uren" style="width:70px">',
    '<input id="s_bedtijd" placeholder="bedtijd bv 23:15" style="width:130px">',
    '<input id="s_notitie" placeholder="Notitie (optioneel)" style="flex:1;min-width:120px">',
    '<button onclick="slaapOpslaan()">Opslaan</button>',
    '</div>',
    '<div id="slaaplijst"></div></div></details>',
    '<details><summary>Ritten (<span id="aantalRitten">0</span>)</summary><div class="inhoud">',
    '<div class="klein" style="margin-bottom:8px">Tik op <b>WW</b> voor woon-werk, <b>Negeren</b> om een rit niet mee te rekenen, <b>Notitie</b> voor een toelichting.</div>',
    '<div id="ritten"></div></div></details>',
  ];
  const html = [
    '<!DOCTYPE html>',
    '<html lang="nl"><head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="theme-color" content="#0f172a">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="default">',
    '<meta name="apple-mobile-web-app-title" content="Fietstocht">',
    '<title>Fietselfstedentocht 2027' + (mode === 'beheer' ? ' - Beheer' : (mode === 'voeding' ? ' - Voeding' : (mode === 'teller' ? ' - Teller' : ''))) + '</title>',
    '<link rel="icon" href="/logo.jpg">',
    '<style>' + CSS + '</style>',
    '</head><body data-pagina=\"' + mode + '\"' + (niveau === 'gast' ? ' class=\"gast\"' : '') + '>',
    '<header>',
    '<img src=\"/logo.jpg\" alt=\"Logo\">',
    '<nav class="topnav">' +
      '<a href="/"' + (mode === 'inzicht' ? ' class="aan"' : '') + ' title="Dashboard" aria-label="Dashboard">' + DASHICOON + '</a>' +
      '<a href="/teller"' + (mode === 'teller' ? ' class="aan"' : '') + ' title="Teller" aria-label="Teller">' + TELLERICOON + '</a>' +
      '<a href="/voeding"' + (mode === 'voeding' ? ' class="aan"' : '') + ' title="Voeding" aria-label="Voeding">' + VOEDINGICOON + '</a>' +
      (niveau === 'gast' ? '' : '<a href="/coach"' + (mode === 'beheer' ? ' class="aan"' : '') + ' title="Beheer" aria-label="Beheer">' + BEHEERICOON + '</a>') +
      (niveau === 'gast' ? '' : '<button type="button" class="sync topnav-sync" onclick="syncNow()" title="Strava nu synchroniseren" aria-label="Strava nu synchroniseren">' + SYNCICOON + '</button>') +
      '<a href="/logout" class="uit" title="Uitloggen" aria-label="Uitloggen">' + UITLOGICOON + '</a></nav>',
    '</header>',
    '<main>',
    (mode === 'beheer' ? beheerRegels : (mode === 'voeding' ? voedingRegels : (mode === 'teller' ? tellerRegels : hoofdRegels))).join('\n'),
    '</main>',
    '<div class="toast" id="toast"></div>',
    '<script>',
    CLIENT_JS + (mode === 'voeding' ? '\n' + VOEDING_JS : ''),
    '</script></body></html>'
  ].join('\n');
  return new Response(html, {headers: {'Content-Type': 'text/html; charset=utf-8'}});
}

// ---------- Router ----------

export default {
  async fetch(request, env) {
    await ensureSchema(env);
    const url = new URL(request.url);
    if (url.pathname === '/logo.jpg') return serveerLogo(env);
    if (url.pathname === '/auth') return handleAuth(request, env, url);
    if (url.pathname === '/login') return handleLogin(request, env);
    if (url.pathname === '/logout') return new Response(null, {status: 302, headers: {'Location': '/login', 'Set-Cookie': 'fietstoken=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax'}});
    const niveau = await toegang(request, env);
    if (!niveau) {
      if (url.pathname.startsWith('/api/')) return json({ok: false, melding: 'Niet ingelogd'}, 401);
      return Response.redirect(url.origin + '/login', 302);
    }
    if (url.pathname.startsWith('/api/')) return handleApi(request, env, url, niveau);
    if (url.pathname === '/coach') {
      if (niveau === 'gast') return Response.redirect(url.origin + '/', 302);
      return page('beheer');
    }
    if (url.pathname === '/voeding') return page('voeding', niveau);
    if (url.pathname === '/teller') return page('teller', niveau);
    if (url.pathname === '/beheer') return Response.redirect(url.origin + '/coach', 302);
    return page('inzicht', niveau);
  },
  async scheduled(event, env) {
    await ensureSchema(env);
    // Dagelijkse coachanalyse om 21:00 Nederlandse tijd: de cron vuurt op
    // 19:00 UTC (zomertijd) en 20:00 UTC (wintertijd); alleen als het uur
    // in Europe/Amsterdam 21 is, draait de coach en gaat de mail eruit.
    const uurAmsterdam = Number(new Intl.DateTimeFormat('nl-NL', {hour: 'numeric', hour12: false, timeZone: 'Europe/Amsterdam'}).format(new Date(event.scheduledTime)));
    if (uurAmsterdam === 21) {
      await syncStrava(env); // vandaagse rit eerst synchroniseren
      try {
        const advies = await draaiCoach(env);
        if (advies && advies.ok !== false && advies.blokken) {
          await slaCoachAdviesOp(env, advies);
          await stuurCoachMail(env, advies);
        }
      } catch (e) { /* coach mag de sync niet breken */ }
      return;
    }
    if (uurAmsterdam < 20) {
      await syncStrava(env);
      try { await syncGarmin(env); } catch (e) { /* Garmin-sync mag de cron niet breken */ }
    }
  }
};

