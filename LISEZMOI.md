# S&M PARFUMS — site + envoi automatique des commandes

Le client **commande sans créer de compte**. À la validation :

1. **WhatsApp** s'ouvre avec le message de commande déjà rédigé (il ne reste au client qu'à appuyer sur *Envoyer*).
2. Un **e-mail** détaillé part automatiquement vers la boutique (produits, quantités, total recalculé par le serveur, nom, téléphone, adresse).

```
index.html + images   → GitHub Pages  (le site, https://perfume23.github.io/sm-perfume/)
server/               → Render        (petit serveur qui envoie l'e-mail)
Resend                → service d'envoi d'e-mails (gratuit)
```

---

## Étape 1 — Vos coordonnées (obligatoire)

Ouvrez `index.html`, cherchez `RÉGLAGES DE LA BOUTIQUE` (début du script) et remplacez **vos vraies valeurs** :

```js
const SHOP={
 wa:'212612345678',            // numéro WhatsApp qui reçoit les commandes (indicatif + numéro, sans + ni espaces)
 tel:'+212612345678',          // lien « Appeler »
 telShow:'+212 6 12 34 56 78', // affichage
 email:'contact@smparfums.ma'  // e-mail affiché sur le site
};
```

> ⚠️ Les valeurs fournies sont des **exemples** (`612345678`). Tant qu'elles ne sont pas remplacées, les messages WhatsApp partent vers un faux numéro.

## Étape 2 — Resend (envoi des e-mails)

Render gratuit **bloque le SMTP** (Gmail, Outlook…). On utilise donc l'API HTTP de Resend.

1. Créez un compte sur <https://resend.com> avec **l'adresse e-mail qui doit recevoir les commandes**.
2. *API Keys* → **Create API Key** (permission « Sending access ») → copiez la clé `re_…` (affichée une seule fois).

Sans domaine vérifié, Resend envoie **uniquement vers l'adresse de votre compte** : c'est exactement ce qu'il faut pour être prévenu de chaque commande. (Pour envoyer aussi des e-mails à vos clients plus tard, il faudra vérifier un nom de domaine chez Resend.) Plan gratuit : 100 e-mails/jour.

## Étape 3 — Render (le serveur)

**Dashboard Render → New + → Web Service → connectez le dépôt GitHub `sm-perfume`**, puis :

| Champ | Valeur |
|---|---|
| Name | `sm-parfums-api` (ou autre) |
| **Root Directory** | `server` |
| Runtime | Node |
| Build Command | `npm install` |
| Start Command | `node server.js` |
| Instance Type | Free |
| Health Check Path (Advanced) | `/health` |

**Environment Variables** :

| Variable | Valeur |
|---|---|
| `RESEND_API_KEY` | la clé `re_…` de l'étape 2 |
| `MAIL_TO` | l'adresse qui reçoit les commandes (celle du compte Resend) |
| `ALLOWED_ORIGINS` | `https://perfume23.github.io` |

*(Option : le fichier `render.yaml` à la racine permet de créer le service via **New + → Blueprint**.)*

Une fois « Live », notez l'adresse du service, par exemple `https://sm-parfums-api.onrender.com`.
Test : ouvrez `https://<votre-adresse>/health` → vous devez voir `"mailConfigured":true`.

## Étape 4 — Relier le site au serveur

Dans `index.html`, remplacez la ligne :

```js
const API_URL='https://VOTRE-API.onrender.com';
```

par **l'adresse exacte de votre service Render** (sans `/` final). Enregistrez (commit) : GitHub Pages republie en ~1 minute.

Tant que cette ligne n'est pas modifiée, le site fonctionne en **WhatsApp seul** et n'annonce aucun e-mail.

## Étape 5 — Test final (à faire une fois)

1. Sur le site, ajoutez un parfum, **Commander**, remplissez le formulaire.
2. WhatsApp doit s'ouvrir avec le message prérempli ; l'écran de confirmation doit indiquer « *Notre équipe a bien reçu votre commande par e-mail* ».
3. Vérifiez la réception de l'e-mail (pensez aux courriers indésirables la première fois).

---

## Bon à savoir

- **WhatsApp ne s'envoie pas tout seul** : le client doit appuyer sur *Envoyer*. C'est pourquoi l'e-mail part, lui, automatiquement : la commande est reçue même si le client oublie l'étape WhatsApp.
- **Réveil de Render gratuit** : après ~15 min sans visite, le serveur s'endort ; le premier envoi peut prendre environ une minute. Le site « réveille » le serveur dès qu'on ajoute un article, et retente l'envoi une fois. Pour l'éviter : offre payante Render, ou un moniteur gratuit (ex. UptimeRobot) qui appelle `/health` toutes les 5 minutes.
- **Si l'e-mail échoue**, le client en est informé et WhatsApp reste le canal de secours ; si le serveur a bien reçu la commande, elle est aussi écrite dans les *Logs* Render (`[ORDER-NOT-EMAILED]`).
- **Prix** : le serveur recalcule le total avec `server/catalog.json`. Si vous changez un prix dans `index.html` (liste `const P=[...]`), changez-le aussi dans `server/catalog.json`, puis lancez `node server/check-catalog.js index.html` pour vérifier. En cas d'écart, l'e-mail l'indique en jaune.
- **Aucune donnée client n'est conservée** : pas de base de données, pas de compte. Les informations ne vivent que dans l'e-mail reçu.
- **Ancien backend « comptes clients »** : si vous aviez déployé un ancien serveur (comptes, SMS, base de données) sur Render, supprimez-le, ainsi que sa base et ses clés (SMS, jeton), pour ne plus conserver de données clients inutiles.
- Le panneau `admin.html` (gestion des comptes/avantages) a été **supprimé** : il n'a plus d'objet sans comptes clients.

## À compléter (contenu du site)

- Page *Journal* : titres « Titre de l'article » et liens « Lire plus » non renseignés.
- Icônes de réseaux sociaux du pied de page : liens vers `#/` à remplacer par vos pages.

## Tests (facultatif)

```bash
cd server
npm test                          # 14 tests du serveur
node check-catalog.js ../index.html   # prix site = prix serveur
```
