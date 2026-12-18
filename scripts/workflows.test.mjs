import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const pin = (workflow, name) => {
  const text = readFileSync(new URL(`../.github/workflows/${workflow}`, import.meta.url), "utf8");
  const match = text.match(new RegExp(`^  ${name}: "([^"]+)"$`, "m"));
  assert.ok(match, `${workflow} pins ${name}`);

  return match[1];
};

for (const name of ["VERIFY_IMAGE", "SOLANA_VERIFY_VERSION"]) {
  test(`release and deploy workflows pin the same ${name}`, () => {
    assert.equal(pin("deploy.yml", name), pin("release.yml", name));
  });
}

const DEPLOY_WORKFLOWS = { "deploy.yml": 6, "finalize.yml": 2, "close.yml": 2 };
// A minimal ELF header whose e_flags (offset 48) carry the sBPF version; e_machine
// (offset 18) defaults to EM_BPF.
const sbpfElf = (version, machine = 247) => {
  const elf = Buffer.alloc(64);
  elf.write("\x7fELF", 0, "latin1");
  elf.writeUInt16LE(machine, 18);
  elf.writeUInt32LE(version, 48);

  return elf;
};
const workflow = (name) => readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");

for (const [name, minimumTees] of Object.entries(DEPLOY_WORKFLOWS)) {
  test(`${name} runs steps with pipefail`, () => {
    const text = workflow(name);
    assert.match(text, /^defaults:\n {2}run:\n {4}shell: bash$/m);
    assert.doesNotMatch(text, /\|\| true|continue-on-error/);
  });

  test(`${name} tees only redacted output`, () => {
    const tees = workflow(name).match(/^.*\| tee .*$/gm) ?? [];
    assert.ok(tees.length >= minimumTees);
    tees.forEach((line) => assert.match(line, /deploy-step\.sh redact \| tee/));
  });

  test(`${name} plans without approval or keys, then writes only the approved plan`, () => {
    const text = workflow(name);
    const execute = text.indexOf("\n    needs: plan\n");
    const planJob = text.slice(text.indexOf("\n  plan:\n"), execute).replace(/^\s*#.*$/gm, "");
    const executeJob = text.slice(execute);
    assert.ok(execute > 0);
    assert.doesNotMatch(planJob, /environment:|DEPLOYER_KEYPAIR|PROGRAM_KEYPAIR_SECRET/);
    assert.match(planJob, /scripts\/deploy-step\.sh hash out\/plan\.log/);
    assert.equal(text.match(/^ {4}environment: release$/gm)?.length, 1);
    assert.match(executeJob, /^ {4}environment: release$/m);
    assert.match(executeJob, /PLAN_HASH: \$\{\{ needs\.plan\.outputs\.hash \}\}/);
    assert.match(executeJob, /scripts\/deploy-step\.sh gate out\/plan\.log/);
    assert.doesNotMatch(text, /plan_hash:|inputs\.plan_hash/);
    assert.match(text, /^concurrency:\n {2}group: deploy-\$\{\{ inputs\.cluster \}\}\n {2}cancel-in-progress: false$/m);
  });
}

test("deploy never finalizes or closes; each of the other workflows does only its own", () => {
  assert.doesNotMatch(workflow("deploy.yml"), /deploy-step\.sh (finalize|close)(?![-\w])/);
  assert.doesNotMatch(workflow("finalize.yml"), /deploy-step\.sh (deploy|close)\b|deployer apply/);
  assert.doesNotMatch(workflow("close.yml"), /deploy-step\.sh (deploy|finalize)\b|deployer apply/);
});

test("redact strips the RPC URL and any URL-shaped token", () => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const rpcUrl = "https://rpc.example/?api-key=SECRET";
  const input = [
    `error sending request for url (${rpcUrl}): timeout`,
    "ws://other.example/v2/KEY2 and https://a.example/p?k=KEY3, done",
    "plain line",
  ].join("\n");
  const { stdout, status } = spawnSync("bash", [script, "redact"], {
    input,
    encoding: "utf8",
    env: { ...process.env, RPC_URL: rpcUrl },
  });
  assert.equal(status, 0);
  assert.doesNotMatch(stdout, /SECRET|KEY2|KEY3|example/);
  assert.match(stdout, /^plain line$/m);
});

