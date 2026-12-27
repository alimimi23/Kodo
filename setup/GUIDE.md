# Kōdo v4 : activer l'onglet Ecom (Shopify + Meta + Google + associé)

Compte environ 45 min la première fois. Ne colle jamais tes clés dans le chat : elles vont uniquement dans Vercel.

## 1. Mettre les fichiers sur GitHub (repo alimimi23/Kodo)
Remplace `index.html` et `vercel.json`, puis ajoute :
- `api/sync.mjs`
- `api/shopify-webhook.mjs`
- `api/google-ingest.mjs`
- `api/_lib/ecom.mjs` (le dossier `_lib` doit être dans `api`)

Garde `api/ceo.js` tel quel.

## 2. Supabase : créer les tables
1. Va dans Supabase > SQL Editor > New query.
2. Colle `setup/1-supabase-ecom.sql`, puis clique sur Run.
3. Note deux valeurs :
   - **Ton user id** : Authentication > Users > ta ligne > copie l'UID.
   - **La clé service_role** : Project Settings > API Keys > clé secrète (service_role). Elle donne tous les droits : elle va seulement dans Vercel.

## 3. Vercel : variables d'environnement
Va dans Vercel > projet Kodo > Settings > Environment Variables et ajoute :

| Nom | Valeur |
|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | la clé service_role de l'étape 2 |
| `KODO_OWNER_ID` | ton user id Supabase |
| `CRON_SECRET` | un mot de passe long, au hasard (au moins 30 caractères) |
| `GOOGLE_INGEST_SECRET` | un autre mot de passe long, au hasard |

Ensuite, va dans Deployments > ⋯ > Redeploy.

## 4. Shopify
**a) Accès en lecture (rattrapage + historique)**
1. Crée une app personnalisée pour ta boutique (Shopify admin > Applications > Développer des applications, ou le Dev Dashboard).
2. Donne-lui les accès `read_orders` et `read_products`. Pour importer plus de 60 jours d'historique, ajoute aussi `read_all_orders`.
3. Installe l'app, puis ajoute dans Vercel :
   - `SHOPIFY_STORE_DOMAIN` = `taboutique.myshopify.com`
   - et soit `SHOPIFY_ADMIN_TOKEN` (le jeton `shpat_…`), soit `SHOPIFY_CLIENT_ID` + `SHOPIFY_CLIENT_SECRET` si ton app fournit des identifiants client.

**b) Commandes en temps réel (webhook)**
1. Va dans Shopify admin > Paramètres > Notifications > Webhooks > Créer un webhook.
2. Configure-le ainsi :
   - Événement : **Création de commande**, format JSON.
   - URL : `https://kodo-smoky.vercel.app/api/shopify-webhook`
3. Recommence avec l'événement **Mise à jour de commande**. C'est lui qui gère les remboursements et les annulations.
4. Copie la clé affichée sous la liste (« Vos webhooks seront signés avec… ») et ajoute-la dans Vercel sous le nom `SHOPIFY_WEBHOOK_SECRET`.

## 5. Meta Ads
1. Sur developers.facebook.com, crée une app de type « Entreprise » si tu n'en as pas.
2. Va dans Meta Business Suite > Paramètres > Utilisateurs système > Ajouter. Assigne-lui ton compte publicitaire et ton app.
3. Clique sur « Générer un jeton ». Choisis ton app, la permission `ads_read` et l'expiration **Jamais**.
4. Ajoute dans Vercel :
   - `META_ACCESS_TOKEN` = le jeton généré
   - `META_AD_ACCOUNT_ID` = le numéro du compte pub (visible dans le Gestionnaire de publicités, sans « act_ »)

## 6. Google Ads (toutes les heures)
1. Va dans Google Ads > Outils > Actions groupées > Scripts > +.
2. Colle `setup/3-google-ads-script.js` et remplace `METS_TON_SECRET` par ton `GOOGLE_INGEST_SECRET`.
3. Clique sur Autoriser, puis sur Exécuter une fois pour tester.
4. Programme le script **toutes les heures**. C'est le maximum que Google permet pour les scripts.

## 7. Synchro automatique toutes les 15 min
1. Va dans Supabase > SQL Editor.
2. Colle `setup/2-supabase-cron.sql` en remplaçant `METS_TON_CRON_SECRET` par ton `CRON_SECRET`.
3. Clique sur Run.

## 8. Dans Kōdo
1. Ouvre Kōdo et clique sur **Ecom** en haut, puis va dans **Connexions**.
2. Règle le nom de l'associé, sa part, les frais de paiement de ton plan Shopify, et qui paie quoi.
3. Clique sur **Synchroniser** : la première fois, ça importe les 90 derniers jours.
4. Va dans **Produits** et renseigne le coût fournisseur et l'envoi de chaque produit. Sans ça, le bénéfice est surestimé (Kōdo te le signale).
5. Dans **Associé**, ajoute les dépenses (abonnement Shopify, applis, stock…) en indiquant qui a payé. Kōdo calcule qui doit combien à l'autre.

## Suivi des colis en direct (Stock > Suivi colis)
Sans clé, le lien collé est cliquable et les étapes se cochent à la main. Avec la clé Ship24, Kōdo lit le colis tout seul.
1. Crée un compte sur https://dashboard.ship24.com/onboarding et choisis le plan gratuit **Tracking API, per shipment** (pas « per call »).
2. Va dans **Integrations > API keys** et copie la clé « Default » (elle commence par `apik_`).
3. Dans Vercel > ton projet > Settings > Environment Variables, ajoute `SHIP24_KEY` avec cette clé, puis relance un déploiement (Deployments > ⋯ > Redeploy).

Le plan gratuit suit 10 nouveaux colis par mois, DHL et les autres transporteurs. Kōdo vérifie toutes les 5 min quand le Stock est ouvert, toutes les 15 min sur les autres pages.
DHL réserve sa propre clé à ceux qui expédient avec eux : une demande de particulier est refusée.

### Fréquences de mise à jour
- **Shopify** : instantané à chaque commande (webhook), plus un rattrapage toutes les 15 min.
- **Meta** : toutes les 15 min.
- **Google** : toutes les heures, à cause de la limite des scripts Google Ads.
- Kōdo se met à jour tout seul à l'écran (temps réel Supabase), sans recharger la page.
