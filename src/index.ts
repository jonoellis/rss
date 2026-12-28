import Parser from 'rss-parser';
import nunjucks from 'nunjucks';
import { writeFileSync, readFileSync, mkdirSync } from 'fs';
import https from 'https';

const CONCURRENCY = 6;
const DAY_MS = 24 * 60 * 60 * 1000;

type AgeBucket = 'yesterday' | 'today' | 'older';

interface PostItem {
  title: string;
  link: string;
  pubDate: string;
  feedTitle: string;
  ageBucket: AgeBucket;
}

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
  return decodeEntities(str).trim();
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

function utcDayIndex(dateStr: string): number | null {
  const ms = Date.parse(dateStr);
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / DAY_MS);
}

function getAgeBucket(pubDate: string, nowUtcDay: number): AgeBucket {
  const postDay = utcDayIndex(pubDate);
  if (postDay === null) return 'older';
  if (postDay === nowUtcDay - 1) return 'yesterday';
  if (postDay >= nowUtcDay - 2) return 'today';
  return 'older';
}

async function fetchFeed(
  url: string,
  errorFeeds: string[],
  nowUtcDay: number
): Promise<PostItem[]> {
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
  const feedTitle = feed.title || new URL(cleanUrl).hostname;

  return feed.items.map((item: any) => {
    const pubDate = item.pubDate || item.isoDate || '';
    return {
      title: cleanTitle(item.title),
      link: item.link || '',
      pubDate,
      feedTitle,
      ageBucket: getAgeBucket(pubDate, nowUtcDay),
    };
  });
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
  console.log('🚀 Running daily RSS build...');
  try {
    const now = new Date();
    const nowUtcDay = Math.floor(now.getTime() / DAY_MS);

    const env = nunjucks.configure({ autoescape: true });
    const feedsData = JSON.parse(readFileSync('./config/feeds.json', 'utf-8'));
    const template = readFileSync('./config/template.html', 'utf-8');
    const errorFeeds: string[] = [];

    const urls = Object.values(feedsData).flat() as string[];
    const perFeedPosts = await mapWithConcurrency(urls, CONCURRENCY, (url) =>
      fetchFeed(url, errorFeeds, nowUtcDay)
    );

    const allPosts = perFeedPosts
      .flat()
      .sort((a, b) => Date.parse(b.pubDate || '0') - Date.parse(a.pubDate || '0'));

    const output = env.renderString(template, {
      allPosts,
      errorFeeds,
      now: now.toUTCString(),
    });

    mkdirSync('./public', { recursive: true });
    writeFileSync('./public/index.html', output);
    console.log('✅ Build Successful');
  } catch (error) {
    console.error('🔥 Critical Failure:', error);
    process.exit(1);
  }
})();