test("deploy workflow rejects a malformed compute_unit_price before anything runs", () => {
  const text = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const steps = text.slice(text.indexOf("    steps:\n"));
  const first = steps.match(/^ {6}- name: (.+)\n(?: {8}.*\n| *\n)*?(?= {6}- name:)/m);
  assert.equal(first[1], "Validate inputs");
  const script = first[0]
    .slice(first[0].indexOf("        run: |\n") + "        run: |\n".length)
    .replace(/^ {10}/gm, "");
  const validates = (computeUnitPrice) =>
    spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, DEPLOYER: "Deployer", VERSION: "1.2.3", PROGRAMS: "all", COMPUTE_UNIT_PRICE: computeUnitPrice, CLUSTER: "mainnet", EVM_VERSION: "1.4.0" },
    }).status === 0;

  ["0", "5", "9999999999999999999"].forEach((value) => assert.ok(validates(value), value));
  ["", "-1", "1.5", "abc", " 5", "5 ", "1e6", "99999999999999999999"].forEach((value) =>
    assert.ok(!validates(value), value),
  );
  const unset = spawnSync("bash", ["-c", script], {
    encoding: "utf8",
    env: { ...process.env, DEPLOYER: "", VERSION: "1.2.3", PROGRAMS: "all", COMPUTE_UNIT_PRICE: "0", CLUSTER: "mainnet", EVM_VERSION: "1.4.0" },
  });
  assert.notEqual(unset.status, 0);
  assert.match(unset.stderr, /DEPLOYER_ADDRESS/);
});

test("deploy workflow closes leftover buffers after any outcome, while the deployer key exists", () => {
  const text = readFileSync(new URL("../.github/workflows/deploy.yml", import.meta.url), "utf8");
  const close = text.indexOf("      - name: Close leftover buffers\n");
  const verify = text.indexOf("      - name: Verify\n");
  assert.ok(verify > 0 && close > verify);
  assert.ok(close < text.indexOf("      - name: Delete keys\n"));
  assert.match(text.slice(close), /^ {8}if: always\(\) && steps\.gate\.outcome == 'success'$/m);
});

test("deploy workflow uploads the IDLs after apply and before verify, while the deployer key exists", () => {
  const text = workflow("deploy.yml");
  const step = (name) => text.indexOf(`      - name: ${name}\n`);
  const upload = step("Upload IDLs");

  assert.ok(step("Apply") > 0 && upload > step("Apply"));
  assert.ok(upload < step("Verify") && upload < step("Delete keys"));
  assert.match(
    text.slice(upload, step("Verify")),
    /RPC_URL: https:\/\/solana-\$\{\{ inputs\.cluster \}\}\.g\.alchemy\.com\/v2\/\$\{\{ secrets\.ALCHEMY_API_KEY \}\}\n {8}run: scripts\/deploy-step\.sh idl 2>&1 \| scripts\/deploy-step\.sh redact \| tee out\/idl\.log\n/,
  );
  assert.doesNotMatch(workflow("finalize.yml"), /deploy-step\.sh idl/);
});

// Runs `deploy-step.sh idl` against a stub `deployer` exiting with `status`.
const idlStep = (status) => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const bin = mkdtempSync(join(tmpdir(), "deploy-step-"));
  const calls = join(bin, "calls");
  writeFileSync(join(bin, "deployer"), `#!/usr/bin/env bash\necho "deployer $*" >> "${calls}"\nexit ${status}\n`, {
    mode: 0o755,
  });
  const result = spawnSync("bash", [script, "idl"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RPC_URL: "http://rpc",
      KEYPAIR: "deployer.json",
      ASSETS: "release",
      PLAN: "out/plan.json",
    },
  });
  const sent = readFileSync(calls, "utf8");
  rmSync(bin, { recursive: true });

  return { ...result, sent };
};

test("idl uploads through the deployer, signed by the deployer keypair", () => {
  const { status, stderr, sent } = idlStep(0);

  assert.equal(status, 0, stderr);
  assert.equal(sent, "deployer idl --plan out/plan.json --assets release --deployer-keypair deployer.json\n");
});

test("a failed IDL upload fails the step and says how to resume", () => {
  const { status, stderr } = idlStep(1);

  assert.notEqual(status, 0);
  assert.match(stderr, /IDL upload failed; .*rerun the deploy workflow, whose IDL step resumes from the chain/);
});

// Runs `deploy-step.sh deploy` against stub `solana` and `deployer` commands and returns the
// `solana` calls it made.
const deployCalls = (price, faults = []) => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const bin = mkdtempSync(join(tmpdir(), "deploy-step-"));
  const calls = join(bin, "calls");
  writeFileSync(join(bin, "solana"), `#!/usr/bin/env bash
echo "solana $*" >> "${calls}"
if [ "$2" = deploy ]; then
  case "$(grep -c '^solana program deploy ' "${calls}")" in
${faults.map(([status, text], index) => `    ${index + 1}) printf '%s\\n' '${text}' >&2; exit ${status} ;;`).join("\n")}
  esac
fi
`, { mode: 0o755 });
  writeFileSync(join(bin, "deployer"), `#!/usr/bin/env bash\necho portal\n`, { mode: 0o755 });
  writeFileSync(join(bin, "program-ids.json"), '{"portal":{"address":"PortalAddress"}}');
  writeFileSync(join(bin, "portal.devnet.so"), sbpfElf(3));
  writeFileSync(join(bin, "plan.json"), JSON.stringify({
    inputs: { compute_unit_price: price },
    selected: ["portal"],
    release: { programs: { portal: {} } },
  }));

  const { status, stderr } = spawnSync("bash", [script, "deploy"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RPC_URL: "http://rpc",
      KEYPAIR: "deployer.json",
      ASSETS: bin,
      CLUSTER: "devnet",
      PLAN: join(bin, "plan.json"),
      COMPUTE_UNIT_PRICE: "999",
    },
  });
  if (!faults.length) assert.equal(status, 0, stderr);
  const sent = readFileSync(calls, "utf8").trim().split("\n");
  rmSync(bin, { recursive: true });

  return { sent, binary: `${bin}/portal.devnet.so`, status, stderr };
};

