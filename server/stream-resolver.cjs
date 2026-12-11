/**
 * ALTYFLIX STREAM RESOLVER (Server-Side Module)
 * Résolution sécurisée et haute performance des flux vidéo sans exposition de secrets API.
 * 
 * Responsabilités :
 * 1. Appel sécurisé à Torrentio / Debrid avec le token serveur (ou token utilisateur).
 * 2. Distinction stricte entre flux en cache ([TB+], [RD+], etc.) et flux en téléchargement ([TB download], etc.).
 * 3. Filtrage absolu des fausses vidéos de redirection (ex: downloading_v3.mp4).
 * 4. Polling intelligent de l'état de téléchargement pour informer le lecteur quand le flux devient 'ready'.
 * 5. Protection SSRF stricte sur toutes les requêtes sortantes.
 */

const dns = require('node:dns').promises;
const ipaddr = require('ipaddr.js');
const { HttpError, positiveInteger, tmdbUrl, BoundedCache } = require('./security.cjs');
const { parseBytes, isDownloadingUrl, isTorrentioErrorStream, parseStreamDetails } = require('./stream-parser.cjs');

// Caches mémoire haute performance (zéro stockage disque, taille strictement bornée)
const streamResolveCache = new Map();
const inFlightResolves = new Map();
const RESOLVE_CACHE_TTL_MS = 120 * 1000; // 2 minutes
const torboxMylistCache = new BoundedCache(100);
const TORBOX_MYLIST_TTL_MS = 30 * 1000; // 30 secondes
const ALLOWED_PROVIDERS = new Set(['torbox', 'realdebrid', 'alldebrid', 'debridlink', 'premiumize']);

function sha256Short(str) {
  const s = String(str || '');
  let h1 = 0xdeadbeef, h2 = 0x41c64e6d;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16).padStart(16, '0');
}

function getCachedResolve(key) {
  const entry = streamResolveCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    streamResolveCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedResolve(key, data) {
  if (streamResolveCache.size > 150) {
    const firstKey = streamResolveCache.keys().next().value;
    if (firstKey) streamResolveCache.delete(firstKey);
  }
  streamResolveCache.set(key, { data, expiresAt: Date.now() + RESOLVE_CACHE_TTL_MS });
}

const ALLOWED_POLL_HOSTS = [
  'torrentio.strem.fun',
  'api.torbox.app',
  'torbox.app',
  'tb-cdn.st',
  'torbox-cdn.com',
  'b-cdn.net',
  'bunnycdn.com',
  'bunny.net',
  'cloudflarestorage.com',
  'api.real-debrid.com',
  'real-debrid.com',
  'rdeb.io',
  'api.alldebrid.com',
  'alldebrid.com',
  'debrid.it',
  'debrid-link.com',
  'debrid-link.fr',
  'premiumize.me'
];

/**
 * Valide et normalise une URL autorisée (prévention SSRF stricte : HTTPS uniquement, sans caractères de contrôle, sans port non standard ni credentials)
 */
function normalizeAllowedUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr || /[\x00-\x1f\x7f]/.test(urlStr)) return null;
  try {
    const u = new URL(urlStr);
    if (u.protocol === 'http:' && (!u.port || u.port === '80')) {
      u.protocol = 'https:';
    }
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
    const host = u.hostname.toLowerCase();
    return ALLOWED_POLL_HOSTS.some(h => host === h || host.endsWith('.' + h)) ? u.href : null;
  } catch {
    return null;
  }
}

function isAllowedUrl(urlStr) {
  return normalizeAllowedUrl(urlStr) !== null;
}

function isPublicIpAddress(ip) {
  try {
    let addr = ipaddr.parse(ip);
    if (addr.kind() === 'ipv6' && addr.isIPv4MappedAddress()) {
      addr = addr.toIPv4Address();
    }
    return addr.range() === 'unicast';
  } catch {
    return false;
  }
}

/**
 * Valide une destination de redirection HTTPS renvoyée par un fournisseur debrid de confiance
 * (bloque tout hôte local, IP littérale ou résolution DNS vers une IP privée/réservée).
 */
async function normalizeTrustedRedirectUrl(urlStr) {
  const whitelisted = normalizeAllowedUrl(urlStr);
  if (whitelisted) return whitelisted;
  if (typeof urlStr !== 'string' || !urlStr || /[\x00-\x1f\x7f]/.test(urlStr)) return null;
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return null;
    const host = u.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
    if (ipaddr.isValid(host)) return null;
    const records = await dns.lookup(host, { all: true });
    if (!Array.isArray(records) || records.length === 0) return null;
    if (!records.every(r => isPublicIpAddress(r.address))) return null;
    return u.href;
  } catch {
    return null;
  }
}

/**
 * Extrait les mots-clés significatifs d'un titre pour filtrer les faux positifs
 */
function extractTitleKeywords(title) {
  if (!title || typeof title !== 'string') return [];
  const clean = title
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  const STOPWORDS = new Set([
    'le', 'la', 'les', 'l', 'un', 'une', 'des', 'du', 'de', 'd',
    'the', 'a', 'an', 'and', 'et', 'in', 'en', 'of', 'for', 'pour',
    'to', 'a', 'on', 'sur', 'with', 'avec', 'par', 'by', 'movie', 'film',
    'saison', 'season', 'episode', 'part', 'partie', 'complete', 'integrale'
  ]);
  return clean.split(/\s+/).filter(w => w.length >= 2 && !STOPWORDS.has(w));
}

/**
 * Vérifie si un nom de torrent est pertinent par rapport au titre recherché (avec support multi-titres / VO / VF)
 */
function isTorrentRelevantToTitle(torrentText, titleCandidates) {
  if (!titleCandidates) return true;
  const candidates = (Array.isArray(titleCandidates) ? titleCandidates : [titleCandidates])
    .filter(t => t && typeof t === 'string' && t.trim().length >= 2);
  if (candidates.length === 0) return true;

  const normalizedTorrent = String(torrentText || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, ' ');

  for (const title of candidates) {
    const keywords = extractTitleKeywords(title);
    if (keywords.length === 0) return true;
    const matches = keywords.some(kw => {
      const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const regex = new RegExp(`\\b${escaped}\\b`, 'i');
      return regex.test(normalizedTorrent);
    });
    if (matches) return true;
  }
  return false;
}

/**
 * Vérifie si un torrent TV correspond à la saison et à l'épisode demandés.
 * Retourne :
 * - 'match' : S01E01 / 1x01 / S01E01-E03 correspondant
 * - 'wrong' : tag SxxExx ou NxNN explicite pour un AUTRE épisode/saison
 * - 'none'  : aucun tag d'épisode (ex: compilation DVD, film, ou pack)
 */
function classifyTvEpisodeMatch(text, season = 1, episode = 1) {
  const sNum = Number(season) || 1;
  const eNum = Number(episode) || 1;
  const norm = String(text || '').replace(/_/g, ' ');
  const seMatches = Array.from(norm.matchAll(/\bs(\d{1,2})[\s._-]*e(\d{1,3})(?:[\s._-]*(?:-|to|à|e)?[\s._-]*e?(\d{1,3}))?\b/gi));
  const xMatches = Array.from(norm.matchAll(/\b(\d{1,2})x(\d{2,3})(?:-(\d{2,3}))?\b/gi));

  const allMatches = [
    ...seMatches.map(m => ({ s: parseInt(m[1], 10), e1: parseInt(m[2], 10), e2: m[3] ? parseInt(m[3], 10) : parseInt(m[2], 10) })),
    ...xMatches.map(m => ({ s: parseInt(m[1], 10), e1: parseInt(m[2], 10), e2: m[3] ? parseInt(m[3], 10) : parseInt(m[2], 10) }))
  ];

  if (allMatches.length > 0) {
    const hits = allMatches.some(m => m.s === sNum && eNum >= m.e1 && eNum <= m.e2);
    return hits ? 'match' : 'wrong';
  }

  if (sNum === 1) {
    const epOnly = new RegExp(`\\b(?:ep|episode)[\\s._-]*0?${eNum}\\b`, 'i');
    if (epOnly.test(norm)) return 'match';
  }

  return 'none';
}

function hasUnrequestedSpinoffMarker(torrentText, titleVariants, contentType = 'movie') {
  const normText = String(torrentText || '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, ' ');
  const normTitles = (Array.isArray(titleVariants) ? titleVariants : [titleVariants])
    .map(t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' '))
    .join(' ');

  const markers = ['au pluriel', 'making of', 'hors serie', 'best of', 'behind the scenes'];
  if (String(contentType || '').toLowerCase() === 'tv') {
    markers.push('le film', 'the movie');
  }
  return markers.some(m => normText.includes(m) && !normTitles.includes(m));
}

// parseBytes, isDownloadingUrl, isTorrentioErrorStream et parseStreamDetails sont importés depuis ./stream-parser.cjs

/**
 * Système de score et curation des flux vidéo
 */
