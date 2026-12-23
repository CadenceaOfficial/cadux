/**
 * Pure-JS replacement for `@aws-sdk/xml-builder` in Cloudflare Workers (`workerd`).
 *
 * Wrangler bundles `@aws-sdk/xml-builder` using its `"browser"` field, which selects
 * `xml-parser.browser.js` (`new DOMParser()`). Cloudflare Workers has no `DOMParser`,
 * causing any S3 XML operation (`CreateMultipartUpload`, `ListParts`, `CompleteMultipartUpload`,
 * `ListObjectVersions`, `DeleteObjects`, `ListObjectsV2`) to fail with `DOMParser is not defined`.
 */

export interface Stringable {
  toString(): string;
}

const ATTR_ESCAPE_RE = /[&<>"]/g;
const ATTR_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
};

const ELEMENT_ESCAPE_RE = /[&"'<>\r\n\u0085\u2028]/g;
const ELEMENT_ESCAPE_MAP: Record<string, string> = {
  "&": "&amp;",
  '"': "&quot;",
  "'": "&apos;",
  "<": "&lt;",
  ">": "&gt;",
  "\r": "&#x0D;",
  "\n": "&#x0A;",
  "\u0085": "&#x85;",
  "\u2028": "&#x2028;",
};

const XML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function escapeAttribute(value: string): string {
  return value.replace(ATTR_ESCAPE_RE, (ch) => ATTR_ESCAPE_MAP[ch] ?? ch);
}

function escapeElement(value: string): string {
  return value.replace(ELEMENT_ESCAPE_RE, (ch) => ELEMENT_ESCAPE_MAP[ch] ?? ch);
}

export class XmlText implements Stringable {
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }

  toString(): string {
    return escapeElement(String(this.value));
  }
}

export class XmlNode implements Stringable {
  private name: string;
  readonly children: Stringable[];
  private attributes: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

  static of(name: string, childText?: string, withName?: string): XmlNode {
    const node = new XmlNode(name);
    if (childText !== undefined) {
      node.addChildNode(new XmlText(childText));
    }
    if (withName !== undefined) {
      node.withName(withName);
    }
    return node;
  }

  constructor(name: string, children: Stringable[] = []) {
    this.name = name;
    this.children = children;
  }

  withName(name: string): XmlNode {
    this.name = name;
    return this;
  }

  addAttribute(name: string, value: unknown): XmlNode {
    if (name !== "__proto__" && name !== "constructor" && name !== "prototype") {
      this.attributes[name] = value;
    }
    return this;
  }

  addChildNode(child: Stringable): XmlNode {
    this.children.push(child);
    return this;
  }

  removeAttribute(name: string): XmlNode {
    delete this.attributes[name];
    return this;
  }

  n(name: string): XmlNode {
    return this.withName(name);
  }

  c(child: Stringable): XmlNode {
    return this.addChildNode(child);
  }

  a(name: string, value: unknown): XmlNode {
    if (value != null) {
      this.addAttribute(name, value);
    }
    return this;
  }

  cc(input: Record<string, unknown>, field: string, withName = field): void {
    if (input[field] != null) {
      const node = XmlNode.of(field, String(input[field])).withName(withName);
      this.c(node);
    }
  }

  l(input: Record<string, unknown>, listName: string, memberName: string, valueProvider: () => XmlNode[]): void {
    if (input[listName] != null) {
      const nodes = valueProvider();
      for (const node of nodes) {
        node.withName(memberName);
        this.c(node);
      }
    }
  }

  lc(input: Record<string, unknown>, listName: string, memberName: string, valueProvider: () => XmlNode[]): void {
    if (input[listName] != null) {
      const nodes = valueProvider();
      const containerNode = new XmlNode(memberName);
      for (const node of nodes) {
        containerNode.c(node);
      }
      this.c(containerNode);
    }
  }

  toString(): string {
    const hasChildren = this.children.length > 0;
    let xmlText = `<${this.name}`;
    for (const attributeName of Object.keys(this.attributes)) {
      const attribute = this.attributes[attributeName];
      if (attribute != null) {
        xmlText += ` ${attributeName}="${escapeAttribute(String(attribute))}"`;
      }
    }
    return hasChildren
      ? `${xmlText}>${this.children.map((c) => c.toString()).join("")}</${this.name}>`
      : `${xmlText}/>`;
  }
}

function setSafeProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__" || key === "constructor" || key === "prototype") return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

class PureXmlParser {
  private readonly x: string;
  private readonly z: number;
  private i = 0;

  constructor(xml: string) {
    this.x = xml.replace(/\r\n?/g, "\n");
    this.z = this.x.length;
  }

  parse(): Record<string, unknown> {
    while (this.i < this.z) {
      this.trim();
      if (this.i >= this.z) break;
      if (this.isNext("<?")) {
        this.readTo("?>");
        this.trim();
      } else if (this.isNext("<!--")) {
        this.readTo("-->");
        this.trim();
      } else if (this.isNext("<!DOCTYPE", false)) {
        this.skipDoctype();
        this.trim();
      } else if (this.x[this.i] === "<") {
        const root = this.parseTag();
        const out: Record<string, unknown> = {};
        setSafeProperty(out, root.tag, root.value);
        return out;
      } else {
        throw new Error("@aws-sdk XML parse error: unexpected content.");
      }
    }
    throw new Error("@aws-sdk XML parse error: no root element.");
  }

  private isNext(prefix: string, caseSensitive = true): boolean {
    if (caseSensitive) {
      return this.x.startsWith(prefix, this.i);
    }
    return this.x.slice(this.i, this.i + prefix.length).toLowerCase() === prefix.toLowerCase();
  }

