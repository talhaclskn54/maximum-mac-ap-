const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_TARGET = (process.env.TARGET_DOMAIN || 'https://taraftarium24bjk43.com').replace(/\/+$/, '');
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 60000);
const cache = new Map();

const YASAKLI_KELIMELER = [
    'gizlilik', 'iletisim', 'anasayfa', 'reklam', 'bonus', 'casino', 'slot',
    'bahis', 'freespin', 'deneme', 'yatirim', 'cekilis', 'giris', 'twitter',
    'telegram', 'app', 'indir', 'hakkimizda', 'etiket', 'iletiket', 'kategori',
    'cookie', 'copyright', 'taraftarium', 'canli mac izle', 'sponsor', 'promo',
    'aff', 'promosyon', 'spor bahis', 'spor bahisleri'
];

const REKLAM_URL_DESENI = /(?:\/go\/|\/out\/|\/clk|aff=|affiliate|banner|popup|popunder|doubleclick|googlesyndication|adserver|vast|vpaid|ima3|preroll|midroll|postroll|ads\.|bet|slot|casino|bonus)/i;
const AD_SEGMENT_DESENI = /(?:\/ads?\/|preroll|midroll|postroll|bumper|commercial|sponsor|ad[-_]?segment|doubleclick|googlesyndication)/i;

function normalizeDomain(raw) {
    if (!raw) return DEFAULT_TARGET;
    try {
        const u = new URL(String(raw).trim());
        return `${u.protocol}//${u.host}`;
    } catch {
        return DEFAULT_TARGET;
    }
}

function resolveUrl(href, baseUrl) {
    if (!href) return null;
    try {
        return new URL(String(href).trim(), `${baseUrl}/`).toString();
    } catch {
        return null;
    }
}

function buildHeaders(domain, refererOverride) {
    return {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': refererOverride || `${domain}/`,
        'Origin': domain,
        'Accept': '*/*',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Cache-Control': 'no-cache'
    };
}

function getCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    return {
        data: entry.data,
        expired: Date.now() > entry.expiresAt
    };
}

function setCache(key, data) {
    cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function normalizeText(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/ı/g, 'i')
        .replace(/ğ/g, 'g')
        .replace(/ü/g, 'u')
        .replace(/ş/g, 's')
        .replace(/ö/g, 'o')
        .replace(/ç/g, 'c');
}

function reklamMi(title = '', href = '') {
    const t = normalizeText(title);
    const u = String(href).toLowerCase();
    return YASAKLI_KELIMELER.some((k) => t.includes(k)) || REKLAM_URL_DESENI.test(u);
}

function makeProxyUrl(targetUrl, referer, kind = 'auto') {
    return `/?proxyM3u8=1&kind=${kind}&url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(referer)}`;
}

