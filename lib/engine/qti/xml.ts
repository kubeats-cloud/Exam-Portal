import { fail, issue, ok, type Result } from '../result';

/**
 * A deliberately small, deliberately hostile-input-shaped XML reader (Pass 13).
 *
 * ## Why this is hand-written rather than a dependency
 *
 * A QTI package is an UNTRUSTED upload — somebody mails a .zip to an examiner
 * and the examiner uploads it. The attacks on an XML parser are old, famous and
 * entirely mechanical:
 *
 *   * **XXE.** `<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>` and the
 *     document reads a server file into its own text. The `http://` form turns
 *     the worker into a port scanner and an SSRF proxy.
 *   * **Entity expansion ("billion laughs").** Ten nested entities, each
 *     referencing the previous one ten times, is a gigabyte of RAM from two
 *     kilobytes of input.
 *   * **External DTD / parameter entities.** The same thing, one indirection
 *     further out, and the reason "I disabled DOCTYPE" is often not enough in a
 *     parser that still fetches the external subset.
 *
 * Every one of those is a feature of the DTD subsystem. **This reader has no DTD
 * subsystem at all**, so there is nothing to disable, nothing to misconfigure
 * and no version of a library that quietly re-enables it. A `<!DOCTYPE` is
 * refused the moment it is seen, an entity reference that is not one of the five
 * XML predefines is refused where it is USED, and the reader is in `lib/engine`
 * — which the purity guard forbids from importing `node:fs`, `node:http` or
 * calling `fetch`. An external reference is therefore not merely disabled; there
 * is no code path that could follow one.
 *
 * The cost is honest: this is not a conforming XML processor. It does not
 * validate, it does not resolve namespaces into URIs, and it does not implement
 * entities. For reading an `<assessmentItem>` — elements, attributes, text,
 * CDATA and comments — that is exactly enough, and everything it does not
 * implement is something a question paper does not need.
 *
 * ## The budgets
 *
 * Refusal beats truncation everywhere here. A document that exceeds a limit is
 * REFUSED with the limit named, rather than parsed half-way: half an
 * `<assessmentItem>` is a question with some of its options missing, which is
 * precisely the silently-wrong import this pass exists to avoid.
 */

export interface XmlLimits {
  /** Characters of XML. Beyond this the document is not a question paper. */
  maxChars: number;
  /** Nesting depth. QTI's deepest legitimate nesting is about 8. */
  maxDepth: number;
  /** Elements in one document. */
  maxNodes: number;
  maxAttributesPerElement: number;
  /** Total characters of text content across the document. */
  maxTextChars: number;
  maxNameChars: number;
}

export const DEFAULT_XML_LIMITS: XmlLimits = {
  maxChars: 2_000_000,
  maxDepth: 64,
  maxNodes: 50_000,
  maxAttributesPerElement: 64,
  maxTextChars: 1_000_000,
  maxNameChars: 200,
};

export interface XmlElement {
  /** The name as written, prefix included: `imsqti:assessmentItem`. */
  name: string;
  /** The name with any prefix removed: `assessmentItem`. */
  local: string;
  prefix: string;
  attrs: Record<string, string>;
  children: XmlNode[];
}

export interface XmlText {
  text: string;
}

export type XmlNode = XmlElement | XmlText;

export function isElement(node: XmlNode): node is XmlElement {
  return (node as XmlElement).name !== undefined;
}

export function isText(node: XmlNode): node is XmlText {
  return (node as XmlText).text !== undefined && (node as XmlElement).name === undefined;
}

/* ---------------------------------------------------------------------------
 * Entities
 * ------------------------------------------------------------------------- */

/**
 * The five entities XML 1.0 predefines, and nothing else, ever.
 *
 * A reference to anything other than these — `&xxe;`, `&lol9;`, `&copy;` — is
 * refused rather than passed through as literal text. Passing it through would
 * be the quiet option, and it would mean a document whose entity expansion we
 * refused still rendered a stem with `&lol9;` in the middle of it, which a
 * reviewer would read as our bug rather than as the document's.
 */
