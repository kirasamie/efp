import { defineConfig } from "vite"
import solid from "vite-plugin-solid"

const workflowPort = Number(process.env.EFP_WORKFLOW_PORT ?? 4318)

if (!Number.isInteger(workflowPort) || workflowPort < 1 || workflowPort > 65535)
  throw new Error("Invalid EFP_WORKFLOW_PORT")

export default defineConfig({
  plugins: [solid()],
  server: {
    host: "127.0.0.1",
    port: 4176,
    strictPort: true,
    proxy: { "/api/efp": { target: `http://127.0.0.1:${workflowPort}`, changeOrigin: true } },
  },
})
