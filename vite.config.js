import restart from 'vite-plugin-restart';
import glsl from 'vite-plugin-glsl';
import { resolve } from 'path';
import { defineConfig } from 'vite';

export default defineConfig({
    root: 'src/',
    publicDir: '../static/',
    base: './',
    server:
    {
        // the application uses SharedArrayBuffer, so these headers are required
        headers: {
            'Cross-Origin-Opener-Policy': 'same-origin',
            'Cross-Origin-Embedder-Policy': 'require-corp',
        },
        proxy: {
            // Cloud textures come from the gibs-cloud-texture worker, as nginx does in production.
            // To work on the worker itself, run `npm run dev` in gibs-cloud-texture/ and use
            // http://localhost:8787 as the target.
            '/cloud-texture': {
                target: 'https://gibs-cloud-texture.jpryan104.workers.dev',
                changeOrigin: true,
                rewrite: (path) => path.replace(/^\/cloud-texture/, '/global-texture')
            },
            // Sea ice textures come from the same worker, at the same path
            '/sea-ice-texture': {
                target: 'https://gibs-cloud-texture.jpryan104.workers.dev',
                changeOrigin: true
            }
        },
        host: true, // Open to local network and display URL
        open: !('SANDBOX_URL' in process.env || 'CODESANDBOX_HOST' in process.env) // Open if it's not a CodeSandbox
    },
    build:
    {
        outDir: '../dist', // Output in the dist/ folder
        emptyOutDir: true, // Empty the folder first
        sourcemap: true, // Add sourcemap
        assetsInlineLimit: (filePath, content) => {
            if (filePath.endsWith('fonts.css')) {
                return false;
            }

            return content.length < 4096;
        },
        rollupOptions: {
            input: {
                main: resolve(__dirname, 'src/index.html'),
                satellites: resolve(__dirname, 'src/satellites.html'),
                nightSky: resolve(__dirname, 'src/nightsky.html'),
                skyView: resolve(__dirname, 'src/skyview.html'),
                notFound: resolve(__dirname, 'src/custom_404.html'),
            },
            output: {
                assetFileNames: '[name].[hash][extname]',
            },
        },
        target: "es2023",
        modulePreload: { polyfill: false }
    },
    esbuild: {
        target: "es2023"
    },
    optimizeDeps: {
        esbuildOptions: {
            target: "es2023"
        }
    },
    plugins:
        [
            restart({ restart: ['../static/**',] }), // Restart server on static file change
            glsl() // Handle shader files
        ]
});