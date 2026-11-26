const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
require('dotenv').config({ quiet: true });

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;

// Nombre de résultats par recherche (chaque profil coûte ~3 requêtes GitHub)
const RESULTS_PER_SEARCH = Number(process.env.RESULTS_PER_SEARCH) || 12;

// Initialisation d'Octokit
const { Octokit } = require('@octokit/rest');
const octokit = new Octokit({
  auth: GITHUB_TOKEN || undefined
});

// Réessai automatique en cas de coupure réseau ou d'erreur temporaire de GitHub
// (5xx). Les erreurs définitives (404, limite atteinte...) ne sont pas réessayées.
const MAX_RETRIES = 2;
octokit.hook.wrap('request', async (request, options) => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request(options);
    } catch (error) {
      const isTemporary = !error.response || error.status >= 500;
      if (!isTemporary || attempt >= MAX_RETRIES) throw error;
      const delay = 500 * 2 ** attempt; // 0,5 s puis 1 s
      console.warn(`Erreur temporaire sur ${options.method} ${options.url} (tentative ${attempt + 1}), nouvel essai dans ${delay} ms`);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
});

if (!GITHUB_TOKEN) {
  console.warn(
    "⚠️  Aucun GITHUB_TOKEN dans .env : limite de 60 requêtes GitHub/heure. " +
    "Ajoutez un token pour passer à 5000/heure (voir README.md)."
  );
}

// Configuration du cache (24 heures en millisecondes)
const CACHE_DURATION = 24 * 60 * 60 * 1000;
const cacheFilePath = path.join(__dirname, 'data.json');

app.use(cors());
app.use(express.json());
// Servir les fichiers statiques du dossier /public
app.use(express.static(path.join(__dirname, 'public')));

// ---------------------------------------------------------------------------
// Cache : chargé une seule fois en mémoire, puis sauvegardé sur disque.
// (Avant, chaque requête relisait puis réécrivait tout le fichier : les
// requêtes simultanées s'écrasaient mutuellement et les profils étaient perdus.)
// ---------------------------------------------------------------------------
function loadCache() {
  try {
    if (fs.existsSync(cacheFilePath)) {
      const data = JSON.parse(fs.readFileSync(cacheFilePath, 'utf8'));
      const cache = {
        search_results: data.search_results || {},
        profiles: {}
      };
      // Clés de profil en minuscules (GitHub ne distingue pas la casse)
      for (const [key, entry] of Object.entries(data.profiles || {})) {
        cache.profiles[key.toLowerCase()] = entry;
      }
      // Supprimer les entrées expirées
      for (const section of Object.values(cache)) {
        for (const [key, entry] of Object.entries(section)) {
          if (!entry || Date.now() - entry.timestamp >= CACHE_DURATION) delete section[key];
        }
      }
      return cache;
    }
  } catch (error) {
    console.error("Erreur lors de la lecture du cache :", error.message);
  }
  return { search_results: {}, profiles: {} };
}

const cache = loadCache();
let saveTimer = null;

// Sauvegarde différée (regroupe les écritures) et atomique (fichier temporaire + renommage)
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    const tmpPath = cacheFilePath + '.tmp';
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(cache, null, 2), 'utf8');
      fs.renameSync(tmpPath, cacheFilePath);
    } catch (error) {
      console.error("Erreur lors de l'écriture du cache :", error.message);
    }
  }, 500);
}

function getFresh(section, key) {
  const entry = cache[section][key];
  if (entry && Date.now() - entry.timestamp < CACHE_DURATION) return entry;
  return null;
}

// ---------------------------------------------------------------------------
// Gestion de la limite de requêtes GitHub
// ---------------------------------------------------------------------------
function rateLimitInfo(error) {
  const status = error && error.status;
  const headers = (error && error.response && error.response.headers) || {};
  const message = (error && error.message) || '';
  const isLimited =
    status === 429 ||
    (status === 403 && (headers['x-ratelimit-remaining'] === '0' || /rate limit/i.test(message)));
  if (!isLimited) return null;

  let retryAfter = Number(headers['retry-after']) || 60;
  if (headers['x-ratelimit-reset']) {
    retryAfter = Math.max(1, Number(headers['x-ratelimit-reset']) - Math.floor(Date.now() / 1000));
  }
  return { retryAfter };
}

