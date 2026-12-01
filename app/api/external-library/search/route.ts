import { NextRequest, NextResponse } from 'next/server';
import { generateText } from '@/models/registry';
import { classifyExternalLibraryScope } from '@/lib/ai/external-library-scope';

export type ExternalCategory = 'web' | 'encyclopedia' | 'academic' | 'books';

export type ExternalResource = {
  id: string;
  title: string;
  snippet: string;
  url: string;
  source: string;
  category: ExternalCategory;
  lang?: 'vi' | 'en';
  why?: string;
  score?: number;
};

type SearchBranches = {
  viWebQuery?: string;
  webQuery: string;
  academicQuery: string;
  wikiQuery: string;
};

type WikiSearchResponse = {
  query?: {
    search?: Array<{ pageid: number; title: string; snippet?: string }>;
  };
};

type OpenAlexWork = {
  id: string;
  title?: string;
  publication_year?: number;
  cited_by_count?: number;
  doi?: string;
  language?: string;
  open_access?: { oa_url?: string };
  primary_location?: { source?: { display_name?: string } };
  abstract_inverted_index?: Record<string, number[]>;
};

type OpenAlexResponse = { results?: OpenAlexWork[] };

type OpenLibraryResponse = {
  docs?: Array<{
    key?: string;
    title?: string;
    author_name?: string[];
    first_publish_year?: number;
    language?: string[];
  }>;
};

const BLOCKED_DOMAINS = [
  'facebook.com',
  'tiktok.com',
  'instagram.com',
  'shopee.vn',
  'lazada.vn',
  'tiki.vn',
  'scribd.com',
  'pinterest.com',
  'amazon.com',
  'ebay.com',
  'translate.google.com',
];

const TRUSTED_DOCS_DOMAINS = [
  'laravel.com',
  'spring.io',
  'react.dev',
  'nextjs.org',
  'vuejs.org',
  'angular.dev',
  'angular.io',
  'developer.mozilla.org',
  'docs.python.org',
  'fastapi.tiangolo.com',
  'djangoproject.com',
  'expressjs.com',
  'nodejs.org',
  'typescriptlang.org',
  'rust-lang.org',
  'go.dev',
  'learn.microsoft.com',
  'docs.oracle.com',
  'w3schools.com',
  'geeksforgeeks.org',
  'freecodecamp.org',
  'github.com',
  'viblo.asia',
  'topdev.vn',
  'arxiv.org',
  'mit.edu',
  'stanford.edu',
];

const TRUSTED_VI_DOMAINS = [
  'viblo.asia',
  'topdev.vn',
  'itviec.com',
  '200lab.io',
  'howkteam.vn',
  'codelearn.io',
  'gpcoder.com',
  'fullstack.edu.vn',
  'viettelidc.com.vn',
  'wiki.matbao.net',
  'tino.org',
  'kipalog.com',
  'quantrimang.com',
  'vietjack.com',
  'stringee.com',
  'bizflycloud.vn',
  'fptshop.com.vn',
  'dientuvienthong.com.vn',
];

const VI_DIACRITICS_REGEX = /[àáạảãâầấậẩẫăằắặẳẵèéẹẻẽêềếệểễìíịỉĩòóọỏõôồốộổỗơờớợởỡùúụủũưừứựửữỳýỵỷỹđ]/i;

// Reject non-Latin/non-Vietnamese scripts (CJK, Cyrillic, Arabic, Devanagari, Thai, Hangul)
// unless the user's own query uses them.
const FOREIGN_SCRIPT_REGEX = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/;