test("deploy closes the deployer's buffers before deploying anything", () => {
  const { sent, binary } = deployCalls("0");

  assert.deepEqual(sent, [
    "solana program close --buffers -u http://rpc -k deployer.json",
    "solana program deploy -u http://rpc -k deployer.json --upgrade-authority deployer.json " +
      `--program-id target/keys/portal-keypair.json --use-rpc --max-sign-attempts 20 ${binary}`,
  ]);
});

test("deploy takes the compute-unit price from the reviewed plan, not the environment", () => {
  const { sent, binary } = deployCalls("7");

  assert.equal(
    sent[1],
    "solana program deploy -u http://rpc -k deployer.json --upgrade-authority deployer.json " +
      "--program-id target/keys/portal-keypair.json --use-rpc --max-sign-attempts 20 " +
      `--with-compute-unit-price 7 ${binary}`,
  );
});

test("deploy retries the exact pre-send fee blockhash error once", () => {
  const faults = [[7, "Error: Custom: Invalid blockhash"]];
  const { sent, status } = deployCalls("7", faults);
  assert.equal(status, 0);
  assert.equal(sent.length, 3); // One cleanup, two identical deploy invocations.
  assert.equal(sent[1], sent[2]);

  const repeated = deployCalls("0", [...faults, ...faults]);
  assert.equal(repeated.status, 7);
  assert.equal(repeated.sent.length, 3);
  assert.match(repeated.stderr, /Invalid blockhash/);
});

test("deploy does not retry the final loader transaction on a generic preflight error", () => {
  const error = "Error: Deploying program failed: RPC response error -32002: Transaction simulation failed;";
  for (const report of [error, `Error: Custom: Invalid blockhash\n${error}`]) {
    const { sent, status, stderr } = deployCalls("0", [[7, report]]);
    assert.equal(status, 7);
    assert.equal(sent.length, 2);
    assert.ok(stderr.includes(error));
  }
});

test("release check requires assets only for selected programs and preserves the full manifest", () => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "selected-release-"));
  mkdirSync(join(directory, "programs", "intent-chainer", "src"), { recursive: true });
  writeFileSync(join(directory, "programs", "intent-chainer", "src", "lib.rs"), 'declare_id!("Chainer");');
  writeFileSync(join(directory, "intent_chainer.devnet.json"), '{"address":"Chainer"}');
  writeFileSync(join(directory, "intent_chainer.devnet.so"), sbpfElf(3));
  const manifest = '{"intent_chainer":{"address":"Chainer"},"portal":{"address":"OldPortal"}}';
  writeFileSync(join(directory, "program-ids.json"), manifest);
  const result = spawnSync("bash", [script, "check"], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, ASSETS: directory, CLUSTER: "devnet", PROGRAMS: "intent_chainer" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "ok intent_chainer Chainer\n");
  assert.equal(readFileSync(join(directory, "program-ids.json"), "utf8"), manifest);
  rmSync(directory, { recursive: true });
});

test("check and deploy refuse a program that is not sBPF v3 before any write", () => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  for (const binary of [sbpfElf(0), sbpfElf(2), sbpfElf(3, 263), Buffer.from("not an elf")]) {
    const directory = mkdtempSync(join(tmpdir(), "sbpf-v3-"));
    const calls = join(directory, "calls");
    mkdirSync(join(directory, "programs", "portal", "src"), { recursive: true });
    writeFileSync(join(directory, "programs", "portal", "src", "lib.rs"), 'declare_id!("Portal");');
    writeFileSync(join(directory, "portal.mainnet.json"), '{"address":"Portal"}');
    writeFileSync(join(directory, "portal.mainnet.so"), binary);
    writeFileSync(join(directory, "program-ids.json"), '{"portal":{"address":"Portal"}}');
    writeFileSync(join(directory, "plan.json"), '{"inputs":{"compute_unit_price":0},"selected":["portal"]}');
    writeFileSync(join(directory, "deployer"), "#!/usr/bin/env bash\necho portal\n", { mode: 0o755 });
    writeFileSync(join(directory, "solana"), `#!/usr/bin/env bash\necho "solana $*" >> "${calls}"\n`, { mode: 0o755 });
    const env = {
      ...process.env,
      PATH: `${directory}:${process.env.PATH}`,
      ASSETS: directory,
      CLUSTER: "mainnet",
      PLAN: join(directory, "plan.json"),
      KEYPAIR: "deployer.json",
      RPC_URL: "http://rpc",
    };

    const checked = spawnSync("bash", [script, "check"], { cwd: directory, encoding: "utf8", env });
    const deployed = spawnSync("bash", [script, "deploy"], { cwd: directory, encoding: "utf8", env });

    assert.notEqual(checked.status, 0);
    assert.match(checked.stderr, /portal\.mainnet\.so: not an sBPF v3 EM_BPF ELF/);
    assert.notEqual(deployed.status, 0);
    assert.match(deployed.stderr, /portal\.mainnet\.so: not an sBPF v3 EM_BPF ELF/);
    assert.doesNotMatch(readFileSync(calls, "utf8"), /program deploy/);
    rmSync(directory, { recursive: true });
  }
});