function curateStreams(rawStreams, provider, {
  enableAviTranscode = true,
  enableAudioRemux = enableAviTranscode,
  preferredLang = 'vf',
  contentType = 'movie',
  cleanTitle = '',
  titleVariants = [],
  isFrenchOriginal = false,
  clientAc3 = true,
  season = null,
  episode = null,
  releaseYear = null
} = {}) {
  const preferVo = String(preferredLang || '').toLowerCase() === 'vo' || String(preferredLang || '').toLowerCase() === 'vostfr';
  const isMovie = String(contentType || 'movie').toLowerCase() !== 'tv';
  const hasExplicitEpisode = !isMovie && season != null && episode != null;
  const isHd1080Plus = (s) => s.tierKey === '1080p' || s.tierKey === '4k';

  const allVariants = Array.from(new Set([cleanTitle, ...(Array.isArray(titleVariants) ? titleVariants : [titleVariants])].filter(Boolean)));

  const validAllPre = rawStreams
    .filter(s => {
      if (typeof s.url !== 'string' || normalizeAllowedUrl(s.url) === null || isTorrentioErrorStream(s)) return false;
      // Ne filtrer par mots-clés de titre QUE la bibliothèque perso TorBox (recherche par nom).
      // Les résultats Torrentio / Frenchio sont déjà résolus par IMDb ID exact (évite de perdre des titres FR vs VO).
      if (s.isTorboxLibrary && allVariants.length > 0) {
        const combined = `${s.filename || ''} ${s.title || ''} ${s.name || ''}`;
        if (!isTorrentRelevantToTitle(combined, allVariants)) return false;
      }
      return true;
    })
    .map((s, idx) => {
      const normalizedUrl = normalizeAllowedUrl(s.url);
      const details = parseStreamDetails(s, { isFrenchOriginal });
      const combinedText = `${details.filename || ''} ${s.title || ''} ${s.name || ''}`;
      const epMatch = hasExplicitEpisode ? classifyTvEpisodeMatch(combinedText, season, episode) : 'match';
      const isSpinoffMismatch = hasUnrequestedSpinoffMarker(combinedText, allVariants, contentType);
      return {
        id: `stream-${idx}`,
        url: normalizedUrl,
        quality: details.resolution,
        tierKey: details.tierKey,
        isCached: details.isCached,
        isDownloading: details.isDownloading,
        isFrench: details.isFrench,
        isVostfr: details.isVostfr,
        isWebAudioSafe: details.isWebAudioSafe,
        hasUnsupportedAudio: details.hasUnsupportedAudio,
        isDtsOrTrueHdWithoutAac: details.isDtsOrTrueHdWithoutAac,
        hasMultichannelSilence: details.hasMultichannelSilence,
        isRemuxOrHeavyUnplayable: details.isRemuxOrHeavyUnplayable,
        isH264: details.isH264,
        isH265: details.isH265,
        isAv1: details.isAv1,
        isMp4: details.isMp4,
        isAvi: details.isAvi,
        isMkv: details.isMkv,
        isMkvHevcUnplayable: details.isMkvHevcUnplayable,
        isTorboxLibrary: Boolean(s.isTorboxLibrary),
        isHighQualitySource: details.isHighQualitySource,
        isCamOrLowQuality: details.isCamOrLowQuality,
        isPureFrench: details.isPureFrench,
        isVffOrTrueFrench: details.isVffOrTrueFrench,
        isMulti: details.isMulti,
        isProper: details.isProper,
        isTrustedGroup: details.isTrustedGroup,
        languageLabel: details.languageLabel,
        size: details.size,
        sizeBytes: details.sizeBytes,
        seeds: details.seeds,
        filename: details.filename,
        rawTitle: s.title || s.name || '',
        epMatch,
        isSpinoffMismatch,
        provider
      };
    })
    .filter(s => s.epMatch !== 'wrong');

  // Pour les séries : si au moins un torrent correspond exactement à SxxExx, écarter les compilations/films sans numéro d'épisode
  const hasExactEpMatch = hasExplicitEpisode && validAllPre.some(s => s.epMatch === 'match');
  const epFiltered = hasExactEpMatch ? validAllPre.filter(s => s.epMatch === 'match') : validAllPre;

  // Écarter les spin-offs / téléfilms spéciaux (ex: "au pluriel", "le film") si de vrais flux du titre demandé existent
  const hasNonSpinoff = epFiltered.some(s => !s.isSpinoffMismatch);
  const validAll = hasNonSpinoff ? epFiltered.filter(s => !s.isSpinoffMismatch) : epFiltered;

  // Pour les films, privilégier 1080p / 4K, mais ne jamais perdre la seule VF disponible en 720p/480p
  const movieHdPool = isMovie ? validAll.filter(isHd1080Plus) : [];
  const anyCachedAll = validAll.some(s => s.isCached);
  let basePool = (isMovie && movieHdPool.length > 0 && (!anyCachedAll || movieHdPool.some(s => s.isCached))) ? movieHdPool : validAll;
  if (basePool !== validAll && validAll.some(s => s.isFrench) && !basePool.some(s => s.isFrench)) {
    basePool = Array.from(new Set([...basePool, ...validAll.filter(s => s.isFrench)]));
  }

  // RÈGLE D'OR : Filtrage intelligent des flux compatibles dans le navigateur
  const isPlayableInBrowser = (s) => {
    // 1. Rejet strict des formats vidéo anciens non décodables nativement (AVI/XviD) si aucun transcodage actif
    if (s.isAvi && !s.isTranscoded && !enableAviTranscode) return false;

    // 2. Rejet des 4K AVI non décodables
    if (s.tierKey === '4k' && s.isAvi) return false;

    // 3. Rejet des Remux géants (>35 Go) injouables sur navigateur sans remux FFmpeg
    const isGiantRemux = Boolean(/\b(?:remux|bdremux|uhd[\s._-]*remux)\b/i.test(s.rawTitle || '') || (s.sizeBytes && s.sizeBytes > 35 * 1024 * 1024 * 1024));
    if (isGiantRemux && !enableAudioRemux) return false;

    return true;
  };

  const playablePool = basePool.filter(isPlayableInBrowser);
  // Le pool valide contient les flux lisibles sans JAMAIS sacrifier la VF
  let valid;
  if (playablePool.length === 0) {
    const nonHeavy = basePool.filter(s => !s.isDead && !s.isRemuxOrHeavyUnplayable);
    valid = nonHeavy.length > 0 ? nonHeavy : basePool.filter(s => !s.isDead);
  } else if (!preferVo && validAll.some(s => s.isFrench) && !playablePool.some(s => s.isFrench)) {
    // Si des flux VF existent mais ont été écartés, on les réintègre en évitant les remux géants si possible
    const frenchCandidates = basePool.filter(s => s.isFrench && !s.isDead && !s.isRemuxOrHeavyUnplayable);
    const fallbackFrench = frenchCandidates.length > 0 ? frenchCandidates : basePool.filter(s => s.isFrench && !s.isDead);
    valid = Array.from(new Set([...playablePool, ...fallbackFrench]));
  } else {
    valid = playablePool;
  }

  if (valid.length === 0) {
    return { streams: [], activeStream: null, hasTrueVf: false, allDownloading: false };
  }

  const scoreStream = (st) => {
    let score = 0;

    // 0. ÉLIMINATION RIGOUREUSE DES COPIES DE BASSE QUALITÉ (CAM, Telesync, Screener)
    if (st.isCamOrLowQuality) score -= 600000;
    // Pénalité pour les remux géants / TrueHD Atmos uniquement en web direct sans remux FFmpeg
    if (st.isRemuxOrHeavyUnplayable && !enableAudioRemux) score -= 400000;

    // 1. PRIORITÉ ABSOLUE : Flux déjà en cache (+100 000) vs Téléchargement (-500 000)
    // Garantit qu'un flux immédiatement lisible est TOUJOURS choisi avant un flux en attente
    if (st.isCached) score += 100000;
    if (st.isDownloading) score -= 500000;

    // 2. Qualité vidéo : 1080p / 4K fortement privilégiés (1080p minimum sur les films)
    if (st.tierKey === '1080p') score += 45000;
    else if (st.tierKey === '4k') score += ((st.isRemuxOrHeavyUnplayable && !enableAudioRemux) ? -60000 : 50000);
    else if (st.tierKey === '720p') score += isMovie ? -40000 : 10000;
    else score += isMovie ? -80000 : -5000;

    // 2b. Correspondance d'année de sortie (évite les remakes / spéciaux d'une autre décennie)
    if (releaseYear && Number.isFinite(Number(releaseYear))) {
      const targetY = Number(releaseYear);
      const nameOnly = `${st.filename || ''} ${String(st.rawTitle || '').split('\n')[0] || ''}`;
      const years = Array.from(nameOnly.matchAll(/\b(19\d{2}|20[0-3]\d)\b/g)).map(m => parseInt(m[1], 10));
      if (years.length > 0) {
        if (years.some(y => Math.abs(y - targetY) <= 1)) score += 25000;
        else score -= 80000;
      }
    }

    // 3. Audio compatible navigateur HTML5 (AAC / MP3 / Opus) vs codecs silencieux dans Chrome (AC3 / EAC3 / DTS / TrueHD)
    // Sans remux FFmpeg (ex: Netlify serverless), un flux AAC/Opus garantit 100% de son sur tout navigateur
    if (st.isWebAudioSafe && !st.hasUnsupportedAudio) {
      score += (!clientAc3 || !enableAudioRemux) ? 95000 : 45000;
    } else if (st.isWebAudioSafe) {
      score += (!clientAc3 || !enableAudioRemux) ? 65000 : 25000;
    } else if (st.hasUnsupportedAudio) {
      // Sur navigateur sans décodeur AC3 (Chrome/Brave) et sans remux serveur,
      // la piste AC3/DTS sort à 100% muette. Pénalité stricte (-280 000) pour qu'elle
      // ne puisse JAMAIS être sélectionnée par défaut devant un flux avec son audible !
      score -= (!clientAc3 && !enableAudioRemux) ? 280000 : 15000;
    }

    // 4. Langue préférée (VF par défaut, ou VO/VOSTFR si demandé)
    if (preferVo) {
      if (!st.isFrench) score += 130000;
      else score += 500;
    } else {
      if (st.isFrench) score += 130000;
      else if (st.isVostfr) score += 15000;
    }

    // 5. Source d'origine certifiée : BluRay / BDRip / WEB-DL garantissent une image propre
    if (st.isHighQualitySource) score += 18000;

    // 6. Doublage français de référence : VFF / TRUEFRENCH
    if (st.isPureFrench) score += 30000;
    if (st.isVffOrTrueFrench) score += 20000;
    // Une vraie release VF sans MULTI a une seule piste sonore -> son français garanti à 100% au lancement
    if (st.isFrench && !st.isMulti) score += 15000;
    if (st.isProper) score += 5000;
    if (st.isTrustedGroup) score += 8000;

    // 7. Codec et format vidéo : H.264 universellement compatible web vs H.265/HEVC (peut échouer sans extension)
    if (st.isH264) score += 12000;
    if (st.isH265) score -= 15000;
    if (st.isMp4) score += 3000;
    if (st.isAvi && !enableAviTranscode) score -= 400000;

    // 8. Poids adapté à la bande passante (sweet spot streaming 1.2 - 4.5 Go en 1080p)
    const gb = st.sizeBytes / (1024 * 1024 * 1024);
    if (st.tierKey === '1080p') {
      if (gb >= 1.2 && gb <= 4.5) score += 800;
      else if (gb >= 0.7 && gb < 1.2) score += 300;
      else if (gb > 18) score -= 1500;
    } else if (st.tierKey === '4k') {
      if (gb >= 4 && gb <= 14) score += 800;
      else if (gb > 25) score -= 2000;
    }

    // 9. Seeders
    score += Math.min(100, Math.round(st.seeds / 2));
    return score;
  };

  const scored = valid.map(s => ({ ...s, score: scoreStream(s) }));
  scored.sort((a, b) => b.score - a.score);

  const hasTrueVf = scored.some(s => s.isFrench);
  const anyCached = scored.some(s => s.isCached);
  const allDownloading = !anyCached && scored.every(s => s.isDownloading);

  // Détermination du meilleur flux actif (priorité absolue à la langue demandée : VF par défaut !)
  const matchesPrefLang = (s) => (preferVo ? !s.isFrench : s.isFrench);
  // Audio décodable par le client :
  // - Avec transcodeur FFmpeg (local) : tout est décodable via remux à la volée vers AAC
  // - Sur Safari / Edge / Smart TV (clientAc3 = true) : AC-3 / E-AC-3 sont décodés nativement
  // - Sur Chrome / Brave (clientAc3 = false) : SEUL le Web Audio (AAC / MP3 / Opus) est audible !
  const isAudioPlayable = (s) => enableAudioRemux || (clientAc3 ? (!s.isDtsOrTrueHdWithoutAac && !s.hasMultichannelSilence) : Boolean(s.isWebAudioSafe && !s.hasUnsupportedAudio));
  const audioPlayable = isAudioPlayable;

  let defaultActive = null;
  if (anyCached) {
    const cachedPreferred = (!enableAudioRemux)
      ? (
          // 1. Priorité absolue sur Netlify : flux en cache dans la langue demandée avec Web Audio 100% garanti (AAC/Opus) : 1080p puis 4K puis autre
          scored.find(s => s.isCached && matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '4k') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && s.isWebAudioSafe) ||
          // 2. Flux dans la langue demandée décodables par ce client (AC-3/DDP si clientAc3 est true, ex: Safari/Edge/Smart TV)
          scored.find(s => s.isCached && matchesPrefLang(s) && isAudioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && isAudioPlayable(s) && s.tierKey === '4k') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && isAudioPlayable(s)) ||
          // 3. Si AUCUN flux dans la langue demandée n'a de son décodable sur cet appareil (ex: Raiponce en AC3 sur Chrome sans transcodeur),
          // repli automatique vers le meilleur flux 1080p au son garanti (VOSTFR avec sous-titres FR automatiques) !
          // Ne JAMAIS servir un flux muet par défaut !
          scored.find(s => s.isCached && isAudioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && isAudioPlayable(s) && s.tierKey === '4k') ||
          scored.find(s => s.isCached && isAudioPlayable(s)) ||
          // 4. Repli ultime si aucun flux au son garanti n'existe nulle part
          scored.find(s => s.isCached && matchesPrefLang(s) && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && s.tierKey === '4k') ||
          scored.find(s => s.isCached && matchesPrefLang(s)) ||
          scored.find(s => s.isCached && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && s.tierKey === '4k') ||
          scored.find(s => s.isCached)
        )
      : (
          // Avec remux audio actif : 1080p est le format roi, même en AC3
          scored.find(s => s.isCached && matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && audioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '4k') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && audioPlayable(s) && s.tierKey === '4k') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && s.tierKey === '4k') ||
          scored.find(s => s.isCached && matchesPrefLang(s) && s.isWebAudioSafe) ||
          scored.find(s => s.isCached && matchesPrefLang(s) && audioPlayable(s)) ||
          scored.find(s => s.isCached && matchesPrefLang(s)) ||
          scored.find(s => s.isCached && s.isWebAudioSafe && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && audioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && s.tierKey === '1080p') ||
          scored.find(s => s.isCached && s.isWebAudioSafe && s.tierKey === '4k') ||
          scored.find(s => s.isCached && audioPlayable(s) && s.tierKey === '4k') ||
          scored.find(s => s.isCached && s.tierKey === '4k') ||
          scored.find(s => s.isCached && audioPlayable(s)) ||
          scored.find(s => s.isCached)
        );
    defaultActive = cachedPreferred || scored[0];
  } else {
    defaultActive = (!enableAudioRemux)
      ? (
          scored.find(s => matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '1080p') ||
          scored.find(s => matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '4k') ||
          scored.find(s => matchesPrefLang(s) && s.isWebAudioSafe) ||
          scored.find(s => matchesPrefLang(s) && isAudioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => matchesPrefLang(s) && isAudioPlayable(s) && s.tierKey === '4k') ||
          scored.find(s => matchesPrefLang(s) && isAudioPlayable(s)) ||
          scored.find(s => isAudioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => isAudioPlayable(s) && s.tierKey === '4k') ||
          scored.find(s => isAudioPlayable(s)) ||
          scored.find(s => matchesPrefLang(s)) ||
          scored[0]
        )
      : (
          scored.find(s => matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '1080p') ||
          scored.find(s => matchesPrefLang(s) && audioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => matchesPrefLang(s) && s.tierKey === '1080p') ||
          scored.find(s => matchesPrefLang(s) && s.isWebAudioSafe && s.tierKey === '4k') ||
          scored.find(s => matchesPrefLang(s) && audioPlayable(s) && s.tierKey === '4k') ||
          scored.find(s => matchesPrefLang(s) && s.tierKey === '4k') ||
          scored.find(s => matchesPrefLang(s) && s.isWebAudioSafe) ||
          scored.find(s => matchesPrefLang(s) && audioPlayable(s)) ||
          scored.find(s => matchesPrefLang(s)) ||
          scored.find(s => s.isWebAudioSafe && s.tierKey === '1080p') ||
          scored.find(s => audioPlayable(s) && s.tierKey === '1080p') ||
          scored.find(s => s.tierKey === '1080p') ||
          scored.find(s => s.isWebAudioSafe && s.tierKey === '4k') ||
          scored.find(s => s.tierKey === '4k') ||
          scored.find(s => s.isWebAudioSafe) ||
          scored[0]
        );
  }

  // Sélection intelligente par palier de qualité (4K, 1080p, 720p) et langue (VF / VO)
  // Évite les doublons identiques et garantit des boutons de qualité clairs et fonctionnels dans le lecteur
  const selectedList = [];
  const seenKeys = new Set();
  const seenIds = new Set();

  if (defaultActive) {
    const activeKey = `${defaultActive.tierKey}:${defaultActive.isFrench ? 'vf' : (defaultActive.isVostfr ? 'vostfr' : 'vo')}`;
    seenKeys.add(activeKey);
    seenIds.add(defaultActive.id);
    selectedList.push(defaultActive);
  }

  const ensureLangSlot = (predicate) => {
    if (selectedList.some(predicate)) return;
    const candidate =
      scored.find(s => !seenIds.has(s.id) && predicate(s) && s.isCached && s.tierKey === '1080p') ||
      scored.find(s => !seenIds.has(s.id) && predicate(s) && s.isCached && s.tierKey === '4k') ||
      scored.find(s => !seenIds.has(s.id) && predicate(s) && s.isCached) ||
      scored.find(s => !seenIds.has(s.id) && predicate(s));
    if (candidate) {
      const key = `${candidate.tierKey}:${candidate.isFrench ? 'vf' : (candidate.isVostfr ? 'vostfr' : 'vo')}`;
      seenKeys.add(key);
      seenIds.add(candidate.id);
      selectedList.push(candidate);
    }
  };
  ensureLangSlot(s => s.isFrench);
  ensureLangSlot(s => !s.isFrench);

  // Garantie audio universelle : si la VF est présente, s'assurer qu'au moins une version avec son web garanti (AAC/MP3)
  // ET une version multicanal Dolby HD (si présente) sont incluses dans les choix
  if (hasTrueVf) {
    const ensureVfAudioChoice = (wantWebAudio) => {
      if (selectedList.some(s => s.isFrench && Boolean(s.isWebAudioSafe) === wantWebAudio)) return;
      const cand =
        scored.find(s => !seenIds.has(s.id) && s.isFrench && Boolean(s.isWebAudioSafe) === wantWebAudio && s.isCached && s.tierKey === '1080p') ||
        scored.find(s => !seenIds.has(s.id) && s.isFrench && Boolean(s.isWebAudioSafe) === wantWebAudio && s.isCached) ||
        scored.find(s => !seenIds.has(s.id) && s.isFrench && Boolean(s.isWebAudioSafe) === wantWebAudio);
      if (cand) {
        const key = `${cand.tierKey}:${cand.isFrench ? 'vf' : 'vo'}:${cand.isWebAudioSafe ? 'aac' : 'other'}`;
        seenKeys.add(key);
        seenIds.add(cand.id);
        selectedList.push(cand);
      }
    };
    ensureVfAudioChoice(true);  // Version avec son web 100% garanti (AAC/MP3)
    ensureVfAudioChoice(false); // Version Dolby/HD (si présente)
  }

  // 1er passage : Meilleur flux pour chaque combinaison distincte (résolution + langue + audio)
  for (const s of scored) {
    if (selectedList.length >= 20) break;
    if (seenIds.has(s.id)) continue;
    const key = `${s.tierKey}:${s.isFrench ? 'vf' : (s.isVostfr ? 'vostfr' : 'vo')}:${s.isWebAudioSafe ? 'aac' : 'other'}`;
    if (!seenKeys.has(key)) {
      seenKeys.add(key);
      seenIds.add(s.id);
      selectedList.push(s);
    }
  }

  // 2e passage : Alternatives restantes pour atteindre au moins 10 choix si disponibles
  for (const s of scored) {
    if (selectedList.length >= 12) break;
    if (seenIds.has(s.id)) continue;
    seenIds.add(s.id);
    selectedList.push(s);
  }

  // Tri propre : Flux en cache D'ABORD, puis 4K -> 1080p -> 720p, puis VF avant VO
  const tierOrder = { '4k': 0, '1080p': 1, '720p': 2, '480p': 3 };
  selectedList.sort((a, b) => {
    if (a.isCached !== b.isCached) return a.isCached ? -1 : 1;
    const ta = tierOrder[a.tierKey] ?? 9;
    const tb = tierOrder[b.tierKey] ?? 9;
    if (ta !== tb) return ta - tb;
    if (a.isFrench !== b.isFrench) return a.isFrench ? -1 : 1;
    return b.score - a.score;
  });

  // Détection des doublons de labels de base pour enrichir le libellé avec l'info audio (AAC vs Dolby)
  const baseCounts = new Map();
  selectedList.forEach(s => {
    const base = `${s.quality} · ${s.isFrench ? 'VF' : (s.isVostfr ? 'VOSTFR' : 'VO')}`;
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  });

  // Ajout des libellés de qualité et routage transcodage AVI si nécessaire
  const formattedStreams = selectedList.map(s => {
    const base = `${s.quality} · ${s.isFrench ? 'VF' : (s.isVostfr ? 'VOSTFR' : 'VO')}`;
    let qLabel = base;
    if ((baseCounts.get(base) || 0) > 1) {
      if (/ddp|eac3|ac3|atmos|truehd|dts/i.test(`${s.filename} ${s.rawTitle}`)) {
        qLabel += ' (Dolby)';
      } else if (!s.isWebAudioSafe) {
        qLabel += ' (Option 2)';
      }
    }

    const canTranscodeAvi = Boolean(s.isAvi && enableAviTranscode);
    const audioLangParam = s.isFrench ? 'vf' : 'vo';
    const shouldAudioRemux = Boolean(!s.isAvi && enableAudioRemux && (s.hasUnsupportedAudio || !s.isWebAudioSafe || s.isMulti));

    let streamPlaybackUrl = s.url;
    let isTranscoded = false;
    let audioRemuxed = false;

    if (canTranscodeAvi && s.url && s.url.startsWith('http')) {
      streamPlaybackUrl = `/api/video-stream?url=${encodeURIComponent(s.url)}`;
      isTranscoded = true;
    } else if (shouldAudioRemux && s.url && s.url.startsWith('http')) {
      streamPlaybackUrl = `/api/video-stream?audio=aac&lang=${audioLangParam}&url=${encodeURIComponent(s.url)}`;
      isTranscoded = true;
      audioRemuxed = true;
    }

    return {
      ...s,
      url: streamPlaybackUrl,
      originalUrl: s.url,
      isTranscoded,
      audioRemuxed,
      needsAudioRemux: shouldAudioRemux,
      isWebAudioSafe: audioRemuxed ? true : s.isWebAudioSafe,
      hasUnsupportedAudio: audioRemuxed ? false : s.hasUnsupportedAudio,
      qualityLabel: qLabel
    };
  });

  const activeFormatted = defaultActive ? (formattedStreams.find(s => s.id === defaultActive.id) || formattedStreams[0]) : null;

  return {
    streams: formattedStreams,
    activeStream: activeFormatted,
    hasTrueVf,
    allDownloading,
    anyCached
  };
}

