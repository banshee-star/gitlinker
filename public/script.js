document.addEventListener('DOMContentLoaded', () => {
  const searchForm = document.getElementById('search-form');
  const skillInput = document.getElementById('skill-input');
  const locationInput = document.getElementById('location-input');
  const statusMessage = document.getElementById('status-message');
  const loadingSpinner = document.getElementById('loading-spinner');
  const resultsGrid = document.getElementById('results-grid');

  // Nombre maximal de profils chargés en parallèle (ménage la limite GitHub)
  const MAX_CONCURRENT_PROFILES = 3;

  // État de la recherche en cours (réinitialisé à chaque nouvelle recherche)
  let searchId = 0;
  let profileQueue = [];
  let activeLoads = 0;
  let rateLimitedUntil = 0;

  // Les profils ne sont chargés que lorsque leur carte devient visible
  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (!entry.isIntersecting) return;
      observer.unobserve(entry.target);
      enqueueProfile(entry.target.dataset.username);
    });
  }, { rootMargin: '200px' });

  searchForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    const skill = skillInput.value.trim();
    const location = locationInput.value.trim();

    if (!skill && !location) {
      showStatus("Veuillez remplir au moins l'un des deux champs de recherche.", "error");
      return;
    }

    // Réinitialisation de l'affichage et de l'état
    const currentSearch = ++searchId;
    observer.disconnect();
    profileQueue = [];
    hideStatus();
    resultsGrid.innerHTML = '';
    resultsGrid.classList.add('hidden');
    showLoading();

    try {
      const queryParams = new URLSearchParams();
      if (skill) queryParams.append('skill', skill);
      if (location) queryParams.append('location', location);

      const response = await fetch(`/api/search?${queryParams.toString()}`);
      if (currentSearch !== searchId) return; // une recherche plus récente a été lancée

      if (response.status === 429) {
        const data = await response.json();
        hideLoading();
        handleRateLimit(data);
        showStatus(rateLimitMessage(data), "error");
        return;
      }
      if (!response.ok) {
        throw new Error("Impossible d'obtenir les résultats de la recherche.");
      }

      const users = await response.json();
      hideLoading();

      if (users.length === 0) {
        showStatus("Aucun développeur trouvé correspondant à ces critères.", "empty");
        return;
      }

      resultsGrid.classList.remove('hidden');

      // Une carte squelette par utilisateur ; le profil se charge quand elle est visible
      users.forEach(user => {
        const card = createSkeletonCard(user.username, user.avatar_url, user.github_url);
        resultsGrid.appendChild(card);
        observer.observe(card);
      });

    } catch (error) {
      if (currentSearch !== searchId) return;
      console.error(error);
      hideLoading();
      showStatus("Une erreur est survenue lors de la recherche. Veuillez vérifier votre connexion ou réessayer plus tard.", "error");
    }
  });

  // --- File d'attente des profils -----------------------------------------
  function enqueueProfile(username) {
    profileQueue.push({ username, search: searchId });
    processQueue();
  }

  function processQueue() {
    while (activeLoads < MAX_CONCURRENT_PROFILES && profileQueue.length > 0) {
      const { username, search } = profileQueue.shift();
      if (search !== searchId) continue; // carte d'une ancienne recherche

      if (Date.now() < rateLimitedUntil) {
        updateCardWithRateLimit(username);
        continue;
      }

      activeLoads++;
      loadProfileDetails(username, search).finally(() => {
        activeLoads--;
        processQueue();
      });
    }
  }

  // Récupère les informations complémentaires du profil depuis l'API locale
  async function loadProfileDetails(username, search) {
    try {
      const response = await fetch(`/api/profile/${encodeURIComponent(username)}`);
      if (search !== searchId) return;

      if (response.status === 429) {
        handleRateLimit(await response.json());
        updateCardWithRateLimit(username);
        return;
      }
      if (!response.ok) {
        throw new Error(`Erreur lors de la récupération du profil ${username}`);
      }
      const profileData = await response.json();
      updateCardWithProfile(username, profileData);
    } catch (error) {
      if (search !== searchId) return;
      console.warn(error.message);
      updateCardWithError(username);
    }
  }

  // --- Limite GitHub -------------------------------------------------------
  function handleRateLimit(data) {
    const seconds = (data && data.retry_after) || 60;
    rateLimitedUntil = Date.now() + seconds * 1000;
    showStatus(rateLimitMessage(data), "error");
  }

  function rateLimitMessage(data) {
    const minutes = Math.max(1, Math.ceil(((data && data.retry_after) || 60) / 60));
    let msg = `Limite de requêtes GitHub atteinte. Réessayez dans environ ${minutes} min.`;
    if (data && data.has_token === false) {
      msg += " (Ajoutez un GITHUB_TOKEN au serveur pour augmenter cette limite.)";
    }
    return msg;
  }

  // --- Affichage -----------------------------------------------------------
  function showLoading() {
    loadingSpinner.classList.remove('hidden');
  }

  function hideLoading() {
    loadingSpinner.classList.add('hidden');
  }

  function showStatus(message, type = 'info') {
    statusMessage.className = `status-message ${type}`;
    let iconClass = 'fa-circle-info';
    if (type === 'error') iconClass = 'fa-triangle-exclamation';
    if (type === 'empty') iconClass = 'fa-magnifying-glass-minus';

    statusMessage.innerHTML = `
      <i class="fa-solid ${iconClass} status-icon"></i>
      <span>${escapeHTML(message)}</span>
    `;
    statusMessage.classList.remove('hidden');
  }

  function hideStatus() {
    statusMessage.classList.add('hidden');
  }

  function cardId(username) {
    return `dev-card-${username.toLowerCase()}`;
  }

  // Crée une carte temporaire (effet squelette)
  function createSkeletonCard(username, avatarUrl, githubUrl) {
    const user = escapeHTML(username);
    const card = document.createElement('div');
    card.className = 'dev-card skeleton-card';
    card.id = cardId(username);
    card.dataset.username = username;
    card.innerHTML = `
      <div class="card-header">
        <div class="avatar-wrapper">
          <img src="${safeUrl(avatarUrl)}" alt="${user}" class="avatar" loading="lazy">
        </div>
        <div class="dev-meta">
          <div class="dev-name">${user}</div>
          <a href="${safeUrl(githubUrl)}" target="_blank" rel="noopener noreferrer" class="dev-username">
            <i class="fa-brands fa-github"></i> @${user}
          </a>
        </div>
      </div>
      <div class="card-body">
        <div class="skeleton-text skeleton-bio"></div>
        <div class="skeleton-text skeleton-languages"></div>
        <div class="card-actions">
          <a href="${safeUrl(githubUrl)}" target="_blank" rel="noopener noreferrer" class="btn-card btn-github">
            <i class="fa-brands fa-github"></i> GitHub
          </a>
          <button class="btn-card btn-linkedin disabled">
            <i class="fa-solid fa-spinner fa-spin"></i> LinkedIn
          </button>
        </div>
      </div>
    `;
    return card;
  }

  // Met à jour la carte squelette avec les informations chargées
  function updateCardWithProfile(username, profile) {
    const card = document.getElementById(cardId(username));
    if (!card) return;

    card.classList.remove('skeleton-card');

    const nameEl = card.querySelector('.dev-name');
    if (nameEl && profile.name) {
      nameEl.textContent = profile.name;
    }

    const bodyEl = card.querySelector('.card-body');
    if (!bodyEl) return;

    let languagesHTML = '';
    if (profile.languages && profile.languages.length > 0) {
      languagesHTML = profile.languages.map(lang => `
        <span class="lang-badge">${escapeHTML(lang)}</span>
      `).join('');
    } else {
      languagesHTML = `<span style="font-size: 0.8rem; color: var(--text-muted); font-style: italic;">Aucun langage détecté</span>`;
    }

    let linkedinButtonHTML = '';
    if (profile.linkedin_url) {
      linkedinButtonHTML = `
        <a href="${safeUrl(profile.linkedin_url)}" target="_blank" rel="noopener noreferrer" class="btn-card btn-linkedin">
          <i class="fa-brands fa-linkedin"></i> LinkedIn
        </a>
      `;
    } else {
      linkedinButtonHTML = `
        <button class="btn-card btn-linkedin disabled" title="Aucun lien LinkedIn public détecté sur le profil GitHub de cet utilisateur">
          <i class="fa-solid fa-lock"></i> Indisponible
        </button>
      `;
    }

    bodyEl.innerHTML = `
      <p class="dev-bio" title="${escapeHTML(profile.bio)}">
        ${profile.bio ? escapeHTML(profile.bio) : '<span style="color: var(--text-muted); font-style: italic;">Aucune biographie publique disponible.</span>'}
      </p>
      <div class="dev-languages">
        ${languagesHTML}
      </div>
      <div class="card-actions">
        <a href="${safeUrl(profile.github_url)}" target="_blank" rel="noopener noreferrer" class="btn-card btn-github">
          <i class="fa-brands fa-github"></i> GitHub
        </a>
        ${linkedinButtonHTML}
      </div>
    `;
  }

  function updateCardWithError(username) {
    setCardMessage(username, 'fa-circle-exclamation', "Impossible de charger les détails du profil.", false);
  }

  function updateCardWithRateLimit(username) {
    setCardMessage(username, 'fa-hourglass-half', "Limite GitHub atteinte : relancez la recherche plus tard.", true);
  }

  // Remplace le contenu d'une carte par un message (erreur ou limite atteinte)
  function setCardMessage(username, icon, message, isWarning) {
    const card = document.getElementById(cardId(username));
    if (!card) return;

    card.classList.remove('skeleton-card');

    const bodyEl = card.querySelector('.card-body');
    if (!bodyEl) return;

    const color = isWarning ? '#f59e0b' : '#ef4444';
    const githubUrl = `https://github.com/${encodeURIComponent(username)}`;
    bodyEl.innerHTML = `
      <p class="dev-bio" style="color: ${color}; font-size: 0.9rem;">
        <i class="fa-solid ${icon}"></i> ${escapeHTML(message)}
      </p>
      <div class="dev-languages"></div>
      <div class="card-actions">
        <a href="${githubUrl}" target="_blank" rel="noopener noreferrer" class="btn-card btn-github">
          <i class="fa-brands fa-github"></i> GitHub
        </a>
        <button class="btn-card btn-linkedin disabled" title="${escapeHTML(message)}">
          <i class="fa-solid fa-circle-xmark"></i> Indisponible
        </button>
      </div>
    `;
  }

  // N'autorise que les liens http(s), échappés pour un attribut HTML
  function safeUrl(url) {
    if (!url || !/^https?:\/\//i.test(url)) return '#';
    return escapeHTML(url);
  }

  // Échappe les caractères HTML sensibles pour prévenir les failles XSS
  function escapeHTML(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }
});
