"use strict";
// report-indexer turns one project's shared Mocha run into a bounded failure
// message (or an empty passing result) for each selected test, at
// <results>/<file position>/<key position>. Its selections are {file, keys,
// statics, only}: the selected keys, "*" for the tests the source does not
// name, every title the source names, and whether the file calls .only. Unless
// onlyAllowed is false (forbidOnly), a .only in any file of a run lets the
// selected tests it leaves out pass, as Mocha does.
//
// run <config> <mocha exit code>: the second step of the Mocha exec, in the
//   project's container, on the project's Node. config is {dir, selections,
//   onlyAllowed, prefix, timeoutHeader, eachCommand}; dir holds the shared run's
//   report.json, stdout.log and stderr.log. When Mocha stopped while loading the
//   files (no report, an exit that is not a timeout or a missing mocha), it runs
//   each selected file alone with eachCommand. When every selected test passed it
//   writes the results to <dir>/results and exits 0. Otherwise it prints the
//   failed results as one bounded JSON report and exits with Mocha's status, or 1
//   when Mocha exited 0: the engine keeps no failed exec, so a failure is not
//   replayed, and a failed exec keeps only what it printed.
// rebuild <config> <selections>: writes the results of a failed exec from that
//   report. config is {out, exitCode, printed, stderr}.
//
// It has no dependency, and runs on Node 12 or later, and on Bun.

const fs = require("fs");
const os = require("os");
const path = require("path");
const childProcess = require("child_process");

const diagnosticLimit = 32 << 10;
// The engine keeps only the last 100 KiB of a failed exec's stdout, and a report
// cut at its start does not decode.
const printLimit = 90 << 10;
const cutMarker = "\n[remaining diagnostics omitted]\n";

