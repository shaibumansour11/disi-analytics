import { defineConfig } from 'tsup'
import type { Options } from 'tsup'

const shared: Options = {
  format: ['esm', 'cjs'],
  dts: true,
  sourcemap: true,
  target: 'node18',
  // bcryptjs stays external so the owner's bundler resolves one copy. React is
  // the app's, never ours: bundling a second copy would break hooks and double
  // the payload. rrweb stays external so that bundler can load it on demand.
  external: ['bcryptjs', 'react', 'react/jsx-runtime', '@rrweb/record'],
}

export default defineConfig([
  {
    ...shared,
    entry: {
      // Server-side: reads config, holds secrets.
      index: 'src/index.ts',
      // Browser-safe: no config, no secrets.
      client: 'src/client.ts',
      // Next.js adapters.
      next: 'src/next.ts',
      // The <Analytics /> component, for any React app.
      react: 'src/react.tsx',
      cli: 'src/cli.ts',
    },
  },
  {
    // Built apart from the rest because it alone is a client component: the
    // directive must head this file and must not reach <Analytics />, which
    // has to render on the server.
    ...shared,
    entry: { recorder: 'src/session-recorder.tsx' },
    banner: { js: "'use client';" },
    target: 'es2020',
  },
])