/**
 * Tente de réparer un flux Torrentio/TorBox dont le torrent_id est orphelin/expiré en l'attachant au compte TorBox
 */
async function autoRepairTorboxTorrent(torrentioUrl, token) {
  if (!torrentioUrl || !token) return null;
  const match = torrentioUrl.match(/\/resolve\/torbox\/[^/]+\/([a-fA-F0-9]{40})(?:\/([^/]+)\/(\d+))?/i);
  if (!match) return null;
  const hash = match[1];
  let fileIndex = match[3] && match[3] !== 'undefined' ? parseInt(match[3], 10) : null;

  try {
    const form = new FormData();
    form.append('magnet', `magnet:?xt=urn:btih:${hash}`);
    const res = await fetch('https://api.torbox.app/v1/api/torrents/createtorrent', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(3500)
    });
    if (!res.ok) return null;
    const data = await res.json();
    const newTorrentId = data.data?.torrent_id;
    if (!newTorrentId) return null;

    // Toujours s'assurer de sélectionner le fichier vidéo principal (et non un sous-titre .srt ou .nfo)
    try {
      const listRes = await fetch(`https://api.torbox.app/v1/api/torrents/mylist?id=${newTorrentId}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000)
      });
      if (listRes.ok) {
        const listData = await listRes.json();
        const files = listData.data?.files || [];
        if (Array.isArray(files) && files.length > 0) {
          const videoFiles = files.filter(f => {
            const name = (f.name || f.short_name || '').toLowerCase();
            const mime = (f.mimetype || '').toLowerCase();
            return mime.startsWith('video/') || /\.(?:mkv|mp4|avi|mov|webm|m4v|ts)$/i.test(name);
          });
          const candidates = videoFiles.length > 0 ? videoFiles : files;
          candidates.sort((a, b) => (b.size || 0) - (a.size || 0));
          if (candidates[0]?.id !== undefined) {
            fileIndex = candidates[0].id;
          }
        }
      }
    } catch {
      // Conserver fileIndex existant
    }

    if (fileIndex === null || isNaN(fileIndex)) fileIndex = 0;

    const dlUrl = `https://api.torbox.app/v1/api/torrents/requestdl?token=${encodeURIComponent(token)}&torrent_id=${newTorrentId}&file_id=${fileIndex}&redirect=true`;
    const head = await fetch(dlUrl, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(3500)
    });
    if (head.status >= 300 && head.status < 400 && head.headers.get('location')) {
      const loc = head.headers.get('location');
      return (await normalizeTrustedRedirectUrl(loc)) || dlUrl;
    }
    if (head.status === 200) {
      return dlUrl;
    }
  } catch (err) {
    console.warn('[Altyflix Stream Resolver] Échec auto-repair TorBox :', err.message);
  }
  return null;
}