const PREDEFINED: Readonly<Record<string, string>> = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
});

/** `&#38;` / `&#x26;`. One reference expands to ONE character, so no bomb. */
function decodeNumericRef(body: string): string | null {
  const hex = body.startsWith('x') || body.startsWith('X');
  const digits = hex ? body.slice(1) : body;
  if (digits.length === 0 || digits.length > 8) return null;
  if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) return null;

  const code = Number.parseInt(digits, hex ? 16 : 10);
  if (!Number.isFinite(code)) return null;
  // Outside Unicode, or a lone surrogate (which would produce an unpaired code
  // unit and travel into JSON as a replacement character).
  if (code <= 0 || code > 0x10ffff) return null;
  if (code >= 0xd800 && code <= 0xdfff) return null;
  // XML 1.0 forbids most C0 controls even as character references.
  if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) return null;

  return String.fromCodePoint(code);
}

function decodeEntities(raw: string, where: string): Result<string> {
  if (!raw.includes('&')) return ok(raw);

  let out = '';
  let index = 0;

  while (index < raw.length) {
    const amp = raw.indexOf('&', index);
    if (amp === -1) {
      out += raw.slice(index);
      break;
    }
    out += raw.slice(index, amp);

    const semi = raw.indexOf(';', amp + 1);
    // A bare `&` with no terminator is malformed XML, not text.
    if (semi === -1 || semi - amp > 64) {
      return fail(
        issue(
          where,
          'invalid_type',
          'an unterminated "&" was found; XML requires it to be written "&amp;"',
        ),
      );
    }

    const body = raw.slice(amp + 1, semi);

    if (body.startsWith('#')) {
      const decoded = decodeNumericRef(body.slice(1));
      if (decoded === null) {
        return fail(
          issue(where, 'not_allowed', `"&${body};" is not a valid XML character reference`),
        );
      }
      out += decoded;
    } else {
      const predefined = PREDEFINED[body];
      if (predefined === undefined) {
        /**
         * The second half of the entity-expansion refusal.
         *
         * A document declaring `<!ENTITY lol …>` was already refused at its
         * DOCTYPE; this catches a reference with no declaration in this file at
         * all — which is what an external-subset attack looks like from here,
         * and what a billion-laughs payload looks like if its DOCTYPE were ever
         * to slip past the check above.
         */
        return fail(
          issue(
            where,
            'not_allowed',
            `the entity "&${body};" is not one of XML's five predefined entities. ` +
              'This parser resolves no entity declarations at all, so a document that ' +
              'depends on them is refused rather than partly read.',
          ),
        );
      }
      out += predefined;
    }

    index = semi + 1;
  }

  return ok(out);
}

/* ---------------------------------------------------------------------------
 * The reader
 * ------------------------------------------------------------------------- */

const NAME_START = /[A-Za-z_:]/;
const NAME_CHAR = /[A-Za-z0-9_:.-]/;

interface Cursor {
  source: string;
  at: number;
}

/**
 * Parses one XML document into its root element.
 *
 * Returns a `Result`, never throws and never logs: a malformed or hostile
 * document is an ordinary outcome of reading an upload, and the message is what
 * the reviewer is shown.
 */