// Runs scripts/verifiable-build.sh with a stub `solana-verify` that writes ELFs of `version`
// and `machine`.
const verifiableBuild = (version, machine) => {
  const script = fileURLToPath(new URL("./verifiable-build.sh", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "verifiable-build-"));
  const calls = join(directory, "calls");
  const elf = join(directory, "elf");
  writeFileSync(elf, sbpfElf(version, machine));
  writeFileSync(join(directory, "solana-verify"), `#!/usr/bin/env bash
echo "solana-verify $*" >> "${calls}"
while [ "$1" != --library-name ]; do shift; done
mkdir -p target/deploy && cp "${elf}" "target/deploy/$2.so"
`, { mode: 0o755 });
  const result = spawnSync("bash", [script, "out", "portal", "hyper_prover"], {
    cwd: directory,
    encoding: "utf8",
    env: { ...process.env, PATH: `${directory}:${process.env.PATH}`, VERIFY_IMAGE: "image" },
  });
  const invoked = readFileSync(calls, "utf8").trim().split("\n");
  rmSync(directory, { recursive: true });

  return { ...result, invoked };
};

test("the release build compiles every program for sBPF v3 and refuses any other output", () => {
  const built = verifiableBuild(3);
  const v0 = verifiableBuild(0);

  assert.equal(built.status, 0, built.stderr);
  assert.equal(built.invoked.length, 4);
  built.invoked.forEach((call) => assert.match(call, /^solana-verify build .* --arch v3( |$)/));
  assert.notEqual(v0.status, 0);
  assert.match(v0.stderr, /portal \(mainnet\): built sBPF e_flags 0, want 3/);
  const sbpfMachine = verifiableBuild(3, 263);
  assert.notEqual(sbpfMachine.status, 0);
  assert.match(sbpfMachine.stderr, /portal \(mainnet\): built e_machine 263, want 247/);
});

test("reproduce builds with --arch v3, as release and verify do", () => {
  const builds = workflow("reproduce.yml").match(/solana-verify build [^\n]*/g);

  assert.ok(builds?.length);
  builds.forEach((line) => assert.match(line, / --arch v3 /));
});

test("selected deploys use fresh explicit buffers and clean only those buffers after a failed upload", () => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "selected-deploy-"));
  const calls = join(directory, "calls");
  const buffers = join(directory, "buffers");
  const stub = (name, body) =>
    writeFileSync(join(directory, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  stub("deployer", "echo intent_chainer");
  stub("solana-keygen", `[ "$1" = new ] || { echo FreshBuffer; exit; }
while [ "$1" != --outfile ]; do shift; done
printf 'buffer-key' > "$2"`);
  stub("solana", `echo "solana $*" >> "${calls}"
if [ "$2" = deploy ]; then
  [ "$(cat "${directory}/buffers.txt")" = "intent_chainer FreshBuffer" ] || exit 2
  exit 1
fi`);
  writeFileSync(join(directory, "program-ids.json"), '{"intent_chainer":{"address":"Chainer"},"portal":{"address":"OldPortal"}}');
  writeFileSync(join(directory, "deployment-policy.json"), '{"nondeployable_programs":["portal"]}');
  writeFileSync(join(directory, "intent_chainer.mainnet.so"), sbpfElf(3));
  writeFileSync(join(directory, "plan.json"), '{"inputs":{"compute_unit_price":0},"selected":["intent_chainer"],"release":{"programs":{"intent_chainer":{},"portal":{}}}}');
  const env = {
    ...process.env,
    PATH: `${directory}:${process.env.PATH}`,
    ASSETS: directory,
    PLAN: join(directory, "plan.json"),
    KEYPAIR: "deployer.json",
    RPC_URL: "http://rpc",
    CLUSTER: "mainnet",
    KEYS_DIR: directory,
    BUFFER_DIR: buffers,
  };
  const deployed = spawnSync("bash", [script, "deploy"], { encoding: "utf8", env });
  assert.equal(deployed.status, 1, deployed.stderr);
  const cleaned = spawnSync("bash", [script, "close-buffers"], { encoding: "utf8", env });
  assert.equal(cleaned.status, 0, cleaned.stderr);
  const sent = readFileSync(calls, "utf8");
  assert.match(sent, new RegExp(`--buffer ${buffers}/intent_chainer-buffer-keypair.json`));
  assert.match(sent, /solana program close FreshBuffer -u http:\/\/rpc -k deployer.json --authority deployer.json/);
  assert.doesNotMatch(sent, /--buffers|OldPortal/);
  stub("solana", 'echo "RPC unavailable" >&2; exit 1');
  const failedCleanup = spawnSync("bash", [script, "close-buffers"], { encoding: "utf8", env });
  assert.equal(failedCleanup.status, 1);
  rmSync(buffers, { recursive: true });
  const record = readFileSync(join(directory, "buffers.txt"), "utf8");
  assert.equal(record, "intent_chainer FreshBuffer\n");
  assert.doesNotMatch(record, /buffer-key|OldPortal/);
  rmSync(directory, { recursive: true });
});