  private readTo(stop: string): string {
    const idx = this.x.indexOf(stop, this.i);
    if (idx === -1) {
      throw new Error(`@aws-sdk XML parse error: expected "${stop}" not found.`);
    }
    const result = this.x.slice(this.i, idx);
    this.i = idx + stop.length;
    return result;
  }

  private trim(): void {
    while (this.i < this.z && " \t\r\n".includes(this.x[this.i])) {
      this.i += 1;
    }
  }

  private readAttrValue(): string {
    const quote = this.x[this.i];
    if (quote !== '"' && quote !== "'") {
      throw new Error("@aws-sdk XML parse error: expected attribute quote.");
    }
    this.i += 1;
    let value = "";
    while (this.i < this.z && this.x[this.i] !== quote) {
      value += this.x[this.i];
      this.i += 1;
    }
    if (this.i >= this.z) {
      throw new Error("@aws-sdk XML parse error: unclosed attribute value.");
    }
    this.i += 1;
    return this.decodeEntities(value);
  }

  private parseTag(): { tag: string; value: unknown } {
    this.i += 1;
    let tag = "";
    while (this.i < this.z && !" \t\r\n>/".includes(this.x[this.i])) {
      tag += this.x[this.i];
      this.i += 1;
    }
    let hasAttrs = false;
    const attrs: Record<string, string> = {};
    while (this.i < this.z) {
      this.trim();
      if (">/".includes(this.x[this.i])) break;
      let name = "";
      while (this.i < this.z && !"= \t\r\n>/?".includes(this.x[this.i])) {
        name += this.x[this.i];
        this.i += 1;
      }
      this.trim();
      if (this.x[this.i] !== "=") break;
      this.i += 1;
      this.trim();
      setSafeProperty(attrs, name, this.readAttrValue());
      hasAttrs = true;
    }

    if (this.i >= this.z) {
      throw new Error("@aws-sdk XML parse error: unexpected end of input.");
    }
    if (this.x[this.i] === "/") {
      this.i += 1;
      if (this.i >= this.z || this.x[this.i] !== ">") {
        throw new Error("@aws-sdk XML parse error: expected > at the end of self-closing tag.");
      }
      this.i += 1;
      return { tag, value: hasAttrs ? attrs : "" };
    }
    if (this.x[this.i] !== ">") {
      throw new Error("@aws-sdk XML parse error: expected > at the end of opening tag.");
    }
    this.i += 1;

    const textParts: string[] = [];
    const childTags: Array<{ tag: string; value: unknown }> = [];
    let hasElementChild = false;

    while (this.i < this.z) {
      if (this.isNext("</")) break;
      if (this.x[this.i] === "<") {
        if (this.isNext("<!--")) {
          this.readTo("-->");
        } else if (this.isNext("<![CDATA[")) {
          this.i += 9;
          textParts.push(this.readTo("]]>"));
        } else if (this.isNext("<?")) {
          this.readTo("?>");
        } else {
          hasElementChild = true;
          childTags.push(this.parseTag());
        }
      } else {
        let text = "";
        while (this.i < this.z && this.x[this.i] !== "<") {
          text += this.x[this.i];
          this.i += 1;
        }
        textParts.push(this.decodeEntities(text));
      }
    }

    if (!this.isNext("</")) {
      throw new Error(`@aws-sdk XML parse error: missing closing tag </${tag}>.`);
    }
    this.i += 2;
    const closeTag = this.readTo(">").trim();
    if (closeTag !== tag) {
      throw new Error(`@aws-sdk XML parse error: mismatched tags <${tag}> and </${closeTag}>.`);
    }

    if (!hasAttrs && textParts.length === 0 && !hasElementChild) {
      return { tag, value: "" };
    }
    if (!hasAttrs && !hasElementChild) {
      const text = textParts.length === 1 ? textParts[0] : textParts.join("");
      if (text.trim() === "" && text.includes("\n")) {
        return { tag, value: "" };
      }
      return { tag, value: text };
    }

    const obj: Record<string, unknown> = {};
    for (const text of textParts) {
      if (text.trim() === "" && text.includes("\n")) continue;
      const existing = Object.prototype.hasOwnProperty.call(obj, "#text") ? String(obj["#text"]) : "";
      setSafeProperty(obj, "#text", existing + text);
    }
    for (const child of childTags) {
      if (child.tag === "__proto__" || child.tag === "constructor" || child.tag === "prototype") continue;
      if (Object.prototype.hasOwnProperty.call(obj, child.tag)) {
        const cur = obj[child.tag];
        if (Array.isArray(cur)) {
          cur.push(child.value);
        } else {
          setSafeProperty(obj, child.tag, [cur, child.value]);
        }
      } else {
        setSafeProperty(obj, child.tag, child.value);
      }
    }
    for (const [k, v] of Object.entries(attrs)) {
      setSafeProperty(obj, k, v);
    }
    return { tag, value: obj };
  }

  private skipDoctype(): void {
    this.i += 9;
    let depth = 0;
    while (this.i < this.z) {
      const c = this.x[this.i];
      if (c === "[") depth += 1;
      else if (c === "]") depth -= 1;
      else if (c === ">" && depth === 0) {
        this.i += 1;
        return;
      }
      this.i += 1;
    }
    throw new Error("@aws-sdk XML parse error: unclosed DOCTYPE.");
  }

  private decodeEntities(s: string): string {
    return s.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|([a-zA-Z][a-zA-Z0-9]{0,30}));/g, (_, hex, dec, named) => {
      if (hex) return String.fromCodePoint(parseInt(hex, 16));
      if (dec) return String.fromCodePoint(parseInt(dec, 10));
      return XML_ENTITIES[String(named)] ?? "";
    });
  }
}

export function parseXML(xml: string): Record<string, unknown> {
  return new PureXmlParser(xml).parse();
}
