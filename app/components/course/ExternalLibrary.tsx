'use client';

import { FormEvent, useMemo, useState } from 'react';
import { BookOpen, Check, ExternalLink, FileText, Globe2, LoaderCircle, Plus, Search } from 'lucide-react';
import { askPuterJSON, isPuterSignedIn } from '@/app/lib/puter-client';

type ResourceCategory = 'web' | 'encyclopedia' | 'academic' | 'books';
type Resource = {
  id: string;
  title: string;
  snippet: string;
  url: string;
  source: string;
  category: ResourceCategory;
  lang?: 'vi' | 'en';
  why?: string;
};

type SearchBranches = {
  viWebQuery?: string;
  webQuery?: string;
  academicQuery?: string;
  wikiQuery?: string;
};

type SearchApiResponse = {
  resources?: Resource[];
  branches?: SearchBranches;
  aiMode?: 'puter' | 'server_explore_light' | 'zero_ai';
};

export interface ExternalLibraryProps {
  courseId: number | string;
  courseName: string;
  existingSourceNames?: string[];
  existingSourceUrls?: string[];
  onAddToSources?: (item: { title: string; url: string; snippet?: string }) => Promise<boolean>;
}

const CACHE_MS = 7 * 24 * 60 * 60 * 1000;

function cacheKey(courseId: number | string, query: string) {
  return `external-library-v4-${courseId}-${query.toLowerCase()}`;
}

function normalizeUrl(url: string): string {
  return url.trim().replace(/\/+$/, '').toLowerCase();
}

function getStoredUserId(): number | undefined {
  if (typeof window === 'undefined') return undefined;
  try {
    const raw = window.localStorage.getItem('moodleUser');
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as { id?: number | string };
    const id = Number(parsed?.id);
    return Number.isFinite(id) && id > 0 ? id : undefined;
  } catch {
    return undefined;
  }
}

