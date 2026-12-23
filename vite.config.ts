import { readFileSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const pkg = JSON.parse(readFileSync(path.resolve(__dirname, "package.json"), "utf-8")) as {
	version: string;
};

const DIALOG_SHARED =
	/ChoiceGroup|DialogParts|DialogShell|EffectivePrivilegesSummary|useDialogFocusTrap/;

export default defineConfig({
	plugins: [react()],
	define: {
		"import.meta.env.VITE_APP_VERSION": JSON.stringify(pkg.version),
	},
	root: "src/web",
	resolve: {
		alias: {
			"@web": path.resolve(__dirname, "src/web"),
			"@shared": path.resolve(__dirname, "src/shared"),
		},
	},
	build: {
		outDir: "../../dist/web",
		emptyOutDir: true,
		modulePreload: {
			// `filename` is the chunk being imported. The dialog is imported from pages that already hold most of
			// what it needs, so it lists only its own pieces; every other chunk leaves those pieces out of its
			// preload list. Each name costs the entry chunk's map and the importer's, for a request the browser
			// makes a moment later anyway.
			resolveDependencies: (filename, deps) =>
				/NewSessionDialog/.test(filename)
					? deps.filter((dep) => /NewSessionDialog/.test(dep))
					: deps.filter((dep) => !DIALOG_SHARED.test(dep)),
		},
	},
	server: {
		port: 5173,
		proxy: {
			"/api": {
				target: "http://localhost:3000",
				changeOrigin: true,
			},
			// /app-api is the browser-facing path used by the React frontend
			// (BROWSER_WS_PATH = /app-api/v1/ws). The proxy must forward WS
			// upgrades so Origin: http://localhost:5173 reaches the API server,
			// which validates it against ALLOWED_ORIGINS.
			"/app-api": {
				target: "http://localhost:3000",
				changeOrigin: true,
				ws: true,
			},
			"/ws": {
				target: "ws://localhost:3000",
				ws: true,
			},
		},
	},
});
