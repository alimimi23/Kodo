// Kōdo · Split — la page de l'associé (split.html).
// Avec le lien créé dans Kōdo (Ecom > Split > Inviter), il voit les dépenses communes et ajoute les siennes. Rien d'autre de Kōdo n'est accessible.
// Le jeton du lien est dans user_prefs.settings.ecom.split_token : l'effacer coupe l'accès.
import crypto from 'node:crypto';
import { json, checkEnv, logState, OWNER, SB_URL } from './_lib/ecom.mjs';

const CATS = { pub: 'Pub', fournisseur: 'Fournisseur', abonnement: 'Shopify et applis', contenu: 'Contenu', autre: 'Autre' };
const MAX_AMOUNT = 20000, MAX_PER_DAY = 80;

async function db(path, { method = 'GET', body } = {}) {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method,
    headers: { apikey: key, Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Prefer: method === 'GET' ? '' : 'return=minimal' },
    body: body ? JSON.stringify(body) : undefined
  });
  if (!r.ok) throw new Error(`base ${r.status}`);
  const t = await r.text();
  return t ? JSON.parse(t) : null;
}

const same = (a, b) => { const h = s => crypto.createHash('sha256').update(String(s)).digest(); return crypto.timingSafeEqual(h(a), h(b)); };
const n = v => +v || 0, cents = v => Math.round(n(v) * 100) / 100;
const euro = v => n(v).toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' €';
const isUuid = s => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ''));
const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
const day = s => { const d = String(s || ''); return /^\d{4}-\d{2}-\d{2}$/.test(d) && !isNaN(new Date(d)) && d >= '2025-01-01' && d <= today() ? d : today(); };

// Ventes encaissées, frais de paiement déduits : même calcul que Kōdo, seulement si Ali a choisi de les compter
async function sales(eco, own) {
  if (eco.sales_to !== 'moi' && eco.sales_to !== 'associe') return null;
  const rows = await db(`ecom_orders?user_id=eq.${own}&cancelled=is.false&select=total,refunded&limit=5000`);
  const pct = eco.fee_pct == null ? 2 : n(eco.fee_pct), fix = eco.fee_fixed == null ? 0.25 : n(eco.fee_fixed);
  const amount = rows.reduce((t, o) => { const r = Math.max(0, n(o.total) - n(o.refunded)); return t + (r > 0 ? r - r * pct / 100 - fix : 0); }, 0);
  return { to: eco.sales_to, amount: cents(amount) };
}

async function state(eco, own) {
  const [expenses, settlements, s] = await Promise.all([
    db(`ecom_expenses?user_id=eq.${own}&select=id,date,label,category,amount,paid_by,created_at&order=date.desc,created_at.desc&limit=1000`),
    db(`ecom_settlements?user_id=eq.${own}&select=id,date,amount,from_who,created_at&order=date.desc,created_at.desc&limit=1000`),
    sales(eco, own)
  ]);
  return { owner: eco.my_name || 'Ali', partner: eco.partner_name || 'Associé', share: eco.partner_share == null ? 50 : n(eco.partner_share), expenses, settlements, sales: s };
}

export async function POST(request) {
  const miss = checkEnv(['SUPABASE_SERVICE_ROLE_KEY', 'KODO_OWNER_ID']);
  if (miss) return json({ error: 'Le split est indisponible pour le moment.' }, 500);
  try {
    const own = OWNER();
    const [prefs] = await db(`user_prefs?user_id=eq.${own}&select=settings`);
    const eco = (prefs && prefs.settings && prefs.settings.ecom) || {}, key = String(eco.split_token || '');
    if (key.length < 32 || !same(request.headers.get('x-split-token') || '', key)) return json({ error: 'Ce lien ne marche plus.' }, 401);

    const b = await request.json().catch(() => ({})), who = !eco.partner_name || eco.partner_name === 'Associé' ? 'Ton associé' : eco.partner_name;
    if (b.action === 'add' || b.action === 'repay') {
      const amount = cents(b.amount);
      if (!(amount > 0) || amount > MAX_AMOUNT) return json({ error: 'Montant invalide.' }, 400);
      const since = new Date(Date.now() - 86400000).toISOString();
      const recent = await db(`ecom_expenses?user_id=eq.${own}&paid_by=eq.associe&created_at=gte.${encodeURIComponent(since)}&select=id&limit=${MAX_PER_DAY}`);
      if (recent.length >= MAX_PER_DAY) return json({ error: 'Trop de dépenses ajoutées aujourd’hui.' }, 429);
      if (b.action === 'add') {
        const category = Object.hasOwn(CATS, b.category) ? b.category : 'autre';
        const label = String(b.label || '').replace(/\s+/g, ' ').trim().slice(0, 80) || CATS[category];
        await db('ecom_expenses', { method: 'POST', body: { user_id: own, date: day(b.date), label, category, amount, paid_by: 'associe' } });
        await logState('split', true, `${who} a ajouté « ${label} » : ${euro(amount)}`);
      } else {
        await db('ecom_settlements', { method: 'POST', body: { user_id: own, date: day(b.date), amount, from_who: 'associe' } });
        await logState('split', true, `${who} t’a remboursé ${euro(amount)}`);
      }
    } else if (b.action === 'delete') {
      // Il ne peut retirer que ses propres lignes
      if (!isUuid(b.id)) return json({ error: 'Ligne introuvable.' }, 400);
      const t = b.kind === 'repay' ? `ecom_settlements?from_who=eq.associe` : `ecom_expenses?paid_by=eq.associe`;
      await db(`${t}&id=eq.${b.id}&user_id=eq.${own}`, { method: 'DELETE' });
      await logState('split', true, `${who} a retiré une ligne du split`);
    }
    return json(await state(eco, own));
  } catch (e) {
    console.error('split', e.message);
    return json({ error: 'Ça n’a pas marché, réessaie.' }, 500);
  }
}
