import { stringify } from "lossless-json";
import { ApiError } from "./errors.js";
import type { RequestOptions, SqlResp } from "./types.js";

/** Complete SQL result. Missing counts mean unknown, never zero writes. */
export interface SqlResult {
  kind: string;
  rows: Record<string, unknown>[];
  columns?: string[];
  column_types?: Record<string, string>;
  rows_affected?: number;
  rows_buffered?: number;
  results: SqlResult[];
  stopped_on_error: boolean;
  raw: Record<string, unknown>;
}

/** Conversion failed at a zero-based row index. The message omits row data. */
export class RowDecodeError extends Error {
  constructor(readonly row: number, override readonly cause: unknown) {
    super(`Cannot decode SQL row ${row}`);
    this.name = "RowDecodeError";
  }
}

/** Map independent row copies through an application decoder or schema validator.
 * TypeScript annotations alone do not validate values. No partial list is returned. */
export function mapRows<T>(result: SqlResult, decode: (row: Readonly<Record<string, unknown>>) => T): T[] {
  return result.rows.map((row, index) => {
    try { return decode(structuredClone(row)); }
    catch (error) { throw new RowDecodeError(index, error); }
  });
}

/** A SQL batch stopped after a failure; the message carries the server's reason.
 * Check `rolledBack` before retrying. After a rollback, `result.results` still
 * shows what each statement did while it ran, not what was kept. */
export class BatchError extends ApiError {
  /** `true` when the server rolled the batch back, `undefined` when it did not
   * say. A schema change or `COMMIT` inside the batch stays applied even then:
   * `result.raw.committed_through`, when present, is the number of the last
   * statement that was kept. */
  readonly rolledBack: boolean | undefined;
  constructor(readonly result: SqlResult) {
    super(200, "batch_failed", batchFailure(result.raw));
    this.name = "BatchError";
    this.rolledBack = rolledBack(result.raw);
  }
}

export class ProtocolError extends ApiError {
  constructor(message: string) {
    super(200, "invalid_response", message);
    this.name = "ProtocolError";
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function rolledBack(raw: Record<string, unknown>): boolean | undefined {
  return typeof raw.rolled_back === "boolean" ? raw.rolled_back : undefined;
}

/** The server's reason for a failed batch, from the batch or a nested entry. */
function batchReason(raw: Record<string, unknown>): string | undefined {
  if (raw.error) return typeof raw.error === "string" ? raw.error : JSON.stringify(raw.error);
  for (const child of Array.isArray(raw.results) ? raw.results : []) {
    const reason = record(child) ? batchReason(child) : undefined;
    if (reason) return reason;
  }
  return undefined;
}

/** What failed, whether the batch was rolled back, and the server's note. */
function batchFailure(raw: Record<string, unknown>): string {
  const reason = batchReason(raw)?.replace(/\.+$/, "");
  const undone = rolledBack(raw);
  const state = undone === undefined ? "not reported, so check what was kept before retrying" : undone ? "yes" : "no";
  return `SQL batch contains a failed statement${reason ? `: ${reason}` : ""}. Rolled back: ${state}.` +
    (raw.note ? ` Server note: ${raw.note}` : "");
}

/** First words that always write. CALL is not here: a procedure can return rows. */
const WRITE_WORDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE", "TRUNCATE", "CREATE", "ALTER", "DROP",
  "GRANT", "REVOKE", "REFRESH", "COMMENT"]);

/** The first word in upper case, past whitespace, `(` and comments. Block
 * comments nest. An unclosed comment gives "". */
