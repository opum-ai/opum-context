/**
 * commands/query.ts — `lore query ["<text>"] [--type <T>] [--tag <t>]… [--status <S>] [--field k=v]… [--limit <n>]`.
 *
 * The thin, read-only layer behind the bundle's full-text search (cli-surface
 * §query; LORE-33). Commander supplies a verified indexed {@link BundleGraph}
 * with automatic reference fallback; direct core callers retain the reference
 * loader. The optional search text and frontmatter filters then go to the pure
 * {@link query} engine, which keeps concepts matching every filter, ranks them
 * by BM25 relevance, and returns the top `--limit` hits with a bounded-output
 * signal. **No vectors, RAG, or chunking** (ADR-0018): the lexical index remains
 * deterministic and in memory.
 *
 * Output follows the uniform CLI modes: the `{schemaVersion, kind: "query.results",
 * data}` envelope under the global `--json`, otherwise a ranked listing — one
 * `<id>  [<type>]  (<score>)  — <snippet>` line per hit followed by the §3 truncation
 * footer when the `--limit` cap dropped matches. There is no command-specific JSON
 * flag; machine consumers use the same `--json` they use everywhere. The pretty and
 * plain renderers are identical (the listing is structural — no severities to color),
 * so they share one renderer.
 *
 * Validation lives here (the ranking/filtering stays pure in `core/query.ts`): an
 * unknown flag, a repeated `--type`/`--status`/`--limit`, a value-less value flag, a
 * non-integer/too-large/non-positive `--limit`, a malformed `--field` (no `=` or an
 * empty key), or a second positional is a `usage` error (exit 2). `query` never looks
 * an id up, so there is no `not_found` path — zero hits is a normal exit 0.
 */

import { join } from "node:path";
import type { BacklogAdapter } from "../adapters/backlog";
import type { ForgeAdapter } from "../adapters/forge";
import { loadBundle } from "../core/bundle";
import { inStartedName } from "../core/command-name";
import {
  type CrossRefCoverage,
  type CrossRefGit,
  type CrossRefResult,
  type CrossRefSelection,
  loadCrossRef,
  unreadableWarning,
} from "../core/cross-ref";
import { loadProfile, type Profile } from "../core/profile";
import { type FieldFilter, type QueryHit, type QueryResult, query } from "../core/query";
import {
  incompleteError,
  incompleteLine,
  type RecordProblems,
  recordProblems,
  recordsFor,
} from "../core/record-problems";
import {
  loadRetrievalGraph,
  type RetrievalBackend,
  type RetrievalGraphLoader,
  withRetrievalBackend,
} from "../core/retrieval";
import { DOCS_DIR } from "../core/scaffold";
import type { WorkspaceRetrievalContext, WorkspaceRetrievalSelection } from "../core/workspace-retrieval";
import { EXIT_OK, LoreError, singleLine, stripAnsiAndControls, WarningCollector, type Writer } from "../errors";
import { emit, type OutputContext, type Renderable, renderTruncationLine, truncation } from "../output";
import { acrossRefsSelection, optionValues, parseCommandArgs, singleOptionValue, workspaceSelection } from "./args";

/** Options for {@link runQuery}; `root` and the streams are injectable for tests. */
export interface QueryCommandOptions {
  /** The repo root the `docs/` bundle resolves against. */
  root: string;
  /** The resolved output mode/color (from `output.ts`). */
  output: OutputContext;
  /** The command's normalized positional + flag tokens from Commander. */
  args: readonly string[];
  /** stdout sink; defaults to `process.stdout`. */
  stdout?: Writer;
  /** stderr sink for advisory warnings; defaults to `process.stderr`. */
  stderr?: Writer;
  /** Backlog snapshot seam used only by indexed projection freshness/builds. */
  adapter?: BacklogAdapter;
  /** Indexed/reference selector injected by the Commander handler or conformance tests. */
  retrieval?: RetrievalGraphLoader;
  /**
   * The cross-ref view's seams, injectable for tests (`forge`/`git`/clock). Production passes none
   * and the real `gh` adapter and real git are used (LCLI-652).
   */
  crossRef?: {
    readonly forge?: ForgeAdapter;
    readonly git?: CrossRefGit;
    readonly now?: () => Date;
  };
}

