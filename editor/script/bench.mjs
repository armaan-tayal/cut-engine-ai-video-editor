// Measurements behind docs/benchmarks.md. Needs a running server.
//
//   node script/bench.mjs edits  <base-url> <project-id> [count]   latency of timeline edits over HTTP
//   node script/bench.mjs export <base-url> <project-id> [clips] [seconds-per-clip]   time of one fresh export
//
// Example: node script/bench.mjs edits http://127.0.0.1:5000 <project-id> 600
const [, , command, base, projectId, ...rest] = process.argv;
if (!command || !base || !projectId) {
  console.error("Usage: node script/bench.mjs edits|export <base-url> <project-id> [numbers]");
  process.exit(1);
}

async function call(method, url, body) {
  const start = performance.now();
  const response = await fetch(base + url, {
    method,
    ...(body && { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
  });
  const text = await response.text();
  return { status: response.status, ms: performance.now() - start, bytes: text.length, json: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : undefined };
}
const percentile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
function summary(times) {
  const sorted = [...times].sort((a, b) => a - b);
  const round = (value) => Math.round(value * 10) / 10;
  return { count: sorted.length, p50: round(percentile(sorted, 50)), p95: round(percentile(sorted, 95)), p99: round(percentile(sorted, 99)), max: round(sorted[sorted.length - 1]) };
}
// The same numbers every run, so two runs can be compared.
let seed = 12345;
const random = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);

if (command === "edits") {
  const count = Number(rest[0]) || 600;
  const detail = (await call("GET", `/api/projects/${projectId}`)).json;
  let { revision, cursor } = detail.timeline;
  let durationMs = detail.project.durationMs;
  const times = { split: [], remove: [], captions: [], undo: [], redo: [] };
  let refused = 0;
  let captionsOn = false;
  const started = performance.now();
  for (let done = 0; done < count; ) {
    const pick = random();
    let kind;
    let answer;
    if (pick < 0.6) {
      kind = "split";
      answer = await call("POST", `/api/projects/${projectId}/edits`, {
        baseRevision: revision, label: "Split", operations: [{ type: "split", atMs: Math.round(1000 + random() * (durationMs - 2000)) }],
      });
    } else if (pick < 0.75) {
      kind = "remove";
      const startMs = Math.round(1000 + random() * (durationMs - 3000));
      answer = await call("POST", `/api/projects/${projectId}/edits`, {
        baseRevision: revision, label: "Removed 0.2 s", operations: [{ type: "remove_ranges", ranges: [{ startMs, endMs: startMs + 200 }] }],
      });
      if (answer.status === 200) durationMs -= 200;
    } else if (pick < 0.85) {
      kind = "captions";
      captionsOn = !captionsOn;
      answer = await call("POST", `/api/projects/${projectId}/edits`, {
        baseRevision: revision, label: "Captions", operations: [{ type: "set_captions", on: captionsOn, size: "medium", position: "bottom" }],
      });
    } else if (cursor > 0) {
      // An undo followed by a redo: two operations.
      kind = "undo";
      answer = await call("POST", `/api/projects/${projectId}/cursor`, { baseRevision: revision, cursor: cursor - 1 });
      if (answer.status === 200) {
        times.undo.push(answer.ms);
        ({ revision, cursor } = answer.json);
        done++;
        kind = "redo";
        answer = await call("POST", `/api/projects/${projectId}/cursor`, { baseRevision: revision, cursor: cursor + 1 });
      }
    } else continue;
    if (answer.status === 200) {
      times[kind].push(answer.ms);
      ({ revision, cursor } = answer.json);
      done++;
    } else if (answer.status === 422) refused++; // a split too close to a cut: the engine says no, nothing changes
    else throw new Error(`${kind} answered ${answer.status}: ${JSON.stringify(answer.json)}`);
  }
  const seconds = (performance.now() - started) / 1000;
  const load = await call("GET", `/api/projects/${projectId}`);
  const state = load.json.timeline;
  console.log(JSON.stringify({
    operations: count,
    refused,
    seconds: Math.round(seconds * 10) / 10,
    all: summary(Object.values(times).flat()),
    byKind: Object.fromEntries(Object.entries(times).map(([kind, list]) => [kind, summary(list)])),
    afterwards: { historySteps: state.steps.length, openProjectMs: Math.round(load.ms), openProjectKB: Math.round(load.bytes / 1024) },
  }, null, 1));
} else if (command === "export") {
  const count = Number(rest[0]) || 60;
  const seconds = Number(rest[1]) || 8;
  const detail = (await call("GET", `/api/projects/${projectId}`)).json;
  const step = (detail.media.durationMs - seconds * 1000) / count;
  const clips = Array.from({ length: count }, (_, i) => ({ startMs: Math.round(i * step), endMs: Math.round(i * step + seconds * 1000) }));
  const started = performance.now();
  const queued = await call("POST", "/api/renders", { mediaId: detail.media.id, projectId, clips, fresh: true });
  if (queued.status !== 202) throw new Error(`The export was not accepted: ${JSON.stringify(queued.json)}`);
  let job = queued.json;
  while (job.status === "queued" || job.status === "rendering") {
    await new Promise((resolve) => setTimeout(resolve, 200));
    job = (await call("GET", `/api/renders/${job.id}`)).json;
  }
  const took = (performance.now() - started) / 1000;
  console.log(JSON.stringify({ status: job.status, clips: count, outputSeconds: job.outputDurationMs / 1000, tookSeconds: Math.round(took * 10) / 10, timesRealTime: Math.round(job.outputDurationMs / 1000 / took * 10) / 10, error: job.error }));
} else {
  console.error(`Unknown command "${command}".`);
  process.exit(1);
}
