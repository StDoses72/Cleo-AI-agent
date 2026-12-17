import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { appUserModelId, configureReleaseChannel, isAlphaVersion, releaseTagForVersion, versionForReleaseTag } from "../electron/release-channel.mjs";
import { BUILDS_DIRECTORY, CONTROL_DIRECTORY } from "../electron/program-store.mjs";
import { FILE_SCHEME, registerComputerSchemes } from "../electron/computer/schemes.mjs";
import { DEMO_SCHEME } from "../electron/demo-frame.mjs";

test("preview scheme registers before ready and permits a later main replay", () => {
  let ready = false;
  const calls = [];
  const protocol = { registerSchemesAsPrivileged(schemes) {
    assert.equal(ready, false, "Electron refuses first registration after ready");
    calls.push(schemes);
  } };
  registerComputerSchemes(protocol);
  ready = true;
  registerComputerSchemes(protocol);
  assert.deepEqual(calls, [[{ scheme: FILE_SCHEME, privileges: {
    standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: false,
  } }, { scheme: DEMO_SCHEME, privileges: { standard: true, secure: true } }]]);
});

test("a failed registration remains retryable", () => {
  let attempts = 0;
  const protocol = { registerSchemesAsPrivileged() {
    if (++attempts === 1) throw new Error("registration failed");
  } };
  assert.throws(() => registerComputerSchemes(protocol), /registration failed/);
  registerComputerSchemes(protocol);
  registerComputerSchemes(protocol);
  assert.equal(attempts, 2);
});

test("alpha tags have their own numbering and round-trip to package versions", () => {
  assert.equal(versionForReleaseTag("alpha-0.0.1"), "0.0.1-alpha");
  assert.equal(releaseTagForVersion("0.0.1-alpha"), "alpha-0.0.1");
  assert.equal(versionForReleaseTag("v0.4.8"), "0.4.8");
  assert.equal(releaseTagForVersion("0.4.8"), "v0.4.8");
  for (const tag of ["alpha-01.0.1", "alpha-0.0.1/other", "alpha-latest"]) assert.equal(versionForReleaseTag(tag), null);
});

test("the channel of a version decides the Windows app identity", () => {
  assert.equal(isAlphaVersion("0.14.3-alpha"), true);
  for (const version of ["0.14.3", "0.14.3-alpha.2", "", null, undefined, 14]) assert.equal(isAlphaVersion(version), false);
  assert.equal(appUserModelId(true), "ai.cleo.desktop.alpha");
  assert.equal(appUserModelId(false), "ai.cleo.desktop");
});

test("the program layout keeps the names retained programs already read", () => {
  assert.equal(CONTROL_DIRECTORY, "evolution");
  assert.equal(BUILDS_DIRECTORY, "builds");
});

test("alpha startup isolates the profile and core data while preserving explicit paths", () => {
  const paths = { home: join(process.cwd(), "home"), appData: join(process.cwd(), "appData"), userData: join(process.cwd(), "Cleo") };
  const app = { isPackaged: true, getVersion: () => "0.0.1-alpha", getPath: name => paths[name],
    setName: value => { app.name = value; }, setPath: (name, value) => { paths[name] = value; } };
  const environment = {};
  assert.equal(configureReleaseChannel(app, environment, []), true);
  assert.equal(app.name, "Cleo Alpha");
  assert.equal(paths.userData, join(paths.appData, "Cleo Alpha"));
  assert.equal(environment.CLEO_HOME.endsWith("Cleo Alpha"), true);
  const explicit = { CLEO_HOME: join(process.cwd(), "chosen-data") };
  paths.userData = join(process.cwd(), "chosen-profile");
  configureReleaseChannel(app, explicit, ["--user-data-dir=" + paths.userData]);
  assert.equal(paths.userData, join(process.cwd(), "chosen-profile"));
  assert.equal(explicit.CLEO_HOME, join(process.cwd(), "chosen-data"));
  app.getVersion = () => "0.4.8";
  assert.equal(configureReleaseChannel(app, explicit, []), false);
  assert.equal(paths.userData, join(process.cwd(), "chosen-profile"));
});
