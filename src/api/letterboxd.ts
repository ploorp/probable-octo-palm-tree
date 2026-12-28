import axios from 'axios';
import * as cheerio from 'cheerio';
import he from 'he';
import { timeLog } from '../utils.js';
import config from '../config/index.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const HEADERS = {
	'User-Agent': UA,
	'Referer': 'https://letterboxd.com/',
	'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
	'Accept-Language': 'en-US,en;q=0.9',
	'Cache-Control': 'max-age=0',
	'Upgrade-Insecure-Requests': '1'
};

export type LetterboxdFilm = {
	title: string;
	slug: string;
	year: string | null;
	average: number | null;
	ratings: number | null;
	fans: number | null;
	director: string | null;
};

type FilmLookup = {
	title: string;
	year: string | null;
};

type TmdbFilmData = {
	title?: unknown;
	release_date?: unknown;
};

type FilmCacheEntry =
	| { kind: 'film'; film: LetterboxdFilm; expiresAt: number }
	| { kind: 'challenge'; expiresAt: number };

const filmCache = new Map<string, FilmCacheEntry>();
const FILM_CACHE_TTL_MS = 15 * 60 * 1000;
const CHALLENGE_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_FILM_CACHE_SIZE = 500;

function filmSlug(title: string): string {
	return title
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
}

function lookupFromTmdbData(data: TmdbFilmData | null | undefined): FilmLookup | null {
	if (typeof data?.title !== 'string') return null;
	return {
		title: data.title,
		year: typeof data.release_date === 'string' ? data.release_date.slice(0, 4) || null : null,
	};
}

function lookupFromQuery(query: string): FilmLookup | null {
	const trimmed = query.trim();
	if (!trimmed) return null;
	const yearMatch = trimmed.match(/\s+\((\d{4})\)$/);
	return {
		title: yearMatch ? trimmed.slice(0, -yearMatch[0].length).trim() : trimmed,
		year: yearMatch?.[1] || null,
	};
}

async function searchTmdbFilm(query: string): Promise<FilmLookup | null> {
	if (!config.tmdb?.api_key) return null;

	try {
		const search = await axios.get('https://api.themoviedb.org/3/search/movie', {
			params: { api_key: config.tmdb.api_key, query, include_adult: true, page: 1 },
			headers: { 'User-Agent': UA },
		});
		const movie = search.data?.results?.[0];
		return lookupFromTmdbData(movie);
	} catch (err) {
		timeLog(`tmdb movie search failed: ${err}`);
		return null;
	}
}

async function getTmdbFilm(id: number | string): Promise<FilmLookup | null> {
	if (!config.tmdb?.api_key) return null;

	try {
		const details = await axios.get(`https://api.themoviedb.org/3/movie/${id}`, {
			params: { api_key: config.tmdb.api_key },
			headers: { 'User-Agent': UA },
		});
		return lookupFromTmdbData(details.data);
	} catch (err) {
		timeLog(`tmdb movie details failed: ${err}`);
		return null;
	}
}

function parseFilmHtml(html: string, slug: string): LetterboxdFilm {
	const ogTitle = he.decode(html.match(/property="og:title"[^>]*content="([^"]+)"/i)?.[1] ?? slug);
	const [, title = ogTitle, year = null] = ogTitle.match(/^(.*)\s\((\d{4})\)$/) || [];

	const directorValue = html.match(/name="twitter:data1"[^>]*content="([^"]+)"/i)?.[1];
	const director = directorValue ? he.decode(directorValue) : null;
	const average = parseFloat(html.match(/"ratingValue":\s*([\d.]+)/)?.[1] || '') || null;
	const ratings = parseInt(html.match(/"ratingCount":\s*(\d+)/)?.[1] || '') || null;
	const $ = cheerio.load(html);
	const fansText = $('a[href^="/film/"][href$="/fans/"]').first().text().trim();
	const fansMatch = fansText.match(/^([\d,.]+)\s*([km])?\s+fans$/i);
	const fansValue = fansMatch
		? Number.parseFloat(fansMatch[1].replace(/,/g, '')) * (fansMatch[2]?.toLowerCase() === 'm' ? 1_000_000 : fansMatch[2] ? 1_000 : 1)
		: NaN;
	const fans = Number.isFinite(fansValue) ? Math.round(fansValue) : null;

	return { title, slug, year, average, ratings, fans, director };
}

