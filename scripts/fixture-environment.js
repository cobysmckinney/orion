// Set this before importing application modules. A temporary HOME alone
// leaves the inherited data folder and the account's system keyring in
// reach. Standalone fixtures need the same guards as node --test, including
// in any child processes they start.
export function useFixtureHome(home, env = process.env) {
  delete env.ORION_HOME;
  delete env.WINGMAN_HOME;
  env.HOME = home;
  env.USERPROFILE = home;
  env.NODE_TEST_CONTEXT ||= "orion-fixture";
}
