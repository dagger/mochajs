"use strict";
// Drives helpers/report-indexer.cjs on what Mocha runs leave, for
// reportIndexerCheck. It runs on Node 12, as the indexer does.

const assert = require("assert");
const childProcess = require("child_process");
const fs = require("fs");

const indexer = process.argv[2];
// The engine keeps the last 100 KiB of a failed exec's stdout.
const printLimit = 90 << 10;
let dirs = 0;

function newDir() {
  const dir = "/tmp/case" + dirs++;
  fs.mkdirSync(dir);
  return dir;
}

function node(args) {
  const env = Object.assign({}, process.env, { DAGGER_MOCHA_NODE_OPTIONS: "--no-warnings" });
  return childProcess.spawnSync(process.execPath, [indexer, ...args], { encoding: "utf8", env, maxBuffer: 1 << 26 });
}

function selection(file, keys) {
  return { file, keys, statics: keys, only: false };
}

// A Mocha report of these failed and passed tests, [file, title, message].
function report(failed, passed) {
  const entry = ([file, title, message]) => ({ file: "/src/" + file, fullTitle: title, title, err: { message } });
  const failures = failed.map(entry);
  const passes = passed.map(entry);
  return { failures, passes, pending: [], tests: failures.concat(passes) };
}

function results(out, selections) {
  return selections.map((sel, i) => sel.keys.map((_, j) => fs.readFileSync(out + "/" + i + "/" + j, "utf8")));
}

function rebuild(selections, printed, exitCode, stderr) {
  const dir = newDir();
  fs.writeFileSync(dir + "/selections.json", JSON.stringify(selections));
  fs.writeFileSync(dir + "/rebuild.json", JSON.stringify({ out: dir + "/out", exitCode, printed, stderr }));
  const ran = node(["rebuild", dir + "/rebuild.json", dir + "/selections.json"]);
  assert.strictEqual(ran.status, 0, ran.stderr);
  return results(dir + "/out", selections);
}

// Runs the indexer on a run that left this report, or none, and this output.
// The results are read as the module reads them: from the files when it exits
// 0, else from what it printed.
function run(selections, left, exitCode, output, eachCommand) {
  const dir = newDir();
  if (left) fs.writeFileSync(dir + "/report.json", JSON.stringify(left));
  fs.writeFileSync(dir + "/stdout.log", output || "");
  const config = {
    dir,
    selections,
    onlyAllowed: true,
    prefix: "/src/",
    timeoutHeader: "mocha did not finish",
    eachCommand: eachCommand || ["false"],
  };
  fs.writeFileSync(dir + "/run.json", JSON.stringify(config));
  const ran = node(["run", dir + "/run.json", String(exitCode)]);
  if (ran.status === 0) {
    assert.strictEqual(ran.stdout, "");
    return { status: 0, results: results(dir + "/results", selections) };
  }
  const size = Buffer.byteLength(ran.stdout);
  assert(size > 0 && size <= printLimit, "printed " + size + " bytes: " + ran.stderr);
  return { status: ran.status, results: rebuild(selections, ran.stdout, ran.status, ran.stderr) };
}

function numbered(count, prefix) {
  return Array.from({ length: count }, (_, i) => prefix + i);
}

function whole(text) {
  assert(!text.includes("\ufffd"), "a character was cut in two");
}

// A test that is not selected can still run and fail, as one --grep serves every
// file. When the source names it, it is no check's and the run passes. One the
// source does not name fails its file's checks.
{
  const left = report([["x.js", "b", "no"]], [["x.js", "a"]]);
  const passed = run([{ file: "x.js", keys: ["a"], statics: ["a", "b"], only: false }], left, 1);
  assert.strictEqual(passed.status, 0);
  assert.deepStrictEqual(passed.results, [[""]]);
  assert.strictEqual(run([selection("x.js", ["a"])], left, 1).status, 1);
}

