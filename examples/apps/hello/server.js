// A small web app to try `apps` in stardust.yaml: GitHub Actions builds it
// from this folder and the cluster deploys each new image. See docs/apps.md.
const http = require("node:http");
const os = require("node:os");

// Change it and push to see a new version deployed.
const VERSION = "1";
const port = Number(process.env.PORT ?? 3000);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/health") return res.end("ok\n");
  // Keeps the CPU busy for the given milliseconds, so the autoscaler has a reason to add replicas.
  if (url.pathname === "/work") {
    const until = Date.now() + Math.min(Number(url.searchParams.get("ms")) || 50, 1000);
    while (Date.now() < until);
  }
  res.setHeader("content-type", "text/plain");
  res.end(`hello, version ${VERSION}, from ${os.hostname()}\n`);
});

server.listen(port, () => console.log(`listening on ${port}, version ${VERSION}`));

// Kubernetes stops sending requests before this arrives (preStop); finish the ones in flight.
process.on("SIGTERM", () => {
  server.close(() => process.exit(0));
  server.closeIdleConnections();
});
