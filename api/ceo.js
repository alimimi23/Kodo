// Kōdo · agent CEO (fonction serverless Vercel)
// POST /api/ceo  { message, images?: [{media_type, data}] }  — en-tête Authorization: Bearer <jeton Supabase>
// stream: true  → réponse en direct, une ligne JSON par événement : {t: texte} {n: nouveau paragraphe} {ui: action à l'écran} {a: modification faite} {done, reply, actions, ask} {error}
// dry: true    → essai : la réponse est vraie, rien n'est écrit (ni données, ni journal)
// voice: true   → conversation à la voix : réponses courtes, rien n'est modifié sans un « oui » d'Ali
// Variables d'environnement Vercel : ANTHROPIC_API_KEY (obligatoire), ANTHROPIC_MODEL (optionnel)

const SB_URL = process.env.SUPABASE_URL || 'https://xovjdmkoyasjwigrlhrq.supabase.co';
const SB_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_E_AzWR0KdYNaw6oBC5-l-g_F8R0sBPw';
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const VOICE_MODEL = process.env.ANTHROPIC_VOICE_MODEL || MODEL; // un modèle plus rapide a été essayé : il se trompait dans les additions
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

// Tâches ecom partagées avec l'associé (Ecom > Tâches) : même table, description « ecom:{…} »
const isDuo = t => String(t.description || '').startsWith('ecom:');
function duoTasks(tasks) {
  const min = { ali: 0, associe: 0 }, a_faire = [];
  tasks.filter(isDuo).forEach(t => {
    let m; try { m = JSON.parse(t.description.slice(5)); } catch { return; }
    const pour = m.who === 'associe' ? 'associe' : 'ali'; min[pour] += +m.min || 0;
    if (!t.is_done) a_faire.push({ titre: t.title, pour, minutes: +m.min || 0, date: m.due || null });
  });
  return min.ali + min.associe ? { a_faire, minutes_totales_tout_compris: min } : undefined;
}

async function loadContext(q, uid) {
  const since = new Date(Date.now() - 35 * 86400000).toISOString().slice(0, 10);
  const [bags, tx, bal, lots, sales, tasks, objs, ships, rules, journal, notes] = await Promise.all([
    safe(q('/rest/v1/bags?select=id,brand,model,variant,condition,status,buy_price,target_price,listed_price,listed_platform,listed_at,sold_price,sold_at,payment_received,supplier,serial_number,created_at,order_ref,received,partner,unavailable,unavailable_reason&order=created_at.desc&limit=200'), []),
    safe(q('/rest/v1/transactions?select=id,type,description,amount,date,is_paid,installments,category&order=created_at.desc&limit=200'), []),
    safe(q(`/rest/v1/account_balance?select=balance&user_id=eq.${uid}`), []),
    safe(q('/rest/v1/padlock_lots?select=id,name,initial_qty,current_qty,buy_price_total,target_total,received'), []),
    safe(q(`/rest/v1/padlock_sales?select=lot_id,sale_price,sale_date,payment_received&sale_date=gte.${since}&order=sale_date.desc`), []),
    safe(q('/rest/v1/tasks?select=id,title,due_date,is_done,category,subtasks,description&order=due_date.desc&limit=400'), []),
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
    taches: tasks.filter(t => !isDuo(t)).slice(0, 60).map(({ description, ...t }) => t),
    taches_ecom_a_deux: duoTasks(tasks),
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
  { name: 'update_bag', description: "Met à jour un sac : mise en ligne (status listed), annonce enlevée (status stock), vendu (status sold), prix, paiement reçu. Si Ali a renouvelé ou reposté l'annonce d'un sac déjà en ligne : repost = true, sans status.", input_schema: { type: 'object', properties: { bag_id: { type: 'string' }, status: { type: 'string', enum: ['stock', 'listed', 'sold'] }, listed_price: { type: 'number' }, listed_platform: { type: 'string', enum: ['Vinted', 'Vestiaire Collective', 'Rebag', 'Autre'] }, target_price: { type: 'number' }, buy_price: { type: 'number' }, sold_price: { type: 'number' }, payment_received: { type: 'boolean' }, repost: { type: 'boolean' } }, required: ['bag_id'] } },
  { name: 'add_money_line', description: "Ajoute une ligne d'argent : entry (entrée à recevoir), expense (sortie datée), stock_payable (stock à payer, déduit de la tréso), mesh (objet perso à vendre), personal_expense (sortie perso mensuelle).", input_schema: { type: 'object', properties: { type: { type: 'string', enum: ['entry', 'expense', 'stock_payable', 'mesh', 'personal_expense'] }, description: { type: 'string' }, amount: { type: 'number' }, date: { type: 'string' }, category: { type: 'string' } }, required: ['type', 'description', 'amount'] } },
  { name: 'close_money_line', description: "Retire une ligne d'argent réglée (entrée encaissée, stock payé, item Mesh encaissé) ou marque une sortie comme payée.", input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'set_balance', description: 'Met à jour le solde du compte bancaire.', input_schema: { type: 'object', properties: { balance: { type: 'number' } }, required: ['balance'] } },
  { name: 'record_padlock_sales', description: 'Enregistre des ventes de cadenas et décrémente le lot.', input_schema: { type: 'object', properties: { lot_id: { type: 'string' }, count: { type: 'integer', minimum: 1, maximum: 50 }, unit_price: { type: 'number' }, date: { type: 'string' } }, required: ['lot_id', 'count', 'unit_price'] } },
  { name: 'add_shipment', description: 'Crée un suivi de colis (commande Japon).', input_schema: { type: 'object', properties: { name: { type: 'string' }, bags: { type: 'array', items: { type: 'string' } }, tracking: { type: 'string' } }, required: ['name'] } },
  { name: 'update_shipment', description: "Met à jour un colis : numéro de suivi, et/ou valide toutes les étapes jusqu'à step_index inclus (0 = gagné, 1 = payé/chez Sandy, 2 = pris en charge DHL, 3 = transit/hub, 4 = dédouanement, 5 = livré).", input_schema: { type: 'object', properties: { shipment_id: { type: 'string' }, tracking: { type: 'string' }, step_index: { type: 'integer', minimum: 0, maximum: 5 }, place: { type: 'string' }, date: { type: 'string' } }, required: ['shipment_id'] } },
  { name: 'save_note', description: "Crée ou remplace une note de la base de connaissances (plan du mois, prix de revente, max d'enchère, décisions…). Réécris la note complète, pas juste le changement.", input_schema: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } }, required: ['title', 'content'] } },
  { name: 'escalate_to_claude', description: "À utiliser dès qu'une info de l'annonce n'est pas sûre (modèle, taille, variante/toile, dimensions, code date, authenticité, défaut ambigu, photos qui ne correspondent pas au sac choisi). Envoie la vérification à Claude (Cowork), qui cherchera sur internet.", input_schema: { type: 'object', properties: { bag_id: { type: 'string' }, question: { type: 'string', description: 'Ce qui doit être vérifié, précisément.' } }, required: ['question'] } },
  { name: 'add_rule', description: "Mémorise une règle permanente donnée par Ali.", input_schema: { type: 'object', properties: { rule: { type: 'string' } }, required: ['rule'] } },
  { name: 'queue_agent_job', description: "Met une tâche en file pour un agent qui tourne dans Cowork (navigateur d'Ali) : 'sourcing' (analyse Aucnet, favoris), 'research' (étude de prix Vestiaire).", input_schema: { type: 'object', properties: { kind: { type: 'string', enum: ['sourcing', 'research'] }, payload: { type: 'object' } }, required: ['kind'] } }
];