test("selected buffer cleanup skips consumed buffers but fails on RPC errors", () => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "selected-buffers-"));
  const calls = join(directory, "calls");
  writeFileSync(join(directory, "intent_chainer-buffer-keypair.json"), "buffer-key");
  writeFileSync(join(directory, "deployment-policy.json"), '{"nondeployable_programs":["portal"]}');
  writeFileSync(join(directory, "solana-keygen"), "#!/usr/bin/env bash\necho FreshBuffer\n", { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${directory}:${process.env.PATH}`,
    ASSETS: directory,
    BUFFER_DIR: directory,
    KEYPAIR: "deployer.json",
    RPC_URL: "http://rpc",
  };
  ["Unable to find the account FreshBuffer", "RPC unavailable"].forEach((message) => {
    writeFileSync(join(directory, "solana"),
      `#!/usr/bin/env bash\necho "$*" >> "${calls}"\necho "${message}" >&2\nexit 1\n`, { mode: 0o755 });
    const result = spawnSync("bash", [script, "close-buffers"], { encoding: "utf8", env });
    assert.equal(result.status, message.startsWith("Unable") ? 0 : 1, result.stderr);
  });
  assert.doesNotMatch(readFileSync(calls, "utf8"), /close/);
  rmSync(directory, { recursive: true });
});

const firstStepScript = (text) => {
  const steps = text.slice(text.indexOf("    steps:\n"));
  const first = steps.match(/^ {6}- name: (.+)\n(?: {8}.*\n| *\n)*?(?= {6}- name:)/m);
  assert.equal(first[1], "Validate inputs");

  return first[0].slice(first[0].indexOf("        run: |\n") + "        run: |\n".length).replace(/^ {10}/gm, "");
};

for (const name of ["deploy.yml", "finalize.yml", "close.yml"]) {
  test(`${name} rejects a malformed programs input before anything runs`, () => {
    const script = firstStepScript(workflow(name));
    const validates = (programs) =>
      spawnSync("bash", ["-c", script], {
        encoding: "utf8",
        env: { ...process.env, DEPLOYER: "Deployer", VERSION: "1.2.3", PROGRAMS: programs, COMPUTE_UNIT_PRICE: "0", CLUSTER: "mainnet", EVM_VERSION: "1.4.0" },
      }).status === 0;

    ["all", "hyper_prover", "aggregator_prover,hyper_prover"].forEach((value) => assert.ok(validates(value), value));
    ["", "All", "hyper_prover,", ",hyper_prover", "hyper prover", "hyper_prover;rm", "all,hyper_prover"].forEach(
      (value) => assert.ok(!validates(value), value),
    );
  });
}

// A deploy tag cut before the EVM-release deployer would plan peered provers on devnet, so the
// workflow (which comes from the dispatched ref, not the tag) refuses them itself.
test("deploy workflow refuses peered provers and EVM inputs on devnet before checkout", () => {
  const script = firstStepScript(workflow("deploy.yml"));
  const run = (env) =>
    spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: { ...process.env, DEPLOYER: "Deployer", VERSION: "1.2.3", COMPUTE_UNIT_PRICE: "0", EVM_VERSION: "", LAYERZERO_PATHS: "", ...env },
    });
  const devnet = (programs, env = {}) => run({ CLUSTER: "devnet", PROGRAMS: programs, ...env });

  ["portal,intent_chainer,local_prover,flash_fulfiller,proof_helper,polymer_prover", "intent_chainer"].forEach(
    (programs) => assert.equal(devnet(programs).status, 0, programs),
  );
  ["all", "hyper_prover", "intent_chainer,layerzero_prover", "cctp_prover", "portal,aggregator_prover"].forEach(
    (programs) => {
      const result = devnet(programs);
      assert.notEqual(result.status, 0, programs);
      assert.match(result.stderr, /^devnet cannot deploy /, programs);
    },
  );
  [{ EVM_VERSION: "1.4.0" }, { LAYERZERO_PATHS: "{}" }].forEach((env) => {
    const result = devnet("intent_chainer", env);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /mainnet-only/);
  });

  assert.equal(run({ CLUSTER: "mainnet", PROGRAMS: "all", EVM_VERSION: "1.4.0" }).status, 0);
  assert.match(run({ CLUSTER: "mainnet", PROGRAMS: "intent_chainer" }).stderr, /mainnet needs evm_version/);
  assert.notEqual(run({ CLUSTER: "testnet", PROGRAMS: "intent_chainer" }).status, 0);
});

