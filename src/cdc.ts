import { parse, isSafeNumber } from "lossless-json";
import type { OriginChainClient } from "./client.js";
import { ApiError } from "./errors.js";
import { segment } from "./resources.js";
import { ProtocolError } from "./sql.js";
import { requestOptions } from "./transport.js";
import type { RequestOptions } from "./types.js";

export type CdcModel = "sql" | "vector" | "graph" | "fulltext" | "ddl";
export type CdcOp = "insert" | "upsert" | "delete" | "create" | "drop" | "snapshot";

export interface CdcSqlPayload {
  kind: "sql";
  after: Record<string, unknown> | null;
  relations?: Record<string, unknown>;
}

export interface CdcGraphPayload {
  kind: "graph";
  role: string;
  label: string;
  from?: unknown;
  to?: unknown;
  properties?: Record<string, unknown> | null;
}

export interface CdcVectorPayload {
  kind: "vector";
  dimension: number;
  sparse: boolean;
  norm?: number;
  metadata: Record<string, unknown>;
  embedding?: number[];
  sparse_indices?: number[];
  sparse_values?: number[];
}

export interface CdcFulltextPayload {
  kind: "fulltext";
  field: string;
  token_count?: number;
  text?: string;
}

export interface CdcDdlPayload {
  kind: "ddl";
  target_kind: string;
  detail?: unknown;
}

export type CdcPayload =
  | CdcSqlPayload
  | CdcGraphPayload
  | CdcVectorPayload
  | CdcFulltextPayload
  | CdcDdlPayload;

export interface CdcEvent {
  cursor: string;
  lsn: number;
  op_index: number;
  ts_micros: number;
  tx_id?: string;
  model: CdcModel;
  op: CdcOp;
  collection: string;
  record_id: unknown;
  payload?: CdcPayload | null;
}

export interface CdcFilterConfig {
  models: CdcModel[];
  collections: string[];
  include_embeddings: boolean;
  include_system_fields: boolean;
}

export interface CdcSlotStatus {
  name: string;
  confirmed_cursor: string;
  confirmed_lsn: number;
  restart_lsn: number;
  snapshot_pending: boolean;
  filter: CdcFilterConfig;
  created_unix_ms: number;
  updated_unix_ms: number;
  head_lsn: number;
  lag_segments: number;
  lag_bytes_approx: number;
}

export interface CdcDeleteSlotResponse {
  name: string;
  deleted: boolean;
}

export interface CdcPollBatch {
  events: CdcEvent[];
  next_cursor: string;
  head_lsn: number;
  head_cursor: string;
  has_more: boolean;
}

export interface CdcSnapshotPage {
  events: CdcEvent[];
  watermark_lsn: number;
  watermark_cursor: string;
  next_page_token?: string;
  done: boolean;
}

export interface CdcSnapshotWatermark {
  watermark_lsn: number;
  watermark_cursor: string;
}

export interface CdcCheckpointMeta {
  cursor: string;
  head_lsn: number;
}

export interface CdcCreateSlotOptions {
  name: string;
  from?: string;
  snapshot?: boolean;
  models?: CdcModel[];
  collections?: string[];
  includeEmbeddings?: boolean;
  includeSystemFields?: boolean;
  ifNotExists?: boolean;
}

export interface CdcAckSlotOptions extends RequestOptions {
  snapshotCompleted?: boolean;
}

export interface CdcSnapshotOptions {
  slot?: string;
  models?: CdcModel[];
  collections?: string[];
  includeEmbeddings?: boolean;
  includeSystemFields?: boolean;
  limit?: number;
  pageToken?: string;
}

export interface CdcChangesOptions {
  slot?: string;
  since?: string;
  models?: CdcModel[];
  collections?: string[];
  includeEmbeddings?: boolean;
  includeSystemFields?: boolean;
  limit?: number;
  waitMs?: number;
  autoAck?: boolean;
}

export interface CdcStreamOptions {
  slot?: string;
  since?: string;
  snapshot?: boolean;
  models?: CdcModel[];
  collections?: string[];
  includeEmbeddings?: boolean;
  includeSystemFields?: boolean;
  batchSize?: number;
  heartbeatMs?: number;
  autoAck?: boolean;
  lastEventId?: string;
  signal?: AbortSignal;
  onSnapshotComplete?: (watermark: CdcSnapshotWatermark) => void;
  onCheckpoint?: (checkpoint: CdcCheckpointMeta) => void;
}

const VALID_MODELS = new Set<string>(["sql", "vector", "graph", "fulltext", "ddl"]);

function validateModels(models?: CdcModel[]): void {
  if (models === undefined) return;
  if (!Array.isArray(models) || models.some((m) => typeof m !== "string" || !VALID_MODELS.has(m))) {
    throw new TypeError("models must be an array of valid CDC models (sql, vector, graph, fulltext, ddl)");
  }
}