// Common non-EN/non-VI academic title markers (Indonesian, Finnish, German, Turkish, Spanish, French)
const FOREIGN_LATIN_JUNK_REGEX =
  /\b(analisis|perbandingan|bahasa|pemrograman|dengan|pada|pengembangan|berbasis|sistem\s+informasi|verkkosivustojen|toteutustavat|kehittäminen|über|entwicklung|entwurf|desarrollo|aplicaciones|développement|modélisation)\b/i;

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/<[^>]*>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;|&#x27;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function reconstructOpenAlexAbstract(index?: Record<string, number[]>): string {
  if (!index || typeof index !== 'object') return '';
  const pairs: Array<[number, string]> = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue;
    for (const pos of positions) {
      if (pos < 48) pairs.push([pos, word]);
    }
  }
  if (pairs.length === 0) return '';
  pairs.sort((a, b) => a[0] - b[0]);
  const text = pairs.map(([, word]) => word).join(' ').trim();
  return text.length > 220 ? `${text.slice(0, 217)}…` : text;
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9+#.]+/g, ' ')
    .split(/\s+/)
    .filter(tok => tok.length >= 2);
}

function parseJsonSafe<T>(raw: string): T | null {
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T;
      } catch {
        return null;
      }
    }
    return null;
  }
}

async function fetchWebResults(webQuery: string, preferVietnamese = false): Promise<ExternalResource[]> {
  const serperKey = process.env.SERPER_API_KEY;
  if (serperKey) {
    try {
      const response = await fetch('https://google.serper.dev/search', {
        method: 'POST',
        headers: { 'X-API-KEY': serperKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          q: webQuery,
          gl: preferVietnamese ? 'vn' : 'us',
          hl: preferVietnamese ? 'vi' : 'en',
          num: 10,
        }),
        signal: AbortSignal.timeout(4500),
      });
      if (response.ok) {
        const data = (await response.json()) as {
          organic?: Array<{ title?: string; snippet?: string; link?: string; position?: number }>;
        };
        const items = (Array.isArray(data.organic) ? data.organic : [])
          .map((item, idx) => {
            let domain = 'Web';
            try {
              domain = new URL(item.link || '').hostname.replace(/^www\./, '');
            } catch {
              /* invalid URL */
            }
            const cleanTitle = decodeHtmlEntities(item.title || '');
            const cleanSnippet = decodeHtmlEntities(item.snippet || '');
            const isVi =
              domain.endsWith('.vn') ||
              TRUSTED_VI_DOMAINS.some(d => domain === d || domain.endsWith(`.${d}`)) ||
              VI_DIACRITICS_REGEX.test(`${cleanTitle} ${cleanSnippet}`);
            return {
              id: `web-serper-${preferVietnamese ? 'vi' : 'en'}-${item.position ?? idx}`,
              title: cleanTitle,
              snippet: cleanSnippet,
              url: item.link || '',
              source: domain,
              category: 'web' as const,
              lang: isVi ? ('vi' as const) : ('en' as const),
            };
          })
          .filter(item => item.url && item.title && !BLOCKED_DOMAINS.some(d => item.source.includes(d)));
        if (items.length > 0) return items.slice(0, 9);
      }
    } catch {
      // Fall through to free DuckDuckGo HTML search
    }
  }

  // Free 0-key fallback: DuckDuckGo HTML endpoint (with vn-vi region hint for Vietnamese branch)
  try {
    const klParam = preferVietnamese ? '&kl=vn-vi' : '';
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(webQuery)}${klParam}`;
    const response = await fetch(ddgUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': preferVietnamese ? 'vi-VN,vi;q=0.9,en;q=0.5' : 'en-US,en;q=0.9',
      },
      signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) return [];
    const html = await response.text();
    const results: ExternalResource[] = [];

    const linkRegex = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
    const snippetRegex = /<(?:a|div)[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/(?:a|div)>/gi;

    const links: Array<{ href: string; title: string }> = [];
    let match: RegExpExecArray | null;
    while ((match = linkRegex.exec(html)) !== null && links.length < 14) {
      let href = match[1].replace(/&amp;/g, '&');
      // Unwrap DuckDuckGo uddg redirect parameter
      const uddg = href.match(/[?&]uddg=([^&]+)/);
      if (uddg?.[1]) {
        try {
          href = decodeURIComponent(uddg[1]);
        } catch {
          /* keep original */
        }
      }
      if (href.startsWith('//')) href = `https:${href}`;
      links.push({ href, title: decodeHtmlEntities(match[2]) });
    }

    const snippets: string[] = [];
    while ((match = snippetRegex.exec(html)) !== null && snippets.length < 14) {
      snippets.push(decodeHtmlEntities(match[1]));
    }

    for (let i = 0; i < links.length; i++) {
      const { href, title } = links[i];
      if (!href.startsWith('http') || !title) continue;
      let domain = 'Web';
      try {
        domain = new URL(href).hostname.replace(/^www\./, '');
      } catch {
        continue;
      }
      if (BLOCKED_DOMAINS.some(d => domain.includes(d))) continue;
      const snippetText = snippets[i] || `Tài liệu web từ ${domain}`;
      const isVi =
        domain.endsWith('.vn') ||
        TRUSTED_VI_DOMAINS.some(d => domain === d || domain.endsWith(`.${d}`)) ||
        VI_DIACRITICS_REGEX.test(`${title} ${snippetText}`);
      results.push({
        id: `web-ddg-${preferVietnamese ? 'vi' : 'en'}-${i}`,
        title,
        snippet: snippetText,
        url: href,
        source: domain,
        category: 'web',
        lang: isVi ? 'vi' : 'en',
      });
    }
    return results.slice(0, 9);
  } catch {
    return [];
  }
}

async function fetchWikipedia(lang: 'en' | 'vi', query: string): Promise<ExternalResource[]> {
  try {
    const url = `https://${lang}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&format=json&origin=*&srlimit=4`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) return [];
    const data = (await res.json()) as WikiSearchResponse;
    return (data.query?.search || [])
      .filter(item => item.title && item.pageid)
      .map(item => ({
        id: `wiki-${lang}-${item.pageid}`,
        title: item.title,
        snippet: `${decodeHtmlEntities(item.snippet || '')}…`,
        url: `https://${lang}.wikipedia.org/?curid=${item.pageid}`,
        source: lang === 'vi' ? 'Wikipedia (VI)' : 'Wikipedia (EN)',
        category: 'encyclopedia' as const,
        lang,
      }));
  } catch {
    return [];
  }
}

