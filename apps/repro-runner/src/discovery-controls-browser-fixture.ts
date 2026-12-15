import { runDiscoveryServer } from "./index.js";

const origin = process.env.QA_DISCOVERY_TEST_ORIGIN!;
await runDiscoveryServer({
  mode: "discovery", loginUrl: `${origin}/login`, verifyUrl: `${origin}/workspace`, allowedOrigin: origin
}, {
  async acquire() {
    return { fenceToken: "local-fixture-fence", storageState: { cookies: [], origins: [] } };
  },
  async heartbeat() {},
  async complete() {},
  async fail() {}
});
