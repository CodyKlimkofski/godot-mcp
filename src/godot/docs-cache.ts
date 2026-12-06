import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { GodotBinaryInfo } from "../types.js";
import { runGodotHeadless } from "./runner.js";

export interface DocsParamInfo {
  name: string;
  type: string;
  default?: string;
}

export interface DocsMatchItem {
  kind: "class" | "method" | "member" | "signal" | "constant";
  className: string;
  name: string;
  type?: string;
  returnType?: string;
  qualifiers?: string;
  params?: DocsParamInfo[];
  value?: string;
  defaultValue?: string;
  enumName?: string;
  description?: string;
}

export interface DocsLookupResult {
  found: boolean;
  className?: string;
  inherits?: string;
  briefDescription?: string;
  matches: DocsMatchItem[];
}

interface IndexedMethod {
  name: string;
  returnType?: string;
  qualifiers?: string;
  params?: DocsParamInfo[];
  description?: string;
}

interface IndexedMember {
  name: string;
  type?: string;
  defaultValue?: string;
  enumName?: string;
  description?: string;
}

interface IndexedSignal {
  name: string;
  params?: DocsParamInfo[];
  description?: string;
}

interface IndexedConstant {
  name: string;
  value?: string;
  enumName?: string;
  description?: string;
}

interface IndexedClass {
  name: string;
  inherits?: string;
  briefDescription?: string;
  methods: IndexedMethod[];
  members: IndexedMember[];
  signals: IndexedSignal[];
  constants: IndexedConstant[];
}

interface ApiIndex {
  godotVersion: string;
  classes: Record<string, IndexedClass>;
}

const MAX_CLASS_OVERVIEW_MATCHES = 100;
const MAX_SEARCH_MATCHES = 25;

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, (_, entity: string) => {
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        const code = entity.startsWith("#x")
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : `&${entity};`;
      }
    }
  });
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex = /([A-Za-z0-9_:-]+)="([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = attrRegex.exec(raw)) !== null) {
    attrs[match[1]] = decodeXmlEntities(match[2]);
  }
  return attrs;
}