function read(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function readReport(file) {
  const text = read(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The end of a diagnostic, so a result stays small whatever was logged.
function tail(text, limit = diagnosticLimit) {
  if (text.length <= limit) return text;
  return "[earlier output omitted; showing diagnostic tail]\n" + text.slice(text.length - limit);
}

function joinOutput(...parts) {
  return tail(
    parts
      .map((s) => (s || "").trim())
      .filter((s) => s !== "")
      .join("\n"),
  );
}

function describe(entry) {
  const err = entry.err || {};
  const detail = err.stack || err.message || JSON.stringify(err);
  return tail((entry.fullTitle || entry.title || "(untitled)") + ":\n" + String(detail).trim());
}

function describeAll(entries) {
  return tail(entries.map(describe).join("\n\n"), 2 * diagnosticLimit);
}

function bounded(failure) {
  if (failure.length > 3 * diagnosticLimit) {
    return failure.slice(0, 3 * diagnosticLimit) + cutMarker;
  }
  return failure;
}

const unnamedKey = "*";

// A hook's own title, as Mocha reports it: "before all" hook, with " for
// <test>" or " in <suite>" after it.
const hookTitle = /^"(?:before|after) (?:all|each)" hook/;

// A run's tests and failures, grouped by project-relative file.
function group(report, prefix) {
  const relative = (file) => {
    if (typeof file !== "string" || file === "") return null;
    return file.startsWith(prefix) ? file.slice(prefix.length) : file;
  };
  const failures = new Map();
  const observed = new Map();
  const all = report.failures || [];
  for (const entry of all) {
    const file = relative(entry.file);
    if (!failures.has(file)) failures.set(file, []);
    failures.get(file).push(entry);
  }
  for (const list of [report.tests, report.passes, report.pending]) {
    for (const entry of list || []) {
      const file = relative(entry.file);
      if (!observed.has(file)) observed.set(file, new Set());
      observed.get(file).add(entry.fullTitle);
    }
  }
  return { failures, observed, failureCount: all.length };
}

// The full title of the suite a hook belongs to: its full title minus its
// own title.
function hookSuite(entry) {
  const full = entry.fullTitle || "";
  const own = entry.title || "";
  return full.endsWith(own) ? full.slice(0, full.length - own.length).trim() : "";
}

// The results of one file's selected keys, from a run that reported. roots
// are failures outside any suite of a test file, from a file run alone, which
// belong to every key of it.
function fileResults(sel, failures, observed, exitCode, output, roots, only) {
  const statics = new Set(sel.statics);
  const keys = sel.keys;
  const named = keys.filter((k) => k !== unnamedKey);
  const selected = new Set(named);
  const rest = keys.includes(unnamedKey);
  const blame = new Map(keys.map((k) => [k, []]));
  const add = (targets, entry) => targets.forEach((k) => blame.get(k).push(entry));
  let namedFailure = false;
  for (const entry of failures) {
    if (hookTitle.test(entry.title || "")) {
      // A hook fails the selected tests under its suite, and the unnamed
      // ones, which may be under it too. One under no selected test fails
      // them all.
      const suite = hookSuite(entry);
      const under = named.filter((k) => suite === "" || k.startsWith(suite + " "));
      const targets = rest ? [...under, unnamedKey] : under;
      add(targets.length > 0 ? targets : keys, entry);
    } else if (statics.has(entry.fullTitle)) {
      // A named test that is not selected only ran because one --grep
      // serves every file of the run; it is no check's.
      if (selected.has(entry.fullTitle)) {
        add([entry.fullTitle], entry);
        namedFailure = true;
      }
    } else {
      // A test the source does not name.
      add(rest ? [unnamedKey] : keys, entry);
    }
  }
  roots.forEach((entry) => add(keys, entry));
  return keys.map((key) => {
    const own = blame.get(key);
    if (own.length > 0) {
      const what = key === unnamedKey ? "unnamed tests of " + sel.file : key;
      return what + " failed\n" + describeAll(own);
    }
    if (key === unnamedKey || observed.has(key) || namedFailure || only) {
      // The unnamed key passes with no test observed: there may be none.
      // A test left without a result after a selected test of its file
      // failed (--bail) is not blamed, nor one a .only in the run left out,
      // which Mocha passes too.
      return "";
    }
    return (
      key +
      " did not run: Mocha ran " +
      sel.file +
      " without it (mocha exit " +
      exitCode +
      ")\n" +
      output
    );
  });
}

// The results of the shared run, and whether it stopped while loading the files.
function shared(config, exitCode) {
  const { selections, dir } = config;
  const report = readReport(path.join(dir, "report.json"));
  const output = sharedOutput(dir);
  const results = new Map();
  let global = "";
  let aborted = false;
  if (report === null) {
    // 124 is the timeout, 127 a missing mocha: running each file alone would
    // only repeat them. Any other exit without a report stopped the loading.
    aborted = exitCode !== 0 && exitCode !== 124 && exitCode !== 127;
    global = (exitCode === 0 ? "mocha exited 0 without writing its report" : header(config, exitCode)) + "\n" + output;
  } else {
    const run = group(report, config.prefix);
    const selected = new Set(selections.map((s) => s.file));
    const only = config.onlyAllowed && selections.some((s) => s.only);
    const outside = [...run.failures.keys()].filter((file) => !selected.has(file));
    if (outside.length > 0) {
      global =
        "failures in test files without selected test checks: " +
        outside.map((file) => file || "(no test file)").sort().join(", ") +
        "\n" +
        describeAll(outside.flatMap((file) => run.failures.get(file))) +
        "\n" +
        output;
    } else if (exitCode !== 0 && run.failureCount === 0) {
      // A timeout after the tests finished, or a crash after the report.
      global = header(config, exitCode) + "\n" + output;
    } else {
      selections.forEach((sel, i) => {
        const found = fileResults(
          sel,
          run.failures.get(sel.file) || [],
          run.observed.get(sel.file) || new Set(),
          exitCode,
          output,
          [],
          only,
        );
        found.forEach((failure, j) => results.set(i + "/" + j, failure));
      });
    }
  }
  if (global !== "") {
    selections.forEach((sel, i) => sel.keys.forEach((_, j) => results.set(i + "/" + j, global)));
  }
  return { results, aborted };
}

function sharedOutput(dir) {
  return joinOutput(read(path.join(dir, "stdout.log")), read(path.join(dir, "stderr.log")));
}

function header(config, exitCode) {
  return exitCode === 124 ? config.timeoutHeader : "mocha failed (exit " + exitCode + ")";
}

function remove(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // It was not there.
  }
}

// Runs each selected file alone, writing <dir>/each/<position>.json, .log and
// .code. The files of the shared run are removed first, so none is read as a
// file's own.
function runEachAlone(config) {
  const out = path.join(config.dir, "each");
  fs.mkdirSync(out, { recursive: true });
  remove(path.join(config.dir, "report.json"));
  // Mocha runs under the instrumentation, which this process runs without.
  const env = Object.assign({}, process.env, { NODE_OPTIONS: process.env.DAGGER_MOCHA_NODE_OPTIONS || "" });
  delete env.DAGGER_MOCHA_NODE_OPTIONS;
  const [command, ...args] = config.eachCommand;
  config.selections.forEach((sel, i) => {
    const base = path.join(out, String(i));
    [".json", ".log", ".code"].forEach((suffix) => remove(base + suffix));
    const log = fs.openSync(base + ".log", "w");
    const ran = childProcess.spawnSync(
      command,
      [...args, "--reporter", "json", "--reporter-option", "output=" + base + ".json", sel.file],
      { env, stdio: ["ignore", log, log] },
    );
    fs.closeSync(log);
    // As a shell reports them: 127 for a command that did not start, 128 plus
    // the number of the signal that ended one.
    let code = ran.status;
    if (ran.error) code = 127;
    else if (code === null) code = 128 + os.constants.signals[ran.signal];
    fs.writeFileSync(base + ".code", String(code));
  });
}

function each(config, exitCode) {
  const { selections, dir } = config;
  const output = sharedOutput(dir);
  const results = new Map();
  const unloadable = [];
  selections.forEach((sel, i) => {
    const base = path.join(dir, "each", String(i));
    const code = Number.parseInt((read(base + ".code") || "").trim(), 10);
    const own = tail((read(base + ".log") || "").trim());
    const report = readReport(base + ".json");
    const set = (failures) => failures.forEach((failure, j) => results.set(i + "/" + j, failure));
    if (report === null) {
      unloadable.push(sel.file);
      const failure = sel.file + " failed on its own, before running a test (mocha exit " + code + ")\n" + own;
      set(sel.keys.map(() => failure));
      return;
    }
    const run = group(report, config.prefix);
    // Alone, a failure outside the file (a root hook) is still this file's.
    const roots = [...run.failures.entries()].filter(([file]) => file !== sel.file).flatMap(([, list]) => list);
    if (roots.length === 0 && code !== 0 && run.failureCount === 0) {
      const failure = sel.file + ": mocha failed on its own (exit " + code + ")\n" + own;
      set(sel.keys.map(() => failure));
      return;
    }
    set(
      fileResults(
        sel,
        run.failures.get(sel.file) || [],
        run.observed.get(sel.file) || new Set(),
        code,
        own,
        roots,
        config.onlyAllowed && sel.only,
      ),
    );
  });
  // The shared run stopped for a file that also fails alone and that its
  // output names: that file owns the stop. Otherwise the cause is outside the
  // selected files, and every check sharing the run fails.
  const named = unloadable.some((file) => output.includes(config.prefix + file));
  if (!named) {
    const global =
      header(config, exitCode) +
      ", loading test files before running any; " +
      (unloadable.length === 0 ? "each selected file loads on its own" : "the cause is not a selected file") +
      "\n" +
      output;
    selections.forEach((sel, i) => sel.keys.forEach((_, j) => results.set(i + "/" + j, global)));
  }
  return results;
}

// text cut to limit bytes of UTF-8, at a character's boundary, and marked.
function cut(text, limit) {
  if (Buffer.byteLength(text) <= limit + cutMarker.length) return text;
  // No character takes less than a byte, so these hold the first limit bytes.
  const head = Buffer.from(text.slice(0, limit + 1));
  let end = Math.min(limit, head.length);
  while (end > 0 && (head[end] & 0xc0) === 0x80) end--;
  return head.toString("utf8", 0, end) + cutMarker;
}

// The report of the failed results, [<file>/<key>, message] pairs among total
// selected tests, at most printLimit bytes of UTF-8. It is {all} when every
// selected test failed with one message, and else {texts, failed}, failed
// listing [file, key, text]. Every failed test is in it: what gives is the
// texts, cut to the longest length at which the report fits, then left out, and
// {overflow} when the tests alone do not fit.
function printedReport(total, failed) {
  const texts = [];
  const positions = new Map();
  const tests = failed.map(([key, failure]) => {
    const text = bounded(failure);
    if (!positions.has(text)) positions.set(text, texts.push(text) - 1);
    return [...key.split("/").map(Number), positions.get(text)];
  });
  const build = (limit) => {
    const cutTexts = texts.map((text) => cut(text, limit));
    return failed.length === total && texts.length === 1 ? { all: cutTexts[0] } : { texts: cutTexts, failed: tests };
  };
  const fits = (report) => Buffer.byteLength(JSON.stringify(report)) <= printLimit;
  const fitsAt = (limit) => {
    // Texts are never shorter than this: a report whose texts alone are over is
    // not built, as thousands of them add up to hundreds of megabytes.
    const least = texts.reduce((sum, text) => sum + Math.min(text.length, limit), 0);
    return least <= printLimit && fits(build(limit));
  };
  if (fitsAt(0)) {
    let low = 0;
    let high = texts.reduce((max, text) => Math.max(max, Buffer.byteLength(text)), 0);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (fitsAt(middle)) low = middle;
      else high = middle - 1;
    }
    return JSON.stringify(build(low));
  }
  const bare = { failed: tests.map(([file, key]) => [file, key]) };
  return JSON.stringify(fits(bare) ? bare : { overflow: true, count: failed.length, total });
}

// Every test's key, <file>/<key>, in the selections.
function allKeys(selections) {
  return selections.flatMap((sel, i) => sel.keys.map((_, j) => i + "/" + j));
}

// The results of a printed report, or null when it is not one: a failed exec
// whose report names no failed test, or a test outside the selections, must not
// read as passes.
function fromReport(selections, printed) {
  let report;
  try {
    report = JSON.parse(printed);
  } catch {
    return null;
  }
  if (report === null || typeof report !== "object") return null;
  const keys = allKeys(selections);
  const results = new Map(keys.map((key) => [key, ""]));
  if (report.overflow === true) {
    const failure = "too many failed tests to report: " + report.count + " of the " + report.total + " selected failed";
    keys.forEach((key) => results.set(key, failure));
  } else if (typeof report.all === "string" && report.all !== "") {
    keys.forEach((key) => results.set(key, report.all));
  } else if (Array.isArray(report.failed) && report.failed.length > 0) {
    for (const test of report.failed) {
      if (!Array.isArray(test) || !results.has(test[0] + "/" + test[1])) return null;
      const text = test.length < 3 ? "failed; its diagnostics did not fit the report" : (report.texts || [])[test[2]];
      if (typeof text !== "string" || text === "") return null;
      results.set(test[0] + "/" + test[1], text);
    }
  } else {
    return null;
  }
  return results;
}

function writeResults(out, results) {
  fs.mkdirSync(out, { recursive: true });
  for (const [key, failure] of results) {
    const file = path.join(out, key);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bounded(failure));
  }
}

