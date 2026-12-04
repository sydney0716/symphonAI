const { withAndroidManifest, withAppBuildGradle, withDangerousMod, withAndroidStyles, withGradleProperties, withProjectBuildGradle } = require('expo/config-plugins')
const { mkdir, writeFile } = require('node:fs/promises')
const { join } = require('node:path')

module.exports = function androidConfig(config) {
  config = withAndroidManifest(config, mod => {
    const application = mod.modResults.manifest.application[0]
    const app = application.$
    const service = 'app.symphonai.secure.PushMessaging'
    application.service = (application.service ?? []).filter(item => item.$['android:name'] !== service)
    if (config.android.googleServicesFile) application.service.push({
      $: { 'android:name': service, 'android:exported': 'false' },
      'intent-filter': [{ action: [{ $: { 'android:name': 'com.google.firebase.MESSAGING_EVENT' } }] }],
    })
    app['android:networkSecurityConfig'] = '@xml/network_security_config'
    app['android:usesCleartextTraffic'] = 'false'
    return mod
  })
  config = withAndroidStyles(config, mod => {
    const theme = mod.modResults.resources.style.find(style => style.$.name === 'AppTheme')
    theme.item = [...theme.item.filter(item => item.$.name !== 'android:forceDarkAllowed'),
      { $: { name: 'android:forceDarkAllowed' }, _: 'false' }]
    return mod
  })
  config = withAppBuildGradle(config, mod => {
    if (!config.android.googleServicesFile) {
      mod.modResults.contents = mod.modResults.contents.replace(/^apply plugin: ['"]com\.google\.gms\.google-services['"]\s*$/gm, '')
    }
    const debugMarker = '// SymphonAI fixture build'
    if (!mod.modResults.contents.includes(debugMarker)) mod.modResults.contents += `
${debugMarker}
if (System.getenv("SYMPHONAI_ANDROID_DEBUG_CA")) {
    react { debuggableVariants = [] }
}
`
    const marker = '// SymphonAI local signing'
    if (!mod.modResults.contents.includes(marker)) mod.modResults.contents += `
${marker}
android {
    defaultConfig {
        minSdkVersion 29
        targetSdkVersion 37
    }
    if (System.getenv("SYMPHONAI_ANDROID_KEYSTORE") && System.getenv("SYMPHONAI_ANDROID_KEY_PASSWORD")) {
        signingConfigs {
            localRelease {
                storeFile file(System.getenv("SYMPHONAI_ANDROID_KEYSTORE"))
                storeType "PKCS12"
                storePassword System.getenv("SYMPHONAI_ANDROID_KEY_PASSWORD")
                keyAlias "symphonai-android"
                keyPassword System.getenv("SYMPHONAI_ANDROID_KEY_PASSWORD")
            }
        }
        buildTypes.release.signingConfig signingConfigs.localRelease
    }
}
`
    return mod
  })
  config = withProjectBuildGradle(config, mod => {
    const marker = '// SymphonAI NDK'
    if (!mod.modResults.contents.includes(marker)) {
      mod.modResults.contents = mod.modResults.contents.replace('apply plugin: "expo-root-project"',
        `${marker}\next.ndkVersion = "28.2.13676358"\napply plugin: "expo-root-project"`)
    }
    return mod
  })
  config = withGradleProperties(config, mod => {
    mod.modResults = mod.modResults.filter(entry => entry.type !== 'property' || entry.key !== 'org.gradle.parallel')
    mod.modResults.push({ type: 'property', key: 'org.gradle.parallel', value: 'false' })
    return mod
  })
  return withDangerousMod(config, ['android', async mod => {
    const wrapper = join(mod.modRequest.platformProjectRoot, 'gradle/wrapper/gradle-wrapper.properties')
    const { readFile, copyFile, rm } = require('node:fs/promises')
    if (!config.android.googleServicesFile) await rm(join(mod.modRequest.platformProjectRoot, 'app/google-services.json'), { force: true })
    const properties = await readFile(wrapper, 'utf8')
    if (!properties.includes('gradle-9.4.1-bin.zip')) throw new Error('Update the Gradle wrapper checksum for this Expo SDK.')
    await writeFile(wrapper, properties.replace(/^distributionSha256Sum=.*\n/m, '') +
      'distributionSha256Sum=2ab2958f2a1e51120c326cad6f385153bb11ee93b3c216c5fccebfdfbb7ec6cb\n')
    for (const variant of ['main', 'debug']) {
      const directory = join(mod.modRequest.platformProjectRoot, 'app/src', variant, 'res/xml')
      await mkdir(directory, { recursive: true })
      const issuer = process.env.SYMPHONAI_ANDROID_DEBUG_CA
      const debug = variant === 'debug' && issuer
        ? '<debug-overrides><trust-anchors><certificates src="@raw/fixture_issuer" /></trust-anchors></debug-overrides>'
        : ''
      const raw = join(directory, '../raw/fixture_issuer.pem')
      if (debug) {
        await mkdir(join(directory, '../raw'), { recursive: true })
        await copyFile(issuer, raw)
      } else await rm(raw, { force: true })
      await writeFile(join(directory, 'network_security_config.xml'),
        `<network-security-config><base-config cleartextTrafficPermitted="false"><trust-anchors><certificates src="system" /></trust-anchors></base-config>${debug}</network-security-config>\n`)
    }
    return mod
  }])
}