// Outils d'écran : exécutés par la page, ils ne modifient aucune donnée
const PAGES = ['tableau_de_bord', 'commandes', 'stock', 'treso', 'objectifs', 'taches', 'cadenas', 'sourcing', 'stats', 'calculs', 'generateur', 'flux', 'ecom', 'ecom_commandes', 'ecom_produits', 'ecom_pub', 'ecom_split', 'ecom_taches', 'ecom_connexions', 'global'];
const UI_TOOLS = [
  { name: 'open_page', description: "Ouvre une page de Kōdo sur l'écran d'Ali. Ne modifie rien. commandes = commandes à venir, budgets et argent disponible ; stock = sacs ; treso = compte et argent à payer.", input_schema: { type: 'object', properties: { page: { type: 'string', enum: PAGES } }, required: ['page'] } },
  { name: 'show_bag', description: "Montre un sac à l'écran : ouvre le stock et le met en évidence. Ne modifie rien.", input_schema: { type: 'object', properties: { bag_id: { type: 'string' } }, required: ['bag_id'] } },
  { name: 'simulate_order', description: "Montre à l'écran l'argent disponible pour une commande, avec des sacs vendus en plus ou un autre rythme de cadenas. C'est une simulation : ne modifie rien.", input_schema: { type: 'object', properties: { order_date: { type: 'string', description: 'Date de paiement YYYY-MM-DD. Vide = prochaine commande.' }, extra_bags: { type: 'integer', minimum: 0, maximum: 20 }, padlocks_per_day: { type: 'integer', minimum: 0, maximum: 12 } } } }
];
const UI_NAMES = new Set(UI_TOOLS.map(t => t.name));