function validatePositiveInt(value: number | undefined, label: string): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`${label} must be a positive integer`);
  }
}

function validateNonNegativeInt(value: number | undefined, label: string): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative integer`);
  }
}

function parseJsonSafe(raw: string): unknown {
  return parse(raw, null, (v) => (isSafeNumber(v) ? Number(v) : v));
}

function decodeEvent(raw: unknown): CdcEvent {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProtocolError("CDC event must be a JSON object");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.cursor !== "string" || typeof obj.model !== "string" || typeof obj.op !== "string") {
    throw new ProtocolError("CDC event missing required cursor/model/op fields");
  }
  return obj as unknown as CdcEvent;
}

/** Multi-Model Change Data Capture (CDC) & Real-Time Streaming API. */
export class Cdc {
  constructor(private readonly client: OriginChainClient) {}

  /** Create (or idempotently load when `ifNotExists` is true) a durable replication slot. */
  createSlot(slot: CdcCreateSlotOptions, options: RequestOptions = {}): Promise<CdcSlotStatus> {
    if (!slot || typeof slot.name !== "string" || !slot.name.trim()) {
      throw new TypeError("Slot name must be a non-empty string");
    }
    validateModels(slot.models);
    const body: Record<string, unknown> = { name: slot.name };
    if (slot.from !== undefined) body.from = slot.from;
    if (slot.snapshot !== undefined) body.snapshot = slot.snapshot;
    if (slot.models !== undefined) body.models = slot.models;
    if (slot.collections !== undefined) body.collections = slot.collections;
    if (slot.includeEmbeddings !== undefined) body.include_embeddings = slot.includeEmbeddings;
    if (slot.includeSystemFields !== undefined) body.include_system_fields = slot.includeSystemFields;
    if (slot.ifNotExists !== undefined) body.if_not_exists = slot.ifNotExists;

    return this.client._request<CdcSlotStatus>(
      this.client._door(`/cdc/slots`),
      requestOptions(options, { method: "POST", body: JSON.stringify(body) }),
    );
  }

  /** List all replication slots and their live WAL lag metrics for this database. */
  async listSlots(options: RequestOptions = {}): Promise<CdcSlotStatus[]> {
    const res = await this.client._request<{ slots?: unknown }>(
      this.client._door(`/cdc/slots`),
      requestOptions(options),
    );
    if (!res || typeof res !== "object" || !Array.isArray(res.slots)) {
      throw new ProtocolError("CDC slots response must contain a slots array");
    }
    return res.slots as CdcSlotStatus[];
  }

  /** Inspect one replication slot and its live WAL lag metrics. */
  getSlot(name: string, options: RequestOptions = {}): Promise<CdcSlotStatus> {
    return this.client._request<CdcSlotStatus>(
      this.client._door(`/cdc/slots/${segment(name)}`),
      requestOptions(options),
    );
  }

  /** Monotonically advance a replication slot's confirmed checkpoint cursor. */
  ackSlot(name: string, cursor: string, options: CdcAckSlotOptions = {}): Promise<CdcSlotStatus> {
    if (typeof cursor !== "string" || !cursor.trim()) {
      throw new TypeError("cursor must be a non-empty string");
    }
    const { snapshotCompleted, ...reqOpts } = options;
    const body: Record<string, unknown> = { cursor };
    if (snapshotCompleted !== undefined) body.snapshot_completed = snapshotCompleted;
    return this.client._request<CdcSlotStatus>(
      this.client._door(`/cdc/slots/${segment(name)}/ack`),
      requestOptions(reqOpts, { method: "POST", body: JSON.stringify(body), retrySafe: true }),
    );
  }

  /** Delete a replication slot and release its WAL retention floor pin. */
  deleteSlot(name: string, options: RequestOptions = {}): Promise<CdcDeleteSlotResponse> {
    return this.client._request<CdcDeleteSlotResponse>(
      this.client._door(`/cdc/slots/${segment(name)}`),
      requestOptions(options, { method: "DELETE" }),
    );
  }

  /** Fetch one consistent multi-model snapshot page (`op === "snapshot"`). */
  snapshot(snapshotOptions: CdcSnapshotOptions = {}, options: RequestOptions = {}): Promise<CdcSnapshotPage> {
    validateModels(snapshotOptions.models);
    validatePositiveInt(snapshotOptions.limit, "limit");
    const body: Record<string, unknown> = {};
    if (snapshotOptions.slot !== undefined) body.slot = snapshotOptions.slot;
    if (snapshotOptions.models !== undefined) body.models = snapshotOptions.models;
    if (snapshotOptions.collections !== undefined) body.collections = snapshotOptions.collections;
    if (snapshotOptions.includeEmbeddings !== undefined) body.include_embeddings = snapshotOptions.includeEmbeddings;
    if (snapshotOptions.includeSystemFields !== undefined) body.include_system_fields = snapshotOptions.includeSystemFields;
    if (snapshotOptions.limit !== undefined) body.limit = snapshotOptions.limit;
    if (snapshotOptions.pageToken !== undefined) body.page_token = snapshotOptions.pageToken;

    return this.client._request<CdcSnapshotPage>(
      this.client._door(`/cdc/snapshot`),
      requestOptions(options, { method: "POST", body: JSON.stringify(body), retrySafe: true }),
    );
  }

  /** Auto-paginate an entire multi-model initial snapshot and return its WAL handoff watermark. */
  async *scanSnapshot(
    snapshotOptions: Omit<CdcSnapshotOptions, "pageToken"> = {},
    options: RequestOptions = {},
  ): AsyncGenerator<CdcEvent, CdcSnapshotWatermark, void> {
    let pageToken: string | undefined;
    while (true) {
      options.signal?.throwIfAborted();
      const page = await this.snapshot({ ...snapshotOptions, pageToken }, options);
      if (!page || typeof page !== "object" || !Array.isArray(page.events)) {
        throw new ProtocolError("Invalid CDC snapshot page response");
      }
      for (const ev of page.events) {
        yield decodeEvent(ev);
      }
      if (page.done) {
        return {
          watermark_lsn: page.watermark_lsn,
          watermark_cursor: page.watermark_cursor,
        };
      }
      if (!page.next_page_token) {
        throw new ProtocolError("Incomplete CDC snapshot page missing next_page_token");
      }
      pageToken = page.next_page_token;
    }
  }

  /** Poll a batch of WAL CDC events (with optional `waitMs` long-polling and `autoAck`). */
  changes(changesOptions: CdcChangesOptions = {}, options: RequestOptions = {}): Promise<CdcPollBatch> {
    validateModels(changesOptions.models);
    validatePositiveInt(changesOptions.limit, "limit");
    validateNonNegativeInt(changesOptions.waitMs, "waitMs");

    const qs = new URLSearchParams();
    if (changesOptions.slot !== undefined) qs.set("slot", changesOptions.slot);
    if (changesOptions.since !== undefined) qs.set("since", changesOptions.since);
    if (changesOptions.models !== undefined && changesOptions.models.length > 0) {
      qs.set("models", changesOptions.models.join(","));
    }
    if (changesOptions.collections !== undefined && changesOptions.collections.length > 0) {
      qs.set("collections", changesOptions.collections.join(","));
    }
    if (changesOptions.includeEmbeddings !== undefined) {
      qs.set("include_embeddings", String(changesOptions.includeEmbeddings));
    }
    if (changesOptions.includeSystemFields !== undefined) {
      qs.set("include_system_fields", String(changesOptions.includeSystemFields));
    }
    if (changesOptions.limit !== undefined) qs.set("limit", String(changesOptions.limit));
    if (changesOptions.waitMs !== undefined) qs.set("wait_ms", String(changesOptions.waitMs));
    if (changesOptions.autoAck !== undefined) qs.set("auto_ack", String(changesOptions.autoAck));

    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    return this.client._request<CdcPollBatch>(
      this.client._door(`/cdc/changes${suffix}`),
      requestOptions(options),
    );
  }

  /** Stream real-time multi-model CDC events over Server-Sent Events (`GET /cdc/stream`).
   *
   * Supports optional initial `snapshot` + gapless WAL handoff, `lastEventId`
   * (`Last-Event-ID` header) resume without re-running snapshots, and automatic
   * underlying connection teardown when breaking out of `for await` or aborting `signal`. */
  async *stream(options: CdcStreamOptions = {}): AsyncGenerator<CdcEvent, void, void> {
    validateModels(options.models);
    validatePositiveInt(options.batchSize, "batchSize");
    validatePositiveInt(options.heartbeatMs, "heartbeatMs");

    const qs = new URLSearchParams();
    if (options.slot !== undefined) qs.set("slot", options.slot);
    if (options.since !== undefined) qs.set("since", options.since);
    if (options.snapshot !== undefined) qs.set("snapshot", String(options.snapshot));
    if (options.models !== undefined && options.models.length > 0) {
      qs.set("models", options.models.join(","));
    }
    if (options.collections !== undefined && options.collections.length > 0) {
      qs.set("collections", options.collections.join(","));
    }
    if (options.includeEmbeddings !== undefined) {
      qs.set("include_embeddings", String(options.includeEmbeddings));
    }
    if (options.includeSystemFields !== undefined) {
      qs.set("include_system_fields", String(options.includeSystemFields));
    }
    if (options.batchSize !== undefined) qs.set("batch_size", String(options.batchSize));
    if (options.heartbeatMs !== undefined) qs.set("heartbeat_ms", String(options.heartbeatMs));
    if (options.autoAck !== undefined) qs.set("auto_ack", String(options.autoAck));

    const headers: Record<string, string> = {};
    if (options.lastEventId !== undefined && options.lastEventId.trim() !== "") {
      headers["last-event-id"] = options.lastEventId;
    }

    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    const handle = await this.client._openStream(this.client._door(`/cdc/stream${suffix}`), {
      headers,
      signal: options.signal,
    });

    if (!handle.response.body) {
      handle.close();
      throw new ProtocolError("CDC SSE response has no readable body stream");
    }

    const reader = handle.response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let eventName = "message";
    let eventId = "";
    let dataLines: string[] = [];

    const dispatchFrame = (): CdcEvent | undefined => {
      const currentEvent = eventName;
      const currentId = eventId;
      const currentData = dataLines;
      eventName = "message";
      eventId = "";
      dataLines = [];

      if (currentData.length === 0 && currentId === "") {
        return undefined;
      }
      const joined = currentData.join("\n");
      if (currentEvent === "snapshot" || currentEvent === "change" || currentEvent === "message") {
        if (!joined) return undefined;
        let parsed: unknown;
        try {
          parsed = parseJsonSafe(joined);
        } catch {
          throw new ProtocolError("Invalid JSON in CDC SSE event frame");
        }
        const ev = decodeEvent(parsed);
        if (currentId && !ev.cursor) {
          ev.cursor = currentId;
        }
        return ev;
      }
      if (currentEvent === "snapshot_complete") {
        if (options.onSnapshotComplete && joined) {
          try {
            const meta = parseJsonSafe(joined) as CdcSnapshotWatermark;
            options.onSnapshotComplete(meta);
          } catch {
            throw new ProtocolError("Invalid JSON in CDC snapshot_complete frame");
          }
        }
        return undefined;
      }
      if (currentEvent === "checkpoint") {
        if (options.onCheckpoint && joined) {
          try {
            const cp = parseJsonSafe(joined) as CdcCheckpointMeta;
            options.onCheckpoint(cp);
          } catch {
            throw new ProtocolError("Invalid JSON in CDC checkpoint frame");
          }
        }
        return undefined;
      }
      if (currentEvent === "error") {
        let code = "cdc_stream_error";
        let message = joined || "CDC SSE stream error";
        try {
          const errObj = parseJsonSafe(joined) as { error?: string; message?: string };
          if (errObj && typeof errObj === "object") {
            if (typeof errObj.error === "string") code = errObj.error;
            if (typeof errObj.message === "string") message = errObj.message;
          }
        } catch {
          // keep raw message
        }
        if (code === "cdc_cursor_expired") {
          throw new ApiError(410, code, message);
        }
        throw new ProtocolError(`${code}: ${message}`);
      }
      return undefined;
    };

    try {
      while (true) {
        options.signal?.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) {
          buffer += decoder.decode();
        } else {
          buffer += decoder.decode(value, { stream: true });
        }

        let start = 0;
        for (let i = 0; i < buffer.length; i++) {
          const ch = buffer.charCodeAt(i);
          if (ch === 10 || ch === 13) {
            // If trailing `\r` sits at the very end of the current chunk while `!done`,
            // wait for the next chunk so a split `\r\n` doesn't emit a bogus blank line!
            if (ch === 13 && i + 1 === buffer.length && !done) {
              break;
            }
            const line = buffer.slice(start, i);
            if (ch === 13 && i + 1 < buffer.length && buffer.charCodeAt(i + 1) === 10) {
              i++;
            }
            start = i + 1;

            if (line === "") {
              const out = dispatchFrame();
              if (out !== undefined) {
                yield out;
              }
            } else if (!line.startsWith(":")) {
              const colon = line.indexOf(":");
              const field = colon === -1 ? line : line.slice(0, colon);
              let val = colon === -1 ? "" : line.slice(colon + 1);
              if (val.startsWith(" ")) val = val.slice(1);
              if (field === "event") eventName = val;
              else if (field === "id") eventId = val;
              else if (field === "data") dataLines.push(val);
            }
          }
        }
        buffer = buffer.slice(start);

        if (done) {
          if (buffer.length > 0) {
            const line = buffer;
            buffer = "";
            if (!line.startsWith(":")) {
              const colon = line.indexOf(":");
              const field = colon === -1 ? line : line.slice(0, colon);
              let val = colon === -1 ? "" : line.slice(colon + 1);
              if (val.startsWith(" ")) val = val.slice(1);
              if (field === "event") eventName = val;
              else if (field === "id") eventId = val;
              else if (field === "data") dataLines.push(val);
            }
          }
          const finalEv = dispatchFrame();
          if (finalEv !== undefined) {
            yield finalEv;
          }
          break;
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancellation errors during teardown
      }
      handle.close();
    }
  }
}
