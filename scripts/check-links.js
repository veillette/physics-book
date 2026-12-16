#!/usr/bin/env node

/**
 * Link Checker Script
 *
 * Validates internal and external links in markdown files.
 * Caches external link results for faster subsequent runs.
 *
 * Usage:
 *   node scripts/check-links.js [options]
 *
 * Options:
 *   --timeout <ms>     Request timeout in milliseconds (default: 10000)
 *   --no-cache         Disable persistent caching
 *   --cache-ttl <days> Cache TTL in days (default: 7)
 *   --no-gitignore-skip  Fail on links to gitignored build artifacts (default: warn)
 *   --help             Show this help message
 */

import fs from 'fs';
import path from 'path';
import { pathToFileURL } from 'url';
import { execFileSync } from 'child_process';
import { glob } from 'glob';
import chalk from 'chalk';
import { printHeader, printDivider, printSuccess, printSummary } from './lib/reporter.js';
import { runCli } from './lib/cli.js';
import { getBaseDir, readFile } from './lib/files.js';
import { getLineNumber, stripDollarMath } from './lib/parser.js';

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';

// External URLs that are valid but whose servers routinely refuse automated
// requests (e.g. FDA's accessdata returns HTTP 503 to the checker). Not fetched.
const SKIPPED_EXTERNAL_URLS = new Set(['https://www.accessdata.fda.gov/CDRH510K/K981916.pdf']);

// Default cache settings
const DEFAULT_CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 days

/**
 * Link checker class.
 */
class LinkChecker {
  constructor(options = {}) {
    this.baseDir = getBaseDir(import.meta.url);
    this.contentDir = path.join(this.baseDir, 'contents');
    this.timeout = options.timeout || 10000;
    this.userAgent = 'Mozilla/5.0 (compatible; LinkChecker/1.0)';

    // Cache settings
    this.cacheFile = path.join(this.baseDir, '.link-cache.json');
    this.cacheTTL = options.cacheTTL || DEFAULT_CACHE_TTL;
    this.useCache = options.noCache !== true;

    // When true, internal links to gitignored paths (build artifacts absent from
    // a fresh checkout, e.g. generated PDFs in /assets/pdf/) are reported as
    // warnings instead of broken links. See decision D6 in roadmap.md.
    this.respectGitignore = options.noGitignoreSkip !== true;
    this._gitignoreCache = new Map();

    this.stats = {
      totalFiles: 0,
      totalLinks: 0,
      brokenLinks: 0,
      externalLinks: 0,
      internalLinks: 0,
      warnings: 0,
      cachedLinks: 0,
      skippedLinks: 0,
    };

    this.brokenLinks = [];
    this.warnings = [];
    this.skippedLinks = [];
    this.checkedUrls = new Map();

    if (this.useCache) {
      this.loadCache();
    }
  }

  async run() {
    printHeader('🔗', 'Link Checker');

    // Find all markdown files
    const markdownFiles = await glob('**/*.md', {
      cwd: this.baseDir,
      ignore: ['node_modules/**', '_site/**', 'vendor/**'],
    });

    this.stats.totalFiles = markdownFiles.length;
    console.log(chalk.gray(`Found ${markdownFiles.length} markdown files\n`));

    // Process files in batches
    const batchSize = 5;
    for (let i = 0; i < markdownFiles.length; i += batchSize) {
      const batch = markdownFiles.slice(i, i + batchSize);
      await Promise.all(batch.map(file => this.checkFileLinks(file)));
    }

    // Save cache
    if (this.useCache) {
      this.saveCache();
    }

    this.printResults();
    return this.stats.brokenLinks === 0;
  }

  loadCache() {
    try {
      if (fs.existsSync(this.cacheFile)) {
        const cacheData = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8'));
        const now = Date.now();

        for (const [url, entry] of Object.entries(cacheData)) {
          if (entry.timestamp && now - entry.timestamp < this.cacheTTL) {
            this.checkedUrls.set(url, entry);
          }
        }

        console.log(chalk.gray(`Loaded ${this.checkedUrls.size} cached link results\n`));
      }
    } catch (error) {
      console.log(chalk.yellow(`Warning: Could not load cache: ${error.message}\n`));
    }
  }

