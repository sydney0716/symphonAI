import { fixtureFetch } from './providers.mjs'

globalThis.fetch = fixtureFetch(process.env.SYMPHONAI_FIXTURE_PROVIDERS)