/** The parsed form of `lore query`'s arguments. */
interface QueryArgs {
  /** The free-text search (the optional positional); `undefined` means filters-only. */
  text?: string;
  /** `--type` (at most once). */
  type?: string;
  /** `--status` (at most once). */
  status?: string;
  /** `--limit` (at most once); `undefined` falls back to the engine default. */
  limit?: number;
  /** `--tag` values, in order (repeatable). */
  tags: string[];
  /** `--field key=value` filters, in order (repeatable). */
  fields: FieldFilter[];
  readonly workspace?: WorkspaceRetrievalSelection;
  /** The `--across-refs` selection, when the flag was given. */
  readonly acrossRefs?: CrossRefSelection;
  /** `--allow-partial`: answer an incomplete view instead of refusing it with exit 6. */
  readonly allowPartial: boolean;
}

/** The narrow-it hint on the §3 truncation line (AC#2) — the actionable ways to bound a broad result. */
const NARROW_HINT = "narrow with --type/--tag/--status/--field, or raise --limit";

/**
 * Run `lore query`: parse the arguments, load the bundle, search it, emit the
 * `query.results`, and return `0`. A bad flag/positional throws a `usage`
 * {@link LoreError} (exit `2`); there is no not-found path (zero hits is a normal `0`).
 */
export function runQuery(options: QueryCommandOptions): number | Promise<number> {
  const parsed = parseQueryArgs(options.args);
  const advisories = new WarningCollector();
  if (parsed.acrossRefs !== undefined) {
    // The cross-ref view is its own read path (LCLI-652): it loads every ref's bundle through the
    // reference loader and never touches the working tree's bundle or profile, so it returns
    // before either is loaded here.
    return loadCrossRef({
      root: options.root,
      selection: parsed.acrossRefs,
      query: {
        text: parsed.text,
        type: parsed.type,
        tags: parsed.tags,
        status: parsed.status,
        fields: parsed.fields,
      },
      ...(parsed.limit !== undefined ? { limit: parsed.limit } : {}),
      ...(parsed.allowPartial ? { allowPartial: true } : {}),
      warnings: advisories,
      ...(options.crossRef !== undefined ? options.crossRef : {}),
    }).then((result) => {
      advisories.flush({ color: options.output.color, stderr: options.stderr });
      emit(crossRefRenderable(result), options.output, options.stdout);
      return EXIT_OK;
    });
  }
  // Loaded before the retrieval branch, not after it: BOTH backends resolve `--type` through
  // this profile's deprecated aliases (LCLI-554), and the indexed path returns before the
  // in-memory path's own load was ever reached.
  const profile = loadProfile({ root: options.root });
  // Broken pages are collected (OCTX-993) so one unreadable page does not end the answer. The
  // collector reaches ONLY the in-memory reference load: the indexed build and the workspace path
  // stay strict, so a partial answer is always answered from the in-memory path and an index is
  // never published from part of the pages.
  const malformedByPath = new Map<string, unknown>();
  const retrieval = options.retrieval ?? (parsed.workspace !== undefined ? loadRetrievalGraph : undefined);
  if (retrieval !== undefined) {
    return retrieval({
      root: options.root,
      warnings: advisories,
      frontmatterLint: false,
      adapter: options.adapter,
      ...(parsed.workspace !== undefined ? { workspace: parsed.workspace } : { malformedByPath }),
    }).then(async (loaded) => {
      try {
        const indexedResult = await loaded.indexed?.query({
          text: parsed.text,
          type: parsed.type,
          tags: parsed.tags,
          status: parsed.status,
          fields: parsed.fields,
          limit: parsed.limit,
          profile,
        });
        return finishQuery(
          options,
          parsed,
          loaded.graph,
          advisories,
          loaded.backend,
          indexedResult,
          loaded.workspace,
          profile,
          malformedByPath,
        );
      } finally {
        await loaded.dispose?.();
      }
    });
  }
  const graph = loadBundle(join(options.root, DOCS_DIR), {
    warnings: advisories,
    frontmatterLint: false,
    profile,
    malformedByPath,
  });
  return finishQuery(options, parsed, graph, advisories, "reference", undefined, undefined, profile, malformedByPath);
}

