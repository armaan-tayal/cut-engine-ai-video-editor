// One program, two roles. The server starts copies of itself with
// --transcribe-worker to run speech recognition in a separate process.
if (process.argv.includes("--transcribe-worker")) void import("./transcribe-worker");
else void import("./app");
