const STRIPPED_TAGS = new Set([
  'SCRIPT',
  'IFRAME',
  'OBJECT',
  'EMBED',
  'LINK',
  'META',
  'BASE',
  'STYLE',
]);

const URL_ATTRS = new Set(['href', 'src', 'action', 'formaction', 'xlink:href']);

const UNSAFE_URL_SCHEME = /^(?:javascript|vbscript|data):/i;

function isUnsafeUrl(value: string): boolean {
  // Strip ASCII control chars and whitespace before checking scheme to defeat obfuscation like "java\tscript:"
  const normalized = value.replace(/[\u0000-\u0020]+/g, '');
  return UNSAFE_URL_SCHEME.test(normalized);
}

/**
 * Sanitizes untrusted HTML using an inert DOMParser document.
 * Strips dangerous elements, all inline event handler attributes (`on*`),
 * and dangerous URL schemes (`javascript:`, `vbscript:`, `data:`).
 */
export function sanitizeHtml(html: string): string {
  if (!html) return '';
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  const walk = (root: ParentNode): void => {
    const children = Array.from(root.childNodes);
    for (const node of children) {
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const el = node as Element;

      if (STRIPPED_TAGS.has(el.tagName.toUpperCase())) {
        el.remove();
        continue;
      }

      for (const attr of Array.from(el.attributes)) {
        const name = attr.name.toLowerCase();
        if (name.startsWith('on')) {
          el.removeAttribute(attr.name);
        } else if (URL_ATTRS.has(name) && isUnsafeUrl(attr.value)) {
          el.removeAttribute(attr.name);
        }
      }

      walk(el);
    }
  };

  walk(doc.body);
  return doc.body.innerHTML;
}
