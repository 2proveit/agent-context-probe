import assert from "node:assert/strict";
import test from "node:test";
import {
  createSessionDetailStore,
  expandRequestBodies,
  expandSessionDetail,
} from "./sessionDetails";

const response = (title: string) =>
  JSON.stringify({ session: { summary: { title }, requests: [] } });

test("restores request bodies from history deltas", () => {
  const wire = {
    summary: {},
    requests: [
      {
        requestId: "1",
        body: { messages: ["a", "b"], model: "m", tools: [1] },
      },
      {
        requestId: "2",
        body: { messages: ["B", "c"] },
        bodyBase: {
          requestId: "1",
          fields: ["model", "tools"],
          prefixes: { messages: 1 },
        },
      },
      {
        requestId: "3",
        body: { input: "x", messages: [] },
        bodyBase: {
          requestId: "2",
          fields: ["model"],
          prefixes: { messages: 2 },
        },
      },
      { requestId: "4", body: { messages: ["z"] } },
    ],
    children: [
      { summary: {}, requests: [{ requestId: "5", body: { input: "child" } }] },
    ],
  };
  const detail = expandSessionDetail(
    wire as unknown as Parameters<typeof expandSessionDetail>[0]
  );

  assert.deepEqual(
    detail.requests.map((request) => request.body),
    [
      { messages: ["a", "b"], model: "m", tools: [1] },
      { messages: ["a", "B", "c"], model: "m", tools: [1] },
      { input: "x", messages: ["a", "B"], model: "m" },
      { messages: ["z"] },
    ]
  );
  assert.deepEqual(Object.keys(detail.requests[1].body ?? {}), [
    "messages",
    "model",
    "tools",
  ]);
  assert.equal(detail.requests[0].id, "1");
  assert.equal("bodyBase" in detail.requests[1], false);
  assert.deepEqual(detail.children?.[0].requests[0].body, { input: "child" });
});

test("restores bodies when requests are listed newest first", () => {
  const wire = [
    {
      requestId: "3",
      body: { messages: ["c"] },
      bodyBase: { requestId: "2", prefixes: { messages: 2 } },
    },
    { requestId: "other", body: { messages: ["x"] } },
    {
      requestId: "2",
      body: { messages: ["b"] },
      bodyBase: { requestId: "1", prefixes: { messages: 1 } },
    },
    { requestId: "1", body: { messages: ["a"] } },
  ] as unknown as Parameters<typeof expandRequestBodies>[0];

  assert.deepEqual(
    expandRequestBodies(wire).map((request) => request.body?.messages),
    [["a", "b", "c"], ["x"], ["a", "b"], ["a"]]
  );
});

test("shares in-flight loads and keeps identity when nothing changed", async () => {
  let title = "first";
  let calls = 0;
  const store = createSessionDetailStore(async () => {
    calls += 1;
    return response(title);
  });

  assert.equal(store.peek("s"), null);
  const [left, right] = await Promise.all([store.load("s"), store.load("s")]);
  assert.equal(calls, 1);
  assert.equal(left, right);
  assert.equal(store.peek("s"), left);
  assert.equal(await store.load("s"), left);
  assert.equal(calls, 2);

  title = "second";
  assert.equal((await store.load("s"))?.summary.title, "second");
});

test("evicts least recently used sessions and drops failures", async () => {
  let fail = false;
  const store = createSessionDetailStore(async (id) => {
    if (fail) throw new Error("gone");
    return response(id);
  }, 2);
  await store.load("a");
  await store.load("b");
  store.peek("a");
  await store.load("c");
  assert.equal(store.peek("b"), null);
  assert.ok(store.peek("a"));

  fail = true;
  await assert.rejects(store.load("a"));
  assert.equal(store.peek("a"), null);
});

test("does not cache a response that arrives after clear", async () => {
  let resolve: (text: string) => void = () => undefined;
  const store = createSessionDetailStore(
    () => new Promise<string>((done) => (resolve = done))
  );
  const pending = store.load("s");
  store.clear();
  resolve(response("stale"));
  await pending;
  assert.equal(store.peek("s"), null);
});