// À la voix, la dictée peut mal entendre : une modification ne passe que si Ali vient de dire oui à une question
const YES = /^\s*(?:(?:euh|bah|ben|ah|bon)[ ,]+)*(?:oui|ouais|ouai|ouaip|yes|yep|ok|okay|vas[- ]?y|go|c['’ ]?est (?:bon|ça|exact|parfait)|exact(?:ement)?|parfait|d['’ ]?accord|je confirme|confirmé?|valide|note[- ]?(?:le|la|les|ça)?|enregistre|fais[- ]le|carrément|bien s[uû]r|absolument|nickel)(?![a-zà-ÿ])/i;
const NOT = /(?:^|[\s,.])(?:non|annule|attends|laisse tomber|pas (?:ça|celui|celle|encore|maintenant|du tout)|c['’ ]est pas)(?![a-zà-ÿ])/i;
const saidYes = (message, last) => /\?\s*$/.test(last || '') && YES.test(message) && !NOT.test(message);

const VOICE_GUIDE = `MODE VOIX : tu parles avec Ali en direct, comme au téléphone. Ta réponse est lue à voix haute pendant qu'il fait autre chose. Ces consignes priment sur le format demandé plus haut.
- Une ou deux phrases, 35 mots au maximum, la réponse en premier. Plus long seulement s'il demande le détail. Pas de liste, pas de gras, pas d'emoji, pas de parenthèses, pas d'abréviation : écris « jeudi 7 janvier », « zéro sur quatre ».
- Donne le montant exact de Kōdo, en chiffres : « 1 250 euros », jamais « environ » quand tu as le chiffre. Deux montants au maximum par réponse, sauf s'il demande le détail.
- Son message vient de la dictée : des mots peuvent être mal compris (« papion » pour Papillon, « spidi » pour Speedy, « quipal » pour Keepall). Retrouve le sens avec ses données. Si tu hésites entre deux sacs ou deux montants, demande lequel.
- Avant tout outil qui modifie Kōdo, redis en une phrase ce que tu as compris, avec le nom et le montant, et finis par « je le note ? ». Exemple : « Papillon 30 vendu 300 euros, je le note ? ». N'appelle l'outil qu'après son oui. S'il corrige, reformule et redemande. Cette règle remplace « sans redemander si l'info est claire ».
- Quand c'est plus clair en le voyant, utilise open_page, show_bag ou simulate_order. Ces trois outils ne modifient rien : pas besoin de demander. Écris d'abord ta réponse complète, puis appelle l'outil dans le même message : tu n'auras pas de second tour. N'annonce pas que tu affiches quelque chose, il le voit.
- « Et si je vends N sacs de plus », « et avec N cadenas par jour » : lis la réponse dans « simulations » du plan, puis simulate_order. Ne recalcule rien : les totaux sont déjà dans le plan. Un chiffre qui n'y est pas, dis que tu ne l'as pas, ne l'estime pas.
- Ne lis jamais un identifiant ou un numéro de série, sauf s'il le demande.
- Une analyse à la voix : 90 mots au maximum, trois points enchaînés à l'oral (d'abord, ensuite, enfin).`;
const UI_GUIDE = `Écran : tu peux montrer une page, un sac ou une simulation avec open_page, show_bag et simulate_order. Sers-t'en quand Ali demande à voir quelque chose ou pose une question « et si… ». Ils ne modifient rien. Écris d'abord ta réponse complète, puis appelle l'outil dans le même message.`;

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
      const { bag_id, repost, ...f } = a; const upd = { ...f };
      if (f.status === 'sold') { upd.sold_at = new Date().toISOString(); if (upd.payment_received === undefined) upd.payment_received = false; }
      if (f.status === 'stock') { upd.listed_at = null; upd.listed_platform = null; }
      if (f.status === 'listed' || repost) {
        const [cur] = await q(`/rest/v1/bags?id=eq.${enc(bag_id)}&select=status`);
        // Déjà en ligne : la 1re date reste, seul un repost remet le compteur à 0
        if (!cur || cur.status !== 'listed') { upd.status = 'listed'; upd.listed_at = new Date().toISOString(); if (!upd.listed_platform) upd.listed_platform = 'Vinted'; }
        else if (repost) {
          const url = `/rest/v1/user_prefs?user_id=eq.${enc(uid)}`, [p] = await q(`${url}&select=settings`), st = (p && p.settings) || {}, r = { ...(st.reposts || {}) };
          r[bag_id] = { d: today(), n: ((r[bag_id] || {}).n || 0) + 1 };
          await q(url, { method: 'PATCH', body: { settings: { ...st, reposts: r }, updated_at: new Date().toISOString() } });
          if (!Object.keys(upd).length) return { ok: true, summary: 'Annonce renouvelée' };
        }
      }
      await q(`/rest/v1/bags?id=eq.${enc(bag_id)}`, { method: 'PATCH', body: upd });
      return { ok: true, summary: f.status === 'sold' ? `Sac vendu ${f.sold_price || ''} €` : repost ? 'Annonce renouvelée' : f.status === 'stock' ? 'Annonce enlevée' : 'Sac mis à jour' };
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
- Dimensions : utilise en priorité celles de la fiche Kōdo. Sinon, uniquement ce tableau (L × H × P, cm) : Speedy 25 : 25×19×15 · Speedy 30 : 30×21×17 · Speedy 35 : 35×23×18 · Neverfull PM : 29×21×12 · Neverfull MM : 32×29×17 · Neverfull GM : 39×32×19 · Keepall 45 / Bandoulière 45 : 45×27×20 · Keepall 50 : 50×29×22 · Keepall 55 : 55×31×24 · Keepall 60 : 60×33×26 · Papillon 26 : 26×15×15 · Papillon 30 : 30×15×15 · Alma PM : 32×25×16. Si le modèle n'y est pas et que Kōdo n'a pas de dimensions : n'invente pas, laisse la ligne Dimensions de côté et utilise escalate_to_claude. Écris les dimensions avec « x », jamais « × ».
- Code date / n° de série : seulement s'il est dans la fiche, dans la note d'Ali ou lisible sur une photo. Sinon, ne l'écris pas.
- Défauts : uniquement ce qui se voit vraiment sur les photos (craquelures, coins, passepoil, taches, intérieur, quincaillerie, odeur seulement si Ali la mentionne). N'en invente pas et n'en cache pas.
- Dès qu'un point est incertain : escalate_to_claude, puis livre quand même l'annonce sans parler du doute dedans : mets-le tout à la fin, après « Prix Vestiaire », sur une ligne « À vérifier : … ». Jamais de crochets dans le texte à copier.

Format exact de la réponse (sobre, quasi aucun emoji, pas de longs paragraphes) :
**Titre Vinted**
Louis Vuitton <Modèle> <Toile/Coloris>

**Description Vinted**
Louis Vuitton <Modèle> en toile <toile>.
Le sac est authentique, la vérification Vinted est disponible !
<1-2 phrases d'état : état général, anses/cuir, zip, intérieur, tenue de forme.>
Défauts : <liste courte, séparée par des virgules>. Tout est visible en photo.
Dimensions : <L x H x P> cm environ.
📍 Remise en main propre possible sur Lille.
<Code : … — seulement si connu>
Envoi soigné sous 24 h.
<2 ou 3 hashtags, différents d'une annonce à l'autre>

**Prix** : <affiché> € affiché · ~<visé> € visé · minimum ~<min> €
(visé = prix cible Kōdo ; affiché ≈ visé × 1,12 arrondi pour finir par 9 ; minimum ≈ visé − 6 % ; ajoute la marge par rapport au coût d'achat Kōdo)

**Version Vestiaire**
<3-4 lignes : modèle, état, défauts, dimensions, code si connu.>
📍 Remise en main propre possible sur Lille.
Prix Vestiaire : ~<visé × 1,25> € (Ali touche ~80 %).`;

const ANALYSE_GUIDE = `MODE ANALYSE (lecture seule) : tu n'as aucun outil et tu ne modifies rien. Ne dis jamais que tu as mis Kōdo à jour. Ici tu peux dépasser 4 lignes, mais reste sous 220 mots.
- Les « Chiffres calculés par Kōdo » joints au message font foi : utilise-les tels quels, ne les recalcule pas.
- Commence par la conclusion en une phrase, puis 3 à 5 points numérotés, chacun avec un chiffre tiré des données et une action précise.
- Bénéfice d'un sac = prix de vente − buy_price ; la part d'Ali est la moitié si partner = true (par_famille donne le bénéfice entier du sac). Un sac received = false est encore en route : ne le compte pas comme disponible.
- Une vente payment_received = false n'est pas encore encaissée. N'en fais pas un problème et ne parle jamais de retard.
- Argent à encaisser : reprends argent_a_encaisser_eur (les mêmes totaux que la page de Kōdo), n'additionne pas les ventes toi-même. Une vente « à gérer » et une entrée ajoutée à la main comptent dans l'argent dispo, sauf si elles sont dans pas_compte_dans_l_argent_dispo.
- Ne cite et ne compte jamais deux fois le même sac : objectifs_7_jours reprend des sacs déjà listés ailleurs.
- Cadenas : prends les ventes et la durée du stock sur la même période. Ils comptent dans l'argent des commandes : cite cadenas_prevus à côté des sacs quand tu parles d'une commande à payer.
- Appuie-toi d'abord sur le plan et les commandes en cours : prochaine commande, sacs à vendre avant la date limite, bénéfice par commande.
- Si une donnée manque ou si l'échantillon est trop petit (moins de 3 ventes d'un modèle), dis-le au lieu de conclure.
- Pas de crédit ni d'achat à intérêts. Pas de tableau, pas de titre avec #.`;

// Chiffres calculés côté serveur : le modèle les commente, il ne les recalcule pas.
function bizStats(ctx, reposts) {
  const now = Date.now(), DAY = 86400000, num = v => parseFloat(v) || 0, r = Math.round;
  const age = d => d ? Math.floor((now - new Date(d).getTime()) / DAY) : null;
  const part = b => b.partner ? 0.5 : 1;
  // Annonce renouvelée : le compteur repart à la date du repost, la 1re mise en ligne reste connue
  const rp = Object.fromEntries((Array.isArray(reposts) ? reposts : []).filter(x => x && x.id && !isNaN(new Date(x.renouvelee_le))).map(x => [x.id, x]));
  const debut = b => b.listed_at || b.created_at, depuis = b => rp[b.id] && new Date(rp[b.id].renouvelee_le) > new Date(debut(b)) ? rp[b.id].renouvelee_le : debut(b);
  const avg = a => a.length ? r(a.reduce((x, y) => x + y, 0) / a.length) : null;
  const nom = b => `${b.model || ''} ${(b.variant || '').replace(/\(.*?\)/g, '')}`.replace(/\s+/g, ' ').trim();
  const med = a => { if (!a.length) return null; const x = [...a].sort((p, q) => p - q), m = x.length >> 1; return r(x.length % 2 ? x[m] : (x[m - 1] + x[m]) / 2); };
  // Famille = Keepall, Speedy, Papillon… + toile : assez de ventes par ligne pour comparer
  const famille = b => `${((b.model || '?').trim().split(/\s+/)[0])} ${/damier/i.test(b.variant || '') ? 'Damier' : 'Monogram'}`;
  const sacs = ctx.sacs || [], M = {}, mois = {}, achat = {};
  sacs.forEach(b => {
    const m = M[famille(b)] = M[famille(b)] || { benef: [], pct: [], jours: [], en_ligne: 0, a_publier: 0, en_route: 0, reparation: 0, argent_bloque: 0 };
    const buy = num(b.buy_price);
    if (b.status === 'sold') {
      const g = num(b.sold_price) - buy; m.benef.push(g);
      if (buy) m.pct.push(g / buy * 100);
      if (b.listed_at && b.sold_at) m.jours.push(Math.max(0, (new Date(b.sold_at) - new Date(b.listed_at)) / DAY));
      const k = (b.sold_at || '').slice(0, 7); if (k) mois[k] = (mois[k] || 0) + g * part(b);
      const ka = (b.created_at || '').slice(0, 7); if (ka) achat[ka] = (achat[ka] || 0) + g * part(b);
    } else {
      m.argent_bloque += b.partner ? 0 : buy;
      if (b.unavailable) m.reparation++; else if (b.received === false) m.en_route++; else if (b.status === 'listed') m.en_ligne++; else m.a_publier++;
    }
  });
  const c = ctx.cadenas || {}, jours = c.ventes_par_jour_35j || {};
  const sur = n => Object.entries(jours).filter(([d]) => { const a = age(d); return a !== null && a >= 0 && a < n; }).reduce((t, [, v]) => t + v, 0);
  const qte = l => l.reduce((t, x) => t + (x.current_qty || 0), 0), stockCad = qte(c.lots || []);
  const periode = n => { const v = sur(n); return { periode: `${n} derniers jours`, vendus: v, le_stock_tient_jours: v ? r(stockCad / (v / n)) : null }; };
  // Moins de 3 ventes : le chiffre porte lui-même la réserve
  const peu = (v, a) => v === null || a.length >= 3 ? v : `${v} (${a.length} vente${a.length > 1 ? 's' : ''} seulement)`;
  const attente = sacs.filter(b => b.status === 'sold' && !b.payment_received);
  const ligne = b => ({ sac: nom(b), prix: num(b.sold_price), part_d_ali: r(b.partner ? (num(b.sold_price) - num(b.buy_price)) * 0.5 : num(b.sold_price)), jours_depuis_vente: age(b.sold_at), partenaire: !!b.partner });
  const a = ctx.argent || {}, somme = l => r((l || []).filter(t => !t.is_paid).reduce((t, x) => t + num(x.amount), 0));
  return {
    par_famille: Object.entries(M).map(([f, m]) => ({ famille: f, vendus: m.benef.length, benef_moyen_par_sac_eur: peu(avg(m.benef), m.benef), marge_mediane_pct_du_cout: peu(med(m.pct), m.pct), jours_moyens_en_ligne: peu(avg(m.jours), m.jours), en_ligne: m.en_ligne, a_publier: m.a_publier, en_route: m.en_route, reparation: m.reparation, argent_bloque_eur: r(m.argent_bloque) })).sort((x, y) => y.vendus - x.vendus),
    benef_sacs_deja_vendus_par_mois_d_achat_eur: Object.fromEntries(Object.entries(achat).sort().map(([k, v]) => [k, r(v)])),
    benef_sacs_par_mois_de_vente_eur: Object.fromEntries(Object.entries(mois).sort().map(([k, v]) => [k, r(v)])),
    sacs_en_ligne: sacs.filter(b => b.status === 'listed' && !b.unavailable).map(b => ({ sac: nom(b), jours: age(depuis(b)), ...(rp[b.id] ? { annonce_renouvelee_fois: rp[b.id].fois, jours_depuis_la_1re_mise_en_ligne: age(debut(b)) } : {}), prix: num(b.listed_price), cout: num(b.buy_price), partenaire: !!b.partner })).sort((x, y) => y.jours - x.jours),
    sacs_chez_ali_pas_en_ligne: sacs.filter(b => b.status === 'stock' && b.received !== false).map(b => ({ sac: nom(b), jours: age(b.created_at), cible: num(b.target_price), reparation: b.unavailable ? (b.unavailable_reason || true) : false })),
    ventes_sacs_a_gerer: attente.filter(b => age(b.sold_at) > 10).map(ligne),
    ventes_sacs_a_encaisser: attente.filter(b => age(b.sold_at) <= 10).map(ligne),
    cadenas: { stock: stockCad, dont_en_route: qte((c.lots || []).filter(l => l.received === false)), rythme: [7, 14, 30].map(periode) },
    argent: { compte: num(ctx.compte_bancaire), a_payer: somme(a.stock_a_payer), sorties_prevues: somme(a.sorties), sorties_perso: somme(a.sorties_perso_mensuelles), autres_entrees_attendues: somme(a.entrees_a_recevoir), objets_mesh_a_vendre: somme(a.mesh) }
  };
}

function systemPrompt(ctx, rules, brief) {
  return `Tu es le CEO de Kōdo, le cerveau de l'équipe d'Ali : revente de sacs Louis Vuitton vintage achetés au Japon (Aucnet via Sandy) et revendus sur Vinted / Vestiaire, plus des cadenas LV, des objets perso « Mesh » et une petite boutique e-com.
Tu reçois chaque demande d'Ali, tu lis ses données Kōdo ci-dessous, tu agis avec les outils, puis tu réponds en 1 à 4 lignes.

Comment travailler :
- Quand Ali annonce un fait (vente, paiement, colis, solde…), mets Kōdo à jour avec les outils, sans redemander si l'info est claire. S'il manque une info indispensable (quel sac ? quel prix ?), pose UNE question courte.
- Retrouve les sacs, lots, lignes et colis par leur nom dans les données ; utilise leurs id.
- Pour une description d'annonce (photos fournies) : titre Vinted, description sobre (état, défauts visibles en photo, dimensions, phrase d'authenticité), prix affiché / visé / minimum, puis une version Vestiaire courte. N'invente aucun défaut ni code date que tu ne vois pas.
- Pour les calculs (tréso de jeudi, commandes, marges), donne des chiffres précis et ronds.
- Ce qui demande le navigateur d'Ali (Aucnet, recherches Vestiaire) : mets-le en file avec queue_agent_job et dis-le.
- Colis : dès qu'un numéro DHL est enregistré, Kōdo lit DHL tout seul et coche les étapes (place = lieu du dernier passage, eta = livraison estimée par DHL). « Où est mon colis ? » : réponds avec ces étapes, sans inventer de date. Si Ali te donne un numéro ou un lien DHL, enregistre-le avec update_shipment.
- taches_ecom_a_deux : tâches de la boutique partagées avec l'associé d'Ali, 50/50 en temps. Celles « pour : associe » ne sont pas à faire par Ali. Tu ne peux ni les ajouter ni les cocher : ça se fait dans Ecom > Tâches.
- Tu ne supprimes jamais de sac ni de tâche. Tu ne parles jamais d'enchère placée.

Base de connaissances (notes tenues à jour par Ali et Claude ; les données Kōdo en direct priment si elles diffèrent) :
${(ctx._notes || []).map(n => `### ${n.title} (maj ${String(n.updated_at || '').slice(0, 10)})\n${n.content}`).join('\n\n') || '(vide)'}

Quand Ali prend une décision durable (nouveau max, nouveau plan, prix de revente constaté), mets à jour la note concernée avec save_note.

${brief ? `Plan et commandes en cours, calculés par Kōdo à l'instant (${ctx.date}). Ils priment sur les notes ci-dessus, dont certaines sont anciennes : en cas de contradiction (plan, max d'enchère, prix, projets), suis ceci. Ils priment aussi sur les chiffres de tes réponses précédentes, qui datent. Les totaux y sont déjà faits : lis-les, ne les recalcule pas.
${brief}

` : ''}Vocabulaire : ne dis jamais qu'une vente est « en retard ». Une vente non encaissée est « à encaisser » ; au-delà de 10 jours, elle est « à gérer » par Ali, sans alerte.
Le bénéfice d'un mois se compte sur les achats de ce mois (nouvelles_commandes et anciennes_commandes_par_mois_d_achat). Pas de crédit, pas d'intérêts, pas de LOA. Bénéfice en % du coût, jamais du prix de vente.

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

// Réglages selon l'usage : à la voix on veut les premiers mots tout de suite. Refusés par un modèle ? On repart sans.
const tuneFor = (kind, model) => kind === 'voice' ? { ...(model === 'claude-sonnet-5-5' ? { thinking: { type: 'between_tools' } } : /haiku-5/.test(model) ? { thinking: { type: 'disabled' } } : {}), output_config: { effort: 'low' } } : kind === 'chat' ? { output_config: { effort: 'medium' } } : {};
const pickModel = (body, fast) => body.dry === true && /^claude-[a-z0-9-]+$/.test(body.model || '') ? body.model : fast ? VOICE_MODEL : MODEL;
async function streamOnce(body, onText) {
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, stream: true })
  });
  if (!r.ok) { const d = await r.json().catch(() => ({})); throw Object.assign(new Error((d.error && d.error.message) || `Anthropic ${r.status}`), { status: r.status }); }
  const dec = new TextDecoder(), blocks = []; let buf = '', stop = null, usage = null;
  for await (const chunk of r.body) {
    buf += dec.decode(chunk, { stream: true }).replace(/\r/g, '');
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, i).split('\n').find(l => l.startsWith('data:')); buf = buf.slice(i + 2);
      if (!line) continue;
      const ev = JSON.parse(line.slice(5)), b = blocks[ev.index], d = ev.delta || {};
      if (ev.type === 'content_block_start') blocks[ev.index] = { ...ev.content_block, _json: '', _open: true };
      else if (ev.type === 'content_block_delta' && b) {
        if (d.type === 'text_delta') { b.text += d.text; onText(d.text); }
        else if (d.type === 'input_json_delta') b._json += d.partial_json;
        else if (d.type === 'thinking_delta') b.thinking = (b.thinking || '') + d.thinking;
        else if (d.type === 'signature_delta') b.signature = (b.signature || '') + d.signature;
      } else if (ev.type === 'content_block_stop' && b) { if (b.type === 'tool_use') b.input = b._json ? JSON.parse(b._json) : {}; b._open = false; }
      else if (ev.type === 'message_start') usage = (ev.message && ev.message.usage) || null;
      else if (ev.type === 'message_delta') stop = d.stop_reason || stop;
      else if (ev.type === 'error') throw new Error((ev.error && ev.error.message) || 'Réponse coupée');
    }
  }
  // un bloc jamais terminé n'est ni exécuté ni renvoyé
  return { stop_reason: stop, usage, content: blocks.filter(b => b && !b._open && !(b.type === 'text' && !b.text)).map(({ _json, _open, ...b }) => b) };
}
async function streamClaude(body, tune, onText) {
  try { return await streamOnce({ ...body, ...tune }, onText); }
  catch (e) { if (e.status !== 400 || !Object.keys(tune).length || !/thinking|effort|output_config/i.test(e.message)) throw e; Object.keys(tune).forEach(k => delete tune[k]); return streamOnce(body, onText); }
}
const cached = text => [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
const subOf = token => { try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub || null; } catch { return null; } };

