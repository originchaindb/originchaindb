import { describe, expect, it } from "vitest";
import { ApiError, BatchError, Client, ProtocolError } from "../src/index.js";

// sql.query and sqlOne only return rows. The server applies a write before it
// replies, so a write must be refused before it is sent, and a write that still
// reaches the server must be reported as applied, never as a plain failure.

const SELECTED = { kind: "select", rows: [{ one: 1 }] };
const INSERTED = { kind: "insert", schema: "demo.items", inserted: 1 };
const ROLLED_BACK = {
  kind: "batch",
  results: [SELECTED],
  stopped_on_error: true,
  error: "statement 2 of the batch failed: constraint violation",
  rolled_back: true,
};

type Method = "sql.query" | "sqlOne";

/** A client whose every /sql call gets `reply`; `sent` records each statement. */
function replying(reply: unknown) {
  const sent: string[] = [];
  const client = new Client({
    url: "https://read-helpers.example.invalid", token: "mock-only",
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)).sql);
      return Response.json(reply);
    },
  });
  return { client, sent };
}

function read(client: Client, method: Method, statement: string): Promise<unknown> {
  return method === "sqlOne" ? client.sqlOne(statement) : client.sql.query(statement);
}

async function failure(call: Promise<unknown>): Promise<ApiError> {
  try {
    await call;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    return error as ApiError;
  }
  throw new Error("expected the call to fail");
}

const WRITES: Array<[string, string]> = [
  ["INSERT INTO demo.items VALUES (1)", "INSERT"],
  ["update demo.items SET n = 1", "UPDATE"],
  ["DELETE FROM demo.items WHERE id = 1", "DELETE"],
  ["MERGE INTO demo.items USING demo.more ON true WHEN MATCHED THEN DELETE", "MERGE"],
  ["TRUNCATE demo.items", "TRUNCATE"],
  ["CREATE TABLE demo.items (id TEXT PRIMARY KEY)", "CREATE"],
  ["ALTER TABLE demo.items ADD COLUMN n BIGINT", "ALTER"],
  ["DROP TABLE demo.items", "DROP"],
  ["GRANT SELECT ON demo.items TO reader", "GRANT"],
  ["REVOKE SELECT ON demo.items FROM reader", "REVOKE"],
  ["REFRESH MATERIALIZED VIEW demo.totals", "REFRESH"],
  ["COMMENT ON TABLE demo.items IS 'x'", "COMMENT"],
  ["INSERT INTO demo.items VALUES (1) RETURNING id", "INSERT"],
  ["INSERT INTO demo.items VALUES (1); SELECT 1", "INSERT"],
  [" \r\n\t-- SELECT\n/* a /* nested */ b */ ( INSERT INTO demo.items VALUES (1))", "INSERT"],
  [";INSERT INTO demo.items VALUES (1)", "INSERT"],
  ["\ufeffINSERT INTO demo.items VALUES (1)", "INSERT"],
  ["\u200bDELETE FROM demo.items WHERE id = 1", "DELETE"],
];

const READS = [
  "SELECT 1",
  "\n select 'INSERT INTO demo.items' -- DELETE",
  "WITH x AS (SELECT 1 AS n) SELECT n FROM x",
  "VALUES (1), (2)",
  "TABLE demo.items",
  "SHOW server_version",
  "EXPLAIN SELECT 1",
  // A procedure can return rows, so CALL is left to the server.
  "CALL demo.report()",
  "MATCH (n) RETURN n",
  "(SELECT 1) UNION (SELECT 2)",
  "-- INSERT\nSELECT 1",
  "/* a /* b */ INSERT */ SELECT 1",
  // An unclosed comment has no first word; the server answers it.
  "/* not closed\nINSERT INTO demo.items VALUES (1)",
  "-- INSERT",
];

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