// Runs `deploy-step.sh <command>` on a plan log and returns its status, outputs and summary.
const planLogStep = (command, planHash, log) => {
  const directory = mkdtempSync(join(tmpdir(), "plan-log-"));
  const [planLog, output, summary] = ["plan.log", "output", "summary"].map((name) => join(directory, name));
  [output, summary].forEach((path) => writeFileSync(path, ""));
  writeFileSync(planLog, log);
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const { status, stderr } = spawnSync("bash", [script, command, planLog], {
    encoding: "utf8",
    env: { ...process.env, PLAN_HASH: planHash, GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary },
  });
  const result = { status, stderr, output: readFileSync(output, "utf8"), summary: readFileSync(summary, "utf8") };
  rmSync(directory, { recursive: true });

  return result;
};

test("hash hands the plan job's hash to the approved job", () => {
  const planned = planLogStep("hash", "", "planning\nplan_hash=abc\n");

  assert.equal(planned.status, 0);
  assert.equal(planned.output, "hash=abc\n");
  assert.match(planned.summary, /Approve the next job to execute exactly this plan \(`abc`\)/);
  assert.notEqual(planLogStep("hash", "", "no hash printed\n").status, 0);
});

test("gate lets the approved job write only the approved plan", () => {
  const log = "planning\nplan_hash=abc\n";

  assert.equal(planLogStep("gate", "abc", log).status, 0);
  const changed = planLogStep("gate", "abd", log);
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /changed since the plan was approved \(approved abd, now abc\)/);
  assert.notEqual(planLogStep("gate", "", log).status, 0);
  assert.notEqual(planLogStep("gate", "abc", "no hash printed\n").status, 0);
});

// Runs `deploy-step.sh close` against stub `solana` and `deployer` binaries; the stub `deployer`
// exits with `closeIdlStatus` on `close-idl`. Returns every call, in order.
const closeStep = (closeIdlStatus) => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const bin = mkdtempSync(join(tmpdir(), "deploy-step-"));
  const calls = join(bin, "calls");
  const stub = (name, body) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
  stub("solana", `echo "solana $*" >> "${calls}"`);
  stub("solana-keygen", "echo DeployerPubkey");
  stub(
    "deployer",
    `echo "deployer $*" >> "${calls}"
[ "$1" = close-idl ] && exit ${closeIdlStatus}
[ "$*" = "actions --plan plan.json --action close" ] && echo hyper_prover`,
  );
  writeFileSync(join(bin, "program-ids.json"), '{"hyper_prover":{"address":"HyperAddress"}}');

  const { status, stderr } = spawnSync("bash", [script, "close"], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      RPC_URL: "http://rpc",
      KEYPAIR: "deployer.json",
      ASSETS: bin,
      PLAN: "plan.json",
    },
  });
  const sent = readFileSync(calls, "utf8").replaceAll(bin, "ASSETS");
  rmSync(bin, { recursive: true });

  return { status, stderr, sent };
};

test("close closes each planned program's IDL accounts, then the program, returning the rent", () => {
  const { status, stderr, sent } = closeStep(0);

  assert.equal(status, 0, stderr);
  assert.equal(
    sent,
    "deployer close-idl --plan plan.json --assets ASSETS --deployer-keypair deployer.json\n" +
      "deployer actions --plan plan.json --action close\n" +
      "solana program close -u http://rpc -k deployer.json --authority deployer.json " +
      "--recipient DeployerPubkey --bypass-warning HyperAddress\n",
  );
});

test("close closes no program when its IDL accounts could not be closed", () => {
  const { status, sent } = closeStep(1);

  assert.notEqual(status, 0);
  assert.doesNotMatch(sent, /solana program close/);
});

test("verify fails when solana-verify reports a hash mismatch, which it exits 0 on", () => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const verify = (report) => {
    const bin = mkdtempSync(join(tmpdir(), "deploy-step-"));
    const stub = (name, body) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
    stub("solana-verify", `echo "${report}"`);
    stub("solana-keygen", "echo DeployerPubkey");
    stub("deployer", '[ "$*" = "actions --plan plan.json --action verify" ] && echo hyper_prover');
    writeFileSync(join(bin, "program-ids.json"), '{"hyper_prover":{"address":"HyperAddress"}}');
    const result = spawnSync("bash", [script, "verify"], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        RPC_URL: "http://rpc",
        KEYPAIR: "deployer.json",
        CLUSTER: "devnet",
        VERIFY_IMAGE: "image",
        ASSETS: bin,
        PLAN: "plan.json",
      },
    });
    rmSync(bin, { recursive: true });

    return result;
  };

  const matched = verify("Program hash matches ✅");
  const mismatched = verify("Program hashes do not match ❌");

  assert.equal(matched.status, 0, matched.stderr);
  assert.notEqual(mismatched.status, 0);
  assert.match(mismatched.stderr, /hyper_prover: the build from \w+ does not match the deployed bytecode/);
});

