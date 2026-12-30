/**
 * makeLspNavigator — builds a CodeNavigator over a language server.
 *
 * Spawn-per-call for now (one server per navigation). Heavyweight servers
 * (jdtls, rust-analyzer) move to the shared daemon in phase 2 without
 * changing this factory's contract.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import type { CodeLocation, CodeNavigator, NavigationHit, NavigationQuery, NavigationResult } from "@axn-dev/core";
import { LspClient, pathToUri, uriToPath } from "./client.js";

export interface LspNavigatorOptions {
  /** Navigator name for output (e.g. "lsp-ts"). */
  name: string;
  /** Server argv; string[] or resolved from the workspace root. */
  command: string[] | ((root: string) => string[]);
  /** Markers walked upward from the source file to find the workspace root. */
  rootMarkers: string[];
  /** languageId per extension — e.g. { ".ts": "typescript", ".tsx": "typescriptreact" }. */
  languageIds: Record<string, string>;
  /** Pause after didOpen so the server can load the project before cross-file
   *  queries — tsserver returns empty references while it is still loading. */
  warmupMs?: number;
  /** When the first query comes back empty, wait this long and retry once —
   *  cold servers answer empties while still loading the project. */
  retryWaitMs?: number;
  requestTimeoutMs?: number;
}

// ── Minimal LSP shapes (only what we consume) ───────────────────────────────

interface LspPosition { line: number; character: number }
interface LspRange { start: LspPosition; end: LspPosition }
interface LspLocation { uri: string; range: LspRange }
interface DocumentSymbol { name: string; kind: number; range: LspRange; selectionRange: LspRange; children?: DocumentSymbol[] }
interface SymbolInformation { name: string; kind: number; location: LspLocation }
interface CallHierarchyItem { name: string; kind: number; uri: string; range: LspRange; selectionRange: LspRange }
interface IncomingCall { from: CallHierarchyItem; fromRanges: LspRange[] }
interface OutgoingCall { to: CallHierarchyItem; fromRanges: LspRange[] }

// ── Pure helpers (tested without a server) ──────────────────────────────────

/** Flatten a hierarchical DocumentSymbol tree (or pass SymbolInformation through). */
export function flattenSymbols(symbols: (DocumentSymbol | SymbolInformation)[], uri: string): { name: string; kind: number; range: LspRange; selectionRange: LspRange }[] {
  const out: { name: string; kind: number; range: LspRange; selectionRange: LspRange }[] = [];
  for (const s of symbols) {
    if ("location" in s) {
      out.push({ name: s.name, kind: s.kind, range: s.location.range, selectionRange: s.location.range });
    } else {
      out.push({ name: s.name, kind: s.kind, range: s.range, selectionRange: s.selectionRange });
      if (s.children) out.push(...flattenSymbols(s.children, uri));
    }
  }
  return out;
}

/**
 * Pick the documentSymbol entry matching a CodeLocation: memberName preferred,
 * else the type. Exact name match only — fuzzy matches create wrong-position
 * surprises that are worse than the text-scan fallback.
 */
export function pickSymbolEntry<T extends { name: string; selectionRange: LspRange }>(flat: T[], location: CodeLocation): T | null {
  const wanted = location.memberName ?? location.typeName;
  const exact = flat.filter((s) => s.name === wanted);
  if (exact.length === 0) return null;
  if (location.line != null) {
    const onLine = exact.find((s) => s.selectionRange.start.line === location.line! - 1);
    if (onLine) return onLine;
  }
  return exact[0];
}

