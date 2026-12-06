// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { sanitizeHtml } from './sanitizeHtml';

describe('sanitizeHtml', () => {
  it('strips <script> tags and their contents', () => {
    const out = sanitizeHtml('<div>Hello</div><script>alert("xss")</script>');
    expect(out).toBe('<div>Hello</div>');
    expect(out).not.toContain('script');
    expect(out).not.toContain('alert');
  });

  it('strips inline on* event handler attributes', () => {
    const out = sanitizeHtml('<img src="/safe.png" onerror="alert(1)" onload="evil()" onclick="bad()">');
    expect(out).toContain('src="/safe.png"');
    expect(out).not.toContain('onerror');
    expect(out).not.toContain('onload');
    expect(out).not.toContain('onclick');
  });

  it('strips javascript:, vbscript:, and data: URLs in href, src, action, and formaction', () => {
    const html = [
      '<a href="javascript:alert(1)">js</a>',
      '<a href="  JaVa\tScRiPt:alert(2)">obfuscated</a>',
      '<a href="vbscript:msgbox(1)">vbs</a>',
      '<a href="data:text/html,<script>alert(1)</script>">data</a>',
      '<img src="javascript:alert(1)">',
      '<form action="javascript:steal()"><button formaction="data:text/html,boom">Submit</button></form>',
    ].join('');
    const out = sanitizeHtml(html);
    expect(out).not.toMatch(/javascript:/i);
    expect(out).not.toMatch(/vbscript:/i);
    expect(out).not.toMatch(/data:/i);
    expect(out).toContain('<a>js</a>');
    expect(out).toContain('<button>Submit</button>');
  });

  it('strips iframe, object, embed, link, meta, base, and style elements', () => {
    const html = [
      '<iframe src="https://evil.example"></iframe>',
      '<object data="evil.swf"></object>',
      '<embed src="evil.swf">',
      '<link rel="stylesheet" href="https://evil.example/x.css">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example">',
      '<base href="https://evil.example/">',
      '<style>body { display: none; }</style>',
      '<p>Safe text</p>',
    ].join('');
    const out = sanitizeHtml(html);
    expect(out).toBe('<p>Safe text</p>');
  });

  it('preserves legitimate interactive UI elements and data attributes', () => {
    const html =
      '<div data-part="0" data-ui-item="0">' +
      '<h2>Counter</h2>' +
      '<input data-ui-input="name" type="text" value="Alice" placeholder="Your name">' +
      '<select data-ui-input="choice"><option value="first">first</option></select>' +
      '<button data-ui-press="0" type="button">Add</button>' +
      '<a href="https://example.com">Docs</a>' +
      '</div>';
    const out = sanitizeHtml(html);
    expect(out).toContain('data-part="0"');
    expect(out).toContain('data-ui-item="0"');
    expect(out).toContain('data-ui-input="name"');
    expect(out).toContain('data-ui-press="0"');
    expect(out).toContain('<button data-ui-press="0" type="button">Add</button>');
    expect(out).toContain('<input data-ui-input="name" type="text" value="Alice" placeholder="Your name">');
    expect(out).toContain('href="https://example.com"');
  });
});
