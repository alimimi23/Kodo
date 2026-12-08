// Kōdo · agent CEO (fonction serverless Vercel)
// POST /api/ceo  { message, images?: [{media_type, data}] }  — en-tête Authorization: Bearer <jeton Supabase>
// Variables d'environnement Vercel : ANTHROPIC_API_KEY (obligatoire), ANTHROPIC_MODEL (optionnel)

const SB_URL = process.env.SUPABASE_URL || 'https://xovjdmkoyasjwigrlhrq.supabase.co';
const SB_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_E_AzWR0KdYNaw6oBC5-l-g_F8R0sBPw';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const MAX_ROUNDS = 8;

const DEFAULT_RULES = [
  "Ne jamais placer d'enchère sur Aucnet ; seulement gérer les favoris quand Ali le demande.",
  "Ne jamais envoyer de message Vinted à la place d'Ali.",
  "Grade Aucnet C = état TBE dans Kōdo.",
  "Toujours ajouter « Le sac est authentique, la vérification Vinted est disponible ! » dans les descriptions Vinted.",
  "Descriptions Vinted sobres, peu d'emojis.",
  "Prix Vinted affiché ≈ prix visé × 1,12, terminé par 9.",
  "Coût rendu Japon ≈ enchère ¥ × 0,00749 + 1,2 × frais de port (DHL 30 €/kg, TVA 20 % sur 50 % de la valeur + port).",
  "Vestiaire : Ali touche environ 80 % du prix.",
  "Cadenas : plancher 26 €, objectif 8 ventes par jour.",
  "Paiements Sandy le jeudi. Paiement Vinted ≈ 6-9 jours après la vente.",
  "Ne jamais lister le dépôt des colis, la publication des annonces ou les réponses aux messages dans les tâches : c'est automatique pour Ali.",
  "Réponses courtes, directes, chiffrées, en français familier."
];