export function ExternalLibrary({
  courseId,
  courseName,
  existingSourceNames = [],
  existingSourceUrls = [],
  onAddToSources,
}: ExternalLibraryProps) {
  const [query, setQuery] = useState('');
  const [searchedQuery, setSearchedQuery] = useState('');
  const [isDiscoverResult, setIsDiscoverResult] = useState(false);
  const [resources, setResources] = useState<Resource[]>([]);
  const [loading, setLoading] = useState(false);
  const [addingId, setAddingId] = useState<string | null>(null);
  const [addedUrls, setAddedUrls] = useState<Set<string>>(() => new Set());

  const savedUrlSet = useMemo(() => {
    const set = new Set<string>();
    for (const u of existingSourceUrls) {
      if (u) set.add(normalizeUrl(u));
    }
    for (const u of addedUrls) {
      set.add(u);
    }
    return set;
  }, [existingSourceUrls, addedUrls]);

  async function expandWithPuter(value: string, discoverMode: boolean): Promise<SearchBranches | null> {
    try {
      const prompt = discoverMode
        ? `Help a Vietnamese student discover NEW complementary learning resources relevant to their course, strictly OUTSIDE the topics/sources they already have. Return ONLY JSON: {"viWebQuery":"...","webQuery":"...","academicQuery":"...","wikiQuery":"..."}. viWebQuery MUST be natural Vietnamese (3-7 words) to surface Vietnamese tutorials/articles; webQuery/academicQuery/wikiQuery are concise English (2-6 words) for official docs, OpenAlex, and Wikipedia.\nCourse: "${courseName}"\nAlready covered sources (avoid repeating these): ${existingSourceNames.slice(0, 20).join('; ') || 'None'}`
        : `Optimize search queries for a Vietnamese academic Exploration Hub. Return ONLY JSON: {"viWebQuery":"...","webQuery":"...","academicQuery":"...","wikiQuery":"..."}. viWebQuery MUST be natural Vietnamese (3-7 words) to prioritize Vietnamese articles/tutorials; webQuery/academicQuery/wikiQuery are concise English (2-6 words) for official docs, English OpenAlex, and Wikipedia.\nTopic: "${value}"\nCourse: "${courseName}"`;
      const parsed = await askPuterJSON<SearchBranches>(prompt);
      if (parsed && (parsed.viWebQuery || parsed.webQuery || parsed.academicQuery || parsed.wikiQuery)) {
        return parsed;
      }
    } catch {
      // Fall back to server explore_light or 0-AI
    }
    return null;
  }

  async function rankWithPuter(value: string, candidates: Resource[], discoverMode: boolean): Promise<Resource[] | null> {
    if (candidates.length <= 3) return null;
    try {
      const pool = candidates.slice(0, 18);
      const compact = pool.map(item => ({
        id: item.id,
        lang: item.lang || 'en',
        cat: item.category,
        src: item.source,
        title: item.title.slice(0, 90),
        snippet: item.snippet.slice(0, 110),
      }));
      const prompt = discoverMode
        ? `Select the 9 most valuable NEW complementary study resources for a Vietnamese student that expand beyond their existing sources. STRONGLY PRIORITIZE high-quality Vietnamese (lang:"vi") resources first (aim for 5-6 Vietnamese items when available) plus top official English docs/papers. Drop off-topic/junk items and duplicates. Return ONLY JSON: {"ranked":[{"id":"...","why":"lý do mở rộng hữu ích bằng tiếng Việt <= 12 từ"}]}.\nCourse: "${courseName}" | Existing sources: ${existingSourceNames.slice(0, 12).join('; ') || 'None'}\nCandidates: ${JSON.stringify(compact)}`
        : `Select the 9 most useful study resources for a Vietnamese student, STRONGLY PRIORITIZING high-quality Vietnamese (lang:"vi") articles/tutorials first (aim for 5-6 Vietnamese items when available) alongside top official English docs/papers. Drop off-topic/junk items. Return ONLY JSON: {"ranked":[{"id":"...","why":"lý do ngắn gọn bằng tiếng Việt <= 12 từ"}]}.\nQuery: "${value}" | Course: "${courseName}"\nCandidates: ${JSON.stringify(compact)}`;
      const parsed = await askPuterJSON<{ ranked?: Array<{ id?: string; why?: string }> }>(prompt);
      if (!Array.isArray(parsed?.ranked) || parsed.ranked.length === 0) return null;
      const byId = new Map(pool.map(item => [item.id, item]));
      const ranked: Resource[] = [];
      const seen = new Set<string>();
      for (const entry of parsed.ranked) {
        if (!entry.id || seen.has(entry.id)) continue;
        const found = byId.get(entry.id);
        if (!found) continue;
        seen.add(entry.id);
        ranked.push({ ...found, why: entry.why?.trim() || undefined });
        if (ranked.length >= 9) break;
      }
      for (const item of pool) {
        if (ranked.length >= 9) break;
        if (!seen.has(item.id)) {
          seen.add(item.id);
          ranked.push(item);
        }
      }
      return ranked.length >= 3 ? ranked : null;
    } catch {
      return null;
    }
  }

  async function search(event?: FormEvent) {
    event?.preventDefault();
    if (loading) return;
    const value = query.trim();
    const discoverMode = !value;
    const effectiveLabel = value || courseName;
    if (!effectiveLabel) return;

    setSearchedQuery(effectiveLabel);
    setIsDiscoverResult(discoverMode);
    setLoading(true);

    const key = discoverMode
      ? cacheKey(courseId, `__discover__:${existingSourceNames.length}:${savedUrlSet.size}`)
      : cacheKey(courseId, value);
    try {
      const cached = localStorage.getItem(key);
      if (cached) {
        const parsed = JSON.parse(cached) as { timestamp: number; resources: Resource[] };
        if (Date.now() - parsed.timestamp < CACHE_MS && Array.isArray(parsed.resources) && parsed.resources.length > 0) {
          setResources(parsed.resources);
          return;
        }
      }

      const userId = getStoredUserId();
      const canUsePuter = isPuterSignedIn();

      // Frontline: Puter.js on browser (0 server tokens) -> fallback to server 'explore_light' (no Gemini) -> 0-AI
      let clientBranches: SearchBranches | null = null;
      if (canUsePuter) {
        clientBranches = await expandWithPuter(value, discoverMode);
      }

      const apiRes = await fetch('/api/external-library/search', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          query: value,
          courseName,
          userId,
          discoverMode,
          existingSourceNames,
          existingSourceUrls: Array.from(savedUrlSet),
          branches: clientBranches ?? undefined,
          skipServerExpand: Boolean(clientBranches),
          skipServerRank: Boolean(clientBranches),
        }),
      });

      const data = (await apiRes.json()) as SearchApiResponse;
      let next = Array.isArray(data.resources) ? data.resources : [];

      if (clientBranches && next.length > 0) {
        const puterRanked = await rankWithPuter(value, next, discoverMode);
        next = puterRanked ?? next.slice(0, 9);
      } else {
        next = next.slice(0, 9);
      }

      setResources(next);
      if (next.length > 0) {
        localStorage.setItem(key, JSON.stringify({ timestamp: Date.now(), resources: next }));
      }
    } catch {
      setResources([]);
    } finally {
      setLoading(false);
    }
  }

  async function handleAddSource(item: Resource) {
    if (!onAddToSources || addingId === item.id) return;
    const norm = normalizeUrl(item.url);
    if (savedUrlSet.has(norm)) return;

    setAddingId(item.id);
    try {
      const ok = await onAddToSources({
        title: item.title,
        url: item.url,
        snippet: item.snippet,
      });
      if (ok) {
        setAddedUrls(prev => {
          const next = new Set(prev);
          next.add(norm);
          return next;
        });
      }
    } finally {
      setAddingId(current => (current === item.id ? null : current));
    }
  }

  const icons = { web: Globe2, encyclopedia: BookOpen, academic: FileText, books: BookOpen };

  return (
    <div className="external-library">
      <div className="external-library-hero">
        <Globe2 size={25} />
        <div>
          <h2>Thư viện bổ sung</h2>
          <p>Khám phá tài liệu ngoài giáo trình từ Web, Wikipedia song ngữ, OpenAlex (EN) và Open Library.</p>
        </div>
      </div>

      <form className="external-library-search" onSubmit={search}>
        <Search size={18} />
        <input
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder={`Tìm kiếm thêm về ${courseName}…`}
          aria-label="Tìm trong thư viện bổ sung"
        />
        <button type="submit" disabled={loading}>
          {loading ? <LoaderCircle size={16} className="external-library-spin" /> : <Search size={16} />}{' '}
          {loading ? 'Đang tìm' : query.trim() ? 'Tìm kiếm' : 'Khám phá'}
        </button>
      </form>

      {!searchedQuery && (
        <div className="external-library-empty">
          <Search size={28} />
          <strong>Bắt đầu bằng một chủ đề bạn muốn tìm hiểu — hoặc bấm Khám phá để mở rộng ngoài giáo trình</strong>
        </div>
      )}

      {searchedQuery && (
        <>
          <div className="external-library-results-head">
            <div className="external-library-results-meta">
              <span>
                {isDiscoverResult
                  ? `Khám phá mở rộng ngoài tài liệu hiện có cho “${searchedQuery}”`
                  : `Kết quả cho “${searchedQuery}”`}
              </span>
            </div>
            {!isDiscoverResult && (
              <a
                href={`https://www.google.com/search?q=${encodeURIComponent(searchedQuery)}`}
                target="_blank"
                rel="noreferrer"
                className="external-library-google-link"
                title={`Mở Google tìm “${searchedQuery}”`}
              >
                <Search size={12} />
                <span>Tìm trên Google</span>
                <ExternalLink size={12} />
              </a>
            )}
          </div>

          {!loading && resources.length === 0 ? (
            <div className="external-library-empty">Không tìm thấy tài liệu phù hợp. Hãy thử từ khóa cụ thể hơn.</div>
          ) : (
            <div className="external-library-grid">
              {resources.map(item => {
                const Icon = icons[item.category];
                const isAdded = savedUrlSet.has(normalizeUrl(item.url));
                const isAdding = addingId === item.id;
                return (
                  <article className="external-library-card" key={item.id}>
                    <div className="external-library-card-top">
                      <span className={`external-library-source ${item.category}`}>
                        <Icon size={13} />
                        {item.source}
                      </span>
                      <div className="external-library-card-actions">
                        {onAddToSources && (
                          <button
                            type="button"
                            className={`external-library-add-btn ${isAdded ? 'done' : ''}`}
                            onClick={() => void handleAddSource(item)}
                            disabled={isAdding || isAdded}
                            title={isAdded ? 'Đã có trong Sinh viên tải lên' : 'Thêm vào mục Sinh viên tải lên'}
                          >
                            {isAdding ? (
                              <LoaderCircle size={12} className="external-library-spin" />
                            ) : isAdded ? (
                              <Check size={12} />
                            ) : (
                              <Plus size={12} />
                            )}
                          </button>
                        )}
                        <a
                          href={item.url}
                          target="_blank"
                          rel="noreferrer"
                          className="external-library-open-link"
                          title="Mở tài liệu"
                          aria-label={`Mở ${item.title}`}
                        >
                          <ExternalLink size={14} />
                        </a>
                      </div>
                    </div>

                    <a href={item.url} target="_blank" rel="noreferrer" className="external-library-card-link">
                      <h3>{item.title}</h3>
                      {item.why && <div className="external-library-why">{item.why}</div>}
                      <p>{item.snippet}</p>
                    </a>
                  </article>
                );
              })}
            </div>
          )}
        </>
      )}
    </div>
  );
}
