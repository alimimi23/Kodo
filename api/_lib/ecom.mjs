// Kōdo · Ecom — fonctions partagées (non exposé comme route : dossier préfixé par "_")
// Variables d'environnement Vercel :
//   SUPABASE_SERVICE_ROLE_KEY (obligatoire)  KODO_OWNER_ID (obligatoire : ton user id Supabase)
//   SHOPIFY_STORE_DOMAIN  (ex. maboutique.myshopify.com)
//   SHOPIFY_ADMIN_TOKEN   OU  SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET
//   SHOPIFY_WEBHOOK_SECRET (clé de signature des webhooks) · SHOPIFY_API_VERSION (optionnel)
//   META_ACCESS_TOKEN  META_AD_ACCOUNT_ID (sans "act_")  META_API_VERSION (optionnel)
//   CRON_SECRET  GOOGLE_INGEST_SECRET

export const SB_URL = process.env.SUPABASE_URL || 'https://xovjdmkoyasjwigrlhrq.supabase.co';
export const SB_ANON = process.env.SUPABASE_ANON_KEY || 'sb_publishable_E_AzWR0KdYNaw6oBC5-l-g_F8R0sBPw';
const KEY = () => process.env.SUPABASE_SERVICE_ROLE_KEY;
export const OWNER = () => process.env.KODO_OWNER_ID;

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

export function checkEnv(names) {
  const miss = names.filter(n => !process.env[n]);
  return miss.length ? 'Variables manquantes dans Vercel : ' + miss.join(', ') : null;
}

async function sbWrite(table, rows, onConflict, mode) {
  if (!rows || !rows.length) return;
  const r = await fetch(`${SB_URL}/rest/v1/${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
    method: 'POST',
    headers: {
      apikey: KEY(), Authorization: 'Bearer ' + KEY(), 'Content-Type': 'application/json',
      Prefer: `resolution=${mode},return=minimal`
    },
    body: JSON.stringify(rows)
  });
  if (!r.ok) throw new Error(`${table} : ${r.status} ${(await r.text()).slice(0, 300)}`);
}
export const sbUpsert = (t, rows, c) => sbWrite(t, rows, c, 'merge-duplicates');
export const sbInsertIgnore = (t, rows, c) => sbWrite(t, rows, c, 'ignore-duplicates');

export async function logState(source, ok, message) {
  try {
    await sbUpsert('ecom_sync_state', [{
      user_id: OWNER(), source, last_run: new Date().toISOString(), ok, message: String(message || '').slice(0, 500)
    }], 'user_id,source');
  } catch (_) {}
}

// Autorise : secret cron (pg_cron) OU utilisateur Kōdo connecté (bouton "Synchroniser")
export async function authorize(request) {
  const cron = request.headers.get('x-cron-secret');
  if (cron && process.env.CRON_SECRET && cron === process.env.CRON_SECRET) return true;
  const auth = request.headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token) return false;
  const r = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_ANON, Authorization: 'Bearer ' + token } });
  if (!r.ok) return false;
  const u = await r.json();
  return !!u && u.id === OWNER();
}

const n = v => (v == null || v === '' ? 0 : +v || 0);

// Produits vus dans les commandes → créés dans ecom_products (coût à 0, jamais écrasé)
export async function ensureProducts(orderRows) {
  const seen = new Map();
  orderRows.forEach(o => (o.line_items || []).forEach(li => {
    if (li.product_id && !seen.has(li.product_id)) {
      seen.set(li.product_id, { user_id: OWNER(), shopify_product_id: li.product_id, sku: li.sku || null, title: li.title || 'Produit' });
    }
  }));
  await sbInsertIgnore('ecom_products', [...seen.values()], 'user_id,shopify_product_id');
}

// Commande au format webhook (REST JSON)
export function mapRestOrder(o) {
  const refunded = (o.refunds || []).reduce((a, r) =>
    a + (r.transactions || []).filter(t => t.kind === 'refund' && t.status === 'success').reduce((b, t) => b + n(t.amount), 0), 0);
  return {
    user_id: OWNER(),
    shopify_id: String(o.id),
    name: o.name || ('#' + o.order_number),
    ordered_at: o.created_at,
    total: n(o.total_price),
    subtotal: n(o.subtotal_price),
    shipping: n(o.total_shipping_price_set?.shop_money?.amount),
    tax: n(o.total_tax),
    discounts: n(o.total_discounts),
    refunded,
    currency: o.currency || 'EUR',
    financial_status: o.financial_status || null,
    fulfillment_status: o.fulfillment_status || null,
    cancelled: !!o.cancelled_at,
    line_items: (o.line_items || []).map(li => ({
      product_id: li.product_id ? String(li.product_id) : null,
      variant_id: li.variant_id ? String(li.variant_id) : null,
      sku: li.sku || null, title: li.title, variant_title: li.variant_title || null, quantity: n(li.quantity), price: n(li.price)
    })),
    synced_at: new Date().toISOString()
  };
}

// Commande au format GraphQL (synchro de rattrapage)
function mapGqlOrder(o) {
  const m = s => n(s?.shopMoney?.amount);
  return {
    user_id: OWNER(),
    shopify_id: String(o.legacyResourceId),
    name: o.name,
    ordered_at: o.createdAt,
    total: m(o.totalPriceSet),
    subtotal: m(o.subtotalPriceSet),
    shipping: m(o.totalShippingPriceSet),
    tax: m(o.totalTaxSet),
    discounts: m(o.totalDiscountsSet),
    refunded: m(o.totalRefundedSet),
    currency: o.currencyCode || 'EUR',
    financial_status: (o.displayFinancialStatus || '').toLowerCase() || null,
    fulfillment_status: (o.displayFulfillmentStatus || '').toLowerCase() || null,
    cancelled: !!o.cancelledAt,
    line_items: (o.lineItems?.nodes || []).map(li => ({
      product_id: li.product?.legacyResourceId ? String(li.product.legacyResourceId) : null,
      variant_id: li.variant?.legacyResourceId ? String(li.variant.legacyResourceId) : null,
      sku: li.sku || null, title: li.title, variant_title: li.variantTitle || li.variant?.title || null, quantity: n(li.quantity), price: m(li.originalUnitPriceSet)
    })),
    synced_at: new Date().toISOString()
  };
}

async function shopifyToken(shop) {
  if (process.env.SHOPIFY_ADMIN_TOKEN) return process.env.SHOPIFY_ADMIN_TOKEN;
  if (!process.env.SHOPIFY_CLIENT_ID || !process.env.SHOPIFY_CLIENT_SECRET)
    throw new Error('Ajoute SHOPIFY_ADMIN_TOKEN, ou SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET');
  const r = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: process.env.SHOPIFY_CLIENT_ID, client_secret: process.env.SHOPIFY_CLIENT_SECRET, grant_type: 'client_credentials' })
  });
  const txt = await r.text();
  let j = {}; try { j = JSON.parse(txt); } catch (_) {}
  if (!r.ok || !j.access_token) throw new Error(`Jeton Shopify refusé (${shop}) : ${r.status} ${(j.error_description || j.error || txt || '').toString().slice(0, 200)}`);
  return j.access_token;
}

const ORDERS_Q = `query($q:String,$after:String){orders(first:100,after:$after,query:$q,sortKey:UPDATED_AT){pageInfo{hasNextPage endCursor}nodes{legacyResourceId name createdAt cancelledAt displayFinancialStatus displayFulfillmentStatus currencyCode totalPriceSet{shopMoney{amount}} subtotalPriceSet{shopMoney{amount}} totalShippingPriceSet{shopMoney{amount}} totalTaxSet{shopMoney{amount}} totalDiscountsSet{shopMoney{amount}} totalRefundedSet{shopMoney{amount}} lineItems(first:50){nodes{title sku quantity product{legacyResourceId} variantTitle variant{legacyResourceId title} originalUnitPriceSet{shopMoney{amount}}}}}}}`;

export async function syncShopify(days = 2) {
  const shop = process.env.SHOPIFY_STORE_DOMAIN;
  if (!shop) throw new Error('SHOPIFY_STORE_DOMAIN manquant');
  const ver = process.env.SHOPIFY_API_VERSION || '2026-07';
  const token = await shopifyToken(shop);
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  let after = null, rows = [], pages = 0;
  do {
    const r = await fetch(`https://${shop}/admin/api/${ver}/graphql.json`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Shopify-Access-Token': token },
      body: JSON.stringify({ query: ORDERS_Q, variables: { q: `updated_at:>=${since}`, after } })
    });
    const j = await r.json();
    if (!r.ok || j.errors) throw new Error('Shopify : ' + JSON.stringify(j.errors || r.status).slice(0, 300));
    const c = j.data.orders;
    rows = rows.concat(c.nodes.map(mapGqlOrder));
    after = c.pageInfo.hasNextPage ? c.pageInfo.endCursor : null;
  } while (after && ++pages < 30);
  await ensureProducts(rows);
  for (let i = 0; i < rows.length; i += 200) await sbUpsert('ecom_orders', rows.slice(i, i + 200), 'shopify_id');
  return rows.length;
}

