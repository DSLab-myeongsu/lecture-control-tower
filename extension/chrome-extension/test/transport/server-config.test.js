import test from "node:test";
import assert from "node:assert/strict";
import {
  resolveStudentServer,
  authorizeStudentServer,
  readEnvironment,
  environmentStorage,
} from "../../src/server-config.js";

test("default production and explicit development use only the two fixed origins", async () => {
  assert.equal(resolveStudentServer(), "https://dslab-teaching-assistant.com");
  assert.equal(resolveStudentServer("development"), "http://localhost:3000");
  assert.throws(() => resolveStudentServer("https://unknown.example"));
  assert.equal(await readEnvironment({ get: async () => ({}) }), "production");
  assert.equal(
    await readEnvironment({
      get: async () => ({ lectureEnvironment: "development" }),
    }),
    "development",
  );
  assert.equal(
    await readEnvironment({
      get: async () => ({ lectureEnvironment: "other" }),
    }),
    "production",
  );
});

test("both origins request only the selected origin permission from a user gesture", async () => {
  for (const [environment, origin] of [
    ["production", "https://dslab-teaching-assistant.com/*"],
    ["development", "http://localhost/*"],
  ]) {
    await authorizeStudentServer(
      {
        request: async (permission) => {
          assert.deepEqual(permission, { origins: [origin] });
          return true;
        },
      },
      environment,
    );
    await assert.rejects(
      authorizeStudentServer({ request: async () => false }, environment),
      /권한/,
    );
  }
});

test("environment storage isolates session, pending registration, device and consent data", async () => {
  const values = {};
  const raw = {
    get: async (key) => ({ [key]: values[key] }),
    set: async (update) => Object.assign(values, update),
    remove: async (keys) => keys.forEach((key) => delete values[key]),
  };
  const production = environmentStorage(raw, "production");
  const development = environmentStorage(raw, "development");
  for (const key of [
    "session",
    "pendingRegistration",
    "deviceId",
    "consentRecords",
    "surveyRecords",
    "capture",
    "instructorSession",
  ]) {
    await production.set({ [key]: "production" });
    await development.set({ [key]: "development" });
    assert.deepEqual(await production.get(key), { [key]: "production" });
    assert.deepEqual(await development.get(key), { [key]: "development" });
    await development.remove(key);
    assert.deepEqual(await production.get(key), { [key]: "production" });
  }
});
