import { defineConfig } from "vite";
import { svelte } from "@sveltejs/vite-plugin-svelte";

// Pages serves static files. Keep the development server's HMR transport
// separate from the production site's API and embedded-media permissions.
const contentSecurityPolicy = [
  "default-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "connect-src https://openrouter.ai/api/v1/"
].join("; ");

export default defineConfig({
  base: "/tarralappu/",
  plugins: [
    svelte(),
    {
      name: "production-content-security-policy",
      apply: "build",
      transformIndexHtml() {
        return [
          {
            tag: "meta",
            attrs: {
              "http-equiv": "Content-Security-Policy",
              content: contentSecurityPolicy
            },
            injectTo: "head-prepend"
          }
        ];
      }
    }
  ],
  build: {
    outDir: "dist",
    target: "esnext"
  }
});
