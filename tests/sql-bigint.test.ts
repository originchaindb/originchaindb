import { expect, it } from "vitest";
import { Client } from "../src/index.js";

/** A client that records each raw /sql body and answers with `reply`. */
function recording(reply: string = '{"kind":"select","rows":[]}') {
  const sent: string[] = [];
  const client = new Client({
    url: "https://sql-bigint.example.invalid", token: "mock-only",
    fetch: async (_url, init) => {
      sent.push(String(init?.body));
      return new Response(reply, { headers: { "content-type": "application/json" } });
    },
  });
  return { client, sent };
}

it("sends a BigInt parameter as an exact JSON number and reads it back", async () => {
  const { client, sent } = recording('{"kind":"select","columns":["n"],"rows":[{"n":9007199254740993}]}');
  const result = await client.sql.run("SELECT $1::bigint AS n, $2, $3, $4", [9007199254740993n, 2n ** 63n - 1n, -(2n ** 63n), 7]);
  expect(sent).toEqual(['{"sql":"SELECT $1::bigint AS n, $2, $3, $4","params":[9007199254740993,9223372036854775807,-9223372036854775808,7]}']);
  // The reply keeps the exact digits too: an unsafe integer is read as a string.
  expect(result.rows).toEqual([{ n: "9007199254740993" }]);
  expect(BigInt(result.rows[0]!.n as string)).toBe(9007199254740993n);
});

it.each([2n ** 63n, -(2n ** 63n) - 1n])("refuses a BigInt wider than 64 bits before sending it: %s", async (value) => {
  const { client, sent } = recording();
  await expect(client.sql.run("SELECT $1", [value])).rejects.toThrow(/must fit in 64 bits; bind a larger value as a string/);
  expect(sent).toEqual([]);
});

it("leaves the body of every other call as JSON.stringify writes it", async () => {
  const calls: Array<[string, unknown[] | undefined]> = [
    ["SELECT 1", undefined],
    ["SELECT 1", []],
    ["SELECT $1, $2, $3, $4, $5", [1, "9007199254740993", null, true, 1.5]],
    ["SELECT $1", [{ nested: ["a", 2] }]],
    ["SELECT $1", ["  \"quoted\" \\ é"]],
  ];
  const { client, sent } = recording();
  for (const [sql, params] of calls) await client.sql.run(sql, params);
  expect(sent).toEqual(calls.map(([sql, params]) => JSON.stringify({ sql, params })));
});