function finishQuery(
  options: QueryCommandOptions,
  parsed: QueryArgs,
  graph: ReturnType<typeof loadBundle>,
  advisories: WarningCollector,
  backend: RetrievalBackend,
  indexedResult?: QueryResult,
  workspace?: WorkspaceRetrievalContext,
  profile?: Profile,
  malformedByPath?: ReadonlyMap<string, unknown>,
): number {
  const data =
    indexedResult ??
    query(graph, {
      text: parsed.text,
      type: parsed.type,
      tags: parsed.tags,
      status: parsed.status,
      fields: parsed.fields,
      limit: parsed.limit,
      ...(profile !== undefined ? { profile } : {}),
    });
  const scoped: QueryResult =
    workspace === undefined
      ? data
      : {
          ...data,
          hits: data.hits.map((hit) => ({ ...hit, provenance: workspace.provenanceById.get(hit.id) })),
          workspace: workspace.scope,
        };
  // A collected page error that is not a page-validation error (a permission error, a vanished
  // file) keeps today's refusal: recordsFor throws the first collected error, nothing is emitted.
  const records = recordsFor(malformedByPath, DOCS_DIR);
  const incomplete = records.length > 0;
  const problems = recordProblems(incomplete, records);
  if (!incomplete || options.output.mode !== "json") {
    advisories.flush({ color: options.output.color, stderr: options.stderr });
  }
  // In `--json` an incomplete answer still carries the success-shaped envelope (marked partial by
  // `recordProblems.incomplete`) and stderr stays exactly one error object, so the advisories are
  // not flushed beside it (cli-contract §4.3, §5.2). Text mode keeps the load's other warnings and
  // ends the listing with the `Incomplete:` line; the error itself is thrown AFTER the output.
  // `recordProblems` is reported only when a page was collected — a clean bundle's envelope stays
  // byte-identical to what it was — and the workspace view stays strict and reports no key.
  emit(
    queryRenderable(withRetrievalBackend(scoped, backend), problems, workspace === undefined && records.length > 0),
    options.output,
    options.stdout,
  );
  if (incomplete) {
    throw incompleteError(records);
  }
  return EXIT_OK;
}

// ── Argument parsing ───────────────────────────────────────────────────────────

/**
 * Parse `query`'s tokens into the optional text positional and the value flags
 * (`--type`/`--status`/`--limit` at most once each; `--tag`/`--field` repeatable),
 * also accepting the `--flag=value` form. Commander has already resolved Lore's
 * global flags, so a `--`-prefixed token here is a command flag: an unrecognized one
 * is a `usage` error, as is a repeated single-value flag, a value-less value flag, a
 * non-integer/out-of-range `--limit`, a malformed `--field`, or a second positional.
 * A `--` ends option parsing.
 */
