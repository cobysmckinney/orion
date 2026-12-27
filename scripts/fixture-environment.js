// Set this before importing application modules. A temporary HOME alone
// leaves the inherited data folder and the account's system keyring in
// reach. Standalone fixtures need the same guards as node --test, including
// in any child processes they start.
import { deleteEnv } from "../src/env-names.js";

export function useFixtureHome(home, env = process.env) {
  deleteEnv(env, "HOME");
  env.HOME = home;
  env.USERPROFILE = home;
  env.NODE_TEST_CONTEXT ||= "orion-fixture";
}