async function fetchOpenAlex(academicQuery: string): Promise<ExternalResource[]> {
  try {
    const baseUrl = `https://api.openalex.org/works?search=${encodeURIComponent(academicQuery)}&filter=is_oa:true,language:en&per-page=6`;
    const res = await fetch(baseUrl, { signal: AbortSignal.timeout(4500) });
    if (!res.ok) return [];
    const data = (await res.json()) as OpenAlexResponse;
    return (data.results || [])
      .map(item => {
        const url = item.open_access?.oa_url || item.doi;
        if (!url || !item.title) return null;
        const abstractText = reconstructOpenAlexAbstract(item.abstract_inverted_index);
        const meta = `Năm ${item.publication_year || '—'} · ${item.primary_location?.source?.display_name || 'OpenAlex OA'} · ${item.cited_by_count || 0} trích dẫn`;
        return {
          id: `oa-${item.id.split('/').pop() || item.id}`,
          title: decodeHtmlEntities(item.title),
          snippet: abstractText ? `${meta} — ${abstractText}` : meta,
          url,
          source: 'OpenAlex',
          category: 'academic' as const,
          lang: 'en' as const,
        };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  } catch {
    return [];
  }
}

async function fetchOpenLibrary(academicQuery: string): Promise<ExternalResource[]> {
  try {
    const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(academicQuery)}&language=eng&limit=6`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4500) });
    if (!res.ok) return [];
    const data = (await res.json()) as OpenLibraryResponse;
    return (data.docs || [])
      .filter(item => item.key && item.title)
      .map(item => ({
        id: `library-${item.key}`,
        title: decodeHtmlEntities(item.title || ''),
        snippet: `Sách tham khảo · ${item.author_name?.[0] || 'Nhiều tác giả'} · ${item.first_publish_year || '—'}`,
        url: `https://openlibrary.org${item.key}`,
        source: 'Open Library',
        category: 'books' as const,
        lang: 'en' as const,
      }));
  } catch {
    return [];
  }
}

