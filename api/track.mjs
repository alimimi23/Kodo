// Kōdo · Suivi DHL en direct
// Lit l'API officielle « Shipment Tracking - Unified » de DHL, coche les étapes du colis dans Kōdo et renvoie les passages + la date estimée.
// La clé reste ici (DHL_API_KEY dans Vercel) : la page ne la voit jamais. Réservé à Ali connecté.
import { json, checkEnv, OWNER } from './_lib/ecom.mjs';
import { db, isOwner, isUuid } from './_lib/duo.mjs';

const API = 'https://api-eu.dhl.com/track/shipments';
const FRESH = 4 * 60e3, FORCE = 25e3; // l'accès gratuit donne 250 appels par jour : on garde la dernière réponse quelques minutes
const KEEP = new Map();

/* ---- numéro : accepte un lien DHL ou un numéro seul ---- */
const NO = /^(?=(?:.*\d){6})[A-Z0-9]{8,39}$/;
const one = v => { const n = String(v || '').split(/[,;\s]+(?=[A-Z0-9]{8})/i)[0].replace(/[\s.\-]/g, '').toUpperCase(); return NO.test(n) ? n : null; };
export function trackNo(v) {
  const s = String(v || '').trim();
  const q = s.match(/[?&#](?:tracking[-_]?(?:id|number|no|code)|awb|piece[-_]?code|idc|shipment[-_]?(?:id|number)|number)=([^&#]+)/i);
  if (q) { let x = q[1]; try { x = decodeURIComponent(x); } catch { /* lien abîmé : on garde tel quel */ } const n = one(x); if (n) return n; }
  // numéro seul (espaces et tirets compris), sinon le premier morceau du texte ou du lien qui y ressemble
  return (/[/?&=]/.test(s) ? null : one(s)) || s.split(/[^A-Za-z0-9]+/).map(one).find(x => x && /\d{8}/.test(x)) || null;
}

/* ---- lecture d'une réponse DHL ---- */
const RX = {
  avant: /informations? (?:d['’]exp[ée]dition|sur l['’]envoi|re[çc]ue)|shipment information|[ée]tiquette|label created/i,
  douane: /douan|customs|clearance/i,
  fini: /termin|achev|complet|compl[ée]t|lib[ée]r|released|cleared|effectu|finalis/i,
  tournee: /(?:en cours de|part(?:i|ie) en|sorti[e]? (?:pour|en)) livraison|livraison en cours|courier for delivery|out for delivery|with (?:the )?(?:delivery )?courier|(?:avec|au|par) le (?:coursier|livreur)/i,
  livre: /^\s*(?:envoi )?(?:livr[ée]e?s?\b|delivered\b|remis\b)/i,
  souci: /on hold|exception|retard|delay|incorrect|tentative|attempt|absent|refus|bloqu|action requise|further clearance|compl[ée]ment d['’]information/i
};
const cap = s => s.toLowerCase().replace(/(^|[\s\-'’(])([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase());
const loc = o => String((o && o.location && o.location.address && o.location.address.addressLocality) || '').trim();
const city = l => cap(l.split(/\s+-\s+/)[0]).slice(0, 40);
const raw = e => { const d = String(e.description || ''), s = String(e.status || ''); return (d.includes(' ') ? d : s.includes(' ') ? s : d || s || String(e.remark || '')).trim(); };
// Le lieu est affiché à part : on l'enlève de la phrase
const say = e => { const l = loc(e); let t = raw(e); if (l) t = t.split(l).join(' '); return t.replace(/\s+/g, ' ').trim().replace(/[\s.,;:\-]+$/, '').replace(/\s+(?:de|du|à|a|au|en|at|in)$/i, '').replace(/[\s.,;:\-]+$/, '').slice(0, 220); };
// DHL donne l'heure du lieu de passage : on la garde telle quelle, sans la convertir
const when = t => { const m = String(t || '').match(/^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/); return m ? { d: m[1], h: m[2] || null } : { d: null, h: null }; };

export function read(sh) {
  const list = (Array.isArray(sh.events) ? sh.events : []).slice().sort((a, b) => String(b.timestamp || '').slice(0, 10).localeCompare(String(a.timestamp || '').slice(0, 10)));
  const ev = list.map(e => ({ ...when(e.timestamp), text: say(e) || 'Passage enregistré', place: city(loc(e)), code: String(e.statusCode || ''), full: raw(e) }));
  const st = sh.status || {}, top = { ...when(st.timestamp), text: say(st), place: city(loc(st)), full: raw(st), code: String(st.statusCode || '') };
  if (!ev.length && top.text) ev.push(top);
  const last = ev[0] || top, code = top.code || last.code;
  const moved = ev.filter(e => e.code !== 'pre-transit' && !RX.avant.test(e.full));
  const done = code === 'delivered' || RX.livre.test(last.full || ''), dEv = ev.find(e => e.code === 'delivered' || RX.livre.test(e.full)) || last;
  const cus = ev.filter(e => RX.douane.test(e.full)), ok = cus.find(e => RX.fini.test(e.full)), out = ev.find(e => RX.tournee.test(e.full));
  const state = done ? ['livre', 'Livré'] : RX.tournee.test(last.full) ? ['tournee', 'En livraison'] : code === 'failure' || RX.souci.test(last.full) ? ['souci', 'À vérifier'] : !moved.length ? ['avant', 'Pas encore pris en charge'] : RX.douane.test(last.full) && !RX.fini.test(last.full) ? ['douane', 'En douane'] : ['route', 'En route'];
  const f = sh.estimatedDeliveryTimeFrame || {}, e = when(sh.estimatedTimeOfDelivery || f.estimatedThrough || f.estimatedFrom);
  const eta = !done && e.d ? { d: e.d, h: e.h && !/^(?:00:00|23:5\d)$/.test(e.h) ? e.h : null } : null;
  const pris = moved[moved.length - 1] || null;
  return {
    state: { code: state[0], label: state[1] }, eta, pieces: (sh.details && +sh.details.totalNumberOfPieces) || null,
    last: { d: last.d, h: last.h, text: last.text, place: last.place },
    events: ev.slice(0, 60).map(({ d, h, text, place }) => ({ d, h, text, place })),
    marks: {
      pris: pris && { d: pris.d, place: pris.place },
      route: moved.length > 1 || done || out ? { d: moved[0].d, place: moved[0].place } : null,
      douane: ok ? { d: ok.d, place: ok.place } : out ? { d: out.d, place: '' } : done ? { d: dEv.d, place: '' } : null,
      livre: done ? { d: dEv.d, h: dEv.h, place: dEv.place } : null
    }
  };
}

/* ---- étapes du colis : DHL fait foi sur les étapes « auto », les étapes d'Ali ne sont jamais décochées ---- */
export function applySteps(steps, t) {
  const pick = l => /livr/i.test(l) ? 'livre' : /douan/i.test(l) ? 'douane' : /transit|route|hub/i.test(l) ? 'route' : /dhl|charge|exp[ée]di/i.test(l) ? 'pris' : null;
  const st = (steps || []).map(x => ({ ...x }));
  st.forEach(x => {
    if (x.src !== 'auto') { if (t.marks.pris && !x.done) x.done = true; return; }
    const k = pick(String(x.label || '')), m = k && t.marks[k];
    if (!k) return;
    x.done = !!m; x.date = m ? m.d : null;
    if (m && m.place) x.place = m.place; else delete x.place;
    if (k === 'livre') { if (m && m.h) x.time = m.h; else delete x.time; if (t.eta) x.eta = t.eta.d; else delete x.eta; }
  });
  return st;
}

async function ask(no, force) {
  const k = KEEP.get(no), age = k ? Date.now() - k.at : Infinity;
  if (k && age < (force ? FORCE : FRESH)) return k;
  const r = await fetch(`${API}?trackingNumber=${encodeURIComponent(no)}&language=fr`, { headers: { 'DHL-API-Key': process.env.DHL_API_KEY.trim(), Accept: 'application/json' }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) {
    if (k && (r.status === 429 || r.status >= 500)) return k; // limite ou panne : on garde la dernière réponse connue
    const why = r.status === 401 || r.status === 403 ? 'refus' : r.status === 404 ? 'inconnu' : r.status === 429 ? 'limite' : 'panne';
    throw Object.assign(new Error('dhl ' + r.status), { why });
  }
  const L = (await r.json()).shipments || [], sh = L.find(s => s.service === 'express') || L[0];
  if (!sh) throw Object.assign(new Error('dhl vide'), { why: 'inconnu' });
  const v = { at: Date.now(), t: read(sh) };
  KEEP.set(no, v); if (KEEP.size > 40) KEEP.delete(KEEP.keys().next().value);
  return v;
}

export async function POST(request) {
  const miss = checkEnv(['SUPABASE_SERVICE_ROLE_KEY', 'KODO_OWNER_ID']);
  if (miss) return json({ error: 'Le suivi est indisponible pour le moment.' }, 500);
  if (!(await isOwner(request))) return json({ error: 'Reconnecte-toi à Kōdo.' }, 401);
  const b = await request.json().catch(() => ({}));
  if (!isUuid(b.id)) return json({ error: 'Colis introuvable.' }, 400);
  try {
    const [s] = await db(`shipments?id=eq.${b.id}&user_id=eq.${OWNER()}&select=id,tracking,steps`);
    if (!s) return json({ error: 'Colis introuvable.' }, 404);
    const no = trackNo(s.tracking);
    if (!no) return json({ ok: false, why: 'numero' });
    if (!(process.env.DHL_API_KEY || '').trim()) return json({ ok: false, why: 'cle', no });
    let v;
    try { v = await ask(no, !!b.fresh); } catch (e) { return json({ ok: false, why: e.why || 'panne', no }); }
    const steps = applySteps(s.steps, v.t);
    if (JSON.stringify(steps) !== JSON.stringify(s.steps)) await db(`shipments?id=eq.${s.id}&user_id=eq.${OWNER()}`, { method: 'PATCH', body: { steps, updated_at: new Date().toISOString() } });
    const { marks, ...t } = v.t;
    return json({ ok: true, no, at: v.at, steps, ...t });
  } catch (e) { return json({ error: 'Le suivi n’a pas répondu, réessaie.' }, 502); }
}