  saveCache() {
    try {
      const cacheData = {};
      for (const [url, entry] of this.checkedUrls) {
        if (entry.success || !entry.isNetworkError) {
          cacheData[url] = { ...entry, timestamp: entry.timestamp || Date.now() };
        }
      }

      fs.writeFileSync(this.cacheFile, JSON.stringify(cacheData, null, 2));
      console.log(chalk.gray(`Saved ${Object.keys(cacheData).length} link results to cache\n`));
    } catch (error) {
      console.log(chalk.yellow(`Warning: Could not save cache: ${error.message}\n`));
    }
  }

  async checkFileLinks(filePath) {
    const fullPath = path.join(this.baseDir, filePath);

    try {
      const content = readFile(fullPath);
      const links = this.extractLinks(content);

      if (links.length > 0) {
        console.log(chalk.gray(`Checking ${links.length} links in ${filePath}`));
      }

      for (const link of links) {
        await this.checkSingleLink(link, filePath, content);
      }
    } catch (error) {
      this.warnings.push(`Error reading ${filePath}: ${error.message}`);
    }
  }

  extractLinks(content) {
    const links = [];

    // Strip code blocks before extracting links to avoid false positives
    // Remove fenced code blocks (```...```)
    let strippedContent = content.replace(/```[\s\S]*?```/g, '');
    // Remove inline code (`...`)
    strippedContent = strippedContent.replace(/`[^`]+`/g, '');
    // Blank out $$…$$ math so LaTeX like `[a-b](931.5)` is not read as a link.
    // Same-length replacement keeps match indices valid for line numbers.
    strippedContent = stripDollarMath(strippedContent);

    // Markdown links: [text](url)
    const markdownLinkRegex = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    let match;

    while ((match = markdownLinkRegex.exec(strippedContent)) !== null) {
      const [, text, url] = match;
      if (url && !url.startsWith('#')) {
        links.push({
          text: text.trim(),
          url: url.trim(),
          type: 'markdown',
          index: match.index,
        });
      }
    }

    // HTML links: <a href="url">
    const htmlLinkRegex = /<a[^>]+href=["']([^"']+)["'][^>]*>/gi;
    while ((match = htmlLinkRegex.exec(strippedContent)) !== null) {
      const [, url] = match;
      if (url && !url.startsWith('#')) {
        links.push({
          text: 'HTML link',
          url: url.trim(),
          type: 'html',
          index: match.index,
        });
      }
    }

    // Image links: ![alt](src)
    const imageRegex = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    while ((match = imageRegex.exec(strippedContent)) !== null) {
      const [, alt, src] = match;
      if (src) {
        links.push({
          text: alt || 'Image',
          url: src.trim(),
          type: 'image',
          index: match.index,
        });
      }
    }

    this.stats.totalLinks += links.length;
    return links;
  }

  async checkSingleLink(link, filePath, content) {
    const { url } = link;

    // Skip special protocols
    if (url.match(/^(mailto:|tel:|javascript:|data:)/i)) {
      return;
    }

    // Skip template syntax
    if (url.includes('{{') || url.includes('{%') || url.includes('${')) {
      return;
    }

    if (SKIPPED_EXTERNAL_URLS.has(url)) {
      return;
    }

    const lineNum = getLineNumber(content, link.index);

    if (this.isExternalLink(url)) {
      this.stats.externalLinks++;
      await this.checkExternalLink({ ...link, line: lineNum }, filePath);
    } else {
      this.stats.internalLinks++;
      await this.checkInternalLink({ ...link, line: lineNum }, filePath);
    }
  }

  isExternalLink(url) {
    return /^https?:\/\//.test(url);
  }

  warnExternal(link, filePath, reason) {
    this.warnings.push(`${filePath}:${link.line} - ${reason}: ${link.url}`);
    this.stats.warnings++;
  }

  async checkExternalLink(link, filePath) {
    const { url } = link;

    // Check cache first
    if (this.checkedUrls.has(url)) {
      const cached = this.checkedUrls.get(url);
      this.stats.cachedLinks++;
      if (cached.blocked || !cached.success) {
        this.warnExternal(
          link,
          filePath,
          cached.blocked ? 'HTTP 403 (likely bot-blocked)' : cached.error
        );
      }
      return;
    }

    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), this.timeout);

      let response = await fetch(url, {
        method: 'HEAD',
        headers: { 'User-Agent': this.userAgent },
        signal: controller.signal,
        redirect: 'follow',
      });

      // Some servers reject HEAD or non-browser clients (nvlpubs.nist.gov
      // answers HEAD with 404); retry once with GET and a browser User-Agent
      // before deciding the link is broken.
      if ([403, 404, 405].includes(response.status)) {
        response = await fetch(url, {
          method: 'GET',
          headers: { 'User-Agent': BROWSER_USER_AGENT, Accept: '*/*' },
          signal: controller.signal,
          redirect: 'follow',
        });
        response.body?.cancel();
      }

      clearTimeout(timeoutId);

      // A persistent 403 is usually bot protection (e.g. Akamai), not a dead
      // link: report it as a warning so it does not fail the check.
      if (response.status === 403) {
        this.checkedUrls.set(url, { success: true, blocked: true, timestamp: Date.now() });
        this.warnExternal(link, filePath, 'HTTP 403 (likely bot-blocked)');
        return;
      }

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      this.checkedUrls.set(url, { success: true, timestamp: Date.now() });
    } catch (error) {
      let errorMessage = error.message;
      let isNetworkError = false;

      if (error.name === 'AbortError') {
        errorMessage = `Timeout after ${this.timeout}ms`;
        isNetworkError = true;
      } else if (
        ['UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT'].includes(error.cause?.code) ||
        error.cause?.errors?.some(e => e.code === 'ETIMEDOUT')
      ) {
        // undici reports a TCP connect timeout as "fetch failed"; like a
        // request timeout, an unreachable host is transient, not a dead link.
        errorMessage = `Connect timeout: ${error.cause.code ?? 'ETIMEDOUT'}`;
        isNetworkError = true;
      } else if (
        error.code?.includes('ENOTFOUND') ||
        error.code?.includes('EAI_AGAIN') ||
        error.cause?.code?.includes('ENOTFOUND') ||
        error.cause?.code?.includes('EAI_AGAIN')
      ) {
        errorMessage = `Network error: ${error.message}`;
        isNetworkError = true;
      }

      this.checkedUrls.set(url, {
        success: false,
        error: errorMessage,
        isNetworkError,
        timestamp: Date.now(),
      });

      this.warnExternal(link, filePath, errorMessage);
    }
  }

  async checkInternalLink(link, filePath) {
    const { url } = link;

    // Remove anchors
    const urlPath = url.split('#')[0];
    if (!urlPath) return;

    // Root-absolute paths resolve against baseDir. Other relative paths resolve
    // against the linking file's directory (standard markdown), falling back to
    // baseDir for links written relative to the site root.
    const candidates = [];
    if (urlPath.startsWith('/')) {
      candidates.push(urlPath.substring(1));
    } else {
      const currentDir = path.dirname(path.join(this.baseDir, filePath));
      candidates.push(path.relative(this.baseDir, path.resolve(currentDir, urlPath)));
      if (!urlPath.startsWith('./') && !urlPath.startsWith('../')) {
        candidates.push(urlPath);
      }
    }

    // Check if file exists (try multiple extensions)
    const pathsToTry = [];
    for (const candidate of candidates) {
      const fullTargetPath = path.join(this.baseDir, candidate);
      pathsToTry.push(fullTargetPath);
      if (!path.extname(fullTargetPath)) {
        pathsToTry.push(`${fullTargetPath}.md`, `${fullTargetPath}.html`);
      }
    }

    const found = pathsToTry.some(p => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });

    if (!found) {
      // The target is missing from the working tree. If it is gitignored, it is
      // a build artifact (e.g. generated PDFs under /assets/pdf/) that is
      // intentionally absent from a fresh checkout — see decision D6. Treat it
      // as a non-fatal warning so CI link checks pass on generated assets.
      if (this.respectGitignore && candidates.some(c => this.isGitignored(c))) {
        this.skippedLinks.push({
          file: filePath,
          line: link.line,
          url: link.url,
          reason: 'Gitignored build artifact (skipped)',
        });
        this.stats.skippedLinks++;
        return;
      }
      this.addBrokenLink(link, filePath, 'File not found');
    }
  }

  /**
   * Check whether a path (relative to baseDir) is gitignored.
   *
   * Uses `git check-ignore` so all .gitignore semantics (directory patterns,
   * negation, nested .gitignore files) are honored. Results are cached. If git
   * is unavailable or the path is not in a git repo, returns false so that the
   * caller falls back to the default "broken link" behavior.
   * @param {string} relPath - Path relative to baseDir
   * @returns {boolean}
   */
  isGitignored(relPath) {
    if (this._gitignoreCache.has(relPath)) {
      return this._gitignoreCache.get(relPath);
    }

    let result;
    try {
      // `git check-ignore --quiet` exits 0 when the path is ignored, 1 otherwise.
      execFileSync('git', ['check-ignore', '--quiet', '--', relPath], {
        cwd: this.baseDir,
        stdio: 'ignore',
      });
      result = true;
    } catch {
      result = false;
    }

    this._gitignoreCache.set(relPath, result);
    return result;
  }

  addBrokenLink(link, filePath, error) {
    this.stats.brokenLinks++;
    this.brokenLinks.push({
      file: filePath,
      line: link.line,
      text: link.text,
      url: link.url,
      type: link.type,
      error,
    });
  }

  printResults() {
    printDivider();

    console.log(chalk.gray(`Files checked: ${this.stats.totalFiles}`));
    console.log(chalk.gray(`Total links: ${this.stats.totalLinks}`));
    console.log(chalk.gray(`Internal links: ${this.stats.internalLinks}`));
    console.log(chalk.gray(`External links: ${this.stats.externalLinks}`));
    if (this.stats.cachedLinks > 0) {
      console.log(chalk.gray(`Cached results used: ${this.stats.cachedLinks}`));
    }

    if (this.stats.brokenLinks === 0) {
      printSuccess(`No broken internal links. (${this.stats.totalLinks} checked)`);
    } else {
      console.log(chalk.red(`\n❌ Found ${this.stats.brokenLinks} broken links:\n`));

      this.brokenLinks.slice(0, 20).forEach((broken, i) => {
        console.log(chalk.red(`${i + 1}. ${broken.file}:${broken.line}`));
        console.log(chalk.gray(`   URL: ${broken.url}`));
        console.log(chalk.red(`   Error: ${broken.error}`));
      });

      if (this.brokenLinks.length > 20) {
        console.log(chalk.gray(`\n... and ${this.brokenLinks.length - 20} more`));
      }
    }

    if (this.stats.skippedLinks > 0) {
      console.log(
        chalk.gray(`\n⏭️  Skipped ${this.stats.skippedLinks} gitignored build-artifact link(s)`)
      );
      this.skippedLinks.slice(0, 10).forEach(skipped => {
        console.log(chalk.gray(`   ${skipped.file}:${skipped.line} - ${skipped.url}`));
      });
      if (this.skippedLinks.length > 10) {
        console.log(chalk.gray(`   ... and ${this.skippedLinks.length - 10} more`));
      }
    }

    if (this.warnings.length > 0) {
      console.log(chalk.yellow(`\n⚠️  ${this.warnings.length} warnings`));
      for (const warning of this.warnings) console.log(chalk.yellow(`   ${warning}`));
    }

    printDivider();
    printSummary(this.stats.brokenLinks, this.stats.warnings);
  }
}

// CLI Configuration — only run when executed directly, not when imported by tests.
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain)
  runCli({
    name: 'check-links',
    description: `Validates internal and external links in markdown files:
- Checks for broken internal links
- Reports external URL failures as warnings
- Caches results for faster runs`,
    flags: {
      timeout: {
        flag: '--timeout',
        description: 'Request timeout in milliseconds (default: 10000)',
        type: 'number',
        default: 10000,
      },
      noCache: {
        flag: '--no-cache',
        description: 'Disable persistent caching',
        default: false,
      },
      cacheTTL: {
        flag: '--cache-ttl',
        description: 'Cache TTL in days (default: 7)',
        type: 'number',
        default: 7,
      },
      noGitignoreSkip: {
        flag: '--no-gitignore-skip',
        description:
          'Fail (instead of warn) on internal links to gitignored build artifacts (default: skip)',
        default: false,
      },
    },
    examples: [
      'node scripts/check-links.js',
      'node scripts/check-links.js --timeout 5000',
      'node scripts/check-links.js --no-cache',
      'node scripts/check-links.js --no-gitignore-skip',
    ],
    run: async options => {
      const checker = new LinkChecker({
        timeout: options.timeout,
        noCache: options.noCache,
        cacheTTL: options.cacheTTL * 24 * 60 * 60 * 1000,
        noGitignoreSkip: options.noGitignoreSkip,
      });
      return checker.run();
    },
  });

export default LinkChecker;