function firstWord(sql: string): string {
  let at = 0;
  const next = (pattern: RegExp): string | undefined => {
    pattern.lastIndex = at;
    const found = pattern.exec(sql)?.[0];
    if (found !== undefined) at = pattern.lastIndex;
    return found;
  };
  for (;;) {
    next(/[\s(;\u200b]*/y);
    if (sql.startsWith("--", at)) {
      if (next(/\n/g) === undefined) return "";
    } else if (sql.startsWith("/*", at)) {
      let depth = 0;
      do {
        const mark = next(/\/\*|\*\//g);
        if (mark === undefined) return "";
        depth += mark === "/*" ? 1 : -1;
      } while (depth > 0);
    } else {
      return next(/\w*/y)!.toUpperCase();
    }
  }
}

/** Why a method that only returns rows will not send this statement. The server
 * applies a write before it replies, so an error after the reply would invite a
 * retry that writes twice. */
export function writeRefusal(method: string, sql: string): string | undefined {
  const word = typeof sql === "string" ? firstWord(sql) : "";
  return WRITE_WORDS.has(word)
    ? `${method} only reads, and this statement starts with ${word}. Nothing was sent. Use sql.run for statements that write.`
    : undefined;
}

/** Replies that wrote nothing. An unknown kind counts as a write. */
const READ_KINDS = new Set<unknown>(["select", "explain", "set", "maintenance"]);

function replyKinds(raw: Record<string, unknown>): unknown[] {
  if (raw.kind !== "batch") return [raw.kind];
  return (Array.isArray(raw.results) ? raw.results : []).filter(record).flatMap(replyKinds);
}

/** The message for a reply that is not one SELECT result: the server ran the
 * statement before it replied, so sending it again can write twice. */
export function notSelect(method: string, raw: Record<string, unknown>): string {
  const message = `${method} expected SELECT, got ${raw.kind}. `;
  if (batchReason(raw) || raw.stopped_on_error === true) return message + batchFailure(raw);
  const kinds = replyKinds(raw);
  const outcome = kinds.includes("tx")
    ? "The server has already run it: check what was committed before sending it again."
    : kinds.length > 0 && kinds.every(kind => READ_KINDS.has(kind)) ? "It wrote nothing." : "The statement WAS applied: do not retry it.";
  return `${message}${outcome} Use sql.run for this statement.`;
}

function count(value: unknown): number | undefined {
  if (value == null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new ProtocolError("SQL count must be a nonnegative safe integer");
  return value;
}

export function decodeSqlResult(value: unknown): SqlResult {
  if (!record(value) || typeof value.kind !== "string")
    throw new ProtocolError("SQL response must be an object with a string kind");
  const rows = value.rows ?? [];
  const children = value.results ?? [];
  const columns = value.columns ?? value.returning;
  if (!Array.isArray(rows) || !rows.every(record) || !Array.isArray(children))
    throw new ProtocolError("SQL response contains invalid rows or results");
  if (columns !== undefined && (!Array.isArray(columns) || !columns.every(c => typeof c === "string")))
    throw new ProtocolError("SQL response columns must be an array of strings");
  if (value.stopped_on_error !== undefined && typeof value.stopped_on_error !== "boolean")
    throw new ProtocolError("SQL batch state must be a boolean");
  const results = children.map(child => {
    if (record(child) && child.error !== undefined && child.kind === undefined)
      return decodeSqlResult({ ...child, kind: "error" });
    return decodeSqlResult(child);
  });
  return {
    kind: value.kind, rows, columns: columns as string[] | undefined,
    column_types: record(value.column_types) ? value.column_types as Record<string, string> : undefined,
    rows_affected: count(value.rows_affected ?? (value.kind === "insert" ? value.inserted : value.kind === "select" ? 0 : undefined)),
    rows_buffered: count(value.rows_buffered), results,
    stopped_on_error: value.stopped_on_error === true, raw: value,
  };
}

/** The `/sql` request body. JSON.stringify refuses a BigInt, so a call that binds
 * one is written with its exact digits. The server rounds an integer wider than
 * 64 bits, so that is refused here. */
export function encodeSql(sql: string, params?: unknown[]): string {
  if (!Array.isArray(params) || !params.some(value => typeof value === "bigint"))
    return JSON.stringify({ sql, params });
  return stringify({ sql, params }, (_key, value) => {
    if (typeof value === "bigint" && BigInt.asIntN(64, value) !== value)
      throw new RangeError("A BigInt SQL parameter must fit in 64 bits; bind a larger value as a string, for example $1::numeric");
    return value;
  })!;
}

type Run = (statement: string, params?: unknown[], options?: RequestOptions) => Promise<SqlResult>;

export interface SqlApi {
  (statement: string, params?: unknown[], options?: RequestOptions): Promise<SqlResp>;
  run: Run;
  execute: Run;
  query: Run;
}

export function createSqlApi(send:
  (statement: string, params?: unknown[], options?: RequestOptions) => Promise<SqlResp>): SqlApi {
  const run: Run = async (statement, params, options) => {
    if (typeof statement !== "string" || !statement.trim()) throw new TypeError("SQL statement must not be empty");
    if (params !== undefined && !Array.isArray(params)) throw new TypeError("SQL parameters must be an array");
    const result = decodeSqlResult(await send(statement, params, options));
    if (failed(result))
      throw new BatchError(result);
    return result;
  };
  return Object.assign(send, {
    run, execute: run,
    query: async (statement: string, params?: unknown[], options?: RequestOptions) => {
      const refusal = writeRefusal("sql.query", statement);
      if (refusal) throw new ProtocolError(refusal);
      const result = await run(statement, params, options);
      if (result.kind !== "select") throw new ProtocolError(notSelect("sql.query", result.raw));
      return result;
    },
  });
}

function failed(result: SqlResult): boolean {
  return result.stopped_on_error || result.kind === "error" || result.raw.error !== undefined || result.results.some(failed);
}
