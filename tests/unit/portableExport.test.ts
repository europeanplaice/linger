import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import { exportPortableHtml, generateDiaryCardHtml } from '../../src/utils/portableExport';

describe('portableExport utility', () => {
  const sampleEntries = [
    { date: '2026-07-05', content: 'Awesome day writing TDD code with Antigravity AI!' },
    { date: '2026-07-04', content: 'Relaxing weekend reading books.' },
  ];

  it('generates self-contained HTML containing all diary entries', () => {
    const html = exportPortableHtml(sampleEntries);

    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('content.dir = \'auto\'');
    expect(html).toContain('Linger Diary Backup');
    expect(html).toContain('2026-07-05');
    expect(html).toContain('Awesome day writing TDD code with Antigravity AI!');
  });

  it('supports localized export metadata and escapes option fields', () => {
    const html = exportPortableHtml(sampleEntries, {
      language: 'ja',
      title: 'Linger 日記バックアップ',
      subtitle: 'ポータブル・オフラインビューアー',
      searchPlaceholder: '日記を検索...',
    });

    expect(html).toContain('<html lang="ja">');
    expect(html).toContain('<title>Linger 日記バックアップ</title>');
    expect(html).toContain('<h1>📖 Linger 日記バックアップ</h1>');
    expect(html).toContain('ポータブル・オフラインビューアー');
    expect(html).toContain('placeholder="日記を検索..."');

    const xssHtml = exportPortableHtml(sampleEntries, {
      language: 'en"><script>alert(1)</script>',
      title: '<script>alert(2)</script>',
      subtitle: '<img onerror="alert(3)">',
      searchPlaceholder: '" autofocus onfocus="alert(4)',
    });
    expect(xssHtml).not.toContain('<script>alert(1)</script>');
    expect(xssHtml).not.toContain('<script>alert(2)</script>');
    expect(xssHtml).not.toContain('<img onerror="alert(3)">');
    expect(xssHtml).toContain('&quot; autofocus onfocus=&quot;alert(4)');
  });

  it('safely escapes XSS injection attempts in entries and scripts', () => {
    const maliciousEntries = [
      {
        date: '2026-07-05"><script>alert("xss")</script>',
        content: '</script><script>console.log("hacked")</script>',
      },
    ];

    const html = exportPortableHtml(maliciousEntries);
    // Should use application/json script block or escape script tags
    expect(html).not.toContain('</script><script>console.log("hacked")</script>');
    expect(html).toContain('type="application/json"');

    const cardHtml = generateDiaryCardHtml(maliciousEntries[0]);
    expect(cardHtml).not.toContain('<script>');
    expect(cardHtml).toContain('&lt;script&gt;');
  });

  it('embeds a strict meta CSP matching the inline viewer script SHA-256', () => {
    const html = exportPortableHtml(sampleEntries);
    const openTag = '<script>';
    const scriptStart = html.indexOf(openTag);
    expect(scriptStart).toBeGreaterThanOrEqual(0);
    const bodyStart = scriptStart + openTag.length;
    const scriptEnd = html.indexOf('</script>', bodyStart);
    expect(scriptEnd).toBeGreaterThan(bodyStart);
    const expectedHash = createHash('sha256').update(html.slice(bodyStart, scriptEnd)).digest('base64');
    const cspMatch = html.match(/<meta http-equiv="Content-Security-Policy" content="([^"]+)">/);
    expect(cspMatch).toBeTruthy();
    expect(cspMatch![1]).toContain(`script-src 'sha256-${expectedHash}'`);
    expect(cspMatch![1]).toContain("connect-src 'none'");
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
  });
});