function sendRateLimited(res, info) {
  res.set('Retry-After', String(info.retryAfter));
  return res.status(429).json({
    error: "Limite de requêtes GitHub atteinte.",
    retry_after: info.retryAfter,
    has_token: Boolean(GITHUB_TOKEN)
  });
}

// ---------------------------------------------------------------------------
// Construction de la requête de recherche GitHub
// ---------------------------------------------------------------------------
// Langages reconnus : on utilise alors le filtre "language:" (résultats bien
// plus pertinents qu'une simple recherche texte dans le profil).
const KNOWN_LANGUAGES = {
  'javascript': 'javascript', 'js': 'javascript',
  'typescript': 'typescript', 'ts': 'typescript',
  'python': 'python', 'py': 'python',
  'java': 'java', 'kotlin': 'kotlin', 'swift': 'swift', 'go': 'go', 'golang': 'go',
  'rust': 'rust', 'ruby': 'ruby', 'php': 'php', 'c': 'c', 'c++': 'c++', 'cpp': 'c++',
  'c#': 'c#', 'csharp': 'c#', 'dart': 'dart', 'scala': 'scala', 'elixir': 'elixir',
  'haskell': 'haskell', 'r': 'r', 'shell': 'shell', 'bash': 'shell', 'html': 'html',
  'css': 'css', 'vue': 'vue', 'svelte': 'svelte', 'lua': 'lua', 'perl': 'perl',
  'objective-c': 'objective-c', 'clojure': 'clojure', 'julia': 'julia'
};

