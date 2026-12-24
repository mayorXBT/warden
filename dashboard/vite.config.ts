import type { IncomingMessage, ServerResponse } from "node:http";
import { resolve } from "node:path";
import { defineConfig } from "vite";
import {
  getRunnerStatus,
  runOracleKeepAlive,
  runOracleSpikeDrill,
  runResetWard,
  type StepEvent,
} from "./server/demo-runner.js";

function attachDemoMiddleware(
  middlewares: {
    use: (
      fn: (req: IncomingMessage, res: ServerResponse, next: () => void) => void
    ) => void;
  }
): void {
  middlewares.use((req, res, next) => {
    const url = (req.url ?? "").split("?")[0];

    if (url === "/app") {
      res.writeHead(302, { Location: "/app/" });
      res.end();
      return;
    }

    if (url === "/docs") {
      res.writeHead(302, { Location: "/docs/" });
      res.end();
      return;
    }

    if (url === "/api/demo-status" && req.method === "GET") {
      res.writeHead(200, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(JSON.stringify(getRunnerStatus()));
      return;
    }

    if (
      url === "/api/keepalive" &&
      (req.method === "GET" || req.method === "POST")
    ) {
      runOracleKeepAlive()
        .then((result) => {
          res.writeHead(200, {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          });
          res.end(JSON.stringify(result));
        })
        .catch((err) => {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: (err as Error).message }));
        });
      return;
    }

    if (
      (url === "/api/drill" || url === "/api/reset") &&
      (req.method === "GET" || req.method === "POST")
    ) {
      const isSse = req.method === "GET";
      res.writeHead(200, {
        "Content-Type": isSse ? "text/event-stream" : "application/x-ndjson",
        "Cache-Control": "no-store, no-transform",
        Connection: "keep-alive",
      });
      const emit = (ev: StepEvent) => {
        if (!res.writableEnded) {
          res.write(
            isSse
              ? `data: ${JSON.stringify(ev)}\n\n`
              : `${JSON.stringify(ev)}\n`
          );
        }
      };
      const runner =
        url === "/api/drill" ? runOracleSpikeDrill : runResetWard;
      runner(emit)
        .catch((err) => {
          emit({ type: "error", error: (err as Error).message });
        })
        .finally(() => {
          if (!res.writableEnded) res.end();
        });
      return;
    }

    next();
  });
}

export default defineConfig({
  plugins: [
    {
      name: "warden-demo-api",
      configureServer(server) {
        attachDemoMiddleware(server.middlewares);
      },
      configurePreviewServer(server) {
        attachDemoMiddleware(server.middlewares);
      },
    },
  ],
  build: {
    target: "es2022",
    outDir: "dist",
    rollupOptions: {
      input: {
        main: resolve(__dirname, "index.html"),
        app: resolve(__dirname, "app/index.html"),
        docs: resolve(__dirname, "docs/index.html"),
      },
    },
  },
});