describe.each<Method>(["sql.query", "sqlOne"])("%s", (method) => {
  const errorType = method === "sqlOne" ? ApiError : ProtocolError;

  it.each(WRITES)("refuses a write before anything is sent: %j", async (statement, word) => {
    const { client, sent } = replying(INSERTED);
    const error = await failure(read(client, method, statement));
    expect(sent).toEqual([]);
    expect(error).toBeInstanceOf(errorType);
    expect(error.message).toMatch(new RegExp(
      `^${escape(method)} only reads, and this statement starts with ${word}\\. Nothing was sent\\. ` +
      "Use sql\\.run for statements that write\\.$"));
    if (method === "sqlOne") {
      expect(error.status).toBe(400);
      expect(error.code).toBe("validation_failed");
    }
  });

  it.each(READS)("sends a read once and unchanged: %j", async (statement) => {
    const { client, sent } = replying(SELECTED);
    const result = await read(client, method, statement);
    expect(sent).toEqual([statement]);
    expect(method === "sqlOne" ? result : (result as { rows: unknown[] }).rows[0]).toEqual({ one: 1 });
  });

  it.each([
    ["WITH x AS (SELECT 1 AS n) INSERT INTO demo.items SELECT n FROM x", INSERTED],
    ["SELECT 1; INSERT INTO demo.items VALUES (1)", { kind: "batch", results: [SELECTED, INSERTED] }],
    // A batch reply that names no statement kind is not proof that nothing was written.
    ["SELECT 1; INSERT INTO demo.items VALUES (1)", { kind: "batch" }],
    ["SELECT 1; INSERT INTO demo.items VALUES (1)", { kind: "batch", results: [] }],
  ] as const)("reports a write the server applied as applied: %j", async (statement, reply) => {
    const { client, sent } = replying(reply);
    const error = await failure(read(client, method, statement));
    expect(sent).toEqual([statement]);
    expect(error).toBeInstanceOf(errorType);
    expect(error.message).toContain("The statement WAS applied: do not retry it. Use sql.run for this statement.");
    // The server answered and ran the statement: not a refusal.
    expect(error.status).toBe(200);
    if (method === "sqlOne") expect(error.code).toBe("not_select");
  });

  it.each([
    [ROLLED_BACK, "Rolled back: yes."],
    [{ kind: "explain", plan: "scan" }, "It wrote nothing."],
    [{ kind: "batch", results: [SELECTED, SELECTED] }, "It wrote nothing."],
    [{ kind: "batch", results: [{ kind: "tx", op: "begin" }, INSERTED] },
      "The server has already run it: check what was committed before sending it again."],
  ] as const)("does not report another reply as applied %#", async (reply, outcome) => {
    const error = await failure(read(replying(reply).client, method, "SELECT 1; SELECT 2"));
    expect(error.message).toContain(outcome);
    expect(error.message).not.toContain("WAS applied");
  });
});

describe("a failed batch", () => {
  async function fail(fields: Record<string, unknown>): Promise<BatchError> {
    const payload = {
      kind: "batch",
      stopped_on_error: true,
      results: [{ kind: "insert", inserted: 1 }],
      error: "statement 2 of the batch failed: duplicate key",
      failed_status: 409,
      sqlstate: "23505",
      ...fields,
    };
    const { client, sent } = replying(payload);
    const error = await failure(client.sql.run("INSERT; INSERT"));
    expect(sent).toEqual(["INSERT; INSERT"]);
    expect(error).toBeInstanceOf(BatchError);
    const batch = error as BatchError;
    expect(batch.status).toBe(200);
    expect(batch.code).toBe("batch_failed");
    // The shape of the results does not depend on the rollback.
    expect(batch.result.results).toHaveLength((payload.results as unknown[]).length);
    expect([batch.result.results[0]?.kind, batch.result.results[0]?.rows_affected]).toEqual(["insert", 1]);
    return batch;
  }

  it("says why it failed and that it was rolled back", async () => {
    const error = await fail({ rolled_back: true, note: "nothing statements 1 to 2 wrote was committed." });
    expect(error.rolledBack).toBe(true);
    expect(error.message).toBe("SQL batch contains a failed statement: statement 2 of the batch failed: duplicate key. " +
      "Rolled back: yes. Server note: nothing statements 1 to 2 wrote was committed.");
  });

  it("does not guess a rollback", async () => {
    const error = await fail({});
    expect(error.rolledBack).toBeUndefined();
    expect(error.message).toBe("SQL batch contains a failed statement: statement 2 of the batch failed: duplicate key. " +
      "Rolled back: not reported, so check what was kept before retrying.");
  });

  it("reads the reason of a nested entry", async () => {
    const error = await fail({ error: undefined, rolled_back: false, results: [{ kind: "insert", inserted: 1 }, { error: "duplicate key" }] });
    expect(error.rolledBack).toBe(false);
    expect(error.message).toBe("SQL batch contains a failed statement: duplicate key. Rolled back: no.");
  });
});
