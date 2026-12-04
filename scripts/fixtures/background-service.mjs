import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Native acceptance fixtures for short launchers and independently viewed logs.
// All output is confined to the explicit fixture directory passed by the runner.
const [mode, directoryArg, ...options] = process.argv.slice(2);
if (!directoryArg || !["service", "launcher", "viewer"].includes(mode)) {
  throw new Error("Usage: node background-service.mjs service|launcher|viewer DIRECTORY [options]");
}
const directory = resolve(directoryArg);
await mkdir(directory, { recursive: true });
const script = fileURLToPath(import.meta.url);
const option = (name, fallback) => {
  const index = options.indexOf(name);
  return index >= 0 ? options[index + 1] : fallback;
};
const number = (name, fallback) => {
  const value = Number(option(name, fallback));
  if (!Number.isFinite(value) || value < 0) throw new Error(`${name} must be nonnegative`);
  return value;
};
const delay = (ms) => new Promise((done) => setTimeout(done, ms));

if (mode === "launcher") {
  const workers = number("--workers", 1);
  if (workers < 1 || workers > 4 || !Number.isInteger(workers))
    throw new Error("Use 1–4 fixture workers");
  const launch = (childMode, name, extra = []) => {
    const child = spawn(
      process.execPath,
      [script, childMode, directory, "--name", name, ...extra],
      {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
      },
    );
    child.once("error", (error) => {
      console.error(error);
      process.exitCode = 1;
    });
    child.unref();
    return { name, pid: child.pid };
  };
  const children = [];
  for (let index = 0; index < workers; index += 1) {
    children.push(
      launch("service", `worker-${index + 1}`, [
        "--lifetime",
        option("--service-lifetime", "0"),
        "--log-delay",
        option("--log-delay", "0"),
        "--rotate-after",
        option("--rotate-after", "0"),
        "--truncate-after",
        option("--truncate-after", "0"),
      ]),
    );
  }
  if (options.includes("--with-viewer")) children.push(launch("viewer", "viewer"));
  await writeFile(join(directory, "launcher.json"), JSON.stringify({ pid: process.pid, children }));
  console.log("Launcher completed; workers run independently.");
  const hold = number("--hold", 0);
  if (hold > 0) await delay(hold);
} else if (mode === "service") {
  const name = option("--name", "worker-1");
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error("Use an ASCII fixture name");
  const file = join(directory, `${name}.log`);
  const lines = [];
  let sequence = 0;
  let logging = false;
  let writes = Promise.resolve();
  const server = createServer((request, response) => {
    if (request.url === "/logs") {
      response.setHeader("Content-Type", "text/plain; charset=utf-8");
      response.end(lines.join("\n"));
    } else {
      response.statusCode = 200;
      response.end("ready\n");
    }
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", done);
  });
  await writeFile(join(directory, `${name}.pid`), String(process.pid));
  await writeFile(
    join(directory, `${name}.json`),
    JSON.stringify({ pid: process.pid, port: server.address().port }),
  );
  const beginLogging = setTimeout(
    () => {
      logging = true;
    },
    number("--log-delay", 0),
  );
  const timer = setInterval(() => {
    sequence += 1;
    const tick = sequence;
    const line = `${name} output ${tick}`;
    lines.push(line);
    if (lines.length > 200) lines.shift();
    process.stdout.write(`${line}\n`);
    if (!logging) return;
    writes = writes
      .then(async () => {
        if (tick === number("--rotate-after", 0)) {
          try {
            await rename(file, `${file}.previous`);
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        if (tick === number("--truncate-after", 0)) await writeFile(file, "");
        await appendFile(file, `${line}\n`);
      })
      .catch((error) => {
        console.error(error);
        process.exitCode = 1;
      });
  }, 250);
  const lifetime = number("--lifetime", 0);
  if (lifetime > 0) {
    await delay(lifetime);
    clearTimeout(beginLogging);
    clearInterval(timer);
    await writes;
    await new Promise((done) => server.close(done));
  }
} else {
  let offset = 0;
  for (;;) {
    try {
      const text = await readFile(join(directory, "worker-1.log"), "utf8");
      if (text.length < offset) offset = 0;
      process.stdout.write(text.slice(offset));
      offset = text.length;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    await delay(250);
  }
}