export function parseXml(source: string, limits: XmlLimits = DEFAULT_XML_LIMITS): Result<XmlElement> {
  if (typeof source !== 'string' || source.trim().length === 0) {
    return fail(issue('xml', 'required', 'this file is empty'));
  }

  if (source.length > limits.maxChars) {
    return fail(
      issue(
        'xml',
        'out_of_range',
        `this XML file is ${source.length} characters; the limit is ${limits.maxChars}`,
      ),
    );
  }

  // Strip a UTF-8 BOM: legal, and it would otherwise look like text before the
  // root element.
  const cursor: Cursor = { source: source.charCodeAt(0) === 0xfeff ? source.slice(1) : source, at: 0 };

  let nodes = 0;
  let textChars = 0;
  let root: XmlElement | null = null;

  // An explicit stack rather than recursion: a 50,000-deep document would blow
  // the JS stack before any depth limit of ours was consulted.
  const stack: XmlElement[] = [];

  while (cursor.at < cursor.source.length) {
    const next = cursor.source.indexOf('<', cursor.at);

    if (next === -1) {
      const trailing = cursor.source.slice(cursor.at);
      if (trailing.trim().length > 0 && stack.length > 0) {
        return fail(issue('xml', 'invalid_type', 'the document ends inside an element'));
      }
      break;
    }

    // --- text before the markup -------------------------------------------
    if (next > cursor.at) {
      const raw = cursor.source.slice(cursor.at, next);
      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        const decoded = decodeEntities(raw, `xml.${parent.local}`);
        if (!decoded.ok) return decoded as Result<XmlElement>;
        textChars += decoded.value.length;
        if (textChars > limits.maxTextChars) {
          return fail(
            issue(
              'xml',
              'out_of_range',
              `this document holds more than ${limits.maxTextChars} characters of text`,
            ),
          );
        }
        parent.children.push({ text: decoded.value });
      } else if (raw.trim().length > 0) {
        return fail(
          issue('xml', 'invalid_type', 'text was found outside the document\'s root element'),
        );
      }
    }

    cursor.at = next;

    // --- markup -------------------------------------------------------------
    const after = cursor.source.slice(next, next + 9);

    if (after.startsWith('<?')) {
      const end = cursor.source.indexOf('?>', next + 2);
      if (end === -1) {
        return fail(issue('xml', 'invalid_type', 'an unterminated processing instruction was found'));
      }
      cursor.at = end + 2;
      continue;
    }

    if (after.startsWith('<!--')) {
      const end = cursor.source.indexOf('-->', next + 4);
      if (end === -1) {
        return fail(issue('xml', 'invalid_type', 'an unterminated comment was found'));
      }
      cursor.at = end + 3;
      continue;
    }

    if (after.startsWith('<![CDATA[')) {
      const end = cursor.source.indexOf(']]>', next + 9);
      if (end === -1) {
        return fail(issue('xml', 'invalid_type', 'an unterminated CDATA section was found'));
      }
      const parent = stack[stack.length - 1];
      const text = cursor.source.slice(next + 9, end);
      textChars += text.length;
      if (textChars > limits.maxTextChars) {
        return fail(
          issue(
            'xml',
            'out_of_range',
            `this document holds more than ${limits.maxTextChars} characters of text`,
          ),
        );
      }
      // CDATA is literal by definition: no entity resolution, which is also why
      // it is not a way around the refusals above.
      if (parent !== undefined) parent.children.push({ text });
      cursor.at = end + 3;
      continue;
    }

    if (after.startsWith('<!')) {
      /**
       * THE XXE / BILLION-LAUGHS REFUSAL.
       *
       * `<!DOCTYPE`, `<!ENTITY`, `<!ELEMENT`, `<!ATTLIST`, `<!NOTATION` — the
       * whole DTD vocabulary — is refused here, at the first character, before
       * anything is read from it. No internal subset is scanned, no external
       * subset is fetched (this module cannot fetch), and no entity is declared.
       *
       * The message names the attack because the person reading it is an
       * examiner who has just been sent a file, and "this package tries to
       * define XML entities, which this importer refuses" is information they
       * can act on.
       */
      const kind = /^<!\s*([A-Za-z]+)/.exec(cursor.source.slice(next, next + 32))?.[1] ?? '';
      return fail(
        issue(
          'xml',
          'not_allowed',
          `this file contains an XML document-type declaration (<!${kind || 'DOCTYPE'}). ` +
            'Document type definitions and entity declarations are refused outright: they are ' +
            'how an uploaded file reads server files (XXE) or exhausts memory through nested ' +
            'entity expansion. Export the package without a DOCTYPE and upload it again.',
        ),
      );
    }

    if (after.startsWith('</')) {
      const close = cursor.source.indexOf('>', next + 2);
      if (close === -1) {
        return fail(issue('xml', 'invalid_type', 'an unterminated closing tag was found'));
      }
      const name = cursor.source.slice(next + 2, close).trim();
      const open = stack.pop();
      if (open === undefined) {
        return fail(
          issue('xml', 'invalid_type', `"</${name}>" closes an element that was never opened`),
        );
      }
      if (open.name !== name) {
        return fail(
          issue(
            'xml',
            'invalid_type',
            `"</${name}>" does not match the open element "<${open.name}>"`,
          ),
        );
      }
      cursor.at = close + 1;
      continue;
    }

    // --- an opening tag ------------------------------------------------------
    const tag = readTag(cursor, limits);
    if (!tag.ok) return tag as Result<XmlElement>;

    nodes += 1;
    if (nodes > limits.maxNodes) {
      return fail(
        issue('xml', 'out_of_range', `this document has more than ${limits.maxNodes} elements`),
      );
    }

    const element = tag.value.element;

    /**
     * XInclude is the other way a document reaches outside itself, and it is not
     * part of the DTD subsystem — so refusing DOCTYPE does not cover it. Nothing
     * in QTI uses it.
     */
    if (element.local === 'include' && element.attrs.href !== undefined) {
      return fail(
        issue(
          'xml',
          'not_allowed',
          'this file uses XInclude to pull in another document. External references are ' +
            'refused: a QTI item must be self-contained.',
        ),
      );
    }

    const parent = stack[stack.length - 1];
    if (parent === undefined) {
      if (root !== null) {
        return fail(issue('xml', 'invalid_type', 'this file has more than one root element'));
      }
      root = element;
    } else {
      parent.children.push(element);
    }

    if (!tag.value.selfClosing) {
      stack.push(element);
      if (stack.length > limits.maxDepth) {
        return fail(
          issue('xml', 'out_of_range', `this document nests deeper than ${limits.maxDepth} elements`),
        );
      }
    }
  }

  if (stack.length > 0) {
    return fail(
      issue('xml', 'invalid_type', `the element "<${stack[stack.length - 1]?.name}>" is never closed`),
    );
  }

  if (root === null) {
    return fail(issue('xml', 'required', 'this file contains no XML element'));
  }

  return ok(root);
}

