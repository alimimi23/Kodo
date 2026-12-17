// Kōdo · Ecom — réception des dépenses Google Ads (envoyées par le script Google Ads, toutes les heures)
import { json, checkEnv, sbUpsert, logState, OWNER } from './_lib/ecom.mjs';

export async function POST(request) {
  const miss = checkEnv(['SUPABASE_SERVICE_ROLE_KEY', 'KODO_OWNER_ID', 'GOOGLE_INGEST_SECRET']);
  if (miss) return json({ error: miss }, 500);
  if (request.headers.get('x-kodo-secret') !== process.env.GOOGLE_INGEST_SECRET) return json({ error: 'Non autorisé' }, 401);
  try {
    const body = await request.json();
    const n = v => +v || 0;
    const rows = (body.rows || []).filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.date)).map(r => ({
      user_id: OWNER(), platform: 'google', date: r.date, spend: n(r.cost),
      impressions: Math.round(n(r.impressions)), clicks: Math.round(n(r.clicks)),
      conversions: n(r.conversions), conv_value: n(r.conv_value), updated_at: new Date().toISOString()
    }));
    await sbUpsert('ecom_ad_spend', rows, 'user_id,platform,date');
    await logState('google', true, `${rows.length} jours`);
    return json({ ok: true, rows: rows.length });
  } catch (e) {
    await logState('google', false, e.message);
    return json({ error: e.message }, 500);
  }
}
