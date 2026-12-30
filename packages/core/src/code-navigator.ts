/**
 * Code navigators — given a place in the code (a search hit, say), answer
 * structural questions about it: who calls it, what it calls, what extends or
 * implements it, where it is referenced.
 *
 * Core only defines the contract; plugins contribute navigators through their
 * `axn-dev` manifest:
 *
 *   "axn-dev": {
 *     "codeNavigators": [{ "name": "ripwire", "extensions": [".java", ".ts"], "entry": "dist/index.js" }]
 *   }
 *
 * The entry module must export `navigator` (or a default export): a
 * `CodeNavigator`. `extensions` are known statically, so picking a navigator
 * for a file never imports one that cannot serve it.
 */
import { existsSync } from "node:fs";
import { extname } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * `impact`: everything that reaches the symbol, transitively — what a change
 * to it can affect. `path`: the call chain from the symbol to a second one.
 */
export type NavigationQuery = "callers" | "callees" | "implementations" | "references" | "impact" | "path";

export const NAVIGATION_QUERIES: readonly NavigationQuery[] = ["callers", "callees", "implementations", "references", "impact", "path"];

/** A symbol at a known place in the code. */
export interface CodeLocation {
  /** Absolute path of the file declaring the symbol. */
  path: string;
  /** 1-based line of the declaration, when known. */
  line?: number;
  /** The type the symbol belongs to, or the type itself (simple name, e.g. `ModuleManagerImpl`). */
  typeName: string;
  /** The member name when the symbol is a method or constructor (e.g. `applyDeltas`); absent for a type. */
  memberName?: string;
  /** The type's fully qualified name (e.g. `info.magnolia.module.ModuleManagerImpl`), when known. */
  qualifiedName?: string;
}

export interface NavigationHit {
  /** Absolute path of the file the hit is in. */
  path: string;
  /** 1-based line, when the navigator reports one. */
  line?: number;
  /** Name of the enclosing symbol, when the navigator reports one. */
  symbol?: string;
  /** Navigator-specific kind, e.g. `method`, `extends`, `import`. */
  kind?: string;
  /** Engine that produced the hit, when several were fanned out (--engine a,b). */
  engine?: string;
}

export interface NavigationResult {
  navigator: string;
  hits: NavigationHit[];
  /**
   * What the reader must know to trust the hits — e.g. that counts are lower
   * bounds, or that the symbol was not found. Empty when there is nothing to say.
   */
  caveats: string[];
}

export interface CodeNavigator {
  /** @param target the second symbol, for `path`; ignored otherwise. */
  navigate(query: NavigationQuery, location: CodeLocation, target?: CodeLocation): Promise<NavigationResult>;
}

export interface CodeNavigatorSpec {
  /** Navigator name (for output and diagnostics). */
  name: string;
  /** File extensions it serves, lower-case with the dot (e.g. `.java`). Empty: every file. */
  extensions: string[];
  /** Queries it serves; absent/empty: all queries. */
  queries?: NavigationQuery[];
  /** Higher wins when several navigators serve the same (extension, query). Default 0. */
  priority?: number;
  /** Resolved absolute path to the navigator module. */
  entry: string;
}

const specs: CodeNavigatorSpec[] = [];
const loaded = new Map<string, CodeNavigator>();

/** Register a code navigator (spec form — the module loads on first use). */
export function registerCodeNavigator(spec: CodeNavigatorSpec): void {
  specs.push(spec);
}

/** Registered navigators that serve this file (and query), best priority first. */
export function codeNavigatorsFor(path: string, query?: NavigationQuery): readonly CodeNavigatorSpec[] {
  const ext = extname(path).toLowerCase();
  return specs
    .filter((s) => s.extensions.length === 0 || s.extensions.includes(ext))
    .filter((s) => !query || !s.queries?.length || s.queries.includes(query))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}

/** All registered navigator specs (for listing/debugging). */
export function codeNavigatorSpecs(): readonly CodeNavigatorSpec[] {
  return specs;
}

