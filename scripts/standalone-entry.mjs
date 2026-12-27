import { runCli } from "../dist/src/cli/program.js";

process.exitCode = await runCli();
