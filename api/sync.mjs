// Kōdo · Ecom — synchronisation Shopify (rattrapage) + Meta Ads
// Appelée toutes les 15 min par pg_cron (en-tête x-cron-secret) ou par le bouton "Synchroniser" de Kōdo.
// ?days=90 pour importer l'historique Shopify la première fois.
import { json, checkEnv, authorize, syncShopify, syncMeta, logState } from './_lib/ecom.mjs';

export async function POST(request) {
  const miss = checkEnv(['SUPABASE_SERVICE_ROLE_KEY', 'KODO_OWNER_ID']);
  if (miss) return json({ error: miss }, 500);
  if (!(await authorize(request))) return json({ error: 'Non autorisé' }, 401);

  const url = new URL(request.url);
  const days = Math.min(365, Math.max(1, parseInt(url.searchParams.get('days') || '2', 10)));
  const out = {};

  if (process.env.SHOPIFY_STORE_DOMAIN) {
    try { out.shopify = await syncShopify(days); await logState('shopify_sync', true, `${out.shopify} commandes`); }
    catch (e) { out.shopify_error = e.message; await logState('shopify_sync', false, e.message); }
  }
  if (process.env.META_ACCESS_TOKEN) {
    try { out.meta = await syncMeta(Math.max(7, Math.min(days, 90))); await logState('meta', true, `${out.meta} jours`); }
    catch (e) { out.meta_error = e.message; await logState('meta', false, e.message); }
  }
  return json({ ok: true, ...out });
}
export const GET = POST;
