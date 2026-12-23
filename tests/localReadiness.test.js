const assert = require("node:assert/strict");
const test = require("node:test");
const { trialConfigurationCheck } = require("../services/productionReadinessService");
const { assertLaunchConfiguration } = require("../services/launchReadinessService");

const local = {
  NODE_ENV: "development", DB_HOST: "127.0.0.1",
  APP_URL: "http://127.0.0.1:5173", CORS_ORIGINS: "http://127.0.0.1:5173",
  SUBSCRIPTION_ENFORCEMENT_ENABLED: "true",
};

test("local readiness requires enforcement and distinguishes runtime from launch", () => {
  const check = trialConfigurationCheck(local, "127.0.0.1");
  assert.equal(check.scope, "local");
  assert.ok(check.required && check.ok && check.warning);
  for (const value of [undefined, "false", "1"]) {
    const result = trialConfigurationCheck({ ...local, SUBSCRIPTION_ENFORCEMENT_ENABLED: value }, "127.0.0.1");
    assert.ok(result.required && !result.ok);
  }
});

test("audit, launch, nonlocal and production contexts keep all production checks", () => {
  for (const bind of [undefined, "::", "0.0.0.0"]) assert.equal(trialConfigurationCheck(local, bind).ok, false);
  for (const patch of [{ NODE_ENV: "production" }, { TRIAL_LAUNCH_MODE: "true" },
    { DB_HOST: "db" }, { CORS_ORIGINS: "*" }, { APP_URL: "http://remote.invalid" }]) {
    const env = { ...local, ...patch };
    const result = trialConfigurationCheck(env, "127.0.0.1");
    assert.equal(result.scope, "launch");
    assert.ok(result.required && !result.ok);
    assert.match(result.message, /MS_GRAPH_CLIENT_SECRET/);
    assert.match(result.message, /APP_URL/);
    if (patch.NODE_ENV || patch.TRIAL_LAUNCH_MODE) assert.throws(() => assertLaunchConfiguration(env));
  }
});