test("a remote verification needs a receipt and matching release hashes, even on exit zero", () => {
  const script = fileURLToPath(new URL("./deploy-step.sh", import.meta.url));
  const job = "acfb21e7-f688-40c6-b2d7-def82d91e361";
  const hash = "a".repeat(64);
  const other = "b".repeat(64);
  const cases = [
    ["lost poll", "Completed", hash, 0, true],
    ["lost poll", "Completed", other, 1, true],
    ["lost poll", "Failed", hash, 1, true],
    ["lost poll", "InProgress", hash, 1, true],
    ["no receipt", "Unknown", hash, 1, false],
    ["verified", "Completed", hash, 0, false],
    ["verified", "Completed", other, 1, false],
    ["not verified", "Failed", hash, 1, true],
    ["not verified", "Completed", hash, 0, true],
    ["conflict", "Unknown", hash, 1, false],
  ];

  for (const [submission, state, remoteHash, status, polled] of cases) {
    const bin = mkdtempSync(join(tmpdir(), "verify-recovery-"));
    try {
      const calls = join(bin, "calls");
      const accepted = submission !== "no receipt" && submission !== "conflict";
      const stub = (name, body) => writeFileSync(join(bin, name), `#!/usr/bin/env bash\n${body}\n`, { mode: 0o755 });
      stub("deployer", "echo aggregator_prover");
      stub("solana-keygen", "echo Deployer");
      stub("sleep", ":");
      stub("solana-verify", `echo "$*" >> "${calls}"
case "$1 $2" in
  "verify-from-repo -u") echo 'Program hash matches' ;;
  "remote submit-job")
    ${accepted ? `echo 'Verification request sent with request id: ${job}'` : ":"}
    ${submission === "lost poll" || submission === "no receipt" ? "echo 'HTTP 502' >&2; exit 1" : ":"}
    ${submission === "conflict" ? "echo 'Error: job already exists' >&2" : submission === "verified"
      ? `printf '%s\\n' 'Program Aggregator has been verified. ✅' 'On Chain Hash: ${remoteHash}' 'Executable Hash: ${remoteHash}'`
      : "echo 'Program Aggregator has not been verified. ❌'"} ;;
  "remote get-job")
    printf '%s\\n' 'Status: ${state}' 'On-chain Hash: ${hash}' 'Executable Hash: ${remoteHash}' ;;
  get-executable-hash\\ *) echo '${hash}' ;;
  *) exit 2 ;;
esac`);
      writeFileSync(join(bin, "program-ids.json"), '{"aggregator_prover":{"address":"Aggregator"}}');
      const log = join(bin, "verify.log");
      const result = spawnSync("bash", ["-c", 'bash "$1" verify >"$2"', "verify", script, log], {
        encoding: "utf8",
        env: {
          ...process.env, PATH: `${bin}:${process.env.PATH}`, ASSETS: bin, PLAN: "plan.json",
          KEYPAIR: "key.json", RPC_URL: "http://rpc", CLUSTER: "mainnet", VERIFY_IMAGE: "image",
        },
      });
      const output = readFileSync(log, "utf8");
      assert.equal(result.status, status, `${submission}/${state}: ${output}${result.stderr}`);
      assert.match(output, /^Program hash matches$/m);
      if (accepted) assert.ok(output.includes(`Verification request sent with request id: ${job}`));
      const invoked = readFileSync(calls, "utf8");
      assert.equal(invoked.match(/^verify-from-repo /gm)?.length, 1);
      assert.match(invoked, /^verify-from-repo .* --arch v3 /m, "deployed programs are sBPF v3 since SIMD-0500");
      assert.equal(invoked.match(/^remote submit-job /gm)?.length, 1);
      assert.equal(invoked.includes(`remote get-job --job-id ${job}`), polled);
      if (state === "InProgress") assert.equal(invoked.match(/^remote get-job /gm)?.length, 4);
    } finally {
      rmSync(bin, { recursive: true });
    }
  }
});

