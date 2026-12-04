const { version } = require('./package.json')
const { existsSync } = require('node:fs')
const { homedir } = require('node:os')
const { join, resolve } = require('node:path')
const { AndroidConfig, XML, withAndroidManifest, withDangerousMod } = require('expo/config-plugins')

const firebaseFile = process.env.SYMPHONAI_ANDROID_FIREBASE_CONFIG ?? join(homedir(), '.symphonai-app/android-firebase/google-services.json')
const firebase = firebaseFile && existsSync(firebaseFile) ? resolve(firebaseFile) : undefined

function withLauncherIcon(config) {
  const resource = 'symphonai_launcher'
  config = withAndroidManifest(config, mod => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults)
    app.$['android:icon'] = '@drawable/' + resource
    app.$['android:roundIcon'] = '@drawable/' + resource
    return mod
  })
  return withDangerousMod(config, ['android', async mod => {
    const xml = await XML.readXMLAsync({ path: join(__dirname, 'launcher-icon.xml') })
    const icon = xml['adaptive-icon']
    icon.monochrome = icon.foreground
    await XML.writeXMLAsync({
      path: join(mod.modRequest.platformProjectRoot, 'app/src/main/res/drawable', resource + '.xml'),
      xml,
    })
    return mod
  }])
}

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
  plugins: ['./scripts/android-config.cjs', withLauncherIcon],
}