function scoreAndFilterDeterministic(
  candidates: ExternalResource[],
  originalQuery: string,
  branches: SearchBranches,
  courseName?: string,
  excludedUrls?: Set<string>,
  excludedTitles?: Set<string>
): ExternalResource[] {
  const queryHasForeignScript = FOREIGN_SCRIPT_REGEX.test(originalQuery);
  const coreTokens = Array.from(
    new Set([
      ...tokenize(originalQuery),
      ...tokenize(branches.wikiQuery),
      ...tokenize(branches.webQuery).slice(0, 4),
    ])
  );
  const allTokens = Array.from(new Set([...coreTokens, ...tokenize(branches.academicQuery), ...tokenize(courseName || '')]));
  const phraseLower = originalQuery.toLowerCase().trim();

  const seenUrls = new Set<string>(excludedUrls || []);
  const seenTitles = new Set<string>(excludedTitles || []);
  const scored: ExternalResource[] = [];

  for (const item of candidates) {
    if (!item.url || !item.title) continue;
    if (!queryHasForeignScript && (FOREIGN_SCRIPT_REGEX.test(item.title) || FOREIGN_LATIN_JUNK_REGEX.test(item.title))) {
      continue;
    }

    const normUrl = item.url.replace(/\/+$/, '').toLowerCase();
    const normTitle = item.title.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f]+/g, ' ').trim();
    if (seenUrls.has(normUrl) || (normTitle && seenTitles.has(normTitle))) continue;
    seenUrls.add(normUrl);
    if (normTitle) seenTitles.add(normTitle);

    const titleTokens = new Set(tokenize(item.title));
    const snippetTokens = new Set(tokenize(item.snippet));
    let score = 0;

    // Exact phrase match in title
    if (item.title.toLowerCase().includes(phraseLower)) score += 35;
    if (item.title.toLowerCase().trim() === phraseLower) score += 25;

    // Core query token coverage
    let titleMatches = 0;
    let snippetMatches = 0;
    for (const tok of coreTokens) {
      if (titleTokens.has(tok) || item.title.toLowerCase().includes(tok)) {
        titleMatches++;
        score += 14;
      } else if (snippetTokens.has(tok) || item.snippet.toLowerCase().includes(tok)) {
        snippetMatches++;
        score += 5;
      }
    }

    // Secondary/course context overlap
    for (const tok of allTokens) {
      if (!coreTokens.includes(tok) && (titleTokens.has(tok) || snippetTokens.has(tok))) {
        score += 2;
      }
    }

    // Drop completely unrelated items (zero core token match in title & snippet)
    if (coreTokens.length > 0 && titleMatches === 0 && snippetMatches === 0) continue;

    // Boost Vietnamese content & trusted Vietnamese tech/education sources strongly
    if (item.lang === 'vi') {
      score += 24;
    }

    // Boost trusted documentation & Vietnamese tech domains
    if (item.category === 'web') {
      const lowerDomain = item.source.toLowerCase();
      if (TRUSTED_VI_DOMAINS.some(d => lowerDomain === d || lowerDomain.endsWith(`.${d}`))) {
        score += 26;
      } else if (lowerDomain.endsWith('.vn') || lowerDomain.endsWith('.edu.vn')) {
        score += 18;
      } else if (TRUSTED_DOCS_DOMAINS.some(d => lowerDomain === d || lowerDomain.endsWith(`.${d}`))) {
        score += 22;
      } else if (lowerDomain.startsWith('docs.')) {
        score += 16;
      }
    }

    // Prefer Vietnamese Wikipedia over English Wikipedia when both match
    if (item.category === 'encyclopedia') {
      if (titleMatches === 0) {
        score -= 18;
      } else if (item.lang === 'vi') {
        score += 14;
      }
    }

    scored.push({ ...item, score });
  }

  scored.sort((a, b) => (b.score || 0) - (a.score || 0));
  return scored;
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as {
      query?: string;
      courseName?: string;
      userId?: number;
      discoverMode?: boolean;
      forceSearch?: boolean;
      existingSourceNames?: string[];
      existingSourceUrls?: string[];
      branches?: Partial<SearchBranches>;
      skipServerExpand?: boolean;
      skipServerRank?: boolean;
    };

    const rawQuery = (body.query || '').trim();
    const courseName = (body.courseName || '').trim();
    const discoverMode = Boolean(body.discoverMode || !rawQuery);
    const cleanCourse = courseName.replace(/\b20\d{2}\b/g, '').replace(/\s+/g, ' ').trim();
    const query = rawQuery || cleanCourse;

    if (!query) {
      return NextResponse.json({ error: 'Vui lòng nhập từ khóa tìm kiếm.' }, { status: 400 });
    }
    if (query.length > 240) {
      return NextResponse.json({ error: 'Từ khóa tìm kiếm quá dài.' }, { status: 400 });
    }

    const existingNames = Array.isArray(body.existingSourceNames)
      ? body.existingSourceNames.map(s => String(s).trim()).filter(Boolean).slice(0, 20)
      : [];
    const excludedUrlSet = new Set<string>(
      Array.isArray(body.existingSourceUrls)
        ? body.existingSourceUrls.map(u => String(u).trim().replace(/\/+$/, '').toLowerCase()).filter(Boolean)
        : []
    );

    // 0-token Scope Gatekeeper (defense-in-depth): cut off Layer 0 & Layer 3, gate server AI on Tier 2.
    // If forceSearch is explicitly requested by the user, allow raw 0-AI retrieval (0 server tokens).
    const forceSearch = Boolean(body.forceSearch);
    const scope = classifyExternalLibraryScope({
      query: rawQuery,
      courseName,
      existingSourceNames: existingNames,
      discoverMode,
    });
    if (scope.blocked && !forceSearch) {
      return NextResponse.json({
        blocked: true,
        scopeTier: scope.tier,
        blockReason: scope.reason,
        resources: [],
        aiMode: 'blocked_0_token',
      });
    }

    const effectiveSkipServerExpand = forceSearch || Boolean(body.skipServerExpand) || !scope.allowServerAi;
    const effectiveSkipServerRank = forceSearch || Boolean(body.skipServerRank) || !scope.allowServerAi;

    const userId = typeof body.userId === 'number' ? body.userId : undefined;
    let aiMode: 'puter' | 'server_explore_light' | 'zero_ai' = body.skipServerExpand ? 'puter' : 'zero_ai';

    // 1. Query expansion (< 900 tokens, strictly excludes Gemini Pool via 'explore_light')
    let branches: SearchBranches = discoverMode
      ? {
          viWebQuery: body.branches?.viWebQuery?.trim() || `${query} hướng dẫn cơ bản tiếng Việt`,
          webQuery: body.branches?.webQuery?.trim() || `${query} modern alternatives ecosystem guide`,
          academicQuery: body.branches?.academicQuery?.trim() || `${query} architecture best practices`,
          wikiQuery: body.branches?.wikiQuery?.trim() || query,
        }
      : {
          viWebQuery: body.branches?.viWebQuery?.trim() || `${query} là gì hướng dẫn tiếng Việt`,
          webQuery: body.branches?.webQuery?.trim() || `${query} documentation tutorial guide`,
          academicQuery: body.branches?.academicQuery?.trim() || query,
          wikiQuery: body.branches?.wikiQuery?.trim() || query,
        };

    if (!effectiveSkipServerExpand) {
      try {
        const expandSystem = discoverMode
          ? 'You help a Vietnamese student discover NEW complementary learning resources relevant to their course, strictly OUTSIDE the topics/sources they already have. Return ONLY valid JSON: {"viWebQuery":"...","webQuery":"...","academicQuery":"...","wikiQuery":"..."}. viWebQuery MUST be in natural Vietnamese (3-7 words, e.g. "SvelteKit hướng dẫn cơ bản tiếng Việt") to surface Vietnamese articles; webQuery/academicQuery/wikiQuery are concise English (2-6 words) for official docs, OpenAlex, and Wikipedia.'
          : 'You optimize search queries for a Vietnamese academic Exploration Hub. Return ONLY valid JSON: {"viWebQuery":"...","webQuery":"...","academicQuery":"...","wikiQuery":"..."}. viWebQuery MUST be in natural Vietnamese (3-7 words) to prioritize Vietnamese tutorials/articles; webQuery/academicQuery/wikiQuery are concise English (2-6 words) for official docs, OpenAlex (English), and Wikipedia.';

        const expandPrompt = discoverMode
          ? `Course: "${courseName}"\nAlready covered sources (DO NOT repeat these exact topics): ${existingNames.length > 0 ? existingNames.join('; ') : 'None'}`
          : `Topic: "${query}"${courseName ? `\nCourse: "${courseName}"` : ''}`;

        const expandRes = await generateText('auto', {
          taskCategory: 'explore_light',
          userId,
          jsonMode: true,
          maxTokens: 260,
          temperature: discoverMode ? 0.35 : 0.1,
          system: expandSystem,
          userPrompt: expandPrompt,
        });
        const parsed = expandRes?.text ? parseJsonSafe<Partial<SearchBranches>>(expandRes.text) : null;
        if (parsed?.viWebQuery || parsed?.webQuery || parsed?.academicQuery || parsed?.wikiQuery) {
          branches = {
            viWebQuery: parsed.viWebQuery?.trim() || branches.viWebQuery,
            webQuery: parsed.webQuery?.trim() || branches.webQuery,
            academicQuery: parsed.academicQuery?.trim() || branches.academicQuery,
            wikiQuery: parsed.wikiQuery?.trim() || branches.wikiQuery,
          };
          aiMode = 'server_explore_light';
        }
      } catch {
        // 0-AI fallback keeps deterministic branches
      }
    }

    // 2. Parallel multi-source retrieval (Vietnamese Web + Official EN Web + Bilingual Wiki + English OpenAlex + Open Library)
    const [viWebRes, webRes, wikiViRes, wikiEnRes, openAlexRes, openLibraryRes] = await Promise.allSettled([
      fetchWebResults(branches.viWebQuery || `${query} hướng dẫn`, true),
      fetchWebResults(branches.webQuery, false),
      fetchWikipedia('vi', discoverMode ? branches.wikiQuery : query),
      fetchWikipedia('en', branches.wikiQuery),
      fetchOpenAlex(branches.academicQuery),
      fetchOpenLibrary(branches.academicQuery),
    ]);

    const rawCandidates: ExternalResource[] = [
      ...(viWebRes.status === 'fulfilled' ? viWebRes.value : []),
      ...(wikiViRes.status === 'fulfilled' ? wikiViRes.value : []),
      ...(webRes.status === 'fulfilled' ? webRes.value : []),
      ...(wikiEnRes.status === 'fulfilled' ? wikiEnRes.value : []),
      ...(openAlexRes.status === 'fulfilled' ? openAlexRes.value : []),
      ...(openLibraryRes.status === 'fulfilled' ? openLibraryRes.value : []),
    ];

    // 3. Deterministic 0-AI cleaning & scoring (always exclude sources already in LMS / student collection)
    const excludedTitleSet = new Set<string>(
      existingNames
        .map(name => name.toLowerCase().replace(/[^a-z0-9\u00c0-\u024f]+/g, ' ').trim())
        .filter(Boolean)
    );
    const filtered = scoreAndFilterDeterministic(
      rawCandidates,
      discoverMode ? branches.webQuery : query,
      branches,
      courseName,
      excludedUrlSet,
      excludedTitleSet
    ).slice(0, 18);

    // 4. Optional server-side lightweight AI ranking (< 900 tokens, explore_light, no Gemini)
    let finalResources = filtered.slice(0, 9);
    if (!effectiveSkipServerRank && filtered.length > 3) {
      try {
        const compactList = filtered.map(item => ({
          id: item.id,
          lang: item.lang || 'en',
          cat: item.category,
          src: item.source,
          title: item.title.slice(0, 90),
          snippet: item.snippet.slice(0, 110),
        }));
        const rankSystem = discoverMode
          ? 'Select the 9 most valuable NEW complementary study resources for a Vietnamese student that expand beyond their existing sources. STRONGLY PRIORITIZE high-quality Vietnamese (lang:"vi") resources first (aim for 5-6 Vietnamese items when available) alongside the best official English docs/papers. Drop off-topic/junk items and duplicates. Return ONLY JSON: {"ranked":[{"id":"...","why":"lý do mở rộng hữu ích bằng tiếng Việt <= 12 từ"}]}.'
          : 'Select the 9 most useful study resources for a Vietnamese student, STRONGLY PRIORITIZING high-quality Vietnamese (lang:"vi") articles/tutorials first (aim for 5-6 Vietnamese items when available) plus top official English docs/academic sources. Drop off-topic/junk items. Return ONLY JSON: {"ranked":[{"id":"...","why":"lý do ngắn gọn bằng tiếng Việt <= 12 từ"}]}.';

        const rankPrompt = discoverMode
          ? `Course: "${courseName}" | Existing sources to expand beyond: ${existingNames.slice(0, 12).join('; ') || 'None'}\nCandidates: ${JSON.stringify(compactList)}`
          : `Query: "${query}"${courseName ? ` | Course: "${courseName}"` : ''}\nCandidates: ${JSON.stringify(compactList)}`;

        const rankRes = await generateText('auto', {
          taskCategory: 'explore_light',
          userId,
          jsonMode: true,
          maxTokens: 520,
          temperature: 0.1,
          system: rankSystem,
          userPrompt: rankPrompt,
        });

        const parsed = rankRes?.text
          ? parseJsonSafe<{ ranked?: Array<{ id?: string; why?: string }> }>(rankRes.text)
          : null;

        if (Array.isArray(parsed?.ranked) && parsed.ranked.length > 0) {
          const byId = new Map(filtered.map(item => [item.id, item]));
          const rankedItems: ExternalResource[] = [];
          const seen = new Set<string>();
          for (const entry of parsed.ranked) {
            if (!entry.id || seen.has(entry.id)) continue;
            const found = byId.get(entry.id);
            if (!found) continue;
            seen.add(entry.id);
            rankedItems.push({ ...found, why: entry.why?.trim() || undefined });
            if (rankedItems.length >= 9) break;
          }
          // Top up to 9 with remaining high-scoring deterministic candidates if AI returned fewer
          for (const item of filtered) {
            if (rankedItems.length >= 9) break;
            if (!seen.has(item.id)) {
              seen.add(item.id);
              rankedItems.push(item);
            }
          }
          if (rankedItems.length >= 3) {
            finalResources = rankedItems;
            aiMode = 'server_explore_light';
          }
        }
      } catch {
        // 0-AI fallback keeps deterministic filtered order
      }
    } else if (body.skipServerRank) {
      // Return up to 18 filtered candidates for client Puter.js ranking
      finalResources = filtered;
    }

    return NextResponse.json({
      resources: finalResources,
      branches,
      aiMode,
      scopeTier: scope.tier,
    });
  } catch (err) {
    console.warn('[External Library Search] Unexpected error:', err);
    return NextResponse.json({ resources: [], aiMode: 'zero_ai' });
  }
}