function extractM3u8Candidates(text, baseUrl) {
    const found = new Set();
    const raw = String(text || '');

    // 1. Doğrudan .m3u8 URL'leri (escaped slash dahil)
    const unescaped = raw.replace(/\\\//g, '/');
    for (const m of unescaped.matchAll(/https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi)) {
        found.add(m[0]);
    }

    // 2. Relative .m3u8 yolları
    for (const m of unescaped.matchAll(/(?:["'])(\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?)(?:["'])/gi)) {
        const resolved = resolveUrl(m[1], baseUrl);
        if (resolved) found.add(resolved);
    }

    // 3. Base64 içinde gizlenmiş .m3u8 URL'leri
    for (const m of raw.matchAll(/[A-Za-z0-9+/=]{24,}/g)) {
        try {
            const decoded = Buffer.from(m[0], 'base64').toString('utf8');
            for (const u of decoded.matchAll(/https?:\/\/[^\s"'<>]+\.m3u8(?:\?[^\s"'<>]*)?/gi)) {
                found.add(u[0]);
            }
        } catch {
            // geçersiz base64
        }
    }

    return [...found].filter((u) => !REKLAM_URL_DESENI.test(u));
}

function rewriteM3u8Playlist(manifestText, manifestUrl, referer) {
    const lines = String(manifestText || '').split(/\r?\n/);
    const out = [];
    let skipNextUri = false;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        if (trimmed.startsWith('#EXT-X-CUE-OUT') || trimmed.startsWith('#EXT-X-DATERANGE')) {
            skipNextUri = true;
            continue;
        }
        if (trimmed.startsWith('#EXT-X-CUE-IN')) {
            skipNextUri = false;
            continue;
        }

        // Key / Map URI'lerini de proxy'le
        if (trimmed.startsWith('#') && trimmed.includes('URI="')) {
            const rewrittenTag = trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
                const abs = resolveUrl(uri, manifestUrl) || uri;
                return `URI="${makeProxyUrl(abs, referer, 'seg')}"`;
            });
            out.push(rewrittenTag);
            continue;
        }

        if (trimmed.startsWith('#') || !trimmed) {
            out.push(line);
            continue;
        }

        const resolved = resolveUrl(trimmed, manifestUrl) || trimmed;
        if (skipNextUri || AD_SEGMENT_DESENI.test(resolved)) {
            skipNextUri = false;
            continue;
        }

        const isNestedPlaylist = /\.m3u8(\?|$)/i.test(resolved);
        out.push(makeProxyUrl(resolved, referer, isNestedPlaylist ? 'm3u8' : 'seg'));
    }

    return out.join('\n');
}

async function resolveM3u8FromPage(pageUrl, activeDomain, depth = 0) {
    const headers = buildHeaders(activeDomain, `${activeDomain}/`);
    const resp = await axios.get(pageUrl, { headers, timeout: 9000 });
    const html = String(resp.data || '');

    // 1. Sayfa ve script/base64 içinden doğrudan .m3u8 ara
    const directCandidates = extractM3u8Candidates(html, pageUrl);
    if (directCandidates.length > 0) {
        return { m3u8Url: directCandidates[0], candidates: directCandidates, resolvedFrom: pageUrl };
    }

    // 2. Tek kademe reklam-filtresiz iframe içine bak
    if (depth < 1) {
        const $ = cheerio.load(html);
        const iframeUrls = [];

        $('iframe').each((_, el) => {
            const style = String($(el).attr('style') || '').toLowerCase();
            if (style.includes('display:none') || style.includes('visibility:hidden')) return;
            const src = $(el).attr('src') || $(el).attr('data-src');
            const abs = resolveUrl(src, pageUrl);
            if (abs && !REKLAM_URL_DESENI.test(abs)) iframeUrls.push(abs);
        });

        for (const iframeUrl of iframeUrls.slice(0, 3)) {
            try {
                const nested = await resolveM3u8FromPage(iframeUrl, activeDomain, depth + 1);
                if (nested && nested.m3u8Url) return nested;
            } catch {
                // sonraki iframe'i dene
            }
        }
    }

    return null;
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
    res.setHeader(
        'Access-Control-Allow-Headers',
        'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
    );

    if (req.method === 'OPTIONS') {
        return res.status(200).end();
    }

    const activeDomain = normalizeDomain(req.query.domain);
    const headers = buildHeaders(activeDomain);

    try {
        // HLS (.m3u8) manifest ve segment proxy
        if (req.query.proxyM3u8 && req.query.url) {
            const targetUrl = resolveUrl(req.query.url, activeDomain);
            if (!targetUrl || REKLAM_URL_DESENI.test(targetUrl)) {
                return res.status(400).send('Geçersiz veya engellenmiş yayın URL');
            }

            const referer = req.query.referer || `${activeDomain}/`;
            const kind = req.query.kind || 'auto';
            const isSeg = kind === 'seg' || (!/\.m3u8(\?|$)/i.test(targetUrl) && kind !== 'm3u8');

            const resp = await axios.get(targetUrl, {
                headers: buildHeaders(activeDomain, referer),
                timeout: 9000,
                responseType: isSeg ? 'arraybuffer' : 'text'
            });

            if (isSeg) {
                const contentType = resp.headers['content-type'] || 'video/mp2t';
                res.setHeader('Content-Type', contentType);
                return res.status(200).send(Buffer.from(resp.data));
            }

            const rewritten = rewriteM3u8Playlist(resp.data, targetUrl, referer);
            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
            return res.status(200).send(rewritten);
        }

        // Sadece .m3u8 çözme (reklamlı iframe döndürmez)
        if (req.query.getStream && req.query.url) {
            const pageUrl = resolveUrl(req.query.url, activeDomain);
            if (!pageUrl) {
                return res.status(400).json({ basarili: false, message: 'Geçersiz url.' });
            }

            const cacheKey = `m3u8:${pageUrl}`;
            const cached = getCache(cacheKey);
            if (cached && !cached.expired && req.query.refresh !== '1') {
                return res.status(200).json({ ...cached.data, cached: true });
            }

            const resolved = await resolveM3u8FromPage(pageUrl, activeDomain, 0);
            if (!resolved || !resolved.m3u8Url) {
                return res.status(200).json({
                    basarili: false,
                    type: 'hls',
                    message: 'Doğrudan .m3u8 bulunamadı (yayın JS/token veya koruma arkasında olabilir).'
                });
            }

            const payload = {
                basarili: true,
                type: 'hls',
                m3u8Url: resolved.m3u8Url,
                candidates: resolved.candidates,
                proxyUrl: makeProxyUrl(resolved.m3u8Url, resolved.resolvedFrom, 'm3u8')
            };

            setCache(cacheKey, payload);
            return res.status(200).json({ ...payload, cached: false });
        }

        // Ana sayfadan maç/kanal listesi veya debug
        const listKey = `list:${activeDomain}`;
        const cachedList = getCache(listKey);
        if (cachedList && !cachedList.expired && req.query.debug !== '1' && req.query.refresh !== '1') {
            return res.status(200).json({ ...cachedList.data, cached: true });
        }

        const { data } = await axios.get(activeDomain, { headers, timeout: 9000 });
        const html = String(data || '');
        const $ = cheerio.load(html);

        if (req.query.debug === '1') {
            const iframes = [];
            $('iframe').each((_, el) => {
                iframes.push({
                    src: $(el).attr('src') || '',
                    dataSrc: $(el).attr('data-src') || ''
                });
            });

            const matchedTexts = [];
            $('a, button, li, div, span').each((_, el) => {
                if (matchedTexts.length >= 25) return false;
                const text = $(el).text().trim().replace(/\s+/g, ' ');
                if (!text || text.length > 120) return;
                if (/\b\d{2}:\d{2}\b|\b(bein|spor|tivibu|ssport|s sport|vs| - )\b/i.test(text)) {
                    const dataUrl =
                        $(el).attr('data-url') ||
                        $(el).attr('data-href') ||
                        $(el).attr('data-stream') ||
                        $(el).attr('onclick') ||
                        $(el).find('a').attr('href') ||
                        '';
                    matchedTexts.push({ tag: el.tagName, text, dataUrl });
                }
            });

            const m3u8Hits = extractM3u8Candidates(html, activeDomain).slice(0, 15);

            return res.status(200).json({
                basarili: true,
                domain: activeDomain,
                title: $('title').text().trim(),
                htmlLength: html.length,
                iframeCount: iframes.length,
                iframes: iframes.slice(0, 10),
                m3u8Hits,
                matchedTexts
            });
        }

        const maclar = [];
        const seen = new Set();

        $('a, [data-url], [data-href], [data-stream]').each((_, element) => {
            const href =
                $(element).attr('href') ||
                $(element).attr('data-url') ||
                $(element).attr('data-href') ||
                $(element).attr('data-stream');
            const title = $(element).text().trim().replace(/\s+/g, ' ');
            if (!href || title.length <= 3) return;
            if (reklamMi(title, href)) return;

            const lower = normalizeText(title);
            const hasTime = /\b\d{2}:\d{2}\b/.test(title);
            const hasVs = /\s-\s|\sv\s|\bvs\b/i.test(lower);
            const isChannel = /\b(bein|spor|tivibu|s sport|ssport|smart spor|trt spor)\b/i.test(lower);

            if (!hasTime && !hasVs && !isChannel) return;

            const fullUrl = resolveUrl(href, activeDomain);
            if (!fullUrl || REKLAM_URL_DESENI.test(fullUrl) || seen.has(fullUrl)) return;
            seen.add(fullUrl);

            const timeMatch = title.match(/\b\d{2}:\d{2}\b/);
            maclar.push({
                title,
                time: timeMatch ? timeMatch[0] : 'CANLI',
                pageUrl: fullUrl
            });
        });

        const payload = { basarili: true, domain: activeDomain, toplam: maclar.length, maclar };
        setCache(listKey, payload);
        return res.status(200).json({ ...payload, cached: false });
    } catch (error) {
        const fallbackKey = req.query.getStream && req.query.url
            ? `m3u8:${resolveUrl(req.query.url, activeDomain)}`
            : `list:${activeDomain}`;
        const fallback = getCache(fallbackKey);

        if (fallback) {
            return res.status(200).json({ ...fallback.data, cached: true, stale: true });
        }

        return res.status(500).json({
            basarili: false,
            status: error.response?.status || null,
            hata: error.message
        });
    }
};
