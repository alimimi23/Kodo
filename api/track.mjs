// Kōdo · Suivi de colis en direct
// Demande à Ship24 où est le colis (DHL ou un autre transporteur), coche les étapes dans Kōdo, renvoie les passages et la date estimée.
// La clé reste ici (SHIP24_KEY dans Vercel) : la page ne la voit jamais. Réservé à Ali connecté.
// Sans clé, la page garde le lien cliquable et les étapes à la main.
import { json, checkEnv, OWNER } from './_lib/ecom.mjs';
import { db, isOwner, isUuid } from './_lib/duo.mjs';

const API = 'https://api.ship24.com/public/v1';
const FRESH = 3 * 60e3, FORCE = 20e3;
const KEEP = new Map();

/* ---- numéro : accepte un lien de suivi ou un numéro seul ---- */
const NO = /^(?=(?:.*\d){6})[A-Z0-9]{8,39}$/;
const one = v => { const n = String(v || '').split(/[,;\s]+(?=[A-Z0-9]{8})/i)[0].replace(/[\s.\-]/g, '').toUpperCase(); return NO.test(n) ? n : null; };
export function trackNo(v) {
  const s = String(v || '').trim();
  const q = s.match(/[?&#](?:tracking[-_]?(?:id|number|no|code)|awb|piece[-_]?code|idc|shipment[-_]?(?:id|number)|number)=([^&#]+)/i);
  if (q) { let x = q[1]; try { x = decodeURIComponent(x); } catch { /* lien abîmé : on garde tel quel */ } const n = one(x); if (n) return n; }
  // numéro seul (espaces et tirets compris), sinon le premier morceau du texte ou du lien qui y ressemble
  return (/[/?&=]/.test(s) ? null : one(s)) || s.split(/[^A-Za-z0-9]+/).map(one).find(x => x && /\d{8}/.test(x)) || null;
}

/* ---- phrases : DHL arrive en anglais. Les courantes sont traduites, les autres restent telles quelles. L'ordre compte. ---- */
const FR = [
  [/(?:customs|clearance).*(?:complete|released?\b|cleared)|released? (?:by|status by) customs|cleared (?:by )?customs/i, 'dedouane', 'Dédouané'],
  [/(?:duties|duty|taxes).*(?:pay|pending|await|due|collect)|(?:pay|pending|await)\w*.*(?:duties|duty|taxes)/i, 'souci', 'Taxes à payer pour débloquer le colis'],
  [/further clearance|(?:customs|clearance).*(?:additional|missing|required|information needed)/i, 'souci', 'Douane : il manque des infos'],
  [/(?:customs|clearance).*(?:delay|hold|held|exception)/i, 'souci', 'Bloqué en douane'],
  [/customs|clearance|broker/i, 'douane', 'Douane : dossier en cours'],
  [/available for (?:pick-?up|collection)|awaiting collection|ready for (?:pick-?up|collection)|service ?point/i, 'relais', 'À récupérer au point relais'],
  [/out with courier|out for delivery|with (?:the )?(?:delivery )?courier/i, 'tournee', 'En cours de livraison'],
  [/attempt|not home|unable to deliver/i, 'souci', 'Livreur passé, colis pas remis'],
  [/refused|not accepted/i, 'souci', 'Livraison refusée'],
  [/\baddress\b/i, 'souci', 'Adresse à vérifier'],
  [/return(?:ed|ing)? to|being returned/i, 'souci', 'Retour à l’expéditeur'],
  [/on hold|\bheld\b/i, 'souci', 'Colis en attente'],
  [/delay|exception/i, 'souci', 'Retard signalé'],
  [/^(?:shipment |parcel |package |item )?(?:has been )?delivered\b/i, 'livre', 'Livré'],
  [/information (?:has been )?received|label created|order created|electronic/i, 'avant', 'Infos du colis reçues'],
  [/picked up|pick-?up complete/i, 'bouge', 'Colis récupéré'],
  [/scheduled to depart/i, 'bouge', 'En attente du prochain départ'],
  [/scheduled for delivery|delivery (?:date )?(?:arranged|scheduled)|as agreed/i, 'bouge', 'Livraison programmée'],
  [/arrived at .*delivery/i, 'bouge', 'Arrivé à l’agence de livraison'],
  [/arrived at/i, 'bouge', 'Arrivé au centre de tri'],
  [/departed|has left/i, 'bouge', 'Parti du centre de tri'],
  [/transferred through|transit through/i, 'bouge', 'En correspondance'],
  [/processed/i, 'bouge', 'Traité au centre de tri']
];
// Codes de Ship24 : ils priment pour savoir où on en est, et servent de phrase quand le texte est inconnu
const CODE = {
  data_order_created: ['avant', 'Infos du colis reçues'], transit_handover: ['bouge', 'Colis récupéré'], destination_arrival: ['bouge', 'Arrivé dans le pays'],
  customs_received: ['douane', 'Douane : dossier en cours'], customs_cleared: ['dedouane', 'Dédouané'], customs_exception: ['souci', 'Bloqué en douane'], customs_rejected: ['souci', 'Refusé par la douane'],
  delivery_available_for_pickup: ['relais', 'À récupérer au point relais'], delivery_out_for_delivery: ['tournee', 'En cours de livraison'], delivery_attempted: ['souci', 'Livreur passé, colis pas remis'], delivery_exception: ['souci', 'Souci de livraison'], delivery_delivered: ['livre', 'Livré'],
  exception_return: ['souci', 'Retour à l’expéditeur'], exception_lost: ['souci', 'Colis perdu'], exception_discarded: ['souci', 'Colis détruit']
};
const cap = s => s.toLowerCase().replace(/(^|[\s\-'’(])([a-zà-ÿ])/g, (m, a, b) => a + b.toUpperCase());
const city = l => cap(String(l || '').split(/\s+-\s+|,/)[0]).trim().slice(0, 40);
// Pays en français + fuseau, pour calculer les temps de trajet entre deux pays
const LANDS = Object.fromEntries(`HONG KONG=Hong Kong|Asia/Hong_Kong;JAPAN=Japon|Asia/Tokyo;CHINA=Chine|Asia/Shanghai;KOREA=Corée du Sud|Asia/Seoul;TAIWAN=Taïwan|Asia/Taipei;SINGAPORE=Singapour|Asia/Singapore;THAILAND=Thaïlande|Asia/Bangkok;VIETNAM=Viêt Nam|Asia/Ho_Chi_Minh;MALAYSIA=Malaisie|Asia/Kuala_Lumpur;PHILIPPINES=Philippines|Asia/Manila;INDIA=Inde|Asia/Kolkata;UNITED ARAB EMIRATES=Émirats arabes unis|Asia/Dubai;BAHRAIN=Bahreïn|Asia/Bahrain;GERMANY=Allemagne|Europe/Berlin;FRANCE=France|Europe/Paris;BELGIUM=Belgique|Europe/Brussels;NETHERLANDS=Pays-Bas|Europe/Amsterdam;LUXEMBOURG=Luxembourg|Europe/Luxembourg;UNITED KINGDOM=Royaume-Uni|Europe/London;IRELAND=Irlande|Europe/Dublin;SPAIN=Espagne|Europe/Madrid;PORTUGAL=Portugal|Europe/Lisbon;ITALY=Italie|Europe/Rome;SWITZERLAND=Suisse|Europe/Zurich;AUSTRIA=Autriche|Europe/Vienna;POLAND=Pologne|Europe/Warsaw;DENMARK=Danemark|Europe/Copenhagen;SWEDEN=Suède|Europe/Stockholm;CZECH=Tchéquie|Europe/Prague;TURKEY=Turquie|Europe/Istanbul;UNITED STATES=États-Unis|;USA=États-Unis|;CANADA=Canada|`.split(';').map(x => { const [k, v] = x.split('='); return [k, v.split('|')]; }));
const land = l => { const p = String(l || '').split(/\s+-\s+/).slice(1).join(' ').toUpperCase() || String(l || '').split(',').slice(1).pop() || '', k = Object.keys(LANDS).find(x => p.toUpperCase().includes(x)); return k ? LANDS[k] : [cap(p.trim()).slice(0, 40), '']; };
// Heure locale d'un pays → minutes depuis 1970, pour comparer deux lieux
const mins = (d, h, z) => {
  if (!d || !h || !z) return null;
  const u = Date.parse(`${d}T${h}:00Z`), p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: z, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(u).map(x => [x.type, x.value]));
  return Math.round((2 * u - Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`)) / 6e4);
};
const WHO = [[/dhl/i, 'DHL'], [/fedex/i, 'FedEx'], [/\bups\b|^ups/i, 'UPS'], [/chronopost/i, 'Chronopost'], [/colissimo|la-?poste|fr-post/i, 'La Poste'], [/jp-?post|japan-?post/i, 'Japan Post'], [/yamato/i, 'Yamato'], [/mondial/i, 'Mondial Relay'], [/gls/i, 'GLS'], [/dpd/i, 'DPD']];
const ISO3 = { JPN: 'JP', FRA: 'FR', CHN: 'CN', HKG: 'HK', DEU: 'DE', BEL: 'BE', GBR: 'GB', USA: 'US', ITA: 'IT', ESP: 'ES' };
const pays = c => { const k = ISO3[c] || c; try { return /^[A-Z]{2}$/.test(k || '') ? new Intl.DisplayNames(['fr'], { type: 'region' }).of(k) : null; } catch { return null; } };
// L'heure donnée est celle du lieu de passage : on la garde telle quelle, sans la convertir
const when = t => { const m = String(t || '').match(/^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/); return m ? { d: m[1], h: m[2] || null } : { d: null, h: null }; };
const rough = h => !h || /^(?:00:00|23:5\d)$/.test(h) ? null : h;

function step(e) {
  const l = String(e.location || '').trim(), raw = String(e.status || '').trim(), f = FR.find(x => x[0].test(raw)), c = CODE[e.statusCode];
  const bare = (l ? raw.split(l).join(' ') : raw).replace(/\s+/g, ' ').trim().replace(/[\s.,;:\-]+$/, '').slice(0, 220);
  const w = when(e.occurrenceDatetime), [ld, tz] = land(l);
  return { ...w, t: mins(w.d, w.h, tz), k: f && f[1] === 'dedouane' ? f[1] : c ? c[0] : f ? f[1] : 'bouge', text: f ? f[2] : c ? c[1] : bare || 'Passage enregistré', place: city(l), land: ld };
}

/* ---- lecture d'un suivi Ship24 ---- */
export function read(tr) {
  const sh = tr.shipment || {}, ms = String(sh.statusMilestone || '');
  // déjà du plus récent au plus ancien ; on ne retrie que par jour, car les heures sont locales à chaque pays
  const ev = (Array.isArray(tr.events) ? tr.events : []).map(step).sort((a, b) => String(b.d || '').localeCompare(String(a.d || '')));
  const last = ev[0] || { d: null, h: null, text: '', place: '', k: '' };
  const phys = ev.filter(e => !['avant', 'douane', 'dedouane'].includes(e.k)); // la douane avance sur papier avant que le colis arrive
  const done = ms === 'delivered' || !!(phys[0] && phys[0].k === 'livre'), end = ev.find(e => e.k === 'livre') || last;
  const ok = ev.find(e => e.k === 'dedouane'), out = ev.find(e => e.k === 'tournee' || e.k === 'relais');
  const state = done ? ['livre', 'Livré']
    : last.k === 'tournee' ? ['tournee', 'En livraison']
    : last.k === 'relais' ? ['relais', 'À récupérer']
    : last.k === 'souci' || ms === 'exception' || ms === 'failed_attempt' ? ['souci', 'À vérifier']
    : !phys.length ? ['avant', 'Pas encore parti']
    : last.k === 'douane' && phys[0].land === last.land ? ['douane', 'En douane'] : ['route', 'En route'];
  const dl = sh.delivery || {}, cr = dl.courierEstimatedDeliveryDate || {}, a = when(cr.to || cr.from), b = when(dl.estimatedDeliveryDate);
  const eta = done ? null : a.d ? { d: a.d, h: rough(a.h) } : b.d ? { d: b.d, h: null } : null;
  const pris = phys[phys.length - 1] || null, now = phys[0] || null;
  return {
    state: { code: state[0], label: state[1] }, eta,
    last: { d: last.d, h: last.h, text: last.text, place: last.place },
    // doc : passage sur papier, il ne compte pas dans le trajet
    events: ev.slice(0, 60).map(e => ({ d: e.d, h: e.h, t: e.t, text: e.text, place: e.place, land: e.land, ...(phys.includes(e) ? {} : { doc: 1 }) })),
    info: { who: (WHO.find(x => x[0].test((tr.events || []).map(e => e.courierCode).join(' '))) || [])[1] || null, from: pays(sh.originCountryCode) || (pris && pris.land) || null, to: pays(sh.destinationCountryCode), kg: sh.weight && +sh.weight.value ? `${String(sh.weight.value).replace('.', ',')} ${sh.weight.unit || 'kg'}` : null },
    marks: {
      pris: pris && { d: pris.d, place: pris.place },
      route: now && (phys.length > 1 || done || out) ? { d: now.d, place: now.place } : null,
      douane: ok ? { d: ok.d, place: ok.place } : out ? { d: out.d, place: '' } : done ? { d: end.d, place: '' } : null,
      livre: done ? { d: end.d, h: end.h, place: end.place } : null
    }
  };
}

/* ---- étapes du colis : le transporteur fait foi sur les étapes « auto », celles d'Ali ne sont jamais décochées ---- */
export function applySteps(steps, t) {
  const pick = l => /livr/i.test(l) ? 'livre' : /douan/i.test(l) ? 'douane' : /transit|route|hub/i.test(l) ? 'route' : /dhl|charge|exp[ée]di/i.test(l) ? 'pris' : null;
  const st = (steps || []).map(x => ({ ...x }));
  st.forEach(x => {
    if (x.src !== 'auto') { if (t.marks.pris && !x.done) x.done = true; return; }
    const k = pick(String(x.label || '')), m = k && t.marks[k];
    if (!k) return;
    x.done = !!m; x.date = m ? m.d : null;
    if (m && m.place) x.place = m.place; else delete x.place;
    // sans date donnée par le transporteur, celle notée par Ali reste
    if (k === 'livre') { if (m && m.h) x.time = m.h; else delete x.time; if (t.eta) x.eta = t.eta.d; else if (m) delete x.eta; }
  });
  return st;
}

const no24 = (why, m) => Object.assign(new Error(m || why), { why });
let Q = null;
/* compteur du plan gratuit : combien de nouveaux colis il reste, et jusqu'à quand. Le lire ne coûte rien (5 lectures par minute au plus). */
async function quota(fresh) {
  if (Q && Date.now() - Q.at < (fresh ? 15e3 : 10 * 60e3)) return Q.v;
  try {
    const r = await call('/quotas', {}, 5000);
    if (r.ok) {
      const x = ((((await r.json()) || {}).data || {}).quotas || []).find(q => q.plan && q.plan.type === 'per-shipment'), q = x && x.quota;
      Q = { at: Date.now(), v: q && q.limit != null ? { left: Math.max(0, q.remaining != null ? q.remaining : q.limit - q.used), limit: q.limit, end: String((x.period && x.period.end) || '').slice(0, 10) || null } : null };
    }
  } catch { /* le compteur est un plus : sans lui, le suivi marche pareil */ }
  return Q && Q.v;
}
async function call(path, init, ms) {
  return fetch(API + path, { ...init, headers: { Authorization: 'Bearer ' + process.env.SHIP24_KEY.trim(), 'Content-Type': 'application/json', Accept: 'application/json' }, signal: AbortSignal.timeout(ms) });
}
async function ask(no, force) {
  const k = KEEP.get(no), age = k ? Date.now() - k.at : Infinity;
  if (k && age < (force ? FORCE : FRESH)) return k;
  let r = await call(`/trackers/search/${encodeURIComponent(no)}/results`, {}, 9000), neuf = 0;
  // Premier passage : on déclare le colis (1 des 10 gratuits du mois). Ship24 peut mettre une minute à répondre, il continue de son côté.
  if (r.status === 404) try { neuf = 1; r = await call('/trackers/track', { method: 'POST', body: JSON.stringify({ trackingNumber: no }) }, 45000); } catch { throw no24('attente'); }
  if (!r.ok) {
    if (k && (r.status === 409 || r.status === 429 || r.status >= 500)) return k; // panne ou pause : on garde la dernière réponse connue
    throw no24({ 401: 'refus', 403: 'limite', 409: 'attente', 422: 'plan' }[r.status] || 'panne', 'ship24 ' + r.status);
  }
  const L = (((await r.json()) || {}).data || {}).trackings || [], tr = L.filter(x => (x.events || []).length).sort((a, b) => b.events.length - a.events.length)[0];
  if (!tr) { const c = L[0] && L[0].tracker && Date.parse(L[0].tracker.createdAt); throw no24(!c || Date.now() - c < 15 * 60e3 ? 'attente' : 'inconnu'); }
  const v = { at: Date.now(), t: read(tr), neuf };
  KEEP.set(no, v); if (KEEP.size > 40) KEEP.delete(KEEP.keys().next().value);
  return v;
}

export async function POST(request) {
  const miss = checkEnv(['SUPABASE_SERVICE_ROLE_KEY', 'KODO_OWNER_ID']);
  if (miss) return json({ error: 'Le suivi est indisponible pour le moment.' }, 500);
  if (!(await isOwner(request))) return json({ error: 'Reconnecte-toi à Kōdo.' }, 401);
  const b = await request.json().catch(() => ({}));
  const key = (process.env.SHIP24_KEY || '').trim();
  if (b.quota && !b.id) return json({ ok: !!key, quota: key ? await quota() : null });
  if (!isUuid(b.id)) return json({ error: 'Colis introuvable.' }, 400);
  try {
    const [s] = await db(`shipments?id=eq.${b.id}&user_id=eq.${OWNER()}&select=id,tracking,steps`);
    if (!s) return json({ error: 'Colis introuvable.' }, 404);
    const no = trackNo(s.tracking);
    if (!no) return json({ ok: false, why: 'numero' });
    if (!key) return json({ ok: false, why: 'cle', no });
    let v;
    try { v = await ask(no, !!b.fresh); } catch (e) { return json({ ok: false, why: e.why || 'panne', no, quota: await quota(true) }); }
    const left = await quota(v.neuf); v.neuf = 0;
    const steps = applySteps(s.steps, v.t);
    if (JSON.stringify(steps) !== JSON.stringify(s.steps)) await db(`shipments?id=eq.${s.id}&user_id=eq.${OWNER()}`, { method: 'PATCH', body: { steps, updated_at: new Date().toISOString() } });
    const { marks, ...t } = v.t;
    return json({ ok: true, no, at: v.at, steps, quota: left, ...t });
  } catch (e) { return json({ error: 'Le suivi n’a pas répondu, réessaie.' }, 502); }
}
