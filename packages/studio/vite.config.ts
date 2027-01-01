import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const PRODUCTION_CSP_META_DIRECTIVES = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'none'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join("; ") + ";";

const PRODUCTION_CSP_HEADER = `${PRODUCTION_CSP_META_DIRECTIVES} frame-ancestors 'none';`;

function productionCspMetaPlugin(): Plugin {
  return {
    name: "paradox-production-csp-meta",
    apply: "build",
    transformIndexHtml(html) {
      return {
        html,
        tags: [
          {
            tag: "meta",
            attrs: {
              "http-equiv": "Content-Security-Policy",
              content: PRODUCTION_CSP_META_DIRECTIVES
            },
            injectTo: "head-prepend"
          }
        ]
      };
    }
  };
}

export default defineConfig({
  plugins: [react(), productionCspMetaPlugin()],
  worker: {
    format: "es"
  },
  preview: {
    host: "127.0.0.1",
    port: 4173,
    headers: {
      "Content-Security-Policy": PRODUCTION_CSP_HEADER,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
    }
  },
  build: {
    outDir: "dist",
    sourcemap: false,
    rolldownOptions: {
      output: {
        codeSplitting: {
          minSize: 10_000,
          groups: [
            {
              name: "react-vendor",
              priority: 40,
              test: /[/\\]node_modules[/\\](react|react-dom|scheduler)[/\\]/
            },
            {
              name: "xyflow-vendor",
              priority: 40,
              test: /[/\\]node_modules[/\\](@xyflow|d3-|@tanstack)[/\\]/
            },
            {
              name: "zod-vendor",
              priority: 40,
              test: /[/\\]node_modules[/\\]zod[/\\]/
            },
            {
              name: "paradox-engine",
              priority: 30,
              test: /[/\\]packages[/\\](core|trace|metrics|faults|resilience|components)[/\\]/
            },
            {
              name: "paradox-protocols",
              priority: 30,
              test: /[/\\]packages[/\\]protocols[/\\]/
            },
            {
              name: "paradox-branching",
              priority: 30,
              test: /[/\\]packages[/\\](schema|branching)[/\\]/
            },
            {
              name: "paradox-labs-core",
              priority: 25,
              test: /[/\\]packages[/\\]labs[/\\](?:dist|src)[/\\]scenarios[/\\]0[1-4]-/
            },
            {
              name: "paradox-labs-repl",
              priority: 25,
              test: /[/\\]packages[/\\]labs[/\\](?:dist|src)[/\\]scenarios[/\\](?:0[5-9]|1[01]|replication-helpers)/
            },
            {
              name: "paradox-labs-resil",
              priority: 25,
              test: /[/\\]packages[/\\]labs[/\\](?:dist|src)[/\\]scenarios[/\\]1[2-9]-/
            },
            {
              name: "paradox-labs-cons",
              priority: 25,
              test: /[/\\]packages[/\\]labs[/\\](?:dist|src)[/\\]scenarios[/\\]2[0-9]-/
            },
            {
              name: "paradox-labs",
              priority: 20,
              test: /[/\\]packages[/\\]labs[/\\]/
            },
            {
              name: "studio-modals",
              priority: 20,
              test: /[/\\]packages[/\\]studio[/\\]src[/\\]components[/\\]modals[/\\]/
            },
            {
              name: "studio-inspector",
              priority: 20,
              test: /[/\\]packages[/\\]studio[/\\]src[/\\]components[/\\]inspector[/\\]/
            }
          ]
        }
      }
    }
  }
});