function readTag(
  cursor: Cursor,
  limits: XmlLimits,
): Result<{ element: XmlElement; selfClosing: boolean }> {
  const { source } = cursor;
  let at = cursor.at + 1; // past '<'

  const first = source[at];
  if (first === undefined || !NAME_START.test(first)) {
    return fail(issue('xml', 'invalid_type', 'an element name was expected after "<"'));
  }

  const nameStart = at;
  while (at < source.length && NAME_CHAR.test(source[at] as string)) at += 1;
  const name = source.slice(nameStart, at);

  if (name.length > limits.maxNameChars) {
    return fail(issue('xml', 'out_of_range', 'an element name is unreasonably long'));
  }

  const attrs: Record<string, string> = {};
  let attributeCount = 0;

  for (;;) {
    while (at < source.length && /\s/.test(source[at] as string)) at += 1;

    const ch = source[at];
    if (ch === undefined) {
      return fail(issue('xml', 'invalid_type', `the tag "<${name}" is never closed`));
    }

    if (ch === '>') {
      at += 1;
      cursor.at = at;
      return ok({ element: makeElement(name, attrs), selfClosing: false });
    }

    if (ch === '/') {
      if (source[at + 1] !== '>') {
        return fail(issue('xml', 'invalid_type', `"/" must be followed by ">" in <${name}>`));
      }
      cursor.at = at + 2;
      return ok({ element: makeElement(name, attrs), selfClosing: true });
    }

    if (!NAME_START.test(ch)) {
      return fail(
        issue('xml', 'invalid_type', `unexpected "${ch}" in the tag <${name}>`),
      );
    }

    const attrNameStart = at;
    while (at < source.length && NAME_CHAR.test(source[at] as string)) at += 1;
    const attrName = source.slice(attrNameStart, at);

    if (attrName.length > limits.maxNameChars) {
      return fail(issue('xml', 'out_of_range', 'an attribute name is unreasonably long'));
    }

    while (at < source.length && /\s/.test(source[at] as string)) at += 1;
    if (source[at] !== '=') {
      return fail(
        issue(
          'xml',
          'invalid_type',
          `the attribute "${attrName}" of <${name}> has no value; XML requires one`,
        ),
      );
    }
    at += 1;
    while (at < source.length && /\s/.test(source[at] as string)) at += 1;

    const quote = source[at];
    if (quote !== '"' && quote !== "'") {
      return fail(
        issue(
          'xml',
          'invalid_type',
          `the value of "${attrName}" in <${name}> is not quoted`,
        ),
      );
    }
    at += 1;
    const valueStart = at;
    const end = source.indexOf(quote, at);
    if (end === -1) {
      return fail(
        issue('xml', 'invalid_type', `the value of "${attrName}" in <${name}> is never closed`),
      );
    }
    const rawValue = source.slice(valueStart, end);
    // `<` is never legal inside an attribute value; it means a malformed tag,
    // and accepting it is how a parser gets talked into reading markup as data.
    if (rawValue.includes('<')) {
      return fail(
        issue('xml', 'invalid_type', `the value of "${attrName}" in <${name}> contains "<"`),
      );
    }
    at = end + 1;

    const decoded = decodeEntities(rawValue, `xml.${name}@${attrName}`);
    if (!decoded.ok) return decoded as Result<{ element: XmlElement; selfClosing: boolean }>;

    if (attrs[attrName] !== undefined) {
      return fail(
        issue('xml', 'duplicate', `<${name}> has two "${attrName}" attributes`),
      );
    }

    attributeCount += 1;
    if (attributeCount > limits.maxAttributesPerElement) {
      return fail(
        issue(
          'xml',
          'out_of_range',
          `<${name}> has more than ${limits.maxAttributesPerElement} attributes`,
        ),
      );
    }

    attrs[attrName] = decoded.value;
  }
}