// Many long multibyte failures: every one is listed, its message cut to fit.
{
  const titles = numbered(40, "t");
  const selections = [selection("x.js", titles.concat("ok")), selection("y.js", titles)];
  const failed = [];
  for (const file of ["x.js", "y.js"]) for (const title of titles) failed.push([file, title, "é".repeat(20000)]);
  const ran = run(selections, report(failed, [["x.js", "ok"]]), 80);
  assert.strictEqual(ran.status, 80);
  ran.results.forEach((file, i) =>
    file.forEach((result, j) => {
      const title = selections[i].keys[j];
      if (title === "ok") return assert.strictEqual(result, "");
      assert(result.startsWith(title + " failed\n"), result.slice(0, 80));
      assert(result.includes("[remaining diagnostics omitted]"), "not marked as cut");
      whole(result);
    }),
  );
}

// The end of a message is kept from a whole character on.
{
  const ran = run([selection("x.js", ["a"])], report([["x.js", "a", "\ud83d\ude00".repeat(16384) + "x"]], []), 1);
  assert(ran.results[0][0].includes("\ud83d\ude00x"), "the end of the message is gone");
  whole(ran.results[0][0]);
}

// One reason for every check is printed once.
{
  const selections = [selection("x.js", numbered(3000, "t"))];
  const ran = run(selections, null, 124, "stuck");
  assert.strictEqual(ran.status, 124);
  ran.results[0].forEach((result) => assert.strictEqual(result, "mocha did not finish\nstuck"));
}

// Too many failures for their messages: every one is still a failure.
{
  const titles = numbered(4000, "t");
  const failed = titles.map((title) => ["x.js", title, "no"]);
  const ran = run([selection("x.js", titles.concat("ok"))], report(failed, [["x.js", "ok"]]), 1);
  assert.strictEqual(ran.results[0].pop(), "");
  ran.results[0].forEach((result) => assert.strictEqual(result, "failed; its diagnostics did not fit the report"));
}

// Too many failures even to list: every check fails.
{
  const titles = numbered(20000, "t");
  const failed = titles.map((title) => ["x.js", title, "no"]);
  const ran = run([selection("x.js", titles.concat("ok"))], report(failed, [["x.js", "ok"]]), 1);
  const why = "too many failed tests to report: 20000 of the 20001 selected failed";
  ran.results[0].forEach((result) => assert.strictEqual(result, why));
}

// What is not a report of these tests' failures is not read as a pass.
for (const printed of ["", "[omitting 9 bytes]...", "null", "{}", '{"failed":[]}', '{"failed":[[1,0]]}', '{"all":""}']) {
  const got = rebuild([selection("x.js", ["a", "b"])], printed, 137, "Killed\n");
  const why = "mocha failed (exit 137), and the report of its failed tests cannot be read\nKilled";
  assert.deepStrictEqual(got, [[why, why]], printed);
}

// A run that stopped as it loaded runs each file alone, with its own
// NODE_OPTIONS back.
{
  const fake = newDir() + "/mocha.js";
  fs.writeFileSync(
    fake,
    `const fs = require("fs");
const file = process.argv[process.argv.length - 1];
const out = process.argv.find((a) => a.startsWith("output=")).slice(7);
if (process.env.NODE_OPTIONS !== "--no-warnings") process.exit(9);
if (file === "bad.js") {
  process.stderr.write("SyntaxError: bad");
  process.exit(1);
}
if (file === "killed.js") process.kill(process.pid, "SIGKILL");
const test = { file: "/src/" + file, fullTitle: "a", title: "a" };
fs.writeFileSync(out, JSON.stringify({ failures: [], passes: [test], pending: [], tests: [test] }));
`,
  );
  const selections = ["good.js", "bad.js", "killed.js"].map((file) => selection(file, ["a"]));
  const ran = run(selections, null, 1, "at /src/bad.js", [process.execPath, fake]);
  assert.strictEqual(ran.status, 1);
  assert.strictEqual(ran.results[0][0], "");
  assert(ran.results[1][0].includes("before running a test (mocha exit 1)\nSyntaxError: bad"), ran.results[1][0]);
  assert(ran.results[2][0].includes("(mocha exit 137)"), ran.results[2][0]);
}
