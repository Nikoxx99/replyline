// `replyline serve` as a child process that the tests can stop gracefully on every system:
// Windows has no SIGTERM, so the parent sends the signal's name over IPC and this file raises it.
process.on("message", (signal: string) => void process.emit(signal as "SIGTERM"));
process.channel?.unref();
process.argv = [process.argv[0], "replyline", ...process.argv.slice(2)];
await import("../src/cli/index.js");