/** Text-scan fallback: first word-boundary occurrence of the symbol on/at the given line. */
export function positionByTextScan(fileText: string, location: CodeLocation): LspPosition | null {
  const wanted = location.memberName ?? location.typeName;
  const re = new RegExp(`\\b${wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
  const lines = fileText.split("\n");
  const candidates = location.line != null ? [location.line - 1, ...lines.keys()] : [...lines.keys()];
  const seen = new Set<number>();
  for (const i of candidates) {
    if (seen.has(i) || i < 0 || i >= lines.length) continue;
    seen.add(i);
    const m = re.exec(lines[i]);
    if (m) return { line: i, character: m.index };
  }
  return null;
}

/**
 * Workspace root for a file: the OUTERMOST ancestor dir holding a marker.
 * Innermost would scope a monorepo package's own package.json/tsconfig and
 * hide every sibling — LSP servers want the whole workspace (pnpm-workspace,
 * .git) as root.
 */
export function findRoot(from: string, markers: string[]): string {
  let dir = resolve(from);
  let top = dirname(dir);
  for (;;) {
    if (markers.some((m) => existsSync(join(dir, m)))) top = dir;
    const parent = dirname(dir);
    if (parent === dir) return top;
    dir = parent;
  }
}

const SYMBOL_KINDS: Record<number, string> = {
  1: "file", 2: "module", 3: "namespace", 4: "package", 5: "class", 6: "method",
  7: "property", 8: "field", 9: "constructor", 10: "enum", 11: "interface",
  12: "function", 13: "variable", 14: "constant",
};

// ── The navigator ───────────────────────────────────────────────────────────

export function makeLspNavigator(opts: LspNavigatorOptions): CodeNavigator {
  const languageIdFor = (path: string) => opts.languageIds[extname(path).toLowerCase()] ?? "plaintext";

  return {
    async navigate(query: NavigationQuery, location: CodeLocation, target?: CodeLocation): Promise<NavigationResult> {
      const root = findRoot(location.path, opts.rootMarkers);
      const command = typeof opts.command === "function" ? opts.command(root) : opts.command;
      const caveats: string[] = [];
      const client = await LspClient.start({
        command,
        cwd: root,
        rootUri: pathToUri(root),
        requestTimeoutMs: opts.requestTimeoutMs,
      });
      try {
        const fileText = readFileSync(location.path, "utf-8");
        await client.openDocument(location.path, languageIdFor(location.path), fileText);
        if (opts.warmupMs) await new Promise((r) => setTimeout(r, opts.warmupMs));

        const position = await resolvePosition(client, location, fileText, caveats);
        if (!position) {
          caveats.push(`symbol '${location.memberName ?? location.typeName}' not located in ${location.path}`);
          return { navigator: opts.name, hits: [], caveats };
        }

        const uri = pathToUri(location.path);
        if (process.env.LSP_NAV_DEBUG) console.error(`[lsp] root=${root} loc=${JSON.stringify(location)} pos=${JSON.stringify(position)}`);
        let hits = await dispatch(client, query, uri, position, caveats);
        if (hits.length === 0 && opts.retryWaitMs) {
          await new Promise((r) => setTimeout(r, opts.retryWaitMs));
          hits = await dispatch(client, query, uri, position, caveats);
        }
        if (process.env.LSP_NAV_DEBUG) console.error(`[lsp] hits=${JSON.stringify(hits)}`);
        if (hits.length === 0) caveats.push("no hits — the server may still be indexing; retry in a moment");
        return { navigator: opts.name, hits, caveats };
      } finally {
        await client.shutdown().catch(() => undefined);
      }
    },
  };

  async function resolvePosition(client: LspClient, location: CodeLocation, fileText: string, caveats: string[]): Promise<LspPosition | null> {
    try {
      const symbols = await client.request<(DocumentSymbol | SymbolInformation)[] | null>(
        "textDocument/documentSymbol",
        { textDocument: { uri: pathToUri(location.path) } },
      );
      if (symbols?.length) {
        const entry = pickSymbolEntry(flattenSymbols(symbols, pathToUri(location.path)), location);
        if (entry) return entry.selectionRange.start;
      }
    } catch {
      caveats.push("documentSymbol unavailable — fell back to text match");
    }
    return positionByTextScan(fileText, location);
  }

  async function dispatch(client: LspClient, query: NavigationQuery, uri: string, position: LspPosition, caveats: string[]): Promise<NavigationHit[]> {
    switch (query) {
      case "references": {
        const locs = await client.request<LspLocation[] | null>("textDocument/references", {
          textDocument: { uri }, position, context: { includeDeclaration: false },
        });
        return (locs ?? []).map(locationToHit);
      }
      case "implementations": {
        const res = await client.request<(LspLocation | { targetUri: string; targetRange: LspRange })[] | null>(
          "textDocument/implementation",
          { textDocument: { uri }, position },
        );
        return (res ?? []).map((r) => "targetUri" in r
          ? { path: uriToPath(r.targetUri), line: r.targetRange.start.line + 1, kind: "implementation" }
          : { ...locationToHit(r), kind: "implementation" });
      }
      case "callers":
      case "callees": {
        const items = await client.request<CallHierarchyItem[] | null>("textDocument/prepareCallHierarchy", {
          textDocument: { uri }, position,
        });
        if (!items?.length) {
          caveats.push("server returned no call-hierarchy item here (still indexing?)");
          return [];
        }
        if (query === "callers") {
          const calls = await client.request<IncomingCall[] | null>("callHierarchy/incomingCalls", { item: items[0] });
          return (calls ?? []).map((c) => ({
            path: uriToPath(c.from.uri),
            line: c.fromRanges[0]?.start.line != null ? c.fromRanges[0].start.line + 1 : c.from.range.start.line + 1,
            symbol: c.from.name,
            kind: SYMBOL_KINDS[c.from.kind] ?? "call",
          }));
        }
        const calls = await client.request<OutgoingCall[] | null>("callHierarchy/outgoingCalls", { item: items[0] });
        return (calls ?? []).map((c) => ({
          path: uriToPath(c.to.uri),
          line: c.to.range.start.line + 1,
          symbol: c.to.name,
          kind: SYMBOL_KINDS[c.to.kind] ?? "call",
        }));
      }
      case "impact":
      case "path":
        caveats.push(`'${query}' is not served by ${opts.name} — ripwire answers it (--engine ripwire).`);
        return [];
    }
  }
}

function locationToHit(l: LspLocation): NavigationHit {
  return { path: uriToPath(l.uri), line: l.range.start.line + 1 };
}
