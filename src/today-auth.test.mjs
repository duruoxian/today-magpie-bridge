import assert from "node:assert/strict";
import test from "node:test";
import { mint } from "./today-auth.mjs";

function mockRequests(t, responses) {
  const delays = [];
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    const response = responses[calls++];
    if (response instanceof Error) throw response;
    return response;
  });
  t.mock.method(globalThis, "setTimeout", (fn, ms) => {
    delays.push(ms);
    queueMicrotask(fn);
  });
  return { delays, calls: () => calls };
}

test("successful token JSON is decoded once", async (t) => {
  const mock = mockRequests(t, [new Response('{"token":"test-access"}')]);
  const got = await mint("cn", "test-refresh");
  assert.equal(got.access, "test-access");
  assert.equal(got.refresh, "test-refresh");
  assert.equal(mock.calls(), 1);
  assert.deepEqual(mock.delays, []);
});

test("invalid successful JSON is not retried as a network error", async (t) => {
  const mock = mockRequests(t, Array.from({ length: 3 }, () => new Response("not JSON")));
  await assert.rejects(mint("cn", "test-refresh"), SyntaxError);
  assert.equal(mock.calls(), 1);
  assert.deepEqual(mock.delays, []);
});

test("HTTP errors preserve their status without retries", async (t) => {
  const mock = mockRequests(t, [new Response("unauthorized", { status: 401 })]);
  await assert.rejects(mint("cn", "test-refresh"), { status: 401 });
  assert.equal(mock.calls(), 1);
  assert.deepEqual(mock.delays, []);
});

test("transport failures still retry before success", async (t) => {
  const mock = mockRequests(t, [new TypeError("offline"), new TypeError("offline"), new Response('{"token":"test-access"}')]);
  assert.equal((await mint("cn", "test-refresh")).access, "test-access");
  assert.equal(mock.calls(), 3);
  assert.deepEqual(mock.delays, [400, 800]);
});

test("exhausted transport retries do not wait after the last attempt", async (t) => {
  const error = new TypeError("offline");
  const mock = mockRequests(t, [error, error, error]);
  await assert.rejects(mint("cn", "test-refresh"), error);
  assert.equal(mock.calls(), 3);
  assert.deepEqual(mock.delays, [400, 800]);
});

test("global token rotation is preserved", async (t) => {
  const mock = mockRequests(t, [new Response('{"access_token":"test-access","refresh_token":"rotated-refresh","expires_in":600}')]);
  const got = await mint("global", "test-refresh");
  assert.equal(got.access, "test-access");
  assert.equal(got.refresh, "rotated-refresh");
  assert.equal(got.rotated, true);
  assert.equal(mock.calls(), 1);
});
