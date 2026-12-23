import Parser from 'rss-parser';
import nunjucks from 'nunjucks';
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'fs';
import https from 'https';

const CONCURRENCY = 6;
const BUILD_COLORS = ['#CDB4DB', '#FFC8DD', '#BDE0FE'];
const BUILD_ID = process.env.GITHUB_RUN_ID || String(Date.now());
const HISTORY_PATH = './data/build-history.json';

const standardParser = new Parser({ timeout: 6000 });
const stubbornParser = new Parser({
  requestOptions: {
    agent: new https.Agent({ rejectUnauthorized: false, keepAlive: false }),
  },
  headers: {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/121.0.0.0 Safari/537.36',
  },
  timeout: 8000,
});

function decodeEntities(str: string): string {
  return str
    .replace(/&#8220;/g, '“')
    .replace(/&#8221;/g, '”')
    .replace(/&#8216;/g, '‘')
    .replace(/&#8217;/g, '’')
    .replace(/&#8211;/g, '–')
    .replace(/&#8212;/g, '—')
    .replace(/&#8230;|&#x2026;/g, '…')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#038;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function cleanTitle(str: string | undefined): string {
  if (!str) return 'Untitled';
  return decodeEntities(str);
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms (${label})`)), ms);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

async function crawlKottkeH1(url: string): Promise<string | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
      },
    });
    if (!res.ok) {
      console.warn(`⚠️ kottke HTTP ${res.status}: ${url}`);
      return null;
    }

    const html = await res.text();
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (!h1Match) {
      console.warn(`⚠️ kottke no <h1> match: ${url}`);
      return null;
    }

    return decodeEntities(h1Match[1].replace(/<[^>]+>/g, ''));
  } catch (err: any) {
    console.warn(`⚠️ kottke fetch error (${err?.message || err}): ${url}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchFeed(url: string, errorFeeds: string[]) {
  const cleanUrl = url.trim();
  let feed: any = null;

  try {
    feed = await withTimeout(standardParser.parseURL(cleanUrl), 7000, cleanUrl);
  } catch {
    try {
      console.log(`⚠️ Retrying with loose settings: ${cleanUrl}`);
      feed = await withTimeout(stubbornParser.parseURL(cleanUrl), 9000, cleanUrl);
    } catch (retryError: any) {
      console.error(`❌ FAILED: ${cleanUrl} | ${retryError.message}`);
      errorFeeds.push(`${cleanUrl} (${retryError.code || 'FAIL'})`);
      return [];
    }
  }

  if (!feed?.items) return [];
  const isKottke = cleanUrl.includes('kottke.org');

  return Promise.all(
    feed.items.map(async (item: any, idx: number) => {
      let title = cleanTitle(item.title);
      const link = item.link || '';

      if (isKottke && link && idx < 15) {
        const h1Title = await crawlKottkeH1(link);
        if (h1Title) {
          console.log(`🏷️ kottke H1: ${link} -> ${h1Title.trim()}`);
          title = h1Title;
        } else {
          console.log(`ℹ️ kottke H1 miss (kept RSS title): ${link}`);
        }
      }

      return {
        title,
        link,
        pubDate: item.pubDate || item.isoDate,
        feedTitle: feed.title || new URL(cleanUrl).hostname,
        buildId: BUILD_ID,
      };
    })
  );
}

function loadRecentBuilds(): string[] {
  if (!existsSync(HISTORY_PATH)) return [];
  try {
    const parsed = JSON.parse(readFileSync(HISTORY_PATH, 'utf-8'));
    return Array.isArray(parsed.builds) ? parsed.builds : [];
  } catch {
    return [];
  }
}

function saveBuildHistory(builds: string[]) {
  mkdirSync('./data', { recursive: true });
  writeFileSync(HISTORY_PATH, JSON.stringify({ builds: builds.slice(0, 20) }, null, 2));
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < items.length) {
      const i = nextIndex++;
      results[i] = await worker(items[i]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

(async () => {
  console.log('🚀 Running Smart-Retry Build with Title Cleaning...');
  try {
    const env = nunjucks.configure({ autoescape: true });
    const feedsData = JSON.parse(readFileSync('./config/feeds.json', 'utf-8'));
    const template = readFileSync('./config/template.html', 'utf-8');
    const errorFeeds: string[] = [];

    const prevBuilds = loadRecentBuilds().filter((id) => id !== BUILD_ID);
    const recentBuilds = [BUILD_ID, ...prevBuilds].slice(0, 3);
    saveBuildHistory([BUILD_ID, ...prevBuilds]);

    const buildColorMap = new Map<string, string>();
    recentBuilds.forEach((id, index) => {
      buildColorMap.set(id, BUILD_COLORS[index % BUILD_COLORS.length]);
    });

    const urls = Object.values(feedsData).flat() as string[];
    const perFeedPosts = await mapWithConcurrency(urls, CONCURRENCY, (url) =>
      fetchFeed(url, errorFeeds)
    );

    const allPosts = perFeedPosts
      .flat()
      .map((post) => ({
        ...post,
        feedColor: buildColorMap.get(post.buildId) || null,
      }))
      .sort((a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime());

    const output = env.renderString(template, {
      allPosts,
      errorFeeds,
      now: new Date().toUTCString(),
    });
    writeFileSync('./public/index.html', output);
    console.log('✅ Build Successful');
  } catch (error) {
    console.error('🔥 Critical Failure:', error);
    process.exit(1);
  }
})();
