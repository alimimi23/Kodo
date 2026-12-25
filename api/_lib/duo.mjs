// Kōdo · Duo — base et accès communs au split et aux tâches partagées (Ali + son associé)
import crypto from 'node:crypto';
import { authorize, OWNER, SB_URL } from './ecom.mjs';

export async function db(path, { method = 'GET', body } = {}) {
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
export const isUuid = s => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(s || ''));
export const today = () => new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Paris' });
export const isDay = s => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !isNaN(new Date(s));
export const clean = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);

export async function ecoSettings() {
  const [p] = await db(`user_prefs?user_id=eq.${OWNER()}&select=settings`);
  return (p && p.settings && p.settings.ecom) || {};
}
// L'associé entre avec le jeton de son lien (user_prefs.settings.ecom.split_token). L'effacer coupe l'accès.
export function isPartner(request, eco) {
  const key = String(eco.split_token || '');
  return key.length >= 32 && same(request.headers.get('x-split-token') || '', key);
}
// Ali entre avec sa session Kōdo
export const isOwner = request => request.headers.get('authorization') ? authorize(request) : false;
export const partnerName = eco => !eco.partner_name || eco.partner_name === 'Associé' ? 'Ton associé' : eco.partner_name;
export const names = eco => ({ owner: eco.my_name || 'Ali', partner: eco.partner_name || 'Associé' });
