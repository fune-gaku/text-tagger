#!/usr/bin/env node
// The text-tagger command: runs main in this process (see runProcess for the signals and the exit).
import { main } from "./index.ts";
import { runProcess } from "./process.ts";

await runProcess(process, main);
