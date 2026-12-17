import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApp } from "../src/app";

test("GET /health returns an ok status", async (context) => {
  const app = buildApp();
  context.after(() => app.close());

  const response = await app.inject({
    method: "GET",
    url: "/health",
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json(), { status: "ok" });
});