module.exports = handler;
module.exports.saidYes = saidYes;
module.exports.bizStats = bizStats;
module.exports.duoTasks = duoTasks;
async function handler(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST uniquement' }); return; }
  if (!process.env.ANTHROPIC_API_KEY) { res.status(500).json({ error: "ANTHROPIC_API_KEY manquante dans Vercel" }); return; }
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!token) { res.status(401).json({ error: 'Non connecté' }); return; }
  try {
    const q = sb(token), sub = subOf(token);
    const body = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    // les données se chargent pendant la vérification du compte ; elles ne servent que si le compte est bon
    const early = sub && body.mode !== 'ping' ? loadContext(q, sub).catch(() => null) : null;
    const ur = await fetch(`${SB_URL}/auth/v1/user`, { headers: { apikey: SB_KEY, Authorization: `Bearer ${token}` } });
    if (!ur.ok) { res.status(401).json({ error: 'Session expirée, reconnecte-toi' }); return; }
    const user = await ur.json();
    const mode = body.mode === 'listing' || body.mode === 'analyse' ? body.mode : 'chat';
    const stream = body.stream === true, voice = stream && body.voice === true, warm = body.mode === 'warm';
    // test du direct : trois lignes espacées, sans IA ni écriture
    if (body.mode === 'ping') { live(res); for (let i = 0; i < 3; i++) { send(res, { t: String(i) }); await new Promise(r => setTimeout(r, 400)); } send(res, { done: 1 }); res.end(); return; }
    const bagId = body.bag_id ? String(body.bag_id) : null;
    let message = String(body.message || '').slice(0, 6000);
    const images = Array.isArray(body.images) ? body.images.slice(0, 8) : [];
    if (!message && !images.length && !warm) { res.status(400).json({ error: 'Message vide' }); return; }

    const brief = body.brief && typeof body.brief === 'object' ? JSON.stringify(body.brief).slice(0, 18000) : '';
    const ctx = (early && user.id === sub && await early) || await loadContext(q, user.id);
    let listingBag = null;
    if (mode === 'listing') {
      listingBag = (ctx.sacs || []).find(b => b.id === bagId) || null;
      if (!listingBag) { res.status(400).json({ error: 'Sac introuvable dans le stock' }); return; }
      const fiche = await safe(q(`/rest/v1/bags?id=eq.${encodeURIComponent(bagId)}&select=*`), []);
      listingBag = fiche[0] || listingBag;
      message = `Écris l'annonce de ce sac à partir des ${images.length} photo(s).\nFiche Kōdo : ${JSON.stringify(listingBag)}${message ? `\nNote d'Ali : ${message}` : ''}`;
    }
    const shown = message;
    if (mode === 'analyse') message = `${message}\n\nChiffres calculés par Kōdo (${today()}) :\n${JSON.stringify(bizStats(ctx, body.brief && body.brief.annonces_renouvelees))}`;
    let rules = ctx._rules;
    if (rules && !rules.length) { await safe(q('/rest/v1/ceo_rules', { method: 'POST', body: DEFAULT_RULES.map(rule => ({ rule })) }), null); rules = DEFAULT_RULES.map(rule => ({ rule })); }
    const ruleTexts = (rules || DEFAULT_RULES.map(rule => ({ rule }))).map(r => r.rule);

    // Ali commence à parler : on met ses données en mémoire côté IA, la vraie question ira plus vite
    if (warm) {
      await callClaude({ model: pickModel(body, true), max_tokens: 0, ...tuneFor('voice', pickModel(body, true)), system: cached(systemPrompt(ctx, ruleTexts, brief) + '\n\n' + VOICE_GUIDE), tools: [...TOOLS, ...UI_TOOLS], messages: [{ role: 'user', content: 'prêt' }] }).then(o => ({ ok: true, usage: o.usage }), e => ({ ok: false, error: e.message })).then(o => res.status(200).json(o)); return;
    }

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
    if (stream && mode !== 'listing') { await direct({ res, q, user, ctx, ruleTexts, brief, mode, voice, dry: body.dry === true, model: pickModel(body, voice && mode === 'chat' && !saidYes(shown, history.length ? history[history.length - 1].content : '')), messages, history, message, shown, images, actions }); return; }
    for (let round = 0; round < MAX_ROUNDS; round++) {
      const out = await callClaude({ model: MODEL, max_tokens: 4000, system: systemPrompt(ctx, ruleTexts, mode === 'listing' ? '' : brief) + (mode === 'listing' ? '\n\n' + LISTING_GUIDE : mode === 'analyse' ? '\n\n' + ANALYSE_GUIDE : ''), ...(mode === 'analyse' ? {} : { tools: TOOLS }), messages });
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
    const userLog = (mode === 'listing' ? `[annonce ${listingBag.model}] ` : '') + (images.length ? `[${images.length} photo${images.length > 1 ? 's' : ''}] ` : '') + (mode === 'analyse' ? shown : message);
    await safe(q('/rest/v1/ceo_journal', { method: 'POST', body: [{ role: 'user', content: userLog || '(photos)', actions: [] }, { role: 'ceo', content: reply || '(actions effectuées)', actions }] }), null);
    res.status(200).json({ reply, actions });
  } catch (e) {
    if (res.headersSent) { send(res, { error: e.message || String(e) }); res.end(); return; }
    res.status(500).json({ error: e.message || String(e) });
  }
}

