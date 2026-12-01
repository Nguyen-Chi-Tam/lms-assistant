import { NextRequest, NextResponse } from 'next/server';

const BLOCKED_DOMAINS = ['facebook.com', 'tiktok.com', 'instagram.com', 'shopee.vn', 'lazada.vn', 'tiki.vn', 'scribd.com'];

export async function GET(request: NextRequest) {
  const q = request.nextUrl.searchParams.get('q')?.trim();
  if (!q) return NextResponse.json({ results: [] });
  if (q.length > 240) return NextResponse.json({ error: 'Truy vấn quá dài.' }, { status: 400 });

  const apiKey = process.env.SERPER_API_KEY;
  if (!apiKey) {
    return NextResponse.json({ results: [], unavailable: true }, { status: 200 });
  }

  try {
    const response = await fetch('https://google.serper.dev/search', {
      method: 'POST',
      headers: { 'X-API-KEY': apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ q, gl: 'vn', hl: 'vi', num: 8 }),
      signal: AbortSignal.timeout(4500),
    });
    if (!response.ok) return NextResponse.json({ results: [] }, { status: response.status });

    const data = await response.json() as { organic?: Array<{ title?: string; snippet?: string; link?: string; position?: number }> };
    const results = (Array.isArray(data.organic) ? data.organic : [])
      .map((item: { title?: string; snippet?: string; link?: string; position?: number }, index: number) => {
        let domain = 'Web';
        try { domain = new URL(item.link || '').hostname.replace(/^www\./, ''); } catch { /* invalid result */ }
        return { id: `serper-${item.position ?? index}`, title: item.title || '', snippet: item.snippet || '', url: item.link || '', domain };
      })
      .filter((item: { url: string; domain: string }) => item.url && !BLOCKED_DOMAINS.some(domain => item.domain.includes(domain)))
      .slice(0, 6);

    return NextResponse.json({ results }, { headers: { 'Cache-Control': 'public, s-maxage=86400, stale-while-revalidate=604800' } });
  } catch {
    return NextResponse.json({ results: [] });
  }
}