function parseQueryArgs(args: readonly string[]): QueryArgs {
  const parsed = parseCommandArgs(args, "query");
  const workspace = workspaceSelection(parsed);
  const positionals = parsed.positionals;
  const trimmed = (name: string): string | undefined => {
    const value = singleOptionValue(parsed, name);
    if (value === undefined) return undefined;
    const result = value.trim();
    if (result === "") throw usage(`--${name} needs a value`, `pass a value, e.g. \`--${name} orders\``);
    return result;
  };
  const type = trimmed("type");
  const status = trimmed("status");
  const rawLimit = singleOptionValue(parsed, "limit");
  if (rawLimit === "") throw usage("--limit needs a value", "pass a value, e.g. `--limit orders`");
  const limit = rawLimit === undefined ? undefined : parseCount("--limit", rawLimit);
  const tags = optionValues(parsed, "tag").map((value) => {
    const tag = value.trim();
    if (tag === "") throw usage("--tag needs a value", "pass a value, e.g. `--tag orders`");
    return tag;
  });
  const fields = optionValues(parsed, "field").map(parseFieldFilter);
  if (positionals.length > 1) {
    throw usage(
      `unexpected argument "${positionals[1]}"`,
      inStartedName('pass one quoted search string, e.g. `opum-context query "soft delete retention"`'),
    );
  }
  const acrossRefs = acrossRefsSelection(parsed);
  if (acrossRefs !== undefined && workspace !== undefined) {
    throw usage(
      "--across-refs cannot be combined with --workspace",
      "one explicit scope per invocation — drop one of the two",
    );
  }
  const allowPartial = (parsed.counts.get("allow-partial") ?? 0) > 0;
  return { text: positionals[0], type, status, limit, tags, fields, workspace, acrossRefs, allowPartial };
}

/**
 * Parse a `--field` argument into a `key=value` {@link FieldFilter}. Splits on the
 * **first** `=` (so a value may itself contain `=`); both sides are **trimmed** (the
 * comparison folds case and ignores surrounding space, so a padded `status= Done` must
 * not silently miss). A missing `=`, an empty key, or an **empty value** is a `usage`
 * error — the latter matching the empty-value guard {@link readValue} enforces for every
 * other flag, so `--field status=` is rejected rather than matching only a literally
 * empty field.
 */
function parseFieldFilter(raw: string): FieldFilter {
  const eq = raw.indexOf("=");
  if (eq === -1) {
    throw usage(`invalid --field "${raw}"`, "use key=value, e.g. `--field status=in-progress`");
  }
  const key = raw.slice(0, eq).trim();
  if (key === "") {
    throw usage(`invalid --field "${raw}"`, "the field name before = must not be empty");
  }
  const value = raw.slice(eq + 1).trim();
  if (value === "") {
    throw usage(`invalid --field "${raw}"`, "the value after = must not be empty");
  }
  return { key, value };
}

/**
 * Parse `--limit`'s value as a positive integer. Rejects a non-digit run (`Number()`
 * would coerce `"1.5"`/`"0x2"`/`" 2 "`/`"1e3"`), `0` (a zero cap returns nothing
 * useful), and a precision-losing `> 2^53` run — mirroring the count guard `lore
 * graph`/`context` use so the commands accept counts identically.
 */
function parseCount(flag: string, value: string): number {
  if (!/^\d+$/.test(value)) {
    throw usage(`invalid ${flag} "${value}"`, `pass an integer ≥ 1, e.g. \`${flag} 20\``);
  }
  const count = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(count)) {
    throw usage(`${flag} "${value}" is too large`, "pass a smaller integer");
  }
  if (count < 1) {
    throw usage(`invalid ${flag} "${value}"`, `pass an integer ≥ 1, e.g. \`${flag} 20\``);
  }
  return count;
}

/**
 * Read a value flag's argument: its inline `--flag=value` form when present, else the
 * **next** token. A missing/empty value — or a next token that is itself an option
 * (`--type --tag`) — is a `usage` error rather than a silently swallowed flag
 * (mirroring `lore graph`/`context`'s value-flag guard).
 */
// ── Output ─────────────────────────────────────────────────────────────────────

/**
 * The per-result rendering bundle for `query` (output.ts dispatches on the mode).
 * `--json` always carries the structured {@link QueryResult}; the pretty/plain text is
 * the ranked listing. The two text modes render identically (the data is structural —
 * no severities to color), so pretty and plain share one renderer.
 *
 * `recordProblems` sits between `data` and `principal` whenever a page could not be read
 * (OCTX-993); a clean bundle's envelope stays byte-identical to what it was. The
 * workspace view stays strict and carries no key. An incomplete text listing ends with
 * the `Incomplete:` footer.
 */
