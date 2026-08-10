// Pośrednik Stravy: OAuth + import jazd + analiza przebiegu tętna.
// Zmienne środowiskowe: STRAVA_CLIENT_ID, STRAVA_CLIENT_SECRET

function analizuj(strm, hrmax) {
  // strm: {time:{data:[]}, heartrate:{data:[]}, velocity_smooth:{data:[]}}
  const t = strm.time && strm.time.data, hr = strm.heartrate && strm.heartrate.data;
  if (!t || !hr || hr.length < 60) return null;
  const v = strm.velocity_smooth && strm.velocity_smooth.data;
  const n = Math.min(t.length, hr.length);

  // czas w strefach (progi % HRmax: 50/60/70/80/90)
  const prog = [0.5, 0.6, 0.7, 0.8, 0.9].map(p => p * hrmax);
  const sek = [0, 0, 0, 0, 0, 0]; // [poniżej Z1, Z1..Z5]
  for (let i = 1; i < n; i++) {
    const dt = Math.min(Math.max(t[i] - t[i - 1], 0), 10); // pauzy nie liczą się jako strefa
    const h = hr[i];
    let s = 0;
    while (s < 5 && h >= prog[s]) s++;
    sek[s] += dt;
  }

  // interwały: histereza start >=84% / koniec <80%, minimum 60 s
  const hi = 0.84 * hrmax, lo = 0.80 * hrmax;
  const bloki = [];
  let start = -1;
  for (let i = 0; i < n; i++) {
    if (start < 0 && hr[i] >= hi) start = i;
    else if (start >= 0 && hr[i] < lo) {
      const dur = t[i] - t[start];
      if (dur >= 60) bloki.push({ dur, kon: i - 1 });
      start = -1;
    }
  }
  if (start >= 0) {
    const dur = t[n - 1] - t[start];
    if (dur >= 60) bloki.push({ dur, kon: n - 1 });
  }

  // spadek tętna: po końcu bloku ile ud./min w 60 s (najlepszy wynik)
  let hrr = null;
  bloki.forEach(b => {
    const e = b.kon;
    let j = e;
    while (j < n && t[j] - t[e] < 60) j++;
    if (j < n && t[j] - t[e] <= 90) {
      const d = hr[e] - hr[j];
      if (hrr === null || d > hrr) hrr = d;
    }
  });

  // dryf: stosunek tętno/prędkość między dwoma okresami jazdy
  function okno(od, do_) {
    let h = 0, v = 0, c = 0;
    for (let i = 1; i < n; i++) {
      if (t[i] < od || t[i] > do_) continue;
      const vi = v_ ? v_[i] : null;
      if (vi !== null && vi < 1) continue;      // postoje poza rachunkiem
      h += hr[i]; if (vi !== null) v += vi; c++;
    }
    return { h, v, c };
  }
  const v_ = strm.velocity_smooth && strm.velocity_smooth.data;
  const czas = t[n - 1];
  function porownaj(a, b) {
    if (a.c < 120 || b.c < 120) return [null, null];
    if (v_ && a.v > 0 && b.v > 0) {
      const r1 = (a.h / a.c) / (a.v / a.c), r2 = (b.h / b.c) / (b.v / b.c);
      return [Math.round((r2 / r1 - 1) * 1000) / 10, "proc"];
    }
    return [Math.round(b.h / b.c - a.h / a.c), "bpm"];
  }
  // klasycznie: połówka do połówki
  const [dryf, dryfTyp] = porownaj(okno(0, czas / 2), okno(czas / 2, czas));
  // końcówka: druga godzina kontra ostatnia godzina (na krótszych jazdach — trzecia ćwiartka kontra ostatnia)
  let dryfKon = null, dryfKonTyp = null, dryfKonOpis = null;
  if (czas >= 9000) {                                  // od 2,5 h
    const a = okno(3600, 7200), b = okno(czas - 3600, czas);
    [dryfKon, dryfKonTyp] = porownaj(a, b);
    dryfKonOpis = "2. godzina → ostatnia godzina";
  } else if (czas >= 3600) {
    const a = okno(czas / 2, czas * 0.75), b = okno(czas * 0.75, czas);
    [dryfKon, dryfKonTyp] = porownaj(a, b);
    dryfKonOpis = "3. ćwiartka → ostatnia ćwiartka";
  }

  return {
    sek: sek.map(s => Math.round(s)),
    int: bloki.length ? { n: bloki.length, sr: Math.round(bloki.reduce((s, x) => s + x.dur, 0) / bloki.length) } : null,
    hrr: hrr !== null && hrr >= 3 ? hrr : null,
    dryf, dryfTyp, dryfKon, dryfKonTyp, dryfKonOpis
  };
}

