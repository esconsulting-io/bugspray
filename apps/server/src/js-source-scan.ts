// Dependency-free scanning primitives for JavaScript/TypeScript/Vue sources.
// The PR gate has to read the target repository's router and import graph without
// running a bundler, so structure is recovered by masking comments, strings, and
// regular expressions and then walking the remaining brackets.

export type SourceString = {
  start: number;
  end: number;
  value: string;
};

export type MaskedSource = {
  source: string;
  masked: string;
  strings: SourceString[];
};

export type SourceRange = {
  start: number;
  end: number;
};

export type ObjectProperty = SourceRange & {
  key: string;
};

export type ObjectLiteral = SourceRange & {
  properties: ObjectProperty[];
  spreadCount: number;
};

export type ImportBinding = {
  local: string;
  specifier: string;
  imported: string;
};

export function maskSource(source: string): MaskedSource {
  const masked: string[] = new Array(source.length);
  const strings: SourceString[] = [];
  const blank = (from: number, to: number) => {
    for (let index = from; index < to && index < source.length; index += 1) {
      masked[index] = source[index] === "\n" ? "\n" : " ";
    }
  };
  let previous = "";
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      const newline = source.indexOf("\n", index);
      const stop = newline === -1 ? source.length : newline;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (char === "/" && next === "*") {
      const close = source.indexOf("*/", index + 2);
      const stop = close === -1 ? source.length : close + 2;
      blank(index, stop);
      index = stop;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      const literal = readString(source, index, char);
      if (char !== "`") {
        strings.push({ start: index, end: literal.end, value: literal.value });
      }
      blank(index, literal.end);
      index = literal.end;
      previous = "'";
      continue;
    }
    if (char === "/" && regexCanStart(previous)) {
      const end = readRegex(source, index);
      if (end > index) {
        blank(index, end);
        index = end;
        previous = "'";
        continue;
      }
    }
    masked[index] = char;
    if (!/\s/.test(char)) {
      previous = char;
    }
    index += 1;
  }
  return { source, masked: masked.join(""), strings };
}

export function stringsWithin({ strings }: MaskedSource, range: SourceRange): SourceString[] {
  return strings.filter(({ start, end }) => start >= range.start && end <= range.end);
}

export function firstStringWithin(source: MaskedSource, range: SourceRange): string | null {
  return stringsWithin(source, range)[0]?.value ?? null;
}