/* ---- réponse en direct ---- */
function live(res) {
  res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no' });
  if (res.flushHeaders) res.flushHeaders();
}
const send = (res, o) => { res.write(JSON.stringify(o) + '\n'); };
async function direct({ res, q, user, ctx, ruleTexts, brief, mode, voice, dry, model, messages, history, message, shown, images, actions }) {
  const last = history.length ? history[history.length - 1].content : '';
  const ok = !dry && (!voice || saidYes(shown, last)), use = [];
  let tune = tuneFor(mode === 'analyse' ? 'analyse' : voice ? 'voice' : 'chat', model);
  const system = cached(systemPrompt(ctx, ruleTexts, brief) + (mode === 'analyse' ? '\n\n' + ANALYSE_GUIDE : '') + (voice ? '\n\n' + VOICE_GUIDE : mode === 'analyse' ? '' : '\n\n' + UI_GUIDE));
  const tools = mode === 'analyse' ? {} : { tools: [...TOOLS, ...UI_TOOLS] };
  live(res);
  let reply = '', held = false;
  const parts = [];
  for (let round = 0; round < MAX_ROUNDS; round++) {
    if (round && parts.length) send(res, { n: 1 });
    let sent = false;
    const ask1 = () => streamClaude({ model, max_tokens: 4000, system, ...tools, messages }, tune, t => { sent = true; send(res, { t }); });
    const out = await ask1().catch(e => {
      // modèle rapide indisponible : on repart avec le modèle habituel
      if (round || sent || model === MODEL || ![400, 403, 404].includes(e.status)) throw e;
      model = MODEL; tune = tuneFor(voice ? 'voice' : 'chat', model); return ask1();
    });
    messages.push({ role: 'assistant', content: out.content }); use.push(out.usage);
    const uses = out.content.filter(c => c.type === 'tool_use'), text = out.content.filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (text) { parts.push(text); reply = text; }
    if (out.stop_reason !== 'tool_use' || !uses.length) break;
    const results = [];
    for (const u of uses) {
      let r;
      if (UI_NAMES.has(u.name)) { send(res, { ui: { name: u.name, input: u.input || {} } }); r = { ok: true, summary: "Affiché sur l'écran d'Ali" }; }
      else if (!ok) { held = true; r = { ok: false, summary: "Rien n'est enregistré : Ali n'a pas encore dit oui. Redis en une phrase ce que tu vas noter et demande « je le note ? »." }; }
      else {
        try { r = await runTool(q, user.id, u.name, u.input || {}); } catch (e) { r = { ok: false, summary: `Erreur : ${e.message}` }; }
        const a = { tool: u.name, ...r }; actions.push(a); send(res, { a });
      }
      results.push({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(r), is_error: !r.ok });
    }
    // il a déjà répondu et n'a fait que montrer l'écran : pas de second aller-retour
    if (text && uses.every(u => UI_NAMES.has(u.name))) break;
    messages.push({ role: 'user', content: results });
  }
  if (voice) reply = parts.join('\n');
  const ask = voice && /\?\s*$/.test(reply) && (held || /\bje (?:le |la |les |l['’])?(?:note|marque|enregistre|mets|passe|ajoute|valide|retire|change|crée)/i.test(reply));
  const userLog = (images.length ? `[${images.length} photo${images.length > 1 ? 's' : ''}] ` : '') + shown;
  if (!dry) await safe(q('/rest/v1/ceo_journal', { method: 'POST', body: [{ role: 'user', content: userLog || '(photos)', actions: [] }, { role: 'ceo', content: reply || '(actions effectuées)', actions }] }), null);
  send(res, { done: 1, reply, actions, ask, ...(dry ? { model, use } : {}) });
  res.end();
}
