import { describe, expect, it } from 'vitest';
import { renderMarkdown } from '../src/markdown';

describe('markdown.formatting-xss', () => {
  it('renders headings, emphasis, lists, links, blockquotes and code', () => {
    const html = renderMarkdown(
      [
        '# Heading',
        '',
        '*em* and **strong**',
        '',
        '- one',
        '- two',
        '',
        '[link](https://example.com)',
        '',
        '> quote',
        '',
        'inline `code`',
        '',
        '```js',
        'const x = 1;',
        '```',
      ].join('\n'),
    );
    expect(html).toContain('<h1>Heading</h1>');
    expect(html).toContain('<em>em</em>');
    expect(html).toContain('<strong>strong</strong>');
    expect(html).toContain('<li>one</li>');
    expect(html).toContain('<a href="https://example.com">link</a>');
    expect(html).toContain('<blockquote>');
    expect(html).toContain('<code>code</code>');
    expect(html).toContain('<pre><code class="language-js">');
  });

  it('escapes raw HTML and scripts', () => {
    const html = renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>\n\n<div>raw</div>');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<div>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&lt;img');
  });

  it('blocks unsafe link schemes and does not render images', () => {
    const js = renderMarkdown('[click](javascript:alert(1))');
    expect(js).not.toMatch(/href="(javascript|data|vbscript|file):/i);
    expect(js).not.toContain('<script');

    const data = renderMarkdown('[click](data:text/html,<script>alert(1)</script>)');
    expect(data).not.toMatch(/href="(javascript|data|vbscript|file):/i);
    expect(data).not.toContain('<script');

    const image = renderMarkdown('![alt](https://evil.example/pixel.png)');
    expect(image).not.toContain('<img');
    expect(image).not.toContain('src="https://evil.example');
  });
});