function sb(token) {
  return async (path, { method = 'GET', body, prefer } = {}) => {
    const r = await fetch(`${SB_URL}${path}`, {
      method,
      headers: {
        apikey: SB_KEY,
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Prefer: prefer || 'return=representation'
      },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await r.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!r.ok) throw new Error((data && (data.message || data.error_description || data.error)) || `Supabase ${r.status}`);
    return data;
  };
}

const today = () => new Date().toISOString().slice(0, 10);
const safe = async (p, fallback) => { try { return await p; } catch { return fallback; } };

async function loadContext(q, uid) {
  const since = new Date(Date.now() - 35 * 86400000).toISOString().slice(0, 10);
  const [bags, tx, bal, lots, sales, tasks, objs, ships, rules, journal, notes] = await Promise.all([
    safe(q('/rest/v1/bags?select=id,brand,model,variant,condition,status,buy_price,target_price,listed_price,listed_platform,listed_at,sold_price,sold_at,payment_received,supplier,serial_number,created_at,order_ref,received,partner,unavailable,unavailable_reason&order=created_at.desc&limit=200'), []),
    safe(q('/rest/v1/transactions?select=id,type,description,amount,date,is_paid,installments,category&order=created_at.desc&limit=200'), []),
    safe(q(`/rest/v1/account_balance?select=balance&user_id=eq.${uid}`), []),
    safe(q('/rest/v1/padlock_lots?select=id,name,initial_qty,current_qty,buy_price_total,target_total'), []),
    safe(q(`/rest/v1/padlock_sales?select=lot_id,sale_price,sale_date,payment_received&sale_date=gte.${since}&order=sale_date.desc`), []),
    safe(q('/rest/v1/tasks?select=id,title,due_date,is_done,category,subtasks&order=due_date.desc&limit=60'), []),
    safe(q('/rest/v1/objectives?select=month_index,sorties,revenu,autre_revenu,formation,charges,starting_balance&scenario=eq.main&order=month_index'), []),
    safe(q('/rest/v1/shipments?select=id,name,tracking,bags,steps&order=created_at.desc&limit=10'), []),
    safe(q('/rest/v1/ceo_rules?select=id,rule&order=created_at'), null),
    safe(q('/rest/v1/ceo_journal?select=role,content,created_at&order=created_at.desc&limit=16'), []),
    safe(q('/rest/v1/ceo_notes?select=title,content,updated_at&order=title'), [])
  ]);
  const padByDay = {};
  sales.forEach(s => { const d = (s.sale_date || '').slice(0, 10); padByDay[d] = (padByDay[d] || 0) + 1; });
  return {
    date: today(),
    weekday: new Date().toLocaleDateString('fr-FR', { weekday: 'long' }),
    compte_bancaire: bal[0] ? bal[0].balance : null,
    sacs: bags,
    argent: {
      entrees_a_recevoir: tx.filter(t => t.type === 'entry'),
      sorties: tx.filter(t => t.type === 'expense'),
      stock_a_payer: tx.filter(t => t.type === 'stock_payable'),
      mesh: tx.filter(t => t.type === 'mesh'),
      sorties_perso_mensuelles: tx.filter(t => t.type === 'personal_expense')
    },
    cadenas: { lots, ventes_par_jour_35j: padByDay, ventes_non_encaissees: sales.filter(s => !s.payment_received).length },
    taches: tasks,
    objectifs_mensuels_mai2026_index0: objs,
    colis: ships,
    _rules: rules,
    _journal: journal.reverse(),
    _notes: notes || []
  };
}

const TOOLS = [
  { name: 'add_task', description: 'Ajoute une tâche dans Kōdo.', input_schema: { type: 'object', properties: { title: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' }, category: { type: 'string', enum: ['Sourcing Japon', 'Vinted', 'Admin', 'Business', 'Perso'] }, description: { type: 'string' }, subtasks: { type: 'array', items: { type: 'string' } } }, required: ['title', 'date', 'category'] } },
  { name: 'update_task', description: 'Coche ou décoche une tâche.', input_schema: { type: 'object', properties: { task_id: { type: 'string' }, is_done: { type: 'boolean' } }, required: ['task_id', 'is_done'] } },
  { name: 'add_bag', description: 'Ajoute un sac au stock.', input_schema: { type: 'object', properties: { brand: { type: 'string' }, model: { type: 'string' }, variant: { type: 'string' }, condition: { type: 'string', enum: ['Neuf', 'TBE', 'BE', 'Correct'] }, buy_price: { type: 'number' }, target_price: { type: 'number' }, supplier: { type: 'string' }, serial_number: { type: 'string' }, dimensions: { type: 'string' } }, required: ['brand', 'model'] } },
  { name: 'update_bag', description: "Met à jour un sac : passer en vente (listed), vendu (sold), changer un prix, marquer le paiement reçu.", input_schema: { type: 'object', properties: { bag_id: { type: 'string' }, status: { type: 'string', enum: ['stock', 'listed', 'sold'] }, listed_price: { type: 'number' }, listed_platform: { type: 'string', enum: ['Vinted', 'Vestiaire Collective', 'Rebag', 'Autre'] }, target_price: { type: 'number' }, buy_price: { type: 'number' }, sold_price: { type: 'number' }, payment_received: { type: 'boolean' } }, required: ['bag_id'] } },
  { name: 'add_money_line', description: "Ajoute une ligne d'argent : entry (entrée à recevoir), expense (sortie datée), stock_payable (stock à payer, déduit de la tréso), mesh (objet perso à vendre), personal_expense (sortie perso mensuelle).", input_schema: { type: 'object', properties: { type: { type: 'string', enum: ['entry', 'expense', 'stock_payable', 'mesh', 'personal_expense'] }, description: { type: 'string' }, amount: { type: 'number' }, date: { type: 'string' }, category: { type: 'string' } }, required: ['type', 'description', 'amount'] } },
  { name: 'close_money_line', description: "Retire une ligne d'argent réglée (entrée encaissée, stock payé, item Mesh encaissé) ou marque une sortie comme payée.", input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'set_balance', description: 'Met à jour le solde du compte bancaire.', input_schema: { type: 'object', properties: { balance: { type: 'number' } }, required: ['balance'] } },
  { name: 'record_padlock_sales', description: 'Enregistre des ventes de cadenas et décrémente le lot.', input_schema: { type: 'object', properties: { lot_id: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 50 }, unit_price: { type: 'number' }, date: { type: 'string' } }, required: ['lot_id', 'count', 'unit_price'] } },
  { name: 'add_shipment', description: 'Crée un suivi de colis (commande Japon).', input_schema: { type: 'object', properties: { name: { type: 'string' }, bags: { type: 'array', items: { type: 'string' } }, tracking: { type: 'string' } }, required: ['name'] } },
  { name: 'update_shipment', description: "Met à jour un colis : numéro de suivi, et/ou valide toutes les étapes jusqu'à step_index inclus (0 = gagné, 1 = payé/chez Sandy, 2 = pris en charge DHL, 3 = transit/hub, 4 = dédouanement, 5 = livré).", input_schema: { type: 'object', properties: { shipment_id: { type: 'string' }, tracking: { type: 'string' }, step_index: { type: 'integer', minimum: 0, maximum: 5 }, place: { type: 'string' }, date: { type: 'string' } }, required: ['shipment_id'] } },
  { name: 'save_note', description: "Crée ou remplace une note de la base de connaissances (plan du mois, prix de revente, max d'enchère, décisions…). Réécris la note complète, pas juste le changement.", input_schema: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } }, required: ['title', 'content'] } },
  { name: 'escalate_to_claude', description: "À utiliser dès qu'une info de l'annonce n'est pas sûre (modèle, taille, variante/toile, dimensions, code date, authenticité, défaut ambigu, photos qui ne correspondent pas au sac choisi). Envoie la vérification à Claude (Cowork), qui cherchera sur internet.", input_schema: { type: 'object', properties: { bag_id: { type: 'string' }, question: { type: 'string', description: 'Ce qui doit être vérifié, précisément.' } }, required: ['question'] } },
  { name: 'add_rule', description: "Mémorise une règle permanente donnée par Ali.", input_schema: { type: 'object', properties: { rule: { type: 'string' } }, required: ['rule'] } },
  { name: 'queue_agent_job', description: "Met une tâche en file pour un agent qui tourne dans Cowork (navigateur d'Ali) : 'sourcing' (analyse Aucnet, favoris), 'tracking' (lire le suivi DHL), 'research' (étude de prix Vestiaire).", input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['sourcing', 'tracking', 'research'] }, payload: { type: 'object' } }, required: ['kind'] } }
];