// Met une valeur entre guillemets si elle contient des espaces (ex: "new york")
function quote(value) {
  const clean = value.replace(/"/g, '').trim();
  return /\s/.test(clean) ? `"${clean}"` : clean;
}

function buildSearchQuery(skill, location) {
  const parts = [];
  if (skill) {
    const lang = KNOWN_LANGUAGES[skill.toLowerCase()];
    // Compétence non reconnue comme langage (ex: react, devops) : recherche texte
    parts.push(lang ? `language:${quote(lang)}` : quote(skill));
  }
  if (location) {
    parts.push(`location:${quote(location)}`);
  }
  return parts.join(' ');
}

// Extraction d'URL LinkedIn via regex
function extractLinkedInUrl(profile, readmeText) {
  const sources = [
    profile.blog,
    profile.bio,
    readmeText
  ];

  const regex = /(?:https?:\/\/)?(?:[a-z]{2,3}\.)?linkedin\.com\/(?:in|company|profile)\/[a-zA-Z0-9\-_\/\.%#?=&]+/gi;

  for (const source of sources) {
    if (!source) continue;
    const match = source.match(regex);
    if (match && match.length > 0) {
      let url = match[0];
      if (!url.startsWith('http')) {
        url = 'https://' + url;
      }
      // Nettoyer les ponctuations de fin (ex: point, parenthèse fermante...)
      url = url.replace(/[.,;)]+$/, '');
      return url;
    }
  }
  return null;
}

// 1. Route de recherche de développeurs
// GET /api/search?skill=X&location=Y
app.get('/api/search', async (req, res) => {
  const skill = String(req.query.skill || '').trim().slice(0, 100);
  const location = String(req.query.location || '').trim().slice(0, 100);

  if (!skill && !location) {
    return res.status(400).json({ error: "Veuillez fournir au moins une compétence (skill) ou une localisation (location)." });
  }

  const cacheKey = `skill=${skill.toLowerCase()}&location=${location.toLowerCase()}`;

  const cached = getFresh('search_results', cacheKey);
  if (cached) {
    console.log(`[Cache HIT] Recherche pour: ${cacheKey}`);
    return res.json(cached.users);
  }

  const q = buildSearchQuery(skill, location);
  console.log(`[Cache MISS] Recherche API GitHub pour: ${q}`);
  try {
    const response = await octokit.search.users({
      q,
      per_page: RESULTS_PER_SEARCH
    });

    const users = response.data.items.map(item => ({
      username: item.login,
      avatar_url: item.avatar_url,
      github_url: item.html_url
    }));

    cache.search_results[cacheKey] = { timestamp: Date.now(), users };
    scheduleSave();

    res.json(users);
  } catch (error) {
    const limited = rateLimitInfo(error);
    if (limited) {
      console.warn(`Limite GitHub atteinte (recherche), réessayer dans ${limited.retryAfter}s`);
      return sendRateLimited(res, limited);
    }
    console.error("Erreur lors de la recherche GitHub :", error.message || (error.cause && error.cause.code) || 'erreur réseau');
    res.status(500).json({ error: "Erreur lors de la communication avec l'API GitHub." });
  }
});

// Récupère et assemble un profil complet depuis GitHub
async function fetchProfile(username) {
  // 1. Données de base de l'utilisateur
  const userResponse = await octokit.users.getByUsername({ username });
  const user = userResponse.data;

  // 2. README du profil (dépôt username/username)
  let readmeText = "";
  try {
    const readmeResponse = await octokit.repos.getReadme({
      owner: user.login,
      repo: user.login
    });
    if (readmeResponse.data && readmeResponse.data.content) {
      readmeText = Buffer.from(readmeResponse.data.content, 'base64').toString('utf8');
    }
  } catch (error) {
    if (rateLimitInfo(error)) throw error;
    // Normal si l'utilisateur n'a pas de README de profil (404)
    if (error.status !== 404) {
      console.warn(`Avertissement lors de la récupération du README pour ${username} :`, error.message);
    }
  }

  // 3. Dépôts récents pour estimer les langages dominants
  let languages = [];
  try {
    const reposResponse = await octokit.repos.listForUser({
      username: user.login,
      per_page: 20,
      sort: 'updated'
    });

    const languageCounts = {};
    reposResponse.data.forEach(repo => {
      if (repo.language) {
        languageCounts[repo.language] = (languageCounts[repo.language] || 0) + 1;
      }
    });

    // Top 3 par fréquence
    languages = Object.entries(languageCounts)
      .sort((a, b) => b[1] - a[1])
      .map(entry => entry[0])
      .slice(0, 3);
  } catch (error) {
    if (rateLimitInfo(error)) throw error;
    console.warn(`Impossible de récupérer les dépôts pour ${username} :`, error.message);
  }

  return {
    username: user.login,
    name: user.name || user.login,
    avatar_url: user.avatar_url,
    bio: user.bio || "",
    blog: user.blog || "",
    github_url: user.html_url,
    languages,
    linkedin_url: extractLinkedInUrl(user, readmeText)
  };
}

// Requêtes en cours : évite d'interroger GitHub deux fois pour le même profil
const pendingProfiles = new Map();

// 2. Route de récupération d'un profil individuel
// GET /api/profile/:username
app.get('/api/profile/:username', async (req, res) => {
  const { username } = req.params;

  // Format des noms d'utilisateur GitHub : lettres, chiffres, tirets (max 39)
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,38})$/.test(username)) {
    return res.status(400).json({ error: "Nom d'utilisateur invalide." });
  }

  const key = username.toLowerCase();
  const cached = getFresh('profiles', key);
  if (cached) {
    console.log(`[Cache HIT] Profil pour: ${username}`);
    return res.json(cached.data);
  }

  console.log(`[Cache MISS] Profil API GitHub pour: ${username}`);
  try {
    if (!pendingProfiles.has(key)) {
      pendingProfiles.set(key, fetchProfile(username).finally(() => pendingProfiles.delete(key)));
    }
    const profileData = await pendingProfiles.get(key);

    cache.profiles[key] = { timestamp: Date.now(), data: profileData };
    scheduleSave();

    res.json(profileData);
  } catch (error) {
    const limited = rateLimitInfo(error);
    if (limited) {
      console.warn(`Limite GitHub atteinte (profil ${username}), réessayer dans ${limited.retryAfter}s`);
      return sendRateLimited(res, limited);
    }
    console.error(`Erreur pour le profil ${username} :`, error.message || (error.cause && error.cause.code) || 'erreur réseau');
    if (error.status === 404) {
      return res.status(404).json({ error: "Utilisateur introuvable sur GitHub." });
    }
    res.status(500).json({ error: "Erreur lors de la récupération du profil." });
  }
});

// Lancer le serveur
app.listen(PORT, () => {
  console.log(`Serveur démarré sur http://localhost:${PORT}`);
});
