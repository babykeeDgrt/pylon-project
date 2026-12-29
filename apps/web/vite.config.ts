import { sveltekit } from '@sveltejs/kit/vite';
import tailwindcss from '@tailwindcss/vite';
import { defineConfig } from 'vite';

const DEV_API_TARGET = 'http://127.0.0.1:8080';

export default defineConfig({
	plugins: [tailwindcss(), sveltekit()],
	server: {
		host: '127.0.0.1',
		port: 5173,
		proxy: {
			'/api': {
				target: DEV_API_TARGET,
				changeOrigin: false
			},
			'/rpc': {
				target: DEV_API_TARGET,
				changeOrigin: false
			},
			'/v1': {
				target: DEV_API_TARGET,
				changeOrigin: false
			},
			'/health': {
				target: DEV_API_TARGET,
				changeOrigin: false
			}
		}
	},
	preview: {
		host: '127.0.0.1',
		port: 4173
	}
});
