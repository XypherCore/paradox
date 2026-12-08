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
          minSize: 20_000,
          groups: [
            {
              name: "react-vendor",
              test: /[/\\]node_modules[/\\](react|react-dom|scheduler)[/\\]/
            },
            {
              name: "xyflow-vendor",
              test: /[/\\]node_modules[/\\](@xyflow|d3-|@tanstack)[/\\]/
            },
            {
              name: "zod-vendor",
              test: /[/\\]node_modules[/\\]zod[/\\]/
            },
            {
              name: "paradox-labs",
              test: /[/\\]packages[/\\]labs[/\\]/
            },
            {
              name: "paradox-engine",
              test: /[/\\]packages[/\\](core|trace|metrics|faults|resilience|components|protocols|schema|branching)[/\\]/
            }
          ]
        }
      }
    }
  }
});
