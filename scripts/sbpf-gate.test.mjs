import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Runs `sbpf-gate.sh` against a stub `curl` answering getVersion with `core` and
// getMultipleAccounts with the three feature accounts in `active` order
// [disable_sbpf_v0_execution, reenable_sbpf_v0_execution, disable_sbpf_v0_v1_v2_deployment]:
// true is activated (slot 7), false pending (None), "later" activated at a slot after the
// read's slot 100, null a missing account.
// `fail` makes the named RPC method answer with an error. Each ELF is `e_flags`, or
// `{ flags, machine }` (e_machine defaults to EM_BPF). `data` overrides every account's data.
const sbpfGate = ({ core = "4.5.1", active = [null, null, true], fail, elfs = [3], data, slot = 100 }) => {
  const script = fileURLToPath(new URL("./sbpf-gate.sh", import.meta.url));
  const bin = mkdtempSync(join(tmpdir(), "sbpf-gate-"));
  const account = (state) =>
    state === null
      ? null
      : {
          owner: "Feature111111111111111111111111111111111111",
          data: data ?? [
            Buffer.from(
              state === "later" ? [1, 0, 1, 0, 0, 0, 0, 0, 0] : state ? [1, 7, 0, 0, 0, 0, 0, 0, 0] : [0, 0, 0, 0, 0, 0, 0, 0, 0],
            ).toString("base64"),
            "base64",
          ],
        };
  const answers = {
    getVersion: { result: { "solana-core": core } },
    getMultipleAccounts: { result: { context: slot === "missing" ? {} : { slot }, value: active.map(account) } },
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
  assert.equal(sbpfGate({ active: [null, null, null], elfs: [0, 3] }).status, 0);
  assert.equal(sbpfGate({ active: [true, null, null], elfs: [0] }).status, 1);
  assert.equal(sbpfGate({ active: [true, true, null], elfs: [0] }).status, 0);
});

test("sbpf gate counts a feature active only from its activation slot, and refuses what a pending one would", () => {
  // Activated at or before the read's slot: in force now.
  assert.equal(sbpfGate({ active: [null, null, true], elfs: [0] }).status, 1);
  // Activated at a later slot, or pending (None): not in force yet, but a v0 release would stop
  // deploying once it is, so the gate refuses it; v3 passes either way.
  for (const pending of ["later", false]) {
    assert.equal(sbpfGate({ active: [null, null, pending], elfs: [0] }).status, 1);
    assert.equal(sbpfGate({ active: [null, null, pending], elfs: [3] }).status, 0);
    assert.equal(sbpfGate({ active: [pending, null, null], elfs: [0] }).status, 1);
  }
  // A pending re-enable never widens the range: v0 stays refused while execution is disabled,
  // including while the disable is itself pending and could land first.
  assert.equal(sbpfGate({ active: [true, false, null], elfs: [0] }).status, 1);
  assert.equal(sbpfGate({ active: [false, false, null], elfs: [0] }).status, 1);
  assert.equal(sbpfGate({ active: [false, true, null], elfs: [0] }).status, 0);
  // Absent everywhere: nothing restricts v0.
  assert.match(sbpfGate({ active: [null, null, null], elfs: [0] }).out, /slot 100 deploys sBPF v0\.\.v3/);
});

test("sbpf gate fails closed on an unmirrored cluster version or a failed lookup", () => {
  assert.match(sbpfGate({ core: "4.6.0" }).out, /covers only: 4\.5\.0 4\.5\.1/);
  assert.equal(sbpfGate({ core: "4.5.0" }).status, 0);
  assert.equal(sbpfGate({ core: "4.6.0" }).status, 1);
  assert.equal(sbpfGate({ fail: "getVersion" }).status, 1);
  assert.equal(sbpfGate({ fail: "getMultipleAccounts" }).status, 1);
  assert.equal(sbpfGate({ active: [false, true] }).status, 1);
  for (const slot of ["missing", -1, 1.5, "100", 9007199254740992]) {
    assert.match(sbpfGate({ slot }).out, /malformed value/, `slot ${slot}`);
  }
  const short = [Buffer.from([1]).toString("base64"), "base64"];
  assert.match(sbpfGate({ data: short }).out, /1 bytes, a Feature needs 9/);
  assert.equal(sbpfGate({ data: [Buffer.alloc(9, 2).toString("base64"), "base64"] }).status, 1);
  assert.equal(sbpfGate({ data: ["AQ==", "base58"] }).status, 1);
});

test("sbpf gate mirrors the loader's e_machine rule per version", () => {
  assert.equal(sbpfGate({ elfs: [{ flags: 3, machine: 263 }] }).status, 1);
  assert.equal(sbpfGate({ active: [null, null, null], elfs: [{ flags: 0, machine: 263 }] }).status, 0);
  assert.equal(sbpfGate({ active: [null, null, null], elfs: [{ flags: 0, machine: 62 }] }).status, 1);
});
