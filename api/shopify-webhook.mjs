// Kōdo · Ecom — webhook Shopify (commande créée / modifiée / remboursée)
// À déclarer dans Shopify : POST https://kodo-smoky.vercel.app/api/shopify-webhook
// Sujets : orders/create et orders/updated (format JSON)
import crypto from 'node:crypto';
import { json, checkEnv, mapRestOrder, ensureProducts, sbUpsert, logState } from './_lib/ecom.mjs';

export async function POST(request) {
  const miss = checkEnv(['SUPABASE_SERVICE_ROLE_KEY', 'KODO_OWNER_ID']);
  if (miss) return json({ error: miss }, 500);
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_CLIENT_SECRET;
  if (!secret) return json({ error: 'SHOPIFY_WEBHOOK_SECRET manquant' }, 500);

  const raw = await request.text();
  const sig = request.headers.get('x-shopify-hmac-sha256') || '';
  const calc = crypto.createHmac('sha256', secret).update(raw, 'utf8').digest('base64');
  const a = Buffer.from(sig), b = Buffer.from(calc);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return json({ error: 'Signature invalide' }, 401);

  const topic = request.headers.get('x-shopify-topic') || '';
  try {
    const order = JSON.parse(raw);
    if (topic.startsWith('orders/') && order && order.id) {
      const row = mapRestOrder(order);
      await ensureProducts([row]);
      await sbUpsert('ecom_orders', [row], 'shopify_id');
      await logState('shopify', true, `${topic} ${row.name}`);
    }
    return json({ ok: true });
  } catch (e) {
    await logState('shopify', false, e.message);
    return json({ error: e.message }, 500); // Shopify réessaiera
  }
}