function normalizedTitle(title: string): string {
	return title
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '');
}

function matchesLookup(film: LetterboxdFilm, lookup: FilmLookup): boolean {
	const titleMatches = normalizedTitle(film.title) === normalizedTitle(lookup.title);
	const yearMatches = !lookup.year || !film.year || film.year === lookup.year;
	return titleMatches && yearMatches;
}

function getCachedFilm(slug: string, expected?: FilmLookup): LetterboxdFilm | null | undefined {
	const entry = filmCache.get(slug);
	if (!entry) return undefined;
	if (entry.expiresAt <= Date.now()) {
		filmCache.delete(slug);
		return undefined;
	}
	if (entry.kind === 'challenge') return null;
	if (expected && !matchesLookup(entry.film, expected)) {
		timeLog(`letterboxd film mismatch for ${slug}: cached ${entry.film.title} (${entry.film.year || 'unknown year'})`);
		return null;
	}
	return entry.film;
}

function cacheFilm(slug: string, entry: FilmCacheEntry): void {
	const now = Date.now();
	for (const [key, value] of filmCache) {
		if (value.expiresAt <= now) filmCache.delete(key);
	}
	if (!filmCache.has(slug) && filmCache.size >= MAX_FILM_CACHE_SIZE) {
		const oldest = filmCache.keys().next().value;
		if (oldest !== undefined) filmCache.delete(oldest);
	}
	filmCache.delete(slug);
	filmCache.set(slug, entry);
}

export async function searchFilm(query: string): Promise<LetterboxdFilm | null> {
	const lookup = await searchTmdbFilm(query) ?? lookupFromQuery(query);
	return lookup ? scrapeFilmForLookup(lookup) : null;
}

async function scrapeFilmForLookup(lookup: FilmLookup): Promise<LetterboxdFilm | null> {
	const baseSlug = filmSlug(lookup.title);
	const film = await scrapeFilm(baseSlug, lookup);
	if (film || !lookup.year) return film;
	return scrapeFilm(`${baseSlug}-${lookup.year}`, lookup);
}

export async function scrapeFilm(slug: string, expected?: FilmLookup): Promise<LetterboxdFilm | null> {
	const cached = getCachedFilm(slug, expected);
	if (cached !== undefined) return cached;

	const url = `https://letterboxd.com/film/${slug}/`;
	try {
		const response = await axios.get(url, {
			headers: HEADERS,
			validateStatus: () => true,
		});
		const html = response.data;
		const isChallenge =
			response.headers['cf-mitigated'] === 'challenge' ||
			(typeof html === 'string' && /<title>\s*Just a moment/i.test(html));
		if (isChallenge) {
			timeLog(`letterboxd Cloudflare challenge for film ${slug} (HTTP ${response.status})`);
			cacheFilm(slug, { kind: 'challenge', expiresAt: Date.now() + CHALLENGE_CACHE_TTL_MS });
			return null;
		}
		if (response.status < 200 || response.status >= 300 || typeof html !== 'string') {
			timeLog(`letterboxd film fetch failed for ${slug} (HTTP ${response.status})`);
			return null;
		}

		const film = parseFilmHtml(html, slug);
		if (expected && !matchesLookup(film, expected)) {
			timeLog(`letterboxd film mismatch for ${slug}: expected ${expected.title} (${expected.year || 'unknown year'}), got ${film.title} (${film.year || 'unknown year'})`);
			return null;
		}
		cacheFilm(slug, { kind: 'film', film, expiresAt: Date.now() + FILM_CACHE_TTL_MS });
		return film;
	} catch (err) {
		timeLog(`letterboxd scrape failed for ${slug}: ${err}`);
		return null;
	}
}

export async function scrapeFilmByTmdb(tmdbId: number | string): Promise<LetterboxdFilm | null> {
	const lookup = await getTmdbFilm(tmdbId);
	return lookup ? scrapeFilmForLookup(lookup) : null;
}

export function formatRatings(n: number | null): string {
	if (!n) return '0';
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}m`;
	if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
	return n.toString();
}