export async function syncMeta(days = 7) {
  const acc = process.env.META_AD_ACCOUNT_ID, tok = process.env.META_ACCESS_TOKEN;
  if (!acc || !tok) throw new Error('META_ACCESS_TOKEN / META_AD_ACCOUNT_ID manquants');
  const ver = process.env.META_API_VERSION || 'v24.0';
  const until = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - days * 864e5).toISOString().slice(0, 10);
  const params = new URLSearchParams({
    fields: 'spend,impressions,clicks,actions,action_values', time_increment: '1', level: 'account',
    time_range: JSON.stringify({ since, until }), access_token: tok, limit: '100'
  });
  const r = await fetch(`https://graph.facebook.com/${ver}/act_${acc.replace(/^act_/, '')}/insights?${params}`);
  const j = await r.json();
  if (!r.ok || j.error) throw new Error('Meta : ' + (j.error?.message || r.status));
  const pick = (arr) => {
    const a = arr || [];
    const f = t => a.find(x => x.action_type === t);
    const hit = f('omni_purchase') || f('purchase') || f('offsite_conversion.fb_pixel_purchase');
    return hit ? n(hit.value) : 0;
  };
  const rows = (j.data || []).map(d => ({
    user_id: OWNER(), platform: 'meta', date: d.date_start,
    spend: n(d.spend), impressions: Math.round(n(d.impressions)), clicks: Math.round(n(d.clicks)),
    conversions: pick(d.actions), conv_value: pick(d.action_values), updated_at: new Date().toISOString()
  }));
  await sbUpsert('ecom_ad_spend', rows, 'user_id,platform,date');
  return rows.length;
}