function makeElement(name: string, attrs: Record<string, string>): XmlElement {
  const colon = name.indexOf(':');
  return {
    name,
    local: colon === -1 ? name : name.slice(colon + 1),
    prefix: colon === -1 ? '' : name.slice(0, colon),
    attrs,
    children: [],
  };
}

/* ---------------------------------------------------------------------------
 * Traversal — namespace-prefix-blind, deliberately
 * ------------------------------------------------------------------------- */

/**
 * Every lookup below matches on the LOCAL name.
 *
 * QTI packages in the wild are written with the QTI namespace as the default
 * (`<assessmentItem xmlns="…imsqti_v2p1">`), with a prefix (`<qti:assessmentItem>`),
 * and occasionally with the wrong namespace URI altogether. Matching on the
 * prefix would reject the second; matching on a resolved URI would reject the
 * third, which is a real file somebody really needs to import. The local name
 * is what every one of them agrees on.
 */
export function childElements(element: XmlElement, local?: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of element.children) {
    if (!isElement(child)) continue;
    if (local === undefined || child.local === local) out.push(child);
  }
  return out;
}

export function firstChild(element: XmlElement, local: string): XmlElement | null {
  for (const child of element.children) {
    if (isElement(child) && child.local === local) return child;
  }
  return null;
}

