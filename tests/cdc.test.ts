import { describe, expect, it, vi } from "vitest";
import { ApiError, Client, type CdcEvent, type RequestEvent } from "../src/index.js";

function sseStreamFromChunks(chunks: string[], onCancel?: () => void): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) {
        controller.enqueue(encoder.encode(chunks[idx++]!));
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel?.();
    },
  });
}

describe("multi-model CDC and real-time streaming", () => {
  it("manages replication slots (create, list, get, ack, delete) and observes operation='cdc'", async () => {
    const calls: { url: string; method: string; body?: unknown }[] = [];
    const observed: RequestEvent[] = [];
    const slotPayload = {
      name: "warehouse_sync",
      confirmed_cursor: "@0000000000000100",
      confirmed_lsn: 256,
      restart_lsn: 256,
      snapshot_pending: true,
      filter: {
        models: ["sql", "vector"],
        collections: ["market.orders"],
        include_embeddings: false,
        include_system_fields: false,
      },
      created_unix_ms: 1700000000000,
      updated_unix_ms: 1700000000000,
      head_lsn: 512,
      lag_segments: 0,
      lag_bytes_approx: 256,
    };

    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });

      if (url.endsWith("/cdc/slots") && method === "POST") {
        return Response.json(slotPayload);
      }
      if (url.endsWith("/cdc/slots") && method === "GET") {
        return Response.json({ slots: [slotPayload] });
      }
      if (url.endsWith("/cdc/slots/warehouse_sync") && method === "GET") {
        return Response.json(slotPayload);
      }
      if (url.endsWith("/cdc/slots/warehouse_sync/ack") && method === "POST") {
        return Response.json({
          ...slotPayload,
          confirmed_cursor: (body as { cursor: string }).cursor,
          snapshot_pending: false,
        });
      }
      if (url.endsWith("/cdc/slots/warehouse_sync") && method === "DELETE") {
        return Response.json({ name: "warehouse_sync", deleted: true });
      }
      return new Response("not found", { status: 404 });
    });

    const db = new Client({
      url: "https://db.example.invalid/v1/tenants/01hxyz",
      token: "secret-token",
      fetch,
      onRequest: (e) => observed.push(e),
    });

    const created = await db.cdc.createSlot({
      name: "warehouse_sync",
      from: "earliest",
      snapshot: true,
      models: ["sql", "vector"],
      collections: ["market.orders"],
      includeEmbeddings: false,
      ifNotExists: true,
    });
    expect(created.name).toBe("warehouse_sync");
    expect(calls[0]?.body).toEqual({
      name: "warehouse_sync",
      from: "earliest",
      snapshot: true,
      models: ["sql", "vector"],
      collections: ["market.orders"],
      include_embeddings: false,
      if_not_exists: true,
    });

    const listed = await db.cdc.listSlots();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.name).toBe("warehouse_sync");

    const fetched = await db.cdc.getSlot("warehouse_sync");
    expect(fetched.lag_bytes_approx).toBe(256);

    const acked = await db.cdc.ackSlot("warehouse_sync", "0000000000000200:0", {
      snapshotCompleted: true,
    });
    expect(acked.confirmed_cursor).toBe("0000000000000200:0");
    expect(acked.snapshot_pending).toBe(false);
    expect(calls[3]?.body).toEqual({
      cursor: "0000000000000200:0",
      snapshot_completed: true,
    });

    const deleted = await db.cdc.deleteSlot("warehouse_sync");
    expect(deleted).toEqual({ name: "warehouse_sync", deleted: true });
    expect(observed.every((e) => e.operation === "cdc")).toBe(true);
  });

  it("paginates scanSnapshot across pages and hands watermark_cursor to changes()", async () => {
    const requests: string[] = [];
    const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      requests.push(url);
      if (url.endsWith("/cdc/snapshot")) {
        const body = JSON.parse(init!.body as string) as { page_token?: string };
        if (!body.page_token) {
          return Response.json({
            events: [
              {
                cursor: "@0000000000000500",
                lsn: 1280,
                op_index: 0,
                ts_micros: 1000,
                model: "sql",
                op: "snapshot",
                collection: "market.orders",
                record_id: "o1",
                payload: { kind: "sql", after: { order_id: "o1", qty: 10 } },
              },
            ],
            watermark_lsn: 1280,
            watermark_cursor: "@0000000000000500",
            next_page_token: "tok-page-2",
            done: false,
          });
        }
        return Response.json({
          events: [
            {
              cursor: "@0000000000000500",
              lsn: 1280,
              op_index: 1,
              ts_micros: 1000,
              model: "vector",
              op: "snapshot",
              collection: "embeddings",
              record_id: "v1",
              payload: { kind: "vector", dimension: 3, sparse: false, metadata: { tag: "a" } },
            },
          ],
          watermark_lsn: 1280,
          watermark_cursor: "@0000000000000500",
          done: true,
        });
      }

      if (url.includes("/cdc/changes")) {
        return Response.json({
          events: [
            {
              cursor: "0000000000000500:0",
              lsn: 1280,
              op_index: 0,
              ts_micros: 2000,
              model: "sql",
              op: "upsert",
              collection: "market.orders",
              record_id: "o2",
              payload: { kind: "sql", after: { order_id: "o2", qty: 25 } },
            },
          ],
          next_cursor: "0000000000000500:0",
          head_lsn: 1350,
          head_cursor: "@0000000000000546",
          has_more: false,
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const db = new Client({ url: "https://db.example.invalid", token: "secret", fetch });
    const gen = db.cdc.scanSnapshot({ models: ["sql", "vector"], limit: 1 });
    const collected: CdcEvent[] = [];
    let watermarkCursor = "";
    while (true) {
      const step = await gen.next();
      if (step.done) {
        watermarkCursor = step.value.watermark_cursor;
        break;
      }
      collected.push(step.value);
    }

    expect(collected.map((e) => e.record_id)).toEqual(["o1", "v1"]);
    expect(watermarkCursor).toBe("@0000000000000500");

    const delta = await db.cdc.changes({
      since: watermarkCursor,
      models: ["sql", "vector"],
      waitMs: 1500,
      includeEmbeddings: true,
    });
    expect(delta.events).toHaveLength(1);
    expect(delta.events[0]?.record_id).toBe("o2");
    expect(requests[2]).toContain("since=%400000000000000500");
    expect(requests[2]).toContain("wait_ms=1500");
    expect(requests[2]).toContain("include_embeddings=true");
  });

  it("streams SSE frames across split chunks, sends Last-Event-ID, and tears down on early break", async () => {
    let readerCancelled = false;
    let requestSignalAborted = false;
    let receivedLastEventId: string | null = null;

    const ev1: CdcEvent = {
      cursor: "@0000000000000100",
      lsn: 256,
      op_index: 0,
      ts_micros: 100,
      model: "sql",
      op: "snapshot",
      collection: "market.orders",
      record_id: "o1",
      payload: { kind: "sql", after: { order_id: "o1" } },
    };
    const ev2: CdcEvent = {
      cursor: "0000000000000100:0",
      lsn: 256,
      op_index: 0,
      ts_micros: 200,
      model: "fulltext",
      op: "upsert",
      collection: "docs",
      record_id: "d1",
      payload: { kind: "fulltext", field: "body", text: "hello streaming" },
    };
    const ev3: CdcEvent = {
      cursor: "0000000000000140:0",
      lsn: 320,
      op_index: 0,
      ts_micros: 300,
      model: "graph",
      op: "upsert",
      collection: "org.manages",
      record_id: "e1",
      payload: { kind: "graph", role: "edge", label: "manages", from: "ceo", to: "alice" },
    };

    // Deliberately split CRLF and frame lines across multiple network chunks!
    const chunks = [
      `: cdc-keepalive\r`,
      `\n\r\nevent: snapshot\r\nid: @0000000000000100\r\ndata: ${JSON.stringify(ev1)}\r`,
      `\n\r\nevent: snapshot_complete\r\nid: @0000000000000100\r\ndata: {"watermark_lsn":256,"watermark_cursor":"@0000000000000100"}\r\n\r\n`,
      `event: checkpoint\nid: @0000000000000100\ndata: {"cursor":"@0000000000000100","head_lsn":256}\n\n`,
      `event: change\nid: 0000000000000100:0\ndata: ${JSON.stringify(ev2)}\n\n`,
      `event: change\nid: 0000000000000140:0\ndata: ${JSON.stringify(ev3)}\n\n`,
    ];

    const fetch = vi.fn(async (_input: unknown, init?: RequestInit) => {
      receivedLastEventId = new Headers(init?.headers).get("last-event-id");
      init?.signal?.addEventListener("abort", () => {
        requestSignalAborted = true;
      });
      return new Response(
        sseStreamFromChunks(chunks, () => {
          readerCancelled = true;
        }),
        {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        },
      );
    });

    const db = new Client({ url: "https://db.example.invalid", token: "secret", fetch });
    let snapDoneMeta: unknown;
    let checkpointMeta: unknown;
    const seen: CdcEvent[] = [];

    for await (const ev of db.cdc.stream({
      slot: "live_sub",
      snapshot: true,
      lastEventId: "0000000000000080:0",
      onSnapshotComplete: (m) => {
        snapDoneMeta = m;
      },
      onCheckpoint: (cp) => {
        checkpointMeta = cp;
      },
    })) {
      seen.push(ev);
      if (seen.length === 2) {
        // Break early before ev3 is consumed — must cancel stream & abort socket!
        break;
      }
    }

    expect(receivedLastEventId).toBe("0000000000000080:0");
    expect(seen.map((e) => e.record_id)).toEqual(["o1", "d1"]);
    expect(snapDoneMeta).toEqual({
      watermark_lsn: 256,
      watermark_cursor: "@0000000000000100",
    });
    expect(checkpointMeta).toEqual({
      cursor: "@0000000000000100",
      head_lsn: 256,
    });
    expect(readerCancelled).toBe(true);
    expect(requestSignalAborted).toBe(true);
  });

  it("maps 410 Gone cdc_cursor_expired on stream preflight and mid-stream SSE error frames", async () => {
    const preflightFetch = vi.fn(async () =>
      Response.json(
        {
          error: "cdc_cursor_expired",
          earliest_cursor: "@0000000000010000",
        },
        { status: 410 },
      ),
    );
    const db1 = new Client({ url: "https://db.example.invalid", token: "secret", fetch: preflightFetch });
    await expect(db1.cdc.stream({ since: "0000000000000001:0" }).next()).rejects.toMatchObject({
      status: 410,
      code: "cdc_cursor_expired",
    });

    const midStreamFetch = vi.fn(async () =>
      new Response(
        sseStreamFromChunks([
          `event: error\ndata: {"error":"cdc_cursor_expired","message":"WAL segment trimmed"}\n\n`,
        ]),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      ),
    );
    const db2 = new Client({ url: "https://db.example.invalid", token: "secret", fetch: midStreamFetch });
    try {
      await db2.cdc.stream({ since: "0000000000000001:0" }).next();
      throw new Error("expected ApiError 410");
    } catch (err) {
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(410);
      expect((err as ApiError).code).toBe("cdc_cursor_expired");
    }
  });
});