/**
 * Vérifie le statut réel d'un lien Torrentio de débridage (détection directe sans CORS)
 */
async function checkStreamStatus(streamUrl, knownFilename = '', { enableAviTranscode = true, token = '' } = {}) {
  const safeStreamUrl = normalizeAllowedUrl(streamUrl);
  if (!safeStreamUrl) {
    return { success: false, status: 'error', isDead: true, statusCode: 400, error: 'Hôte non autorisé pour la vérification.' };
  }

  const isLegacyContainerExt = (str) => /\.(?:avi|wmv|flv|vob|mpe?g|divx)(?:["';?\s]|$)/i.test(String(str || ''));
  const isLegacyContainerMime = (ct) => /msvideo|avi|x-ms-wmv|video\/mpeg|x-flv/i.test(String(ct || ''));

  try {
    const res = await fetch(safeStreamUrl, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(4500)
    });

    const location = res.headers.get('location') || '';

    // Si redirection 301 / 302 / 307 / 308
    if (res.status >= 300 && res.status < 400 && location) {
      let resolvedLocation;
      try {
        resolvedLocation = await normalizeTrustedRedirectUrl(new URL(location, safeStreamUrl).toString());
      } catch {
        return { success: false, status: 'error', isDead: true, statusCode: 502, error: 'Redirection invalide.' };
      }

      if (!resolvedLocation) {
        return { success: false, status: 'error', isDead: true, statusCode: 403, error: 'Hôte de redirection non autorisé.' };
      }

      if (isDownloadingUrl(resolvedLocation)) {
        console.log(`[Altyflix Stream Poll] Flux en cours de téléchargement (${resolvedLocation.split('?')[0]})`);
        return {
          success: true,
          status: 'downloading',
          ready: false,
          message: 'Préparation du flux vidéo haute définition...'
        };
      }

      // Inspection multi-sauts (Torrentio -> api.torbox.app 307 -> CDN) pour détecter les conteneurs non HTML5 (.avi/.wmv/.mpg/.flv)
      let isAvi = isLegacyContainerExt(resolvedLocation) || isLegacyContainerExt(knownFilename);
      const isModernKnownContainer = /\.(mp4|mkv|webm|m4v|mov)(?:["';?\s]|$)/i.test(knownFilename || resolvedLocation);
      if (!isAvi && !isModernKnownContainer) {
        try {
          let probeUrl = resolvedLocation;
          for (let hop = 0; hop < 3; hop++) {
            const safeProbe = await normalizeTrustedRedirectUrl(probeUrl);
            if (!safeProbe) break;
            const headTarget = await fetch(safeProbe, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(4000) });
            const nextLoc = headTarget.headers.get('location') || '';
            if (headTarget.status >= 300 && headTarget.status < 400 && nextLoc) {
              try { await headTarget.body?.cancel(); } catch {}
              const resolvedNext = await normalizeTrustedRedirectUrl(new URL(nextLoc, safeProbe).toString());
              if (!resolvedNext) {
                return { success: false, status: 'error', isDead: true, statusCode: 403, error: 'Hôte de redirection non autorisé.' };
              }
              if (isDownloadingUrl(resolvedNext)) {
                return {
                  success: true,
                  status: 'downloading',
                  ready: false,
                  message: 'Préparation du flux vidéo haute définition...'
                };
              }
              probeUrl = resolvedNext;
              resolvedLocation = resolvedNext;
              if (isLegacyContainerExt(resolvedNext)) { isAvi = true; break; }
              continue;
            }
            const cType = (headTarget.headers.get('content-type') || '').toLowerCase();
            const cDisp = (headTarget.headers.get('content-disposition') || '').toLowerCase();
            try { await headTarget.body?.cancel(); } catch {}
            if (headTarget.status >= 400) {
              // Tentative de réparation automatique si TorBox a renvoyé 500 sur un torrent_id orphelin
              if (token && safeStreamUrl.includes('/resolve/torbox/')) {
                const repaired = await autoRepairTorboxTorrent(safeStreamUrl, token);
                if (repaired) {
                  let isAviRep = isLegacyContainerExt(repaired) || isLegacyContainerExt(knownFilename);
                  if (!isAviRep) {
                    try {
                      const probeRep = await fetch(repaired, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(3000) });
                      const cType = (probeRep.headers.get('content-type') || '').toLowerCase();
                      const cDisp = (probeRep.headers.get('content-disposition') || '').toLowerCase();
                      try { await probeRep.body?.cancel(); } catch {}
                      if (isLegacyContainerMime(cType) || isLegacyContainerExt(cDisp)) {
                        isAviRep = true;
                      }
                    } catch {}
                  }
                  const canTranscodeRep = Boolean(isAviRep && enableAviTranscode);
                  const effectiveUrlRep = canTranscodeRep ? `/api/video-stream?url=${encodeURIComponent(repaired)}` : repaired;
                  return {
                    success: true,
                    status: 'ready',
                    ready: true,
                    isAvi: isAviRep,
                    isTranscoded: canTranscodeRep,
                    playbackUrl: effectiveUrlRep,
                    directUrl: repaired
                  };
                }
              }
              return {
                success: false,
                status: 'error',
                isDead: true,
                statusCode: headTarget.status <= 599 ? headTarget.status : 502,
                error: 'Flux indisponible.'
              };
            }
            if (isLegacyContainerMime(cType) || isLegacyContainerExt(cDisp)) {
              isAvi = true;
            }
            break;
          }
        } catch {}
      }

      console.log(`[Altyflix Stream Poll] Flux prêt ! Redirection vers : ${resolvedLocation.split('?')[0]}${isAvi ? ' [Transcodage AVI->MP4 requis]' : ''}`);
      const canTranscodeAvi = Boolean(isAvi && enableAviTranscode);
      const effectivePlaybackUrl = canTranscodeAvi ? `/api/video-stream?url=${encodeURIComponent(resolvedLocation)}` : resolvedLocation;

      return {
        success: true,
        status: 'ready',
        ready: true,
        isAvi,
        isTranscoded: canTranscodeAvi,
        playbackUrl: effectivePlaybackUrl,
        directUrl: resolvedLocation
      };
    }

    // Réponse directe 200 OK
    if (res.status === 200) {
      if (isDownloadingUrl(safeStreamUrl)) {
        return {
          success: true,
          status: 'downloading',
          ready: false,
          message: 'Préparation du flux vidéo haute définition...'
        };
      }

      const cType = (res.headers.get('content-type') || '').toLowerCase();
      const cDisp = (res.headers.get('content-disposition') || '').toLowerCase();
      const isAvi = isLegacyContainerExt(safeStreamUrl) || isLegacyContainerExt(knownFilename) || isLegacyContainerExt(cDisp) || isLegacyContainerMime(cType);
      const canTranscodeAvi = Boolean(isAvi && enableAviTranscode);
      const effectivePlaybackUrl = canTranscodeAvi ? `/api/video-stream?url=${encodeURIComponent(safeStreamUrl)}` : safeStreamUrl;

      return {
        success: true,
        status: 'ready',
        ready: true,
        isAvi,
        isTranscoded: canTranscodeAvi,
        playbackUrl: effectivePlaybackUrl,
        directUrl: safeStreamUrl
      };
    }

    // Erreur HTTP directe sur la cible
    if (token && safeStreamUrl.includes('/resolve/torbox/')) {
      const repaired = await autoRepairTorboxTorrent(safeStreamUrl, token);
      if (repaired) {
        let isAviRep = isLegacyContainerExt(repaired) || isLegacyContainerExt(knownFilename);
        if (!isAviRep) {
          try {
            const probeRep = await fetch(repaired, { method: 'HEAD', redirect: 'follow', signal: AbortSignal.timeout(3000) });
            const cType = (probeRep.headers.get('content-type') || '').toLowerCase();
            const cDisp = (probeRep.headers.get('content-disposition') || '').toLowerCase();
            try { await probeRep.body?.cancel(); } catch {}
            if (isLegacyContainerMime(cType) || isLegacyContainerExt(cDisp)) {
              isAviRep = true;
            }
          } catch {}
        }
        const canTranscodeRep = Boolean(isAviRep && enableAviTranscode);
        const effectiveUrlRep = canTranscodeRep ? `/api/video-stream?url=${encodeURIComponent(repaired)}` : repaired;
        return {
          success: true,
          status: 'ready',
          ready: true,
          isAvi: isAviRep,
          isTranscoded: canTranscodeRep,
          playbackUrl: effectiveUrlRep,
          directUrl: repaired
        };
      }
    }

    return {
      success: false,
      status: 'error',
      isDead: true,
      statusCode: res.status >= 400 && res.status <= 599 ? res.status : 502,
      error: 'Flux temporairement indisponible.'
    };
  } catch (err) {
    console.error('[Altyflix Stream Poll] Erreur de vérification :', err.message);
    return {
      success: false,
      status: 'error',
      statusCode: 502,
      error: 'Délai d\'attente dépassé lors de la vérification du flux.'
    };
  }
}

/**
 * Recherche directement dans la bibliothèque personnelle Torbox de l'utilisateur
 * (ex: torrents ajoutés manuellement, Chouchou)
 */
async function findStreamsInTorboxLibrary({ title, titleVariants = [], type, season = 1, episode = 1, torboxToken }) {
  if (!torboxToken || !title) return [];
  try {
    let torrents = null;
    const mylistKey = sha256Short(torboxToken);
    const cachedMylist = torboxMylistCache.get(mylistKey);
    if (cachedMylist) {
      torrents = cachedMylist;
    } else {
      const res = await fetch('https://api.torbox.app/v1/api/torrents/mylist', {
        headers: { 'Authorization': `Bearer ${torboxToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5000)
      });
      if (!res.ok) return [];
      const json = await res.json();
      torrents = Array.isArray(json?.data) ? json.data : [];
      torboxMylistCache.set(mylistKey, torrents, TORBOX_MYLIST_TTL_MS);
    }
    if (!torrents || torrents.length === 0) return [];

    const norm = str => (str || '')
      .toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, ' ')
      .trim();

    const allTitles = Array.from(new Set([title, ...(Array.isArray(titleVariants) ? titleVariants : [titleVariants])].filter(Boolean)));
    const searchVariants = allTitles.map(t => norm(t).split(/\s+/).filter(w => w.length > 2)).filter(words => words.length > 0);
    if (searchVariants.length === 0) return [];
    const videoExts = ['.mp4', '.mkv', '.avi', '.mov', '.webm', '.ts', '.m4v'];
    const episodePattern = /\b(?:s\d{1,2}e\d{1,2}|\d{1,2}x\d{2}|saison\s*\d+|season\s*\d+|integrale?|complete\s*series)\b/i;
    const candidateFiles = [];

    for (const t of torrents) {
      if (!t.download_present && t.download_state !== 'completed') continue;
      const tNorm = norm(t.name);
      const isTitleMatch = searchVariants.some(words => words.every(w => tNorm.includes(w)));
      if (!isTitleMatch) continue;
      // Pour un film, ignorer les torrents de séries TV (ex: S01E01 / Intégrale / Saison)
      if (type === 'movie' && episodePattern.test(t.name || '')) continue;

      const files = Array.isArray(t.files) ? t.files : [];
      for (const f of files) {
        const fName = f.short_name || f.name || '';
        const isVideo = videoExts.some(ext => fName.toLowerCase().endsWith(ext));
        if (!isVideo) continue;

        if (type === 'tv') {
          const epRegex = new RegExp(`(?:^|[^a-z0-9])(?:s0?${season}e0?${episode}|${season}x0?${episode}|ep\\.?\\s*0?${episode})(?!\\d)`, 'i');
          if (!epRegex.test(fName) && !epRegex.test(t.name)) continue;
        } else if (episodePattern.test(fName)) {
          continue;
        }

        const fStr = `${t.name || ''} ${fName}`.toLowerCase();
        // Éliminer d'office les fichiers avec codec audio propriétaire inaudible (Dolby Atmos, TrueHD, DTS, DDP, AC3)
        const hasBadAudio = /(?:\bdd\+(?![a-z])|\b(?:ac3|ac-3|e-?ac-?3|eac3|ddp|dts(?:-?hd)?|dts-?x|truehd|atmos|lpcm)\b)/i.test(fStr);
        if (hasBadAudio) continue;

        // Éliminer les 4K non MP4 / non AV1 et les MKV HEVC qui crashent le navigateur
        const is4k = /\b(?:4k|2160p|uhd)\b/i.test(fStr);
        const isMp4 = fName.toLowerCase().endsWith('.mp4');
        const isAv1 = /\b(?:av1|d?av1nci)\b/i.test(fStr);
        if (is4k && !isMp4 && !isAv1) continue;
        const isMkv = fName.toLowerCase().endsWith('.mkv');
        const isHevc = /\b(?:hevc|x265|h\.?265|10bit)\b/i.test(fStr);
        if (isMkv && isHevc && !isAv1) continue;

        candidateFiles.push({ torrent: t, file: f, fName, size: Number(f.size) || 0 });
      }
    }

    // Limiter aux 3 meilleurs fichiers (privilégier l'audio web AAC/Opus, 1080p et taille équilibrée) et résoudre requestdl EN PARALLÈLE (< 300ms au lieu de 15s)
    const candidateScore = (item) => {
      let sc = 0;
      const str = `${item.torrent?.name || ''} ${item.fName || ''}`.toLowerCase();
      if (/\b(?:aac|mp3|opus|flac)\b/i.test(str)) sc += 50000;
      if (/(?:\bdd\+(?![a-z])|\b(?:ac3|ac-3|e-?ac-?3|eac3|ddp|dts|truehd|atmos)\b)/i.test(str) && !/\b(?:aac|mp3|opus|flac)\b/i.test(str)) sc -= 40000;
      if (/\b1080p\b/i.test(str)) sc += 30000;
      else if (/\b(?:4k|2160p|uhd)\b/i.test(str)) sc += 25000;
      else if (/\b720p\b/i.test(str)) sc += 10000;
      const gb = item.size / (1024 * 1024 * 1024);
      if (gb >= 1.2 && gb <= 6.0) sc += 15000;
      else if (gb > 25) sc -= 20000;
      return sc;
    };
    candidateFiles.sort((a, b) => candidateScore(b) - candidateScore(a));
    const topCandidates = candidateFiles.slice(0, 3);

    const resolved = await Promise.all(
      topCandidates.map(async ({ torrent: t, file: f, fName, size }) => {
        try {
          const dlQuery = new URLSearchParams({
            token: String(torboxToken),
            torrent_id: String(t.id),
            file_id: String(f.id)
          });
          const dlRes = await fetch(`https://api.torbox.app/v1/api/torrents/requestdl?${dlQuery.toString()}`, {
            redirect: 'error',
            signal: AbortSignal.timeout(4500)
          });
          if (dlRes.ok) {
            const dlData = await dlRes.json();
            const safeDlUrl = dlData?.success ? normalizeAllowedUrl(dlData.data) : null;
            if (safeDlUrl) {
              const sizeGb = size ? (size / (1024 * 1024 * 1024)).toFixed(2) + ' GB' : '';
              const metaStr = `${t.name || ''} ${fName}`.replace(/_/g, ' ');
              const inferredRes = /\b(?:2160p|4k|uhd)\b/i.test(metaStr) ? '4K'
                : /\b1080p\b/i.test(metaStr) ? '1080p'
                : /\b720p\b/i.test(metaStr) ? '720p'
                : /\b(?:480p|dvdrip|xvid|divx)\b/i.test(metaStr) ? '480p'
                : '';
              const hasFr = /\b(french|truefrench|vff|vfq|vf|vf2|audio\.fr|vf\.hd|fr-en|multi)\b/i.test(metaStr);
              return {
                name: `[TB+] Torbox Cloud${inferredRes ? `\n${inferredRes}` : ''}`,
                title: `${t.name || fName}\n${fName}\n👤 1 💾 ${sizeGb} ⚙️ Ma Bibliothèque TorBox${hasFr ? '\n🇫🇷' : ''}`,
                url: safeDlUrl,
                isTorboxLibrary: true
              };
            }
          }
        } catch (dlErr) {
          console.warn('[Altyflix Torbox Library] Erreur requestdl :', dlErr.message);
        }
        return null;
      })
    );

    return resolved.filter(Boolean);
  } catch (err) {
    console.warn('[Altyflix Torbox Library] Erreur inspection mylist :', err.message);
    return [];
  }
}