function cleanText(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const cleaned = decodeXmlEntities(raw).replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

function extractTagText(block: string, tagName: string): string | undefined {
  const regex = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`);
  const match = regex.exec(block);
  return cleanText(match?.[1]);
}

function parseParams(block: string): DocsParamInfo[] | undefined {
  const params: DocsParamInfo[] = [];
  const paramRegex = /<param\b([^>]*)\/?>/g;
  let match: RegExpExecArray | null;
  while ((match = paramRegex.exec(block)) !== null) {
    const attrs = parseAttrs(match[1]);
    if (!attrs.name) continue;
    params.push({
      name: attrs.name,
      type: attrs.type ?? "Variant",
      ...(attrs.default !== undefined ? { default: attrs.default } : {}),
    });
  }
  return params.length ? params : undefined;
}

function parseClassXml(xml: string): IndexedClass | null {
  const classMatch = /<class\b([^>]*)>/.exec(xml);
  if (!classMatch) return null;
  const classAttrs = parseAttrs(classMatch[1]);
  if (!classAttrs.name) return null;

  const briefDescription = extractTagText(xml, "brief_description");

  const methods: IndexedMethod[] = [];
  const methodsSection = /<methods>([\s\S]*?)<\/methods>/.exec(xml)?.[1] ?? "";
  const methodRegex = /<method\b([^>]*?)(?:\/>|>([\s\S]*?)<\/method>)/g;
  let m: RegExpExecArray | null;
  while ((m = methodRegex.exec(methodsSection)) !== null) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.name) continue;
    const body = m[2] ?? "";
    const retMatch = /<return\b([^>]*)\/?>/.exec(body);
    const returnType = retMatch ? parseAttrs(retMatch[1]).type : undefined;
    const params = parseParams(body);
    const description = extractTagText(body, "description");
    methods.push({
      name: attrs.name,
      ...(returnType ? { returnType } : {}),
      ...(attrs.qualifiers ? { qualifiers: attrs.qualifiers } : {}),
      ...(params ? { params } : {}),
      ...(description ? { description } : {}),
    });
  }

  const members: IndexedMember[] = [];
  const membersSection = /<members>([\s\S]*?)<\/members>/.exec(xml)?.[1] ?? "";
  const memberRegex = /<member\b([^>]*?)(?:\/>|>([\s\S]*?)<\/member>)/g;
  while ((m = memberRegex.exec(membersSection)) !== null) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.name) continue;
    const desc = cleanText(m[2]);
    members.push({
      name: attrs.name,
      ...(attrs.type ? { type: attrs.type } : {}),
      ...(attrs.default !== undefined ? { defaultValue: attrs.default } : {}),
      ...(attrs.enum ? { enumName: attrs.enum } : {}),
      ...(desc ? { description: desc } : {}),
    });
  }

  const signals: IndexedSignal[] = [];
  const signalsSection = /<signals>([\s\S]*?)<\/signals>/.exec(xml)?.[1] ?? "";
  const signalRegex = /<signal\b([^>]*?)(?:\/>|>([\s\S]*?)<\/signal>)/g;
  while ((m = signalRegex.exec(signalsSection)) !== null) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.name) continue;
    const body = m[2] ?? "";
    const params = parseParams(body);
    const desc = extractTagText(body, "description");
    signals.push({
      name: attrs.name,
      ...(params ? { params } : {}),
      ...(desc ? { description: desc } : {}),
    });
  }

  const constants: IndexedConstant[] = [];
  const constantsSection = /<constants>([\s\S]*?)<\/constants>/.exec(xml)?.[1] ?? "";
  const constantRegex = /<constant\b([^>]*?)(?:\/>|>([\s\S]*?)<\/constant>)/g;
  while ((m = constantRegex.exec(constantsSection)) !== null) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.name) continue;
    const desc = cleanText(m[2]);
    constants.push({
      name: attrs.name,
      ...(attrs.value !== undefined ? { value: attrs.value } : {}),
      ...(attrs.enum ? { enumName: attrs.enum } : {}),
      ...(desc ? { description: desc } : {}),
    });
  }

  return {
    name: classAttrs.name,
    ...(classAttrs.inherits ? { inherits: classAttrs.inherits } : {}),
    ...(briefDescription ? { briefDescription } : {}),
    methods,
    members,
    signals,
    constants,
  };
}

async function collectXmlFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectXmlFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith(".xml")) {
      results.push(full);
    }
  }
  return results;
}

async function isDirWritable(dir: string): Promise<boolean> {
  try {
    await fs.mkdir(dir, { recursive: true });
    // Probe with an actual write because fs.access can miss sandbox restrictions.
    const probe = path.join(dir, `.probe-${process.pid}-${Math.random().toString(36).slice(2)}`);
    await fs.writeFile(probe, "");
    await fs.unlink(probe);
    return true;
  } catch {
    return false;
  }
}

function classMembersAsMatches(cls: IndexedClass): DocsMatchItem[] {
  return [
    ...cls.methods.map((item): DocsMatchItem => ({ kind: "method", className: cls.name, ...item })),
    ...cls.members.map((item): DocsMatchItem => ({ kind: "member", className: cls.name, ...item })),
    ...cls.signals.map((item): DocsMatchItem => ({ kind: "signal", className: cls.name, ...item })),
    ...cls.constants.map((item): DocsMatchItem => ({ kind: "constant", className: cls.name, ...item })),
  ];
}

export class GodotDocsCache {
  private readonly defaultCacheDir?: string;
  private readonly memoryCache = new Map<string, ApiIndex>();
  private readonly inFlight = new Map<string, Promise<ApiIndex>>();

  constructor(cacheDir?: string) {
    this.defaultCacheDir = cacheDir;
  }

  private async resolveCacheDir(explicitCacheDir?: string): Promise<string> {
    const candidate = explicitCacheDir ?? this.defaultCacheDir;
    if (candidate) {
      return candidate;
    }
    const homeCache = path.join(os.homedir(), ".cache", "godot-mcp");
    if (await isDirWritable(homeCache)) {
      return homeCache;
    }
    return path.join(os.tmpdir(), "godot-mcp-cache");
  }

  private async getOrBuildIndex(godot: GodotBinaryInfo, explicitCacheDir?: string): Promise<ApiIndex> {
    const cacheDir = await this.resolveCacheDir(explicitCacheDir);
    const versionDir = path.join(cacheDir, godot.version.raw);
    const indexPath = path.join(versionDir, "api-index.json");

    const inMemory = this.memoryCache.get(indexPath);
    if (inMemory) {
      return inMemory;
    }

    const existingBuild = this.inFlight.get(indexPath);
    if (existingBuild) {
      return existingBuild;
    }

    const buildPromise = this.loadOrBuildIndex(godot, versionDir, indexPath).finally(() => {
      this.inFlight.delete(indexPath);
    });
    this.inFlight.set(indexPath, buildPromise);
    return buildPromise;
  }

  private async loadOrBuildIndex(
    godot: GodotBinaryInfo,
    versionDir: string,
    indexPath: string,
  ): Promise<ApiIndex> {
    try {
      const raw = await fs.readFile(indexPath, "utf8");
      const parsed = JSON.parse(raw) as ApiIndex;
      if (parsed && typeof parsed.classes === "object" && Object.keys(parsed.classes).length > 0) {
        this.memoryCache.set(indexPath, parsed);
        return parsed;
      }
    } catch {
      // Cache miss or corrupt index; regenerate below.
    }

    const tmpXmlDir = await fs.mkdtemp(path.join(os.tmpdir(), "godot-doctool-"));
    const tmpIndexPath = path.join(
      versionDir,
      `.api-index-${process.pid}-${Math.random().toString(36).slice(2)}.tmp`,
    );
    try {
      const res = await runGodotHeadless({
        godot,
        args: ["--doctool", tmpXmlDir, "--no-docbase"],
        cwd: tmpXmlDir,
        timeoutMs: 60_000,
      });
      if (res.timedOut || res.exitCode !== 0) {
        throw new Error(
          `Godot --doctool failed (exit=${res.exitCode}, timedOut=${res.timedOut}): ${res.stderr.trim()}`,
        );
      }

      const xmlFiles = await collectXmlFiles(tmpXmlDir);
      const classes: Record<string, IndexedClass> = {};
      for (const xmlPath of xmlFiles) {
        const xml = await fs.readFile(xmlPath, "utf8");
        const parsedClass = parseClassXml(xml);
        if (parsedClass) {
          classes[parsedClass.name] = parsedClass;
        }
      }

      if (Object.keys(classes).length === 0) {
        throw new Error(`Godot --doctool produced no class XML files in ${tmpXmlDir}`);
      }

      const index: ApiIndex = { godotVersion: godot.version.raw, classes };
      await fs.mkdir(versionDir, { recursive: true });
      await fs.writeFile(tmpIndexPath, JSON.stringify(index), "utf8");
      await fs.rename(tmpIndexPath, indexPath);
      this.memoryCache.set(indexPath, index);
      return index;
    } catch (err) {
      await fs.rm(tmpIndexPath, { force: true }).catch(() => {});
      throw err;
    } finally {
      await fs.rm(tmpXmlDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private findClass(index: ApiIndex, className: string): IndexedClass | undefined {
    const direct = index.classes[className];
    if (direct) return direct;
    const lower = className.toLowerCase();
    for (const cls of Object.values(index.classes)) {
      if (cls.name.toLowerCase() === lower) {
        return cls;
      }
    }
    return undefined;
  }

  async lookup(
    godot: GodotBinaryInfo,
    query: { className?: string; member?: string; search?: string; cacheDir?: string },
  ): Promise<DocsLookupResult> {
    const index = await this.getOrBuildIndex(godot, query.cacheDir);

    if (query.className) {
      const cls = this.findClass(index, query.className);
      if (!cls) {
        return { found: false, matches: [] };
      }

      const filterText = (query.member ?? query.search)?.trim().toLowerCase();
      let matches: DocsMatchItem[] = [];

      if (filterText) {
        const visited = new Set<string>();
        let current: IndexedClass | undefined = cls;
        while (current && !visited.has(current.name)) {
          visited.add(current.name);
          const all = classMembersAsMatches(current);
          const exact = all.filter((m) => m.name.toLowerCase() === filterText);
          if (exact.length > 0) {
            matches = exact;
            break;
          }
          const partial = all.filter((m) => m.name.toLowerCase().includes(filterText));
          if (partial.length > 0 && matches.length === 0) {
            matches = partial;
          }
          current = current.inherits ? index.classes[current.inherits] : undefined;
        }
      } else {
        matches = classMembersAsMatches(cls).slice(0, MAX_CLASS_OVERVIEW_MATCHES);
      }

      return {
        found: query.member ? matches.length > 0 : true,
        className: cls.name,
        ...(cls.inherits ? { inherits: cls.inherits } : {}),
        ...(cls.briefDescription ? { briefDescription: cls.briefDescription } : {}),
        matches,
      };
    }

    const needle = (query.search ?? query.member)?.trim().toLowerCase();
    if (!needle) {
      return { found: false, matches: [] };
    }

    const scored: Array<{ score: number; item: DocsMatchItem }> = [];
    for (const cls of Object.values(index.classes)) {
      const clsLower = cls.name.toLowerCase();
      if (clsLower === needle) {
        scored.push({
          score: 100,
          item: { kind: "class", className: cls.name, name: cls.name, description: cls.briefDescription },
        });
      } else if (clsLower.startsWith(needle)) {
        scored.push({
          score: 70,
          item: { kind: "class", className: cls.name, name: cls.name, description: cls.briefDescription },
        });
      } else if (clsLower.includes(needle)) {
        scored.push({
          score: 40,
          item: { kind: "class", className: cls.name, name: cls.name, description: cls.briefDescription },
        });
      } else if (cls.briefDescription?.toLowerCase().includes(needle)) {
        scored.push({
          score: 15,
          item: { kind: "class", className: cls.name, name: cls.name, description: cls.briefDescription },
        });
      }

      for (const item of classMembersAsMatches(cls)) {
        const nameLower = item.name.toLowerCase();
        if (nameLower === needle) {
          scored.push({ score: 60, item });
        } else if (nameLower.includes(needle)) {
          scored.push({ score: 25, item });
        }
      }
    }

    scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
    const matches = scored.slice(0, MAX_SEARCH_MATCHES).map((entry) => entry.item);
    return {
      found: matches.length > 0,
      matches,
    };
  }
}