function queryRenderable(
  data: QueryResult,
  problems: RecordProblems | undefined,
  includeProblems: boolean,
): Renderable<QueryResult> {
  const render = (payload: QueryResult): string => renderText(payload, includeProblems ? problems : undefined);
  return {
    kind: "query.results",
    data,
    ...(includeProblems && problems !== undefined ? { envelopeExtensions: { recordProblems: problems } } : {}),
    pretty: render,
    plain: render,
  };
}

/**
 * The `--json` payload of a cross-ref `query.results`: the same fields as an ordinary query, with
 * one row per (id, ref) observation. `coverage` is NOT a field of this object — it is an envelope
 * key placed after `data` and before `principal`, the position agreed byte-for-byte with
 * quest-cli, so a consumer of both tools reads one convention.
 */
export interface CrossRefQueryExport {
  readonly query?: string;
  readonly hits: readonly QueryHit[];
  readonly total: number;
  readonly shown: number;
  readonly truncated: boolean;
}

/**
 * Wrap a cross-ref result for output. Both renderers close over `coverage`, which is exactly why
 * this is a separate builder rather than a flag on {@link queryRenderable}: the payload keeps the
 * ordinary shape, and the text modes still print what the read covered — ADR decision 7, where an
 * empty listing must be distinguishable from one that read nothing.
 */
function crossRefRenderable(result: CrossRefResult): Renderable<CrossRefQueryExport> {
  const data: CrossRefQueryExport = {
    ...(result.query !== undefined ? { query: result.query } : {}),
    hits: result.hits,
    total: result.total,
    shown: result.shown,
    truncated: result.truncated,
  };
  const render = (payload: CrossRefQueryExport): string => renderCrossRefText(payload, result.coverage);
  return {
    kind: "query.results",
    data,
    // `warnings` is there only when something could not be read, so a complete answer's envelope is
    // byte-identical to what it was.
    envelopeExtensions: {
      coverage: result.coverage,
      ...(result.coverage.refsUnreadable.length === 0
        ? {}
        : { warnings: result.coverage.refsUnreadable.map(unreadableWarning) }),
    },
    pretty: render,
    plain: render,
  };
}

/**
 * The cross-ref listing: the ordinary ranked shape with each row's ref shown, plus a coverage line
 * that is always printed — "nothing matched" and "nothing was read" must never render the same.
 * Every field is sanitized exactly as {@link renderText} sanitizes its own (a ref name or a
 * snippet can carry attacker-influenced bytes).
 */
function renderCrossRefText(data: CrossRefQueryExport, coverage: CrossRefCoverage): string {
  const queryText = data.query !== undefined ? sanitizeField(data.query) : undefined;
  const head = queryText !== undefined ? `query "${queryText}"` : "query (filters)";
  const refs = coverage.refsRead.length;
  const lines = [
    `${head} — ${data.total} ${data.total === 1 ? "row" : "rows"} across ${refs} ${
      refs === 1 ? "ref" : "refs"
    } (${describePopulation(coverage.population)})`,
  ];
  for (const hit of data.hits) {
    const score = queryText !== undefined ? `  (${formatScore(hit.score)})` : "";
    const ref = hit.refProvenance !== undefined ? `  @${sanitizeField(refLabel(hit))}` : "";
    const snippet = hit.snippet !== undefined ? `  — ${sanitizeField(hit.snippet)}` : "";
    lines.push(`  ${sanitizeField(hit.id)}  [${sanitizeField(hit.type)}]${score}${ref}${snippet}`);
  }
  const footer = renderTruncationLine(truncation(data.total, data.shown, NARROW_HINT));
  if (footer !== "") {
    lines.push(footer);
  }
  lines.push(coverageLine(coverage));
  return lines.join("\n");
}

/** The ref a row reads from, named by its pull request when it has one. */
function refLabel(hit: QueryHit): string {
  const provenance = hit.refProvenance;
  if (provenance === undefined) return "";
  return provenance.pullRequest ?? provenance.ref;
}