export async function loadCodeNavigator(spec: CodeNavigatorSpec): Promise<CodeNavigator> {
  const cached = loaded.get(spec.entry);
  if (cached) return cached;
  if (!existsSync(spec.entry)) {
    throw new Error(`Code navigator '${spec.name}' entry not found: ${spec.entry}`);
  }
  const mod = (await import(pathToFileURL(spec.entry).href)) as Record<string, unknown>;
  const navigator = (mod.navigator ?? mod.default) as CodeNavigator | undefined;
  if (typeof navigator?.navigate !== "function") {
    throw new Error(`Code navigator '${spec.name}' at ${spec.entry} must export 'navigator' or a default CodeNavigator`);
  }
  loaded.set(spec.entry, navigator);
  return navigator;
}

/** A spec token (e.g. `lsp` in `--engine lsp`) matches its navigator by name or `name-` prefix. */
function matchesEngine(spec: CodeNavigatorSpec, engine: string): boolean {
  return spec.name === engine || spec.name.startsWith(`${engine}-`);
}

async function runSpec(spec: CodeNavigatorSpec, query: NavigationQuery, location: CodeLocation, target?: CodeLocation): Promise<NavigationResult> {
  const result = await (await loadCodeNavigator(spec)).navigate(query, location, target);
  return { ...result, navigator: result.navigator || spec.name };
}

/** Fan-out: run every spec, merge hits deduped by path:line and tagged by engine. */
async function fanOut(specs: CodeNavigatorSpec[], query: NavigationQuery, location: CodeLocation, target?: CodeLocation): Promise<NavigationResult> {
  const results = await Promise.all(
    specs.map(async (spec) => {
      try {
        return await runSpec(spec, query, location, target);
      } catch (err) {
        return { navigator: spec.name, hits: [], caveats: [`${spec.name} failed: ${err instanceof Error ? err.message : err}`] };
      }
    }),
  );
  const seen = new Set<string>();
  const hits: NavigationHit[] = [];
  for (const r of results) {
    for (const h of r.hits) {
      const key = `${h.path}:${h.line ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ ...h, engine: h.engine ?? r.navigator });
    }
  }
  return {
    navigator: results.map((r) => r.navigator).join(" + "),
    hits,
    caveats: results.flatMap((r) => r.caveats),
  };
}

/**
 * Answer `query` for `location`.
 *
 * Without `engineGroups`: the serving navigators are tried best-priority first
 * until one succeeds — a failing navigator falls back to the next and its error
 * lands in `caveats`. Returns null when no navigator serves (file, query).
 *
 * With `engineGroups` (`--engine a,b>c`): each group is a fan-out of engine
 * tokens (`a` matches name or `name-…` prefix); groups are tried in order until
 * one yields hits or all fail. Unknown engine names throw.
 */
export async function navigateCode(
  query: NavigationQuery,
  location: CodeLocation,
  target?: CodeLocation,
  engineGroups?: string[][],
): Promise<NavigationResult | null> {
  const serving = codeNavigatorsFor(location.path, query);
  if (serving.length === 0) return null;

  if (!engineGroups) {
    const caveats: string[] = [];
    for (const spec of serving) {
      try {
        const result = await runSpec(spec, query, location, target);
        return { ...result, caveats: [...result.caveats, ...caveats] };
      } catch (err) {
        caveats.push(`${spec.name} failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    throw new Error(caveats.join("\n"));
  }

  const errors: string[] = [];
  for (const group of engineGroups) {
    const picked: CodeNavigatorSpec[] = [];
    for (const engine of group) {
      const matches = serving.filter((s) => matchesEngine(s, engine));
      if (matches.length === 0) errors.push(`engine '${engine}' does not serve ${location.path}`);
      picked.push(...matches);
    }
    if (picked.length === 0) continue;
    if (picked.length === 1) {
      try {
        return await runSpec(picked[0], query, location, target);
      } catch (err) {
        errors.push(`${picked[0].name} failed: ${err instanceof Error ? err.message : err}`);
        continue;
      }
    }
    const result = await fanOut(picked, query, location, target);
    if (result.hits.length > 0 || group === engineGroups[engineGroups.length - 1]) {
      result.caveats.push(...errors);
      return result;
    }
  }
  throw new Error(errors.join("\n") || "no engine could answer");
}