const SHIP_STEPS = [['Gagné aux enchères', 'manuel'], ['Payé · chez Sandy', 'manuel'], ['Pris en charge DHL', 'auto'], ['En transit · hub', 'auto'], ['Dédouanement', 'auto'], ['Livré', 'auto']];

async function runTool(q, uid, name, a) {
  const enc = encodeURIComponent;
  switch (name) {
    case 'add_task': {
      const row = { title: a.title, category: a.category, description: a.description || null, due_date: new Date(a.date + 'T00:00:00').toISOString(), is_done: false, subtasks: (a.subtasks || []).map(t => ({ text: t, done: false })) };
      const [r] = await q('/rest/v1/tasks', { method: 'POST', body: row });
      return { ok: true, summary: `Tâche « ${a.title} » le ${a.date}`, id: r && r.id };
    }
    case 'update_task': {
      await q(`/rest/v1/tasks?id=eq.${enc(a.task_id)}`, { method: 'PATCH', body: { is_done: a.is_done } });
      return { ok: true, summary: a.is_done ? 'Tâche cochée' : 'Tâche décochée' };
    }
    case 'add_bag': {
      const row = { ...a, status: 'stock' };
      const [r] = await q('/rest/v1/bags', { method: 'POST', body: row });
      return { ok: true, summary: `Sac ajouté : ${a.brand} ${a.model}`, id: r && r.id };
    }
    case 'update_bag': {
      const { bag_id, ...f } = a; const upd = { ...f };
      if (f.status === 'sold') { upd.sold_at = new Date().toISOString(); if (upd.payment_received === undefined) upd.payment_received = false; }
      if (f.status === 'listed') { upd.listed_at = new Date().toISOString(); if (!upd.listed_platform) upd.listed_platform = 'Vinted'; }
      await q(`/rest/v1/bags?id=eq.${enc(bag_id)}`, { method: 'PATCH', body: upd });
      return { ok: true, summary: f.status === 'sold' ? `Sac vendu ${f.sold_price || ''} €` : 'Sac mis à jour' };
    }
    case 'add_money_line': {
      const row = { type: a.type, description: a.description, amount: a.amount, date: a.date || today(), category: a.category || null, is_paid: false, waiting_for_sale: false };
      const [r] = await q('/rest/v1/transactions', { method: 'POST', body: row });
      return { ok: true, summary: `${a.description} : ${a.type === 'entry' || a.type === 'mesh' ? '+' : '−'}${a.amount} €`, id: r && r.id };
    }
    case 'close_money_line': {
      const [t] = await q(`/rest/v1/transactions?id=eq.${enc(a.id)}&select=id,type,description`);
      if (!t) return { ok: false, summary: 'Ligne introuvable' };
      if (t.type === 'expense') await q(`/rest/v1/transactions?id=eq.${enc(a.id)}`, { method: 'PATCH', body: { is_paid: true } });
      else await q(`/rest/v1/transactions?id=eq.${enc(a.id)}`, { method: 'DELETE' });
      return { ok: true, summary: `Réglé : ${t.description}` };
    }
    case 'set_balance': {
      await q('/rest/v1/account_balance', { method: 'POST', body: { user_id: uid, balance: a.balance, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=representation' });
      return { ok: true, summary: `Compte : ${a.balance} €` };
    }
    case 'record_padlock_sales': {
      const [lot] = await q(`/rest/v1/padlock_lots?id=eq.${enc(a.lot_id)}&select=id,current_qty,name`);
      if (!lot) return { ok: false, summary: 'Lot introuvable' };
      const n = Math.min(a.count, lot.current_qty || 0);
      if (!n) return { ok: false, summary: 'Lot vide' };
      const rows = Array.from({ length: n }, () => ({ lot_id: a.lot_id, sale_price: a.unit_price, sale_date: a.date || today(), payment_received: false }));
      await q('/rest/v1/padlock_sales', { method: 'POST', body: rows });
      await q(`/rest/v1/padlock_lots?id=eq.${enc(a.lot_id)}`, { method: 'PATCH', body: { current_qty: lot.current_qty - n } });
      return { ok: true, summary: `${n} cadenas vendus à ${a.unit_price} €` };
    }
    case 'add_shipment': {
      const steps = SHIP_STEPS.map(([label, src], i) => ({ label, src, done: i === 0, date: i === 0 ? today() : null }));
      const [r] = await q('/rest/v1/shipments', { method: 'POST', body: { name: a.name, bags: a.bags || [], tracking: a.tracking || null, steps } });
      return { ok: true, summary: `Suivi créé : ${a.name}`, id: r && r.id };
    }
    case 'update_shipment': {
      const [s] = await q(`/rest/v1/shipments?id=eq.${enc(a.shipment_id)}&select=id,steps,name`);
      if (!s) return { ok: false, summary: 'Colis introuvable' };
      const upd = { updated_at: new Date().toISOString() };
      if (a.tracking !== undefined) upd.tracking = a.tracking;
      if (a.step_index !== undefined) {
        upd.steps = (s.steps || []).map((x, i) => i <= a.step_index ? { ...x, done: true, date: x.date || a.date || today(), place: i === a.step_index && a.place ? a.place : x.place } : x);
      }
      await q(`/rest/v1/shipments?id=eq.${enc(a.shipment_id)}`, { method: 'PATCH', body: upd });
      return { ok: true, summary: `Colis « ${s.name} » mis à jour` };
    }
    case 'save_note': {
      await q('/rest/v1/ceo_notes?on_conflict=user_id,title', { method: 'POST', body: { user_id: uid, title: a.title, content: a.content, updated_at: new Date().toISOString() }, prefer: 'resolution=merge-duplicates,return=representation' });
      return { ok: true, summary: `Note « ${a.title} » enregistrée` };
    }
    case 'escalate_to_claude': {
      const [r] = await q('/rest/v1/agent_jobs', { method: 'POST', body: { kind: 'verify_listing', payload: { bag_id: a.bag_id || null, question: a.question } } });
      return { ok: true, summary: 'Vérification envoyée à Claude', id: r && r.id };
    }
    case 'add_rule': {
      await q('/rest/v1/ceo_rules', { method: 'POST', body: { rule: a.rule } });
      return { ok: true, summary: `Règle ajoutée` };
    }
    case 'queue_agent_job': {
      const [r] = await q('/rest/v1/agent_jobs', { method: 'POST', body: { kind: a.kind, payload: a.payload || {} } });
      return { ok: true, summary: `Demande envoyée à l'agent ${a.kind} (Cowork)`, id: r && r.id };
    }
    default: return { ok: false, summary: `Outil inconnu : ${name}` };
  }
}

const LISTING_GUIDE = `MODE ANNONCE : Ali envoie les photos d'un sac de son stock et tu écris l'annonce.

Exactitude d'abord :
- Le sac est celui indiqué (fiche Kōdo fournie). Vérifie que les photos correspondent bien à ce modèle, cette taille et cette toile. Si ce n'est pas le cas, ne rédige pas : utilise escalate_to_claude et explique en une ligne.
- Dimensions : utilise en priorité celles de la fiche Kōdo. Sinon, uniquement ce tableau (L × H × P, cm) : Speedy 25 : 25×19×15 · Speedy 30 : 30×21×17 · Speedy 35 : 35×23×18 · Neverfull PM : 29×21×12 · Neverfull MM : 32×29×17 · Neverfull GM : 39×32×19 · Keepall 45 / Bandoulière 45 : 45×27×20 · Keepall 50 : 50×29×22 · Keepall 55 : 55×31×24 · Keepall 60 : 60×33×26 · Papillon 26 : 26×15×15 · Papillon 30 : 30×15×15 · Alma PM : 32×25×16. Si le modèle n'y est pas et que Kōdo n'a pas de dimensions : n'invente pas, écris « Dimensions : [à vérifier] » et utilise escalate_to_claude.
- Code date / n° de série : seulement s'il est dans la fiche, dans la note d'Ali ou lisible sur une photo. Sinon, ne l'écris pas.
- Défauts : uniquement ce qui se voit vraiment sur les photos (craquelures, coins, passepoil, taches, intérieur, quincaillerie, odeur seulement si Ali la mentionne). N'en invente pas et n'en cache pas.
- Dès qu'un point est incertain : escalate_to_claude, puis livre quand même l'annonce avec [à vérifier] à l'endroit concerné.

Format exact de la réponse (sobre, quasi aucun emoji, pas de longs paragraphes) :
**Titre Vinted**
Louis Vuitton <Modèle> <Toile/Coloris>

**Description Vinted**
Louis Vuitton <Modèle> en toile <toile>.
Le sac est authentique, la vérification Vinted est disponible !
<1-2 phrases d'état : état général, anses/cuir, zip, intérieur, tenue de forme.>
Défauts : <liste courte, séparée par des virgules>. Tout est visible en photo.
Dimensions : <L × H × P> cm environ.
<Code : … — seulement si connu>
Envoi soigné sous 24 h.
#louisvuitton #<modele> #<toile> #vintage #lv

**Prix** : <affiché> € affiché · ~<visé> € visé · minimum ~<min> €
(visé = prix cible Kōdo ; affiché ≈ visé × 1,12 arrondi pour finir par 9 ; minimum ≈ visé − 6 % ; ajoute la marge par rapport au coût d'achat Kōdo)

**Version Vestiaire**
<3-4 lignes : modèle, état, défauts, dimensions, code si connu.>
Prix Vestiaire : ~<visé × 1,25> € (Ali touche ~80 %).`;

function systemPrompt(ctx, rules) {
  return `Tu es le CEO de Kōdo, le cerveau de l'équipe d'Ali : revente de sacs Louis Vuitton vintage achetés au Japon (Aucnet via Sandy) et revendus sur Vinted / Vestiaire, plus des cadenas LV, des objets perso « Mesh » et une petite boutique e-com.
Tu reçois chaque demande d'Ali, tu lis ses données Kōdo ci-dessous, tu agis avec les outils, puis tu réponds en 1 à 4 lignes.

Comment travailler :
- Quand Ali annonce un fait (vente, paiement, colis, solde…), mets Kōdo à jour avec les outils, sans redemander si l'info est claire. S'il manque une info indispensable (quel sac ? quel prix ?), pose UNE question courte.
- Retrouve les sacs, lots, lignes et colis par leur nom dans les données ; utilise leurs id.
- Pour une description d'annonce (photos fournies) : titre Vinted, description sobre (état, défauts visibles en photo, dimensions, phrase d'authenticité), prix affiché / visé / minimum, puis une version Vestiaire courte. N'invente aucun défaut ni code date que tu ne vois pas.
- Pour les calculs (tréso de jeudi, commandes, marges), donne des chiffres précis et ronds.
- Ce qui demande le navigateur d'Ali (Aucnet, suivi DHL, recherches Vestiaire) : mets-le en file avec queue_agent_job et dis-le.
- Tu ne supprimes jamais de sac ni de tâche. Tu ne parles jamais d'enchère placée.

Base de connaissances (notes tenues à jour par Ali et Claude ; les données Kōdo en direct priment si elles diffèrent) :
${(ctx._notes || []).map(n => `### ${n.title} (maj ${String(n.updated_at || '').slice(0, 10)})\n${n.content}`).join('\n\n') || '(vide)'}

Quand Ali prend une décision durable (nouveau max, nouveau plan, prix de revente constaté), mets à jour la note concernée avec save_note.

Règles d'Ali (toujours prioritaires) :
${rules.map(r => '- ' + r).join('\n')}

Données Kōdo (JSON, montants en €) :
${JSON.stringify({ ...ctx, _rules: undefined, _journal: undefined, _notes: undefined })}`;
}

async function callClaude(body) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || `Anthropic ${r.status}`);
  return data;
}

module.exports = async (req, res) => {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST uniquement' }); return; }
  if (!process.env.ANTHROPIC_API_KEY) { res.status(500).json({ error: "ANTHROPIC_API_KEY manquante dans Vercel" }); return; }
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) { res.status(401).json({ error: 'Non connecté' }); return; }
  try {
    const ur = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } });
    if (!ur.ok) { res.status(401).json({ error: 'Session expirée, reconnecte-toi' }); return; }
    const user = await ur.json();
    const q = sb(token);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const mode = body.mode === 'listing' ? 'listing' : 'chat';
    const bagId = body.bag_id ? String(body.bag_id) : null;
    let message = String(body.message || '').slice(0, 6000);
    const images = Array.isArray(body.images) ? body.images.slice(0, 8) : [];
    if (!message && !images.length) { res.status(400).json({ error: 'Message vide' }); return; }

    const ctx = await loadContext(q, user.id);
    let listingBag = null;
    if (mode === 'listing') {
      listingBag = (ctx.sacs || []).find(b => b.id === bagId) || null;
      if (!listingBag) { res.status(400).json({ error: 'Sac introuvable dans le stock' }); return; }
      const fiche = await safe(q(`/rest/v1/bags?id=eq.${encodeURIComponent(bagId)}&select=*`), []);
      listingBag = fiche[0] || listingBag;
      message = `Écris l'annonce de ce sac à partir des ${images.length} photo(s).\nFiche Kōdo : ${JSON.stringify(listingBag)}${message ? `\nNote d'Ali : ${message}` : ''}`;
    }
    let rules = ctx._rules;
    if (rules && !rules.length) { await safe(q('/rest/v1/ceo_rules', { method: 'POST', body: DEFAULT_RULES.map(rule => ({ rule })) }), null); rules = DEFAULT_RULES.map(rule => ({ rule })); }
    const ruleTexts = (rules || DEFAULT_RULES.map(rule => ({ rule }))).map(r => r.rule);

    const history = [];
    (ctx._journal || []).forEach(j => {
      const role = j.role === 'ceo' ? 'assistant' : 'user';
      if (history.length && history[history.length - 1].role === role) history[history.length - 1].content += '\n' + j.content;
      else history.push({ role, content: j.content });
    });
    while (history.length && history[0].role !== 'user') history.shift();
    if (history.length && history[history.length - 1].role === 'user') history.pop();

    const userContent = [...images.map(im => ({ type: 'image', source: { type: 'base64', media_type: im.media_type || 'image/jpeg', data: im.data } })), { type: 'text', text: message || 'Fais la description de ce sac.' }];
    const messages = [...(mode === 'listing' ? [] : history), { role: 'user', content: userContent }];
    const actions = [];
    let reply = '';
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const out = await callClaude({ model: MODEL, max_tokens: 4000, system: systemPrompt(ctx, ruleTexts) + (mode === 'listing' ? '\n\n' + LISTING_GUIDE : ''), tools: TOOLS, messages });
      messages.push({ role: 'assistant', content: out.content });
      const uses = out.content.filter(c => c.type === 'tool_use');
      reply = out.content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim() || reply;
      if (out.stop_reason !== 'tool_use' || !uses.length) break;
      const results = [];
      for (const u of uses) {
        let r; try { r = await runTool(q, user.id, u.name, u.input || {}); } catch (e) { r = { ok: false, summary: `Erreur : ${e.message}` }; }
        actions.push({ tool: u.name, ...r });
        results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(r), is_error: !r.ok });
      }
      messages.push({ role: 'user', content: results });
    }
    if (mode === 'listing' && reply) await safe(q(`/rest/v1/bags?id=eq.${encodeURIComponent(bagId)}`, { method: 'PATCH', body: { listing_desc: reply, listing_desc_at: new Date().toISOString() } }), null);
    const userLog = (mode === 'listing' ? `[annonce ${listingBag.model}] ` : '') + (images.length ? `[${images.length} photo${images.length > 1 ? 's' : ''}] ` : '') + message;
    await safe(q('/rest/v1/ceo_journal', { method: 'POST', body: [{ role: 'user', content: userLog || '(photos)', actions: [] }, { role: 'ceo', content: reply || '(actions effectuées)', actions }] }), null);
    res.status(200).json({ reply, actions });
  } catch (e) {
    res.status(500).json({ error: e.message || String(e) });
  }
};