/** The one-line coverage footer: how much was read, and what was not. */
function coverageLine(coverage: CrossRefCoverage): string {
  const read = coverage.refsRead.length;
  const plural = read === 1 ? "ref" : "refs";
  if (coverage.complete) {
    return `coverage: complete — ${read} ${plural} read`;
  }
  const names = coverage.refsUnreadable.map((entry) => entry.ref ?? "the open-pull-request list").join(", ");
  return `coverage: INCOMPLETE — ${read} ${plural} read; unreadable: ${names}`;
}

/** How the population reads in the text listing. */
function describePopulation(population: CrossRefCoverage["population"]): string {
  if (population === "open-prs") return "origin/dev + open pull requests";
  if (population === "explicit") return "named refs";
  return "origin/dev only — discovery was unavailable";
}

/**
 * A human/pipe-stable ranked listing: a `query "<text>": <n> matches` header (or
 * `query (filters): …` when filters drove the result), one `<id>  [<type>]
 * (<score>)  — <snippet>` line per hit (the `(<score>)` shown only under a text query;
 * the `— <snippet>` dropped when the concept has neither summary nor title), and the
 * trailing §3 truncation footer when the `--limit` cap dropped matches. ANSI-free and
 * deterministic: the query text and every hit's `id`/`type`/`snippet` are sanitized
 * ({@link sanitizeField}) before interpolation, so a crafted concept file (an id, a
 * `type`/`summary` frontmatter scalar) or the raw `--query` argument cannot smuggle an
 * ANSI escape sequence or other control byte into the rendered line (LORE-118).
 */
function renderText(data: QueryResult, problems?: RecordProblems): string {
  const queryText = data.query !== undefined ? sanitizeField(data.query) : undefined;
  const head = queryText !== undefined ? `query "${queryText}"` : "query (filters)";
  const lines = [
    ...(data.workspace !== undefined
      ? [`workspace: ${sanitizeField(data.workspace.workspaceId)} (${data.workspace.repositories.length} repositories)`]
      : []),
    `${head}: ${data.total} ${data.total === 1 ? "match" : "matches"}`,
  ];
  for (const hit of data.hits) {
    const score = queryText !== undefined ? `  (${formatScore(hit.score)})` : "";
    const id = sanitizeField(hit.id);
    const type = sanitizeField(hit.type);
    const snippet = hit.snippet !== undefined ? `  — ${sanitizeField(hit.snippet)}` : "";
    lines.push(`  ${id}  [${type}]${score}${snippet}`);
  }
  const footer = renderTruncationLine(truncation(data.total, data.shown, NARROW_HINT));
  if (footer !== "") {
    lines.push(footer);
  }
  if (problems !== undefined && problems.unreadable.length > 0) {
    lines.push(incompleteLine(problems.unreadable));
  }
  return lines.join("\n");
}

/**
 * Sanitize a field before it is interpolated into the plain/pretty listing: collapse
 * it to one line ({@link singleLine}) and strip ANSI escape sequences plus residual C0/C1
 * control bytes ({@link stripAnsiAndControls}) — every source here (a concept `id`, its
 * `type`/`summary` frontmatter, or the raw `--query` text) can carry attacker-influenced
 * bytes (a crafted bundle file, or the CLI argument itself), and without this a CSI
 * sequence could rewrite terminal state or forge output (LORE-118).
 */
function sanitizeField(text: string): string {
  return stripAnsiAndControls(singleLine(text));
}

/**
 * Format a BM25 score for the text listing: two decimals normally, but a **positive**
 * score that would round to `0.00` (a real hit whose relevance is tiny — e.g. a
 * near-ubiquitous term in a large bundle) falls back to two significant figures, so a
 * returned hit is never displayed as the `0.00` that reads like "should have been
 * dropped". Exported for direct unit coverage of both branches.
 */
export function formatScore(score: number): string {
  const fixed = score.toFixed(2);
  return score > 0 && Number(fixed) === 0 ? score.toPrecision(2) : fixed;
}

/** A `usage` {@link LoreError} (exit `2`) with an actionable hint. */
function usage(message: string, hint: string): LoreError {
  return new LoreError("usage", message, hint);
}