/** Every descendant with this local name, depth-first, document order. */
export function findElements(element: XmlElement, local: string, limit = 1000): XmlElement[] {
  const out: XmlElement[] = [];
  const stack: XmlElement[] = [element];

  while (stack.length > 0 && out.length < limit) {
    const current = stack.shift() as XmlElement;
    if (current !== element && current.local === local) out.push(current);
    for (const child of current.children) if (isElement(child)) stack.push(child);
  }

  return out;
}

export function firstDescendant(element: XmlElement, local: string): XmlElement | null {
  return findElements(element, local, 1)[0] ?? null;
}

/** An attribute by exact name, falling back to its local name (`qti:href`). */
export function attr(element: XmlElement, name: string): string | null {
  const exact = element.attrs[name];
  if (exact !== undefined) return exact;
  for (const [key, value] of Object.entries(element.attrs)) {
    const colon = key.indexOf(':');
    if (colon !== -1 && key.slice(colon + 1) === name) return value;
  }
  return null;
}

/** All text in and under an element, with runs of whitespace collapsed. */
export function textContent(element: XmlElement, maxChars = 20_000): string {
  let out = '';
  const stack: XmlNode[] = [...element.children];

  while (stack.length > 0 && out.length < maxChars) {
    const node = stack.shift() as XmlNode;
    if (isElement(node)) {
      stack.unshift(...node.children);
    } else {
      out += node.text;
    }
  }

  return collapseWhitespace(out.slice(0, maxChars));
}

export function collapseWhitespace(text: string): string {
  return text.replace(/[ \t\r\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
}

/* ---------------------------------------------------------------------------
 * Writing
 * ------------------------------------------------------------------------- */

/**
 * Characters XML 1.0 cannot represent at all.
 *
 * Stripped rather than escaped, because there is no escape: `&#1;` is as illegal
 * as a literal 0x01. A stem that somehow holds one would otherwise produce a
 * package no parser — including ours — can read back, which is the worst kind of
 * export bug because it is invisible until somebody tries to use the file.
 */
export function stripInvalidXmlChars(text: string): string {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const legal =
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      (code >= 0x20 && code <= 0xd7ff) ||
      (code >= 0xe000 && code <= 0xfffd) ||
      (code >= 0x10000 && code <= 0x10ffff);
    if (legal) out += ch;
  }
  return out;
}

export function escapeXmlText(text: string): string {
  return stripInvalidXmlChars(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeXmlAttr(text: string): string {
  return escapeXmlText(text).replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
}

export interface XmlOut {
  tag: string;
  attrs?: Record<string, string | number | boolean | null | undefined>;
  /** Child elements and/or text. A string child is escaped as text. */
  children?: (XmlOut | string)[];
  /** Text content, as a convenience for the common single-text-child case. */
  text?: string;
}

/** Serialises a node tree. Indented, because a human reads these files. */
export function renderXml(node: XmlOut, depth = 0): string {
  const pad = '  '.repeat(depth);
  const attrs = Object.entries(node.attrs ?? {})
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([key, value]) => ` ${key}="${escapeXmlAttr(String(value))}"`)
    .join('');

  const children = node.children ?? [];
  const hasText = node.text !== undefined && node.text !== '';

  if (children.length === 0 && !hasText) {
    return `${pad}<${node.tag}${attrs}/>`;
  }

  if (children.length === 0 && hasText) {
    return `${pad}<${node.tag}${attrs}>${escapeXmlText(node.text as string)}</${node.tag}>`;
  }

  const body = children
    .map((child) =>
      typeof child === 'string'
        ? `${'  '.repeat(depth + 1)}${escapeXmlText(child)}`
        : renderXml(child, depth + 1),
    )
    .join('\n');

  return `${pad}<${node.tag}${attrs}>\n${body}\n${pad}</${node.tag}>`;
}

export function renderDocument(root: XmlOut): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${renderXml(root)}\n`;
}
