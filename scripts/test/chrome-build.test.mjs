import test from "node:test";
import assert from "node:assert/strict";
import { chromeBuildEnvironment } from "../chrome-build.mjs";

const environment = {
  PATH: "/test",
  VITE_STUDENT_SERVER_URL: "https://old.trycloudflare.com",
  VITE_DEV_LAUNCH_TOKEN: "stale-token",
};

test("manual development build clears stale tunnel and passes current editor token", () => {
  assert.deepEqual(
    chromeBuildEnvironment({ launchToken: "current-token", environment }),
    {
      PATH: "/test",
      VITE_STUDENT_SERVER_URL: "",
      VITE_DEV_LAUNCH_TOKEN: "current-token",
    },
  );
  assert.equal(environment.VITE_DEV_LAUNCH_TOKEN, "stale-token");
});

test("manual production build uses current tunnel without development credentials", () => {
  assert.deepEqual(
    chromeBuildEnvironment({
      publicUrl: "https://current.trycloudflare.com",
      launchToken: "unexpected-token",
      environment,
    }),
    {
      PATH: "/test",
      VITE_STUDENT_SERVER_URL: "https://current.trycloudflare.com",
      VITE_DEV_LAUNCH_TOKEN: "",
    },
  );
});