test("finalize.yml and close.yml differ only in their operation", () => {
  const steps = (name, operation, title) =>
    workflow(name)
      .replace(/^\s*#.*\n|^\s*description: .*\n/gm, "")
      .replaceAll(operation, "<operation>")
      .replaceAll(title, "<Operation>");

  assert.equal(steps("close.yml", "close", "Close"), steps("finalize.yml", "finalize", "Finalize"));
});

// Runs `sbpf-gate.sh` against a stub `curl` answering getVersion with `core` and
// getMultipleAccounts with the three feature accounts in `active` order
// [disable_sbpf_v0_execution, reenable_sbpf_v0_execution, disable_sbpf_v0_v1_v2_deployment]:
// true is an activated feature, false a pending one, null a missing account.
// `fail` makes the named RPC method answer with an error. Each ELF is `e_flags`, or
// `{ flags, machine }` (e_machine defaults to EM_BPF). `data` overrides every account's data.
const sbpfGate = ({ core = "4.5.1", active = [false, false, true], fail, elfs = [3], data }) => {
  const script = fileURLToPath(new URL("./sbpf-gate.sh", import.meta.url));
  const bin = mkdtempSync(join(tmpdir(), "sbpf-gate-"));
  const account = (state) =>
    state === null
      ? null
      : {
          owner: "Feature111111111111111111111111111111111111",
          data: data ?? [Buffer.from(state ? [1, 7, 0, 0, 0, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0, 0, 0, 0]).toString("base64"), "base64"],
        };
  const answers = {
    getVersion: { result: { "solana-core": core } },
    getMultipleAccounts: { result: { context: { slot: 1 }, value: active.map(account) } },
  };
  if (fail) answers[fail] = { error: { code: -32000, message: "boom" } };
  writeFileSync(join(bin, "answers.json"), JSON.stringify(answers));
  writeFileSync(
    join(bin, "curl"),
    `#!/usr/bin/env bash
body=""; while [ $# -gt 0 ]; do [ "$1" = -d ] && body=$2; shift; done
method=$(jq -r .method <<<"$body")
jq -c --arg m "$method" '.[$m] + {jsonrpc:"2.0",id:1}' "${join(bin, "answers.json")}"
`,
    { mode: 0o755 },
  );
  const programs = elfs.map((spec, i) => {
    const { flags, machine = 247 } = typeof spec === "number" ? { flags: spec } : spec;
    const elf = Buffer.alloc(64);
    elf.write("\x7fELF", 0, "latin1");
    elf.writeUInt16LE(machine, 18);
    elf.writeUInt32LE(flags, 48);
    const path = join(bin, `program_${i}.so`);
    writeFileSync(path, elf);
    return path;
  });
  const { status, stdout, stderr } = spawnSync("bash", [script, "http://rpc", ...programs], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  rmSync(bin, { recursive: true, force: true });
  return { status, out: stdout + stderr };
};

test("sbpf gate accepts v3 where the loader refuses v0, v1 and v2 deployment", () => {
  const { status, out } = sbpfGate({ elfs: [3, 3] });
  assert.equal(status, 0, out);
  assert.match(out, /deploys sBPF v3\.\.v3/);
});

test("sbpf gate refuses v0, v1, v2, v4 and Reserved under disable_sbpf_v0_v1_v2_deployment", () => {
  for (const flags of [0, 1, 2, 4, 5]) {
    const { status, out } = sbpfGate({ elfs: [3, flags] });
    assert.equal(status, 1, `e_flags ${flags}: ${out}`);
    assert.match(out, /program_1\.so/);
  }
});

test("sbpf gate follows the loader's v0 execution features when deployment is open", () => {
  assert.equal(sbpfGate({ active: [false, false, false], elfs: [0, 3] }).status, 0);
  assert.equal(sbpfGate({ active: [null, null, null], elfs: [0] }).status, 0);
  assert.equal(sbpfGate({ active: [true, false, false], elfs: [0] }).status, 1);
  assert.equal(sbpfGate({ active: [true, true, false], elfs: [0] }).status, 0);
});

test("sbpf gate fails closed on an unmirrored cluster version or a failed lookup", () => {
  assert.match(sbpfGate({ core: "4.6.0" }).out, /covers only: 4\.5\.0 4\.5\.1/);
  assert.equal(sbpfGate({ core: "4.5.0" }).status, 0);
  assert.equal(sbpfGate({ core: "4.6.0" }).status, 1);
  assert.equal(sbpfGate({ fail: "getVersion" }).status, 1);
  assert.equal(sbpfGate({ fail: "getMultipleAccounts" }).status, 1);
  assert.equal(sbpfGate({ active: [false, true] }).status, 1);
  const short = [Buffer.from([1]).toString("base64"), "base64"];
  assert.match(sbpfGate({ data: short }).out, /1 bytes, a Feature needs 9/);
  assert.equal(sbpfGate({ data: [Buffer.alloc(9, 2).toString("base64"), "base64"] }).status, 1);
  assert.equal(sbpfGate({ data: ["AQ==", "base58"] }).status, 1);
});

test("sbpf gate mirrors the loader's e_machine rule per version", () => {
  assert.equal(sbpfGate({ elfs: [{ flags: 3, machine: 263 }] }).status, 1);
  assert.equal(sbpfGate({ active: [false, false, false], elfs: [{ flags: 0, machine: 263 }] }).status, 0);
  assert.equal(sbpfGate({ active: [false, false, false], elfs: [{ flags: 0, machine: 62 }] }).status, 1);
});

test("release gates every cluster's programs before any tag or publication", () => {
  const release = workflow("release.yml");
  const gate = release.indexOf("scripts/sbpf-gate.sh");
  assert.ok(gate > release.indexOf("scripts/verifiable-build.sh target/release-build"));
  assert.ok(gate < release.indexOf("- name: Freeze superseded maintenance line"));
  assert.ok(gate < release.indexOf("- name: Release\n"));
});
