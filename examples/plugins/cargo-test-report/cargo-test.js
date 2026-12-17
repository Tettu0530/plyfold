// Reads the end of `cargo test` output: the "test result" lines (one per test binary) and the panics of failed tests.
function transform(input) {
  let passed = 0, failed = 0, skipped = 0;
  for (const m of input.output.matchAll(/test result: \w+\. (\d+) passed; (\d+) failed; (\d+) ignored/g)) {
    passed += Number(m[1]);
    failed += Number(m[2]);
    skipped += Number(m[3]);
  }
  const failures = [];
  for (const m of input.output.matchAll(/---- (\S+) stdout ----\n[\s\S]*?panicked at ([^:\n]+):(\d+):\d+:\n([^\n]*)/g)) {
    failures.push({ name: m[1], file: m[2], line: Number(m[3]), message: m[4] });
  }
  return { passed, failed, skipped, failures };
}
