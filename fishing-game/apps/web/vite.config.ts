import { fileURLToPath } from 'node:url';
import adapter from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig, loadEnv } from 'vite';
import { svelteKitOutDir } from './vite-cache.ts';

export default defineConfig(({ mode }) => {
	const env = loadEnv(mode, fileURLToPath(new URL('.', import.meta.url)), ['PUBLIC_', 'FISHBOUND_DEV_DATABASE_URI']);
	const database = process.env.PUBLIC_SPACETIMEDB_DATABASE ?? env.PUBLIC_SPACETIMEDB_DATABASE;
	const sharedUri = process.env.FISHBOUND_DEV_DATABASE_URI ?? env.FISHBOUND_DEV_DATABASE_URI;
	if (sharedUri && (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(sharedUri) || database !== 'fishbound-dev-local')) {
		throw new Error('A shared Fishbound dev server requires a loopback HTTP URI and fishbound-dev-local.');
	}
	// On a shared runtime, the private site must not proxy other apps' databases.
	const proxyPath = sharedUri ? '^/v1/(?:identity|database/fishbound-dev-local)(?:[/?]|$)' : '/v1';
	return {
		server: {
			allowedHosts: ['fishbound.test'],
			proxy: { [proxyPath]: { target: sharedUri || 'http://127.0.0.1:3127', ws: true } }
		},
		plugins: [
			sveltekit({
				outDir: svelteKitOutDir(database),
				files: { assets: '../../assets' },
				csp: {
					mode: 'auto',
					directives: {
					// The SpacetimeDB SDK builds table serializers with new Function(); first-party eval is required.
					'script-src': ['self', 'unsafe-eval'],
					'object-src': ['none'],
					'base-uri': ['self'],
					'frame-ancestors': ['none']
				}
				},
				compilerOptions: {
					// Force runes mode for the project, except for libraries. Can be removed in svelte 6.
					runes: ({ filename }) =>
						filename.split(/[/\\]/).includes('node_modules') ? undefined : true
				},

				adapter: adapter({ out: process.env.FISHBOUND_WEB_BUILD_DIR ?? 'build' })
			})
		]
	};
});