function checkSelections(selections) {
  for (const s of selections) {
    if (typeof s.file !== "string" || s.file === "" || !Array.isArray(s.keys) || !Array.isArray(s.statics)) {
      throw new Error("invalid selection " + JSON.stringify(s));
    }
  }
  if (new Set(selections.map((s) => s.file)).size !== selections.length) {
    throw new Error("duplicate selected file");
  }
}

function run(config, exitCode) {
  let { results, aborted } = shared(config, exitCode);
  if (aborted) {
    runEachAlone(config);
    results = each(config, exitCode);
  }
  const failed = [...results].filter(([, failure]) => failure !== "");
  if (failed.length === 0) {
    writeResults(path.join(config.dir, "results"), results);
    return 0;
  }
  process.stdout.write(printedReport(allKeys(config.selections).length, failed));
  return exitCode || 1;
}

function rebuild(config) {
  const results =
    fromReport(config.selections, config.printed) ||
    new Map(
      allKeys(config.selections).map((key) => [
        key,
        "mocha failed (exit " +
          config.exitCode +
          "), and the report of its failed tests cannot be read\n" +
          tail(config.stderr.trim()),
      ]),
    );
  writeResults(config.out, results);
  return 0;
}

function main() {
  const [command, file, argument] = process.argv.slice(2);
  if (!["run", "rebuild"].includes(command) || argument === undefined) {
    throw new Error("usage: report-indexer run <config> <mocha exit code> | rebuild <config> <selections>");
  }
  const config = JSON.parse(fs.readFileSync(file, "utf8"));
  if (command === "rebuild") config.selections = JSON.parse(fs.readFileSync(argument, "utf8"));
  checkSelections(config.selections);
  process.exitCode = command === "run" ? run(config, Number.parseInt(argument, 10)) : rebuild(config);
}

main();