exports.handler = async (event) => {
  const ID = process.env.STRAVA_CLIENT_ID;
  const SEC = process.env.STRAVA_CLIENT_SECRET;
  const q = event.queryStringParameters || {};
  const json = (code, body) => ({
    statusCode: code,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    body: JSON.stringify(body)
  });
  if (!ID || !SEC) return json(500, { blad: "Brak STRAVA_CLIENT_ID / STRAVA_CLIENT_SECRET w zmiennych środowiskowych Netlify." });

  if (q.action === "config") return json(200, { client_id: ID });

  if (q.action === "callback") {
    if (q.error) return { statusCode: 302, headers: { Location: "/#strava_blad=odmowa" }, body: "" };
    if (!q.code) return json(400, { blad: "Brak kodu autoryzacji." });
    const r = await fetch("https://www.strava.com/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: ID, client_secret: SEC, code: q.code, grant_type: "authorization_code" })
    });
    const d = await r.json();
    if (!r.ok || !d.refresh_token) return { statusCode: 302, headers: { Location: "/#strava_blad=wymiana" }, body: "" };
    const kto = d.athlete ? ((d.athlete.firstname || "") + " " + (d.athlete.lastname || "")).trim() : "";
    return { statusCode: 302, headers: { Location: "/#strava=" + encodeURIComponent(d.refresh_token) + "&kto=" + encodeURIComponent(kto) }, body: "" };
  }

  if (event.httpMethod === "POST") {
    let dane = {};
    try { dane = JSON.parse(event.body || "{}"); } catch (e) {}
    if (dane.action !== "activities" || !dane.refresh_token) return json(400, { blad: "Złe żądanie." });
    const hrmax = Number(dane.hrmax) || 188;

    const rt = await fetch("https://www.strava.com/oauth/token", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: ID, client_secret: SEC, refresh_token: dane.refresh_token, grant_type: "refresh_token" })
    });
    const tok = await rt.json();
    if (!rt.ok || !tok.access_token) return json(401, { blad: "Token wygasł lub odwołany. Połącz ze Stravą ponownie.", ponow: true });
    const naglowek = { Authorization: "Bearer " + tok.access_token };

    const po = Math.floor(dane.after || (Date.now() / 1000 - 60 * 86400));
    const ra = await fetch("https://www.strava.com/api/v3/athlete/activities?per_page=100&after=" + po, { headers: naglowek });
    if (!ra.ok) return json(ra.status, { blad: "Strava odrzuciła zapytanie o aktywności (kod " + ra.status + ")." });
    const akt = await ra.json();
    const surowe = Array.isArray(akt) ? akt : [];
    const diag = {
      sportowiec: null,
      wszystkich: surowe.length,
      typy: {},
      najnowsza: null,
      okno_od: new Date(po * 1000).toISOString().slice(0, 10)
    };
    surowe.forEach(a => {
      const ty = a.sport_type || a.type || "?";
      diag.typy[ty] = (diag.typy[ty] || 0) + 1;
      const d = (a.start_date_local || "").slice(0, 10);
      if (d && (!diag.najnowsza || d > diag.najnowsza)) diag.najnowsza = d;
    });
    try {
      const rme = await fetch("https://www.strava.com/api/v3/athlete", { headers: naglowek });
      if (rme.ok) { const me = await rme.json(); diag.sportowiec = ((me.firstname || "") + " " + (me.lastname || "")).trim() + " (id " + me.id + ")"; }
    } catch (e) {}

    const jazdy = surowe
      .filter(a => /Ride/i.test(a.sport_type || a.type || ""))
      .map(a => ({
        id: a.id,
        data: (a.start_date_local || a.start_date || "").slice(0, 10),
        km: Math.round((a.distance || 0) / 1000),
        min: Math.round((a.moving_time || 0) / 60),
        hr: a.average_heartrate ? Math.round(a.average_heartrate) : null,
        hrmax: a.max_heartrate ? Math.round(a.max_heartrate) : null,
        nazwa: a.name || "Jazda",
        maHr: !!a.has_heartrate
      }))
      .filter(a => a.data && a.km > 0);

    // analiza przebiegu tętna: tylko jazdy wskazane jako nowe, max 5 na wywołanie (limity API)
    const nowe = new Set((dane.nowe_id || []).map(Number));
    const doAnalizy = jazdy.filter(j => j.maHr && (nowe.size === 0 || nowe.has(j.id))).slice(0, 5);
    let uwaga = null;
    for (const j of doAnalizy) {
      try {
        const rs = await fetch("https://www.strava.com/api/v3/activities/" + j.id +
          "/streams?keys=time,heartrate,velocity_smooth&key_by_type=true", { headers: naglowek });
        if (rs.status === 429) { uwaga = "Limit zapytań Stravy — część analiz uzupełni się przy następnym imporcie."; break; }
        let strm = null;
        if (rs.ok) { strm = await rs.json(); j.analiza = analizuj(strm, hrmax); }

        // segmenty (podjazdy): szczegóły jazdy z listą wysiłków
        const rd = await fetch("https://www.strava.com/api/v3/activities/" + j.id +
          "?include_all_efforts=true", { headers: naglowek });
        if (rd.status === 429) { uwaga = "Limit zapytań Stravy — część analiz uzupełni się przy następnym imporcie."; break; }
        if (rd.ok) {
          const det = await rd.json();
          const t = strm && strm.time && strm.time.data, hr = strm && strm.heartrate && strm.heartrate.data;
          j.wysilki = (det.segment_efforts || [])
            .filter(e => e.segment && (e.segment.average_grade >= 1.5) && e.segment.distance >= 150)
            .slice(0, 20)
            .map(e => {
              let hrr = null;
              if (t && hr && e.end_index && e.end_index < hr.length) {
                const ei = e.end_index;
                let k = ei;
                while (k < t.length && t[k] - t[ei] < 60) k++;
                if (k < t.length && t[k] - t[ei] <= 90) {
                  const d = hr[ei] - hr[k];
                  if (d >= 0) hrr = d;
                }
              }
              return {
                sid: e.segment.id,
                nazwa: (e.segment.name || "Segment").slice(0, 60),
                dyst: Math.round(e.segment.distance),
                nach: Math.round((e.segment.average_grade || 0) * 10) / 10,
                s: e.elapsed_time,
                hr: e.average_heartrate ? Math.round(e.average_heartrate) : null,
                hrx: e.max_heartrate ? Math.round(e.max_heartrate) : null,
                hrr
              };
            });
        }
      } catch (e) { /* pojedyncza jazda bez analizy nie blokuje importu */ }
    }
    jazdy.forEach(j => delete j.maHr);

    diag.jazd_po_filtrze = jazdy.length;
    return json(200, { jazdy, refresh_token: tok.refresh_token || dane.refresh_token, uwaga, diag });
  }

  return json(404, { blad: "Nieznana akcja." });
};
