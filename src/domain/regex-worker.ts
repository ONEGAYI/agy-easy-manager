import { parentPort, workerData } from "node:worker_threads";
import { createTextMatcher, type RegexJob } from "./search.js";

const { query, rows } = workerData as RegexJob;
const match = createTextMatcher(query, "regex");
parentPort!.postMessage(rows.map((row) => row.some(match)));
