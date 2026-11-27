const { version } = require('./package.json')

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
    permissions: ['android.permission.CAMERA'],
    intentFilters: [{ action: 'VIEW', data: [{ scheme: 'symphonai', host: 'pair' }], category: ['BROWSABLE', 'DEFAULT'] }],
  },
  web: { bundler: 'metro' },
  plugins: ['./scripts/android-config.cjs'],
}