export function matchBracket(masked: string, start: number): number {
  const openers = "{[(";
  const closers = "}])";
  if (!openers.includes(masked[start])) {
    return -1;
  }
  let depth = 0;
  for (let index = start; index < masked.length; index += 1) {
    const char = masked[index];
    if (openers.includes(char)) {
      depth += 1;
    } else if (closers.includes(char)) {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

export function splitTopLevel(masked: string, start: number, end: number): SourceRange[] {
  const openers = "{[(";
  const closers = "}])";
  const ranges: SourceRange[] = [];
  let depth = 0;
  let entryStart = start;
  for (let index = start; index < end; index += 1) {
    const char = masked[index];
    if (openers.includes(char)) {
      depth += 1;
    } else if (closers.includes(char)) {
      depth -= 1;
    } else if (char === "," && depth === 0) {
      ranges.push({ start: entryStart, end: index });
      entryStart = index + 1;
    }
  }
  ranges.push({ start: entryStart, end });
  return ranges.filter((range) => masked.slice(range.start, range.end).trim().length > 0);
}

export function parseArrayLiteral(source: MaskedSource, start: number): SourceRange[] | null {
  if (source.masked[start] !== "[") {
    return null;
  }
  const close = matchBracket(source.masked, start);
  if (close === -1) {
    return null;
  }
  return splitTopLevel(source.masked, start + 1, close);
}

export function parseObjectLiteral(source: MaskedSource, start: number): ObjectLiteral | null {
  if (source.masked[start] !== "{") {
    return null;
  }
  const close = matchBracket(source.masked, start);
  if (close === -1) {
    return null;
  }
  const properties: ObjectProperty[] = [];
  let spreadCount = 0;
  for (const entry of splitTopLevel(source.masked, start + 1, close)) {
    const text = source.masked.slice(entry.start, entry.end);
    if (text.trim().startsWith("...")) {
      spreadCount += 1;
      continue;
    }
    const separator = topLevelColon(source.masked, entry);
    if (separator === -1) {
      continue;
    }
    const keyRange = { start: entry.start, end: separator };
    const key = readKey(source, keyRange);
    if (key === null) {
      continue;
    }
    properties.push({ key, start: separator + 1, end: entry.end });
  }
  return { start, end: close + 1, properties, spreadCount };
}

export function propertyRange(object: ObjectLiteral, key: string): SourceRange | null {
  const property = object.properties.find((candidate) => candidate.key === key);
  return property ? { start: property.start, end: property.end } : null;
}

export function parseImportBindings(source: MaskedSource): ImportBinding[] {
  const bindings: ImportBinding[] = [];
  for (const match of source.masked.matchAll(/\bimport\b([^;]*?)\bfrom\b/g)) {
    const clauseStart = match.index + match[0].length;
    const specifier = source.strings.find(({ start }) => start >= clauseStart)?.value;
    if (!specifier) {
      continue;
    }
    for (const binding of parseImportClause(match[1])) {
      bindings.push({ ...binding, specifier });
    }
  }
  return bindings;
}

export function scriptSections(source: string, filePath: string): string[] {
  if (!filePath.endsWith(".vue")) {
    return [source];
  }
  return [...source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]);
}

export function scanImportSpecifiers(source: string, filePath: string): string[] {
  const specifiers: string[] = [];
  for (const section of scriptSections(source, filePath)) {
    const masked = maskSource(section);
    const patterns = [/\bfrom\b/g, /\bimport\s*\(/g, /\brequire\s*\(/g, /\bimport\b/g];
    for (const pattern of patterns) {
      for (const match of masked.masked.matchAll(pattern)) {
        const after = match.index + match[0].length;
        const literal = masked.strings.find(({ start }) => start >= after);
        if (!literal) {
          continue;
        }
        // Only accept a literal that directly follows the keyword; anything further
        // away belongs to a later statement.
        if (masked.masked.slice(after, literal.start).trim().length > 0) {
          continue;
        }
        specifiers.push(literal.value);
      }
    }
  }
  return [...new Set(specifiers)];
}

function parseImportClause(clause: string): { local: string; imported: string }[] {
  const bindings: { local: string; imported: string }[] = [];
  const namespace = clause.match(/\*\s*as\s+([A-Za-z_$][\w$]*)/);
  if (namespace) {
    bindings.push({ local: namespace[1], imported: "*" });
  }
  const named = clause.match(/\{([\s\S]*)\}/);
  if (named) {
    for (const part of named[1].split(",")) {
      const trimmed = part.trim();
      if (!trimmed) {
        continue;
      }
      const aliased = trimmed.match(/^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/);
      if (aliased) {
        bindings.push({ local: aliased[2], imported: aliased[1] });
        continue;
      }
      const plain = trimmed.match(/^([A-Za-z_$][\w$]*)$/);
      if (plain) {
        bindings.push({ local: plain[1], imported: plain[1] });
      }
    }
  }
  const head = clause.replace(/\{[\s\S]*\}/, "").split(",")[0]?.trim() ?? "";
  const defaultBinding = head === "type" ? null : head.match(/^(?:type\s+)?([A-Za-z_$][\w$]*)$/);
  if (defaultBinding) {
    bindings.push({ local: defaultBinding[1], imported: "default" });
  }
  return bindings;
}

function topLevelColon(masked: string, range: SourceRange): number {
  const openers = "{[(";
  const closers = "}])";
  let depth = 0;
  for (let index = range.start; index < range.end; index += 1) {
    const char = masked[index];
    if (openers.includes(char)) {
      depth += 1;
    } else if (closers.includes(char)) {
      depth -= 1;
    } else if (char === ":" && depth === 0) {
      return index;
    }
  }
  return -1;
}

function readKey(source: MaskedSource, range: SourceRange): string | null {
  const identifier = source.masked.slice(range.start, range.end).trim();
  if (/^[A-Za-z_$][\w$]*$/.test(identifier)) {
    return identifier;
  }
  return firstStringWithin(source, range);
}

function readString(source: string, start: number, quote: string) {
  let value = "";
  let index = start + 1;
  while (index < source.length) {
    const char = source[index];
    if (char === "\\") {
      value += unescape(source[index + 1] ?? "");
      index += 2;
      continue;
    }
    if (char === quote) {
      return { end: index + 1, value };
    }
    value += char;
    index += 1;
  }
  return { end: source.length, value };
}

function unescape(char: string) {
  if (char === "n") return "\n";
  if (char === "r") return "\r";
  if (char === "t") return "\t";
  return char;
}

function regexCanStart(previous: string) {
  return previous === "" || !/[\w$)\]]/.test(previous);
}

function readRegex(source: string, start: number) {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const char = source[index];
    if (char === "\n") {
      return start;
    }
    if (char === "\\") {
      index += 2;
      continue;
    }
    if (char === "[") {
      inClass = true;
    } else if (char === "]") {
      inClass = false;
    } else if (char === "/" && !inClass) {
      index += 1;
      while (index < source.length && /[a-z]/i.test(source[index])) {
        index += 1;
      }
      return index;
    }
    index += 1;
  }
  return start;
}
