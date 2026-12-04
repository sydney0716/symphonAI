const { version } = require('./package.json')
const { existsSync } = require('node:fs')
const { homedir } = require('node:os')
const { join, resolve } = require('node:path')

const firebaseFile = process.env.SYMPHONAI_ANDROID_FIREBASE_CONFIG ?? join(homedir(), '.symphonai-app/android-firebase/google-services.json')
const firebase = firebaseFile && existsSync(firebaseFile) ? resolve(firebaseFile) : undefined

module.exports = {
  name: 'SymphonAI',
  slug: 'symphonai',
  version,
  platforms: ['android', 'web'],
  userInterfaceStyle: 'automatic',
  newArchEnabled: true,
  android: {
    package: 'app.symphonai.android',
    versionCode: 2,
    allowBackup: false,
    permissions: ['android.permission.CAMERA', ...(firebase ? ['android.permission.POST_NOTIFICATIONS'] : [])],
    ...(firebase ? { googleServicesFile: firebase } : {}),
    intentFilters: [{ action: 'VIEW', data: [{ scheme: 'symphonai', host: 'pair' }], category: ['BROWSABLE', 'DEFAULT'] }],
  },
  web: { bundler: 'metro' },
  plugins: ['./scripts/android-config.cjs'],
}
