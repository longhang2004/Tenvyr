#!/usr/bin/env node
import { main } from "../src/main.mjs";

// A pipe consumer (for example head) may stop reading before the last line.
process.stdout.on("error", (error) => process.exit(error.code === "EPIPE" ? 0 : 7));

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = Number.isInteger(code) ? code : 0;
  })
  .catch(() => {
    process.stderr.write("tenvyr: unexpected startup failure\n");
    process.exitCode = 7;
  });
