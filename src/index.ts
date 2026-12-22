import Parser from 'rss-parser';
import nunjucks from 'nunjucks';
import { writeFileSync, readFileSync } from 'fs';
import https from 'https';

const CONCURRENCY = 6;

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

function cleanTitle(str: string | undefined): string {
  if (!str) return 'Untitled';
  return str
    .replace(/&#8220;/g, '“')
    .replace(/&#8221;/g, '”')
    .replace(/&#8216;/g, '‘')
    .replace(/&#8217;/g, '’')
    .replace(/&#8211;/g, '–')
    .replace(/&#8212;/g, '—')
    .replace(/&#8230;/g, '...')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout after ${ms}ms (${label})`)), ms);
    promise.then(
      (val) => { clearTimeout(timer); resolve(val); },
      (err) => { clearTimeout(timer); reject(err); }
    );
  });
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
  return feed.items.map((item: any) => ({
    title: cleanTitle(item.title),
    link: item.link,
    pubDate: item.pubDate || item.isoDate,
    feedTitle: feed.title,
  }));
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

    const urls = Object.values(feedsData).flat() as string[];
    const perFeedPosts = await mapWithConcurrency(urls, CONCURRENCY, (url) =>
      fetchFeed(url, errorFeeds)
    );
    const allPosts = perFeedPosts.flat();

    allPosts.sort((a, b) => new Date(b.pubDate).getTime() - new Date(a.pubDate).getTime());
    const output = env.renderString(template, { allPosts, errorFeeds, now: new Date().toUTCString() });
    writeFileSync('./public/index.html', output);
    console.log('✅ Build Successful');
  } catch (error) {
    console.error('🔥 Critical Failure:', error);
    process.exit(1);
  }
})();