/**
 * Résout les flux de streaming pour un contenu donné côté serveur
 */
async function resolveStreamsServer({
  id,
  imdbId: initialImdbId,
  type = 'movie',
  season = 1,
  episode = 1,
  lang = 'vf',
  title = '',
  userProvider = null,
  userToken = null,
  userFrenchioUrl = null,
  enableAudioRemux = false,
  enableAviTranscode = enableAudioRemux,
  videoStreamBaseUrl = '',
  tmdbApiKey = null,
  clientAc3 = true
}) {
  const isTv = type === 'tv';
  const streamBase = String(videoStreamBaseUrl || '').trim().replace(/\/+$/, '');
  const normalizedLang = String(lang || 'vf').toLowerCase() === 'vo' || String(lang || 'vf').toLowerCase() === 'vostfr' ? 'vo' : 'vf';
  const rawProvider = ((userProvider && userProvider.trim()) || process.env.DEBRID_PROVIDER || 'torbox').toLowerCase();
  const provider = ALLOWED_PROVIDERS.has(rawProvider) ? rawProvider : 'torbox';
  const token = (userToken && userToken.trim()) || process.env.DEBRID_TOKEN || process.env.TORBOX_TOKEN || '';
  const safeId = positiveInteger(id) ? String(id) : '';
  const safeSeason = positiveInteger(season, 10000) ? Number(season) : 1;
  const safeEpisode = positiveInteger(episode, 10000) ? Number(episode) : 1;
  season = safeSeason;
  episode = safeEpisode;

  if (!token) {
    console.warn('[Altyflix Stream Resolver] Aucun jeton de débridage disponible côté serveur ou utilisateur.');
    return {
      success: false,
      reason: 'NO_TOKEN',
      status: 'no_token',
      message: 'Service de diffusion non configuré.',
      streams: []
    };
  }

  // Résolution IMDb si absent (multi-tentatives sécurisées via tmdbUrl)
  let imdbId = (typeof initialImdbId === 'string' && /^tt\d{5,10}$/.test(initialImdbId.trim())) ? initialImdbId.trim() : null;
  if (!imdbId && typeof id === 'string' && /^tt\d{5,10}$/.test(id.trim())) {
    imdbId = id.trim();
  }
  let cleanTitle = (title || '').trim();
  const tmdbKey = (tmdbApiKey && String(tmdbApiKey).trim()) || process.env.TMDB_API_KEY || '';

  const finalizeStreamUrl = (s) => {
    if (!s) return s;
    const rawDirect = s.directUrl || s.originalUrl || s.url;
    const audioLangParam = s.isFrench ? 'vf' : 'vo';
    if (s.isAvi && enableAviTranscode && rawDirect) {
      if (s.url && s.url.startsWith('/api/video-stream')) {
        let updated = s.url.includes('lang=') ? s.url : `${s.url}&lang=${audioLangParam}`;
        if (!updated.includes('transcode=')) updated = `${updated}&transcode=1`;
        return streamBase ? { ...s, url: `${streamBase}${updated}`, isTranscoded: true } : { ...s, url: updated, isTranscoded: true };
      }
      if (rawDirect.startsWith('http')) {
        return { ...s, url: `${streamBase}/api/video-stream?transcode=1&lang=${audioLangParam}&url=${encodeURIComponent(rawDirect)}`, isTranscoded: true };
      }
    }
    if (!s.isAvi && enableAudioRemux && (s.needsAudioRemux || s.audioRemuxed || s.hasUnsupportedAudio || !s.isWebAudioSafe || s.isMulti) && (s.verifiedReady || s.isCached || !s.isDownloading)) {
      if (typeof s.url === 'string' && s.url.includes('/api/video-stream')) {
        const finalUrl = (streamBase && s.url.startsWith('/api/')) ? `${streamBase}${s.url}` : s.url;
        return { ...s, url: finalUrl, isTranscoded: true, audioRemuxed: true, isWebAudioSafe: true, hasUnsupportedAudio: false };
      }
      const remuxTarget = (typeof s.url === 'string' && s.url.startsWith('http')) ? s.url : rawDirect;
      if (typeof remuxTarget === 'string' && remuxTarget.startsWith('http')) {
        return {
          ...s,
          url: `${streamBase}/api/video-stream?audio=aac&lang=${audioLangParam}&url=${encodeURIComponent(remuxTarget)}`,
          directUrl: s.directUrl || remuxTarget,
          isTranscoded: true,
          audioRemuxed: true,
          isWebAudioSafe: true,
          hasUnsupportedAudio: false
        };
      }
    }
    return s;
  };

  let isFrenchOriginal = false;
  let originalTitle = '';
  let cinemetaTitle = '';
  let releaseYear = null;

  if (safeId && tmdbKey) {
    try {
      const detailUrl = tmdbUrl(isTv ? `tv/${safeId}/external_ids` : `movie/${safeId}/external_ids`, {}, tmdbKey);
      const tmdbRes = await fetch(detailUrl, { redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (tmdbRes.ok) {
        const tmdbData = await tmdbRes.json();
        if (!imdbId && /^tt\d{5,10}$/.test(String(tmdbData.imdb_id || ''))) imdbId = tmdbData.imdb_id;
      }
    } catch (e) {
      console.warn('[Altyflix Stream Resolver] Échec de récupération de l\'identifiant IMDb direct :', e.message);
    }
  }

  // Fallback de recherche IMDb et titre via Cinemeta si présent
  if (imdbId) {
    try {
      const cinemetaUrl = `https://v3-cinemeta.strem.io/meta/${isTv ? 'series' : 'movie'}/${imdbId}.json`;
      const cRes = await fetch(cinemetaUrl, { redirect: 'error', signal: AbortSignal.timeout(3000) });
      if (cRes.ok) {
        const cData = await cRes.json();
        const foundName = cData?.meta?.name;
        if (foundName && typeof foundName === 'string') {
          cinemetaTitle = foundName.trim();
          if (!cleanTitle) {
            cleanTitle = cinemetaTitle;
            console.log(`[Altyflix Stream Resolver] Titre résolu via Cinemeta : "${cleanTitle}" pour ${imdbId}`);
          }
        }
      }
    } catch {
      // ignore
    }
  }

  if (safeId && tmdbKey) {
    try {
      const baseDetailUrl = tmdbUrl(isTv ? `tv/${safeId}` : `movie/${safeId}`, { language: 'fr-FR' }, tmdbKey);
      const baseRes = await fetch(baseDetailUrl, { redirect: 'error', signal: AbortSignal.timeout(4000) });
      if (baseRes.ok) {
        const baseData = await baseRes.json();
        const candidateImdb = baseData.imdb_id || baseData.external_ids?.imdb_id;
        if (!imdbId && /^tt\d{5,10}$/.test(String(candidateImdb || ''))) imdbId = candidateImdb;
        if (!cleanTitle) cleanTitle = baseData.title || baseData.name || baseData.original_title || baseData.original_name || '';
        originalTitle = baseData.original_title || baseData.original_name || '';
        if (baseData.original_language === 'fr') isFrenchOriginal = true;
        const rawDate = baseData.first_air_date || baseData.release_date || '';
        if (/^\d{4}/.test(rawDate)) releaseYear = parseInt(rawDate.slice(0, 4), 10);

        // Fallback Cinemeta (couverture 100% TMDB via le catalogue Stremio)
        if (!imdbId) {
          const searchCandidates = [cleanTitle, originalTitle, cleanTitle.replace(/[:\-–—].*$/, '').trim()].filter(Boolean);
          for (const sTitle of searchCandidates) {
            try {
              const cinemetaUrl = `https://v3-cinemeta.strem.io/catalog/${isTv ? 'series' : 'movie'}/top/search=${encodeURIComponent(sTitle)}.json`;
              const cRes = await fetch(cinemetaUrl, { redirect: 'error', signal: AbortSignal.timeout(3500) });
              if (cRes.ok) {
                const cData = await cRes.json();
                const cid = cData?.metas?.[0]?.id;
                if (cid && /^tt\d{5,10}$/.test(cid)) {
                  imdbId = cid;
                  cinemetaTitle = cData?.metas?.[0]?.name || '';
                  console.log(`[Altyflix Stream Resolver] IMDb ID identifié via Cinemeta : ${imdbId} pour "${sTitle}"`);
                  break;
                }
              }
            } catch { /* continue */ }
          }
        }
      }
    } catch (e) {
      console.warn('[Altyflix Stream Resolver] Erreur de recherche IMDb étendue :', e.message);
    }
  }

  // Détection film français si imdbId présent mais TMDB safeId absent
  if (!isFrenchOriginal && imdbId && tmdbKey) {
    try {
      const findUrl = tmdbUrl(`find/${imdbId}`, { external_source: 'imdb_id' }, tmdbKey);
      const findRes = await fetch(findUrl, { redirect: 'error', signal: AbortSignal.timeout(3000) });
      if (findRes.ok) {
        const findData = await findRes.json();
        const item = findData?.movie_results?.[0] || findData?.tv_results?.[0];
        if (item) {
          if (item.original_language === 'fr') isFrenchOriginal = true;
          if (!originalTitle) originalTitle = item.original_title || item.original_name || '';
          if (!cleanTitle) cleanTitle = item.title || item.name || '';
          const rawDate = item.first_air_date || item.release_date || '';
          if (!releaseYear && /^\d{4}/.test(rawDate)) releaseYear = parseInt(rawDate.slice(0, 4), 10);
        }
      }
    } catch { /* ignore */ }
  }

  // Recherche TMDB par titre si IMDb ID toujours manquant
  if (!imdbId && cleanTitle && tmdbKey) {
    try {
      const searchCandidates = [cleanTitle, cleanTitle.replace(/[:\-–—].*$/, '').trim()];
      for (const sTitle of searchCandidates) {
        if (!sTitle) continue;
        const searchUrl = tmdbUrl(isTv ? 'search/tv' : 'search/movie', { query: sTitle, language: 'fr-FR' }, tmdbKey);
        const sRes = await fetch(searchUrl, { redirect: 'error', signal: AbortSignal.timeout(3500) });
        if (sRes.ok) {
          const sData = await sRes.json();
          const topResult = sData.results?.[0];
          if (topResult?.id && positiveInteger(topResult.id)) {
            if (topResult.original_language === 'fr') isFrenchOriginal = true;
            if (!originalTitle) originalTitle = topResult.original_title || topResult.original_name || '';
            const extUrl = tmdbUrl(isTv ? `tv/${topResult.id}/external_ids` : `movie/${topResult.id}/external_ids`, {}, tmdbKey);
            const extRes = await fetch(extUrl, { redirect: 'error', signal: AbortSignal.timeout(3000) });
            if (extRes.ok) {
              const extData = await extRes.json();
              if (/^tt\d{5,10}$/.test(String(extData.imdb_id || ''))) {
                imdbId = extData.imdb_id;
                console.log(`[Altyflix Stream Resolver] IMDb ID trouvé via recherche TMDB : ${imdbId} pour "${sTitle}"`);
                break;
              }
            }
          }
        }
      }
    } catch (sErr) {
      console.warn('[Altyflix Stream Resolver] Erreur recherche TMDB par titre :', sErr.message);
    }
  }

  // Fallback Cinemeta direct si IMDb ID toujours manquant
  if (!imdbId && cleanTitle) {
    try {
      const searchCandidates = [cleanTitle, cleanTitle.replace(/[:\-–—].*$/, '').trim()];
      for (const sTitle of searchCandidates) {
        const cinemetaUrl = `https://v3-cinemeta.strem.io/catalog/${isTv ? 'series' : 'movie'}/top/search=${encodeURIComponent(sTitle)}.json`;
        const cRes = await fetch(cinemetaUrl, { redirect: 'error', signal: AbortSignal.timeout(3500) });
        if (cRes.ok) {
          const cData = await cRes.json();
          const cid = cData?.metas?.[0]?.id;
          if (cid && /^tt\d{5,10}$/.test(cid)) {
            imdbId = cid;
            cinemetaTitle = cData?.metas?.[0]?.name || '';
            console.log(`[Altyflix Stream Resolver] IMDb ID identifié via Cinemeta direct : ${imdbId} pour "${sTitle}"`);
            break;
          }
        }
      }
    } catch { /* ignore */ }
  }

  const titleVariants = Array.from(new Set([cleanTitle, originalTitle, cinemetaTitle].filter(t => t && typeof t === 'string' && t.trim().length >= 2)));

  if (!imdbId) {
    // Si l'utilisateur a le film dans son cloud TorBox, on peut tout de même le diffuser sans IMDb ID !
    if (provider === 'torbox' && cleanTitle) {
      try {
        const mylistStreams = await findStreamsInTorboxLibrary({
          title: cleanTitle,
          type,
          season,
          episode,
          torboxToken: token
        });
        if (mylistStreams.length > 0) {
          const curated = curateStreams(mylistStreams, provider, {
            enableAviTranscode,
            enableAudioRemux,
            preferredLang: normalizedLang,
            contentType: type,
            cleanTitle,
            titleVariants,
            isFrenchOriginal,
            season,
            episode,
            releaseYear
          });
          const readyFallback = curated.streams.map(s => finalizeStreamUrl({ ...s, verifiedReady: true }));
          const activeFallback = curated.activeStream ? (readyFallback.find(s => s.id === curated.activeStream.id) || readyFallback[0]) : readyFallback[0];
          return {
            success: true,
            status: 'ready',
            imdbId: null,
            streams: readyFallback,
            activeStream: activeFallback,
            hasTrueVf: curated.hasTrueVf
          };
        }
      } catch {}
    }

    return {
      success: false,
      reason: 'MISSING_IMDB_ID',
      status: 'error',
      message: 'Identifiant international introuvable pour ce titre.',
      streams: []
    };
  }

  const streamKey = isTv ? `${imdbId}:${season}:${episode}` : `${imdbId}`;
  const cacheKey = `${provider}:${sha256Short(token)}:${streamKey}:${normalizedLang}:${enableAudioRemux ? 'remux' : 'direct'}:${enableAviTranscode ? 'avi' : 'noavi'}:${Boolean(clientAc3) ? 'ac3' : 'noac3'}:${sha256Short(streamBase)}`;

  const cachedResult = getCachedResolve(cacheKey);
  if (cachedResult) {
    console.log(`[Altyflix Stream Resolver] Réponse instantanée depuis le cache mémoire pour ${streamKey}.`);
    return cachedResult;
  }

  // Coalescing des requêtes identiques simultanées (évite les doubles appels React StrictMode)
  if (inFlightResolves.has(cacheKey)) {
    return inFlightResolves.get(cacheKey);
  }

  const resolvePromise = (async () => {

  const ALL_PROVIDERS = 'torrent9,1337x,thepiratebay,torrentgalaxy,yts,rarbg,eztv,kickasstorrents,magnetdl,rutor,rutracker,ilcorsaronero,mejortorrent,wolfmax4k,cinecalidad,besttorrents,nyaasi,tokyotosho,anidex,nekobt,horriblesubs,animetosho,cinemaz,ibit,torlock,comando,bludv,micoleaodublado,uindex,knaben,ext';

  console.log(`[Altyflix Stream Resolver] Recherche parallèle des flux pour ${type} ${imdbId} (S${season}E${episode}) via ${provider}...`);

  try {
    // Toutes les sources sont interrogées EN PARALLÈLE pour une latence minimale (< 1s)
    const optionsPriorityFr = `providers=${ALL_PROVIDERS}|sort=qualitysize|qualityfilter=scr,cam|foreign_lang=french|${provider}=${encodeURIComponent(token)}`;
    const endpointPriorityFr = `https://torrentio.strem.fun/${optionsPriorityFr}/stream/${isTv ? 'series' : 'movie'}/${streamKey}.json`;

    const optionsVf = `providers=${ALL_PROVIDERS}|sort=qualitysize|qualityfilter=scr,cam|language=french|${provider}=${encodeURIComponent(token)}`;
    const endpointVf = `https://torrentio.strem.fun/${optionsVf}/stream/${isTv ? 'series' : 'movie'}/${streamKey}.json`;

    const optionsGlobal = `providers=${ALL_PROVIDERS}|sort=qualitysize|qualityfilter=scr,cam|${provider}=${encodeURIComponent(token)}`;
    const endpointGlobal = `https://torrentio.strem.fun/${optionsGlobal}/stream/${isTv ? 'series' : 'movie'}/${streamKey}.json`;

    const fetchTorrentio = async (url, label) => {
      try {
        const res = await fetch(url, {
          headers: { 'Accept': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(10000)
        });
        if (res.ok) {
          const data = await res.json();
          return Array.isArray(data?.streams) ? data.streams : [];
        }
      } catch (e) {
        console.warn(`[Altyflix Stream Resolver] Timeout ou erreur fetch ${label} :`, e.message);
      }
      return [];
    };

    const fetchFrenchio = async () => {
      if (!userFrenchioUrl || typeof userFrenchioUrl !== 'string') return [];
      try {
        const cleanBase = userFrenchioUrl.trim().replace(/\/+$/, '');
        const targetUrl = `${cleanBase}/stream/${isTv ? 'series' : 'movie'}/${streamKey}.json`;
        const res = await fetch(targetUrl, {
          headers: { 'Accept': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(4000)
        });
        if (res.ok) {
          const data = await res.json();
          return Array.isArray(data?.streams) ? data.streams : [];
        }
      } catch (e) {
        console.warn('[Altyflix Stream Resolver] Erreur fetch Frenchio :', e.message);
      }
      return [];
    };

    const fetchMylist = async () => {
      if (provider !== 'torbox' || !cleanTitle) return [];
      try {
        const streams = await findStreamsInTorboxLibrary({
          title: cleanTitle,
          titleVariants: [originalTitle, cinemetaTitle, ...(Array.isArray(titleVariants) ? titleVariants : [titleVariants])].filter(Boolean),
          type,
          season,
          episode,
          torboxToken: token
        });
        if (streams.length > 0) {
          console.log(`[Altyflix Torbox Library] ${streams.length} flux trouvés dans le cloud TorBox pour "${cleanTitle}".`);
        }
        return streams;
      } catch (mlErr) {
        console.warn('[Altyflix Torbox Library] Erreur inspection cloud :', mlErr.message);
        return [];
      }
    };

    const [priorityFrStreams, vfStreams, globalStreams, frenchioStreams, mylistStreams] = await Promise.all([
      fetchTorrentio(endpointPriorityFr, 'FR Priority'),
      fetchTorrentio(endpointVf, 'VF'),
      fetchTorrentio(endpointGlobal, 'Global'),
      fetchFrenchio(),
      fetchMylist()
    ]);

    for (const s of priorityFrStreams) {
      if (s) s._isFromFrenchQuery = true;
    }
    for (const s of vfStreams) {
      if (s) s._isFromFrenchQuery = true;
    }
    for (const s of frenchioStreams) {
      if (s) s._isFromFrenchQuery = true;
    }

    // Fusion avec déduplication stricte par URL
    const seenUrls = new Set();
    const rawStreams = [];
    for (const s of [...(mylistStreams || []), ...(frenchioStreams || []), ...priorityFrStreams, ...vfStreams, ...globalStreams]) {
      if (s && s.url && !seenUrls.has(s.url)) {
        seenUrls.add(s.url);
        rawStreams.push(s);
      }
    }

    // Fallback sans filtre scr/cam si aucun flux trouvé sur les titres rares ou anciens
    if (rawStreams.length === 0) {
      const optionsUnfiltered = `providers=${ALL_PROVIDERS}|sort=qualitysize|${provider}=${encodeURIComponent(token)}`;
      const endpointUnfiltered = `https://torrentio.strem.fun/${optionsUnfiltered}/stream/${isTv ? 'series' : 'movie'}/${streamKey}.json`;
      const extraStreams = await fetchTorrentio(endpointUnfiltered, 'Unfiltered Fallback');
      for (const s of extraStreams) {
        if (s && s.url && !seenUrls.has(s.url)) {
          seenUrls.add(s.url);
          rawStreams.push(s);
        }
      }
    }

    // Détection d'erreurs de clé (sans confondre un clip downloading avec une erreur de clé)
    const errorStream = rawStreams.find(s => isTorrentioErrorStream(s) && !isDownloadingUrl(s?.url));
    if (errorStream && rawStreams.length === 1) {
      return {
        success: false,
        reason: 'INVALID_DEBRID_TOKEN',
        status: 'error',
        message: 'Accès non reconnu. Veuillez vérifier vos paramètres de lecture.',
        imdbId,
        streams: []
      };
    }

    // Vérification temps réel du cache TorBox (élimine les faux [TB+] périmés de Torrentio en 1 appel ~180ms)
    if (provider === 'torbox' && token && rawStreams.length > 0) {
      try {
        const hashRegex = /\/resolve\/torbox\/[^/]+\/([a-fA-F0-9]{40})\//i;
        const hashesSet = new Set();
        // Vérifier d'abord les hashes VF + 1080p/4K (films et séries) dans le quota de 60 hashes
        const orderedForCacheCheck = [...rawStreams].sort((a, b) => {
          const aText = `${a.name || ''} ${a.title || ''}`;
          const bText = `${b.name || ''} ${b.title || ''}`;
          const aScore = (a._isFromFrenchQuery ? 2 : 0) + (/2160p|4k|uhd|1080p/i.test(aText) ? 1 : 0);
          const bScore = (b._isFromFrenchQuery ? 2 : 0) + (/2160p|4k|uhd|1080p/i.test(bText) ? 1 : 0);
          return bScore - aScore;
        });
        const extractTorrentHash = (s) => {
          const m = (s.url || '').match(hashRegex);
          if (m && m[1]) return m[1].toLowerCase();
          if (s.behaviorHints?.bingeGroup) {
            const bg = s.behaviorHints.bingeGroup.match(/([a-fA-F0-9]{40})/i);
            if (bg) return bg[1].toLowerCase();
          }
          return null;
        };

        for (const s of orderedForCacheCheck) {
          if (s.isTorboxLibrary) continue;
          const h = extractTorrentHash(s);
          if (h) hashesSet.add(h);
          if (hashesSet.size >= 60) break;
        }
        if (hashesSet.size > 0) {
          const hashesParam = Array.from(hashesSet).join(',');
          const cacheRes = await fetch(`https://api.torbox.app/v1/api/torrents/checkcached?hash=${hashesParam}&format=object`, {
            headers: { 'Authorization': `Bearer ${token}` },
            redirect: 'error',
            signal: AbortSignal.timeout(2200)
          });
          if (cacheRes.ok) {
            const cacheJson = await cacheRes.json();
            if (cacheJson.success && cacheJson.data && typeof cacheJson.data === 'object') {
              const cachedMap = cacheJson.data;
              for (const s of rawStreams) {
                if (s.isTorboxLibrary) {
                  s._torboxVerifiedCached = true;
                  continue;
                }
                const h = extractTorrentHash(s);
                if (h && hashesSet.has(h)) {
                  s._torboxVerifiedCached = Boolean(cachedMap[h]);
                }
              }
            }
          }
        }
      } catch (e) {
        console.warn('[Altyflix Stream Resolver] Vérification batch cache TorBox ignorée :', e.message);
      }
    }

    const curated = curateStreams(rawStreams, provider, {
      enableAviTranscode,
      enableAudioRemux,
      preferredLang: normalizedLang,
      contentType: type,
      cleanTitle,
      titleVariants,
      isFrenchOriginal,
      clientAc3,
      season,
      episode,
      releaseYear
    });

    if (!curated.streams || curated.streams.length === 0) {
      return {
        success: false,
        reason: 'NO_STREAMS_FOUND',
        status: 'error',
        message: 'Ce titre n\'est pas disponible pour le moment. Veuillez sélectionner un autre titre.',
        imdbId,
        streams: []
      };
    }

    // Sélection ciblée et pré-résolution ultra-rapide (<250ms) du flux actif :
    // Évite le déluge de 18 requêtes HEAD simultanées qui déclenche les blocages et rate-limits Cloudflare / TorBox
    const supportsAc3 = Boolean(clientAc3);
    const wantVo = normalizedLang === 'vo';
    const matchesLang = (s) => (wantVo ? !s.isFrench : s.isFrench);
    const isPlayableFormat = (s) => (!s.isAvi || enableAviTranscode) && (!s.isRemuxOrHeavyUnplayable || (enableAudioRemux && (!s.sizeBytes || s.sizeBytes <= 50 * 1024 * 1024 * 1024)));

    const pickBestCandidate = (list) => {
      if (!supportsAc3 && !enableAudioRemux) {
        // Pour un client sans décodeur AC3 (Chrome / Brave) et sans transcodeur FFmpeg :
        // 1. En priorité absolue : flux VF avec son Web Audio garanti (AAC / MP3 / Opus)
        return list.find(s => isPlayableFormat(s) && matchesLang(s) && s.isWebAudioSafe && !s.hasUnsupportedAudio && s.tierKey === '1080p') ||
               list.find(s => isPlayableFormat(s) && matchesLang(s) && s.isWebAudioSafe && !s.hasUnsupportedAudio && s.tierKey === '4k') ||
               list.find(s => isPlayableFormat(s) && matchesLang(s) && s.isWebAudioSafe && !s.hasUnsupportedAudio) ||
               // 2. Si AUCUN flux VF n'a de son Web Audio (ex: Raiponce en AC3 5.1),
               // repli immédiat vers le flux 1080p au son garanti (VOSTFR avec sous-titres FR automatiques) !
               // Ne JAMAIS servir un flux muet à l'utilisateur !
               list.find(s => isPlayableFormat(s) && s.isWebAudioSafe && !s.hasUnsupportedAudio && s.tierKey === '1080p') ||
               list.find(s => isPlayableFormat(s) && s.isWebAudioSafe && !s.hasUnsupportedAudio && s.tierKey === '4k') ||
               list.find(s => isPlayableFormat(s) && s.isWebAudioSafe && !s.hasUnsupportedAudio) ||
               // 3. Repli ultime si aucun flux web audio n'existe du tout
               list.find(s => isPlayableFormat(s) && matchesLang(s) && s.tierKey === '1080p') ||
               list.find(s => isPlayableFormat(s) && matchesLang(s) && s.tierKey === '4k') ||
               list.find(s => isPlayableFormat(s) && matchesLang(s)) ||
               list[0];
      }
      return list.find(s => isPlayableFormat(s) && matchesLang(s) && !s.hasUnsupportedAudio && s.tierKey === '1080p') ||
             list.find(s => isPlayableFormat(s) && matchesLang(s) && !s.hasUnsupportedAudio && s.tierKey === '4k') ||
             list.find(s => isPlayableFormat(s) && matchesLang(s) && !s.hasUnsupportedAudio) ||
             list.find(s => isPlayableFormat(s) && matchesLang(s) && s.tierKey === '1080p') ||
             list.find(s => isPlayableFormat(s) && matchesLang(s) && s.tierKey === '4k') ||
             list.find(s => isPlayableFormat(s) && matchesLang(s)) ||
             // Repli VO
             list.find(s => isPlayableFormat(s) && !s.hasUnsupportedAudio && s.tierKey === '1080p') ||
             list.find(s => isPlayableFormat(s) && !s.hasUnsupportedAudio && s.tierKey === '4k') ||
             list.find(s => isPlayableFormat(s) && !s.hasUnsupportedAudio) ||
             list.find(s => isPlayableFormat(s) && s.tierKey === '1080p') ||
             list.find(s => isPlayableFormat(s)) ||
             list[0];
    };

    let workingStreams = [...curated.streams];
    const cachedCandidates = workingStreams.filter(s => s.isCached && !s.isDownloading);
    const pool = cachedCandidates.length > 0 ? cachedCandidates : workingStreams;

    let active = null;
    let initialStatus = cachedCandidates.length > 0 ? 'ready' : 'downloading';

    // On valide en priorité le meilleur candidat en cache (avec auto-réparation TorBox si id orphelin)
    const testedIds = new Set();
    while (testedIds.size < 3) {
      const remainingPool = pool.filter(s => !testedIds.has(s.id) && !s.isDead);
      if (remainingPool.length === 0) break;
      const candidate = pickBestCandidate(remainingPool);
      if (!candidate) break;
      testedIds.add(candidate.id);

      if (candidate.isTorboxLibrary) {
        active = { ...candidate, isCached: true, isDownloading: false, verifiedReady: true };
        break;
      }

      const rawTarget = candidate.originalUrl || candidate.url;
      if (!rawTarget || !normalizeAllowedUrl(rawTarget)) {
        continue;
      }

      try {
        const check = await checkStreamStatus(rawTarget, candidate.filename || '', { enableAviTranscode, token });
        if (check.ready && check.playbackUrl) {
          const isAviNow = Boolean(candidate.isAvi || check.isAvi);
          active = {
            ...candidate,
            url: check.playbackUrl,
            directUrl: check.directUrl || check.playbackUrl,
            originalUrl: rawTarget,
            isCached: true,
            isDownloading: false,
            isAvi: isAviNow,
            isTranscoded: Boolean((isAviNow && enableAviTranscode) || candidate.needsAudioRemux),
            verifiedReady: true
          };
          // Mettre à jour dans la liste
          const idx = workingStreams.findIndex(s => s.id === candidate.id);
          if (idx !== -1) workingStreams[idx] = active;
          break;
        } else if (check.status === 'error' || check.isDead) {
          // Source morte ou corrompue : exclue définitivement
          candidate.isDead = true;
          candidate.isCached = false;
          candidate.verifiedReady = false;
        }
      } catch {
        // En cas de simple timeout réseau, la source reste présumée en cache si taguée [TB+]
        active = { ...candidate, verifiedReady: true };
        break;
      }
    }

    if (!active && cachedCandidates.length > 0) {
      const fallback = cachedCandidates.find(s => !s.isDead) || cachedCandidates[0];
      active = { ...fallback, verifiedReady: true };
    }

    if (!active) {
      active = workingStreams[0];
      initialStatus = 'downloading';
    }

    // Pré-résolution en parallèle de TOUS les flux en cache (4K, 1080p, VOSTFR...)
    // afin que le changement de qualité dans le lecteur soit instantané et garanti sans attente ni timeout
    const otherCached = workingStreams.filter(s => s.id !== active?.id && s.isCached && !s.isDownloading && !s.isDead && !s.directUrl);
    if (otherCached.length > 0 && token) {
      await Promise.allSettled(otherCached.map(async (candidate) => {
        const rawTarget = candidate.originalUrl || candidate.url;
        if (!rawTarget || !normalizeAllowedUrl(rawTarget)) return;
        try {
          const check = await checkStreamStatus(rawTarget, candidate.filename || '', { enableAviTranscode, token });
          const idx = workingStreams.findIndex(s => s.id === candidate.id);
          if (idx !== -1) {
            if (check.ready && check.playbackUrl) {
              const isAviNow = Boolean(candidate.isAvi || check.isAvi);
              workingStreams[idx] = {
                ...candidate,
                url: check.playbackUrl,
                directUrl: check.directUrl || check.playbackUrl,
                originalUrl: rawTarget,
                isCached: true,
                isDownloading: false,
                isAvi: isAviNow,
                isTranscoded: Boolean((isAviNow && enableAviTranscode) || candidate.needsAudioRemux),
                verifiedReady: true
              };
            } else if (check.status === 'error' || check.isDead) {
              workingStreams[idx].isDead = true;
            }
          }
        } catch {
          // ignore
        }
      }));
    }

    // Filtrage strict : éliminer toutes les sources mortes ou incompatibles (.avi sans transcodage si d'autres existent)
    const cleanStreams = workingStreams.filter(s => !s.isDead);
    const cachedClean = cleanStreams.filter(s => s.isCached && !s.isDownloading);
    const baseList = cachedClean.length > 0 ? cachedClean : cleanStreams;
    const playableStreams = baseList.filter(isPlayableFormat);
    const finalStreams = playableStreams.length > 0 ? playableStreams : baseList;

    const finalActive = active
      ? finalizeStreamUrl({ ...active, originalUrl: active.originalUrl || active.url })
      : null;

    const syncedStreams = finalStreams.map(s =>
      (finalActive && s.id === finalActive.id) ? finalActive : finalizeStreamUrl(s)
    );

    console.log(`[Altyflix Stream Resolver] Résolution terminée : ${syncedStreams.length} qualités prêtes. Statut : ${initialStatus}.`);

    const responsePayload = {
      success: true,
      status: initialStatus,
      activeStream: finalActive,
      streams: syncedStreams,
      hasTrueVf: syncedStreams.some(s => s.isFrench) || curated.hasTrueVf,
      imdbId
    };

    if (initialStatus === 'ready') {
      setCachedResolve(cacheKey, responsePayload);
    }

    return responsePayload;
  } catch (err) {
    console.error('[Altyflix Stream Resolver] Erreur réseau lors de la résolution :', err.message);
    return {
      success: false,
      reason: 'NETWORK_ERROR',
      status: 'error',
      message: 'Service de recherche temporairement indisponible.',
      imdbId,
      streams: []
    };
  }
  })();

  inFlightResolves.set(cacheKey, resolvePromise);
  try {
    return await resolvePromise;
  } finally {
    inFlightResolves.delete(cacheKey);
  }
}

module.exports = {
  normalizeAllowedUrl,
  normalizeTrustedRedirectUrl,
  isAllowedUrl,
  isDownloadingUrl,
  isTorrentioErrorStream,
  parseStreamDetails,
  curateStreams,
  checkStreamStatus,
  resolveStreamsServer
};
