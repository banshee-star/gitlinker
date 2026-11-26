# GitLinker

Application web qui recherche des développeurs GitHub par **compétence** et **localisation**, affiche leurs langages principaux et détecte, lorsqu'il est public, leur **profil LinkedIn**.

## Fonctionnement

1. L'utilisateur saisit une compétence (ex. `javascript`, `react`) et/ou une ville (ex. `paris`).
2. Le serveur interroge l'API de recherche GitHub.
   - Si la compétence est un langage connu, le filtre `language:` est utilisé (résultats plus pertinents).
   - Sinon, une recherche texte est faite dans les profils.
3. Pour chaque développeur affiché, le serveur récupère :
   - son profil (nom, bio, site web),
   - son README de profil (dépôt `utilisateur/utilisateur`),
   - ses 20 dépôts les plus récents, pour en déduire ses 3 langages principaux,
   - un lien LinkedIn trouvé dans sa bio, son site web ou son README.
4. Les résultats sont mis en cache 24 h dans `data.json` pour économiser les requêtes GitHub.

Les profils ne sont chargés que lorsque leur carte devient visible à l'écran, avec au plus 3 chargements simultanés.

## Prérequis

- Node.js **22.12 ou plus récent**
- Un token GitHub (recommandé, voir plus bas)

## Installation

```bash
npm install
cp .env.example .env    # puis renseignez GITHUB_TOKEN
npm start
```

Ouvrez ensuite <http://localhost:3000>.

En développement, `npm run dev` redémarre le serveur à chaque modification.

## Token GitHub

Sans token, GitHub limite l'application à **60 requêtes par heure**. Une recherche consomme environ 1 requête, puis 3 par profil affiché, donc la limite est vite atteinte.

Avec un token, la limite passe à **5 000 requêtes par heure** :

1. Allez sur <https://github.com/settings/tokens> → *Generate new token*.
2. Aucune permission n'est nécessaire (seules des données publiques sont lues).
3. Collez le token dans `.env` : `GITHUB_TOKEN=ghp_...`
4. Redémarrez le serveur.

Lorsque la limite est atteinte, l'interface l'indique et précise dans combien de temps réessayer.

## Configuration (`.env`)

| Variable | Défaut | Rôle |
|---|---|---|
| `PORT` | `3000` | Port du serveur |
| `GITHUB_TOKEN` | *(vide)* | Token GitHub pour augmenter la limite de requêtes |
| `RESULTS_PER_SEARCH` | `12` | Nombre de développeurs par recherche (max 100) |

## API

| Route | Description |
|---|---|
| `GET /api/search?skill=X&location=Y` | Liste de développeurs (`username`, `avatar_url`, `github_url`) |
| `GET /api/profile/:username` | Profil détaillé (`name`, `bio`, `languages`, `linkedin_url`, …) |

Codes d'erreur : `400` paramètres invalides, `404` utilisateur introuvable, `429` limite GitHub atteinte (avec `retry_after` en secondes), `500` autre erreur.

## Structure

```
server.js          Serveur Express, appels à l'API GitHub, cache
public/
  index.html       Page de recherche
  script.js        Logique de l'interface
  style.css        Styles
data.json          Cache local (généré automatiquement, non versionné)
.env.example       Modèle de configuration
```

## Données personnelles

L'application ne lit que des informations publiques, mais elle les rassemble (dont des liens LinkedIn). Avant tout usage réel, vérifiez la conformité avec le RGPD et les conditions d'utilisation de GitHub, et ne conservez pas ces données plus longtemps que nécessaire.
