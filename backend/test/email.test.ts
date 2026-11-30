import { test } from 'node:test';
import assert from 'node:assert/strict';
import { extractContactEmail, isCrawlableUrl, normalizeWebsiteUrl } from '../src/scraper/email.js';

test('finds a contact email in page HTML', () => {
  const html = '<footer>Contact: <a href="mailto:Info@GreensideLandscaping.com">email us</a></footer>';
  assert.equal(extractContactEmail(html), 'info@greensidelandscaping.com');
});

test('skips retina asset names and placeholder domains', () => {
  const html = `
    <img src="/img/logo@2x.png">
    <img src="/img/hero@3x.webp">
    <p>you@example.com</p>
    <svg xmlns="http://www.w3.org/2000/svg"></svg> foo@w3.org
    <script>dsn: "abc@o123.ingest.sentry.io"</script>
    <p>hello@bakery.co.uk.</p>`;
  assert.equal(extractContactEmail(html), 'hello@bakery.co.uk');
});

test('returns null when there is no usable address', () => {
  assert.equal(extractContactEmail('<p>No contact here</p>'), null);
  assert.equal(extractContactEmail('<img src="icon@2x.png">'), null);
});

test('normalizeWebsiteUrl adds a protocol only when missing', () => {
  assert.equal(normalizeWebsiteUrl(' bakery.com '), 'http://bakery.com');
  assert.equal(normalizeWebsiteUrl('https://bakery.com'), 'https://bakery.com');
  assert.equal(normalizeWebsiteUrl('HTTP://bakery.com'), 'HTTP://bakery.com');
});

test('isCrawlableUrl allows public http(s) websites', () => {
  assert.equal(isCrawlableUrl('bakery.com'), true);
  assert.equal(isCrawlableUrl('https://www.bakery.co.uk/contact'), true);
  assert.equal(isCrawlableUrl('http://93.184.216.34/'), true);
});

test('isCrawlableUrl blocks local, private and non-http targets', () => {
  for (const url of [
    'http://localhost:5432',
    'http://127.0.0.1/',
    'http://10.0.0.5/admin',
    'http://172.20.1.1/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/',
    'http://[fd00::1]/',
    'http://printer.local/',
    'http://intranet/',
    'ftp://bakery.com/',
    'file:///etc/passwd',
    'http://user:pass@bakery.com/',
    'not a url at all',
  ]) {
    assert.equal(isCrawlableUrl(url), false, url);
  }
});
