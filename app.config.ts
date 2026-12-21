import { existsSync } from "fs";
import { ConfigContext, ExpoConfig } from "expo/config";

const EAS_PROJECT_ID = "1ac5a146-2c0d-497b-b6c6-ddebcaed2b38";
const PROJECT_SLUG = "hestia";
const OWNER = "wallace-mua-2";
const VERSION = "1.5.1";

const APP_NAME = "Hestia";
const BUNDLE_IDENTIFIER = "com.hestiahotels.app";
const PACKAGE_NAME = "com.hestiahotels.app";
const ICON = "./assets/app/icon.png";
const ADAPTIVE_ICON = "./assets/app/adaptive-icon.png";
const SCHEME = "hestia";

/*
 * Firebase config for Android push (FCM). Expo's push service delivers to
 * Android through FCM, so without it `getExpoPushTokenAsync` fails on Android.
 * One file covers all three package names (prod, .preview, .dev) once each is
 * registered in the Firebase project. On EAS it can come from a file
 * environment variable instead (GOOGLE_SERVICES_JSON). Left out when absent,
 * so a checkout without it still builds — just without Android push.
 */
const GOOGLE_SERVICES_FILE = process.env.GOOGLE_SERVICES_JSON ?? "./google-services.json";

export default ({ config }: ConfigContext): ExpoConfig => {
  console.log("⚙️ Building app for environment:", process.env.APP_ENV);

  const appEnv =
    (process.env.APP_ENV as "development" | "preview" | "production") ||
    "development";

  const { name, bundleIdentifier, icon, adaptiveIcon, packageName, scheme } =
    getDynamicAppConfig(appEnv);

  // iOS push entitlement: development → sandbox APNs; preview/production → production APNs (TestFlight / App Store).
  const iosPushMode: "development" | "production" =
    appEnv === "development" ? "development" : "production";

  return {
    ...config,
    name,
    version: VERSION,
    slug: PROJECT_SLUG,
    orientation: "portrait",
    userInterfaceStyle: "light",
    icon,
    scheme,
    assetBundlePatterns: ["**/*"],
    ios: {
      supportsTablet: true,
      bundleIdentifier,
      // Apple Developer team (Membership details → Team ID). Prebuild signs the
      // app and the push extension with it, so Xcode needs no team picked.
      appleTeamId: "S2DF75LLN6",
      icon,
      backgroundColor: "#FFFFFF",
      infoPlist: {
        ITSAppUsesNonExemptEncryption: false,
        NSUserNotificationsUsageDescription:
          "Hestia sends notifications for room assignments, team chat, and ticket updates so you do not miss important work.",
      },
    },
    android: {
      icon,
      adaptiveIcon: {
        foregroundImage: adaptiveIcon,
        backgroundColor: "#FFFFFF",
      },
      package: packageName,
      softwareKeyboardLayoutMode: "resize",
      ...(existsSync(GOOGLE_SERVICES_FILE) ? { googleServicesFile: GOOGLE_SERVICES_FILE } : {}),
    },
    web: {
      favicon: "./assets/app/favicon.png",
    },
    extra: {
      eas: {
        projectId: EAS_PROJECT_ID,
        // The push picture extension (plugins/withNotificationServiceExtension.js)
        // is its own target: EAS signs it with its own provisioning profile.
        build: {
          experimental: {
            ios: {
              appExtensions: [
                {
                  targetName: "HestiaNotificationService",
                  bundleIdentifier: `${bundleIdentifier}.NotificationService`,
                  entitlements: {},
                },
              ],
            },
          },
        },
      },
      // Exposed to the JS runtime (process.env.APP_ENV is NOT inlined into the
      // app bundle). Read via Constants.expoConfig.extra.appEnv for debugging /
      // env-aware UI. Supabase credentials come from EXPO_PUBLIC_* env vars.
      appEnv,
    },
    owner: OWNER,
    updates: {
      url: `https://u.expo.dev/${EAS_PROJECT_ID}`,
      // The channel the build takes updates from. EAS Build sets it by itself;
      // an Xcode archive has none without this, and never gets `eas update`.
      requestHeaders: { "expo-channel-name": appEnv },
    },
    runtimeVersion: {
      policy: "appVersion",
    },
    // React Compiler: memoises components and hooks at build time, so a parent
    // re-render no longer re-renders every child with unchanged props. It
    // skips, rather than miscompiles, any component that breaks the rules of
    // React (the react-hooks lint warnings), so those keep working as before.
    experiments: {
      ...config.experiments,
      reactCompiler: true,
    },
    plugins: [
      "expo-font",
      "expo-asset",
      [
        "expo-router",
        {
          root: "./app",
        },
      ],
      "expo-audio",
      [
        /*
         * Dictation for the assistant.
         *
         * On-device speech recognition rather than a cloud transcription
         * service: no second vendor or API key, partial results while the user
         * is still speaking, and guest names and room numbers never leave the
         * phone to be transcribed.
         *
         * Both usage strings are required. iOS terminates the app — it does
         * not merely deny — when either permission is requested without a
         * purpose string in Info.plist, and speech recognition needs its own
         * on top of the microphone's.
         */
        "expo-speech-recognition",
        {
          microphonePermission:
            "Hestia uses the microphone so you can ask the assistant a question out loud.",
          speechRecognitionPermission:
            "Hestia uses speech recognition to turn what you say into a question for the assistant.",
        },
      ],
      [
        /*
         * Every photo field offers Take Photo and Choose from Library
         * (src/components/media/photoPicker.ts). iOS shows these strings in
         * the permission prompt; App Review rejects generic ones.
         */
        "expo-image-picker",
        {
          cameraPermission:
            "Hestia uses the camera so you can photograph lost & found items, room issues and tickets.",
          photosPermission:
            "Hestia uses your photos so you can attach pictures to lost & found items, tickets and chats.",
        },
      ],
      "expo-image",
      "expo-sharing",
      [
        "expo-splash-screen",
        {
          image: "./assets/app/splash-icon.png",
          imageWidth: 160,
          resizeMode: "contain",
          backgroundColor: "#EEF0F6",
          // No dark variant: the app is light only (userInterfaceStyle), and a
          // dark splash alongside it stops the splash screen working on iOS.
        },
      ],
      "expo-status-bar",
      [
        "expo-notifications",
        {
          mode: iosPushMode,
          // Must match `setNotificationChannelAsync('default', …)` so FCM/Expo push use HIGH importance + sound.
          defaultChannel: "default",
        },
      ],
      // Lock-screen pictures on pushes (Figma 4443:595).
      "./plugins/withNotificationServiceExtension",
    ],
  };
};

export const getDynamicAppConfig = (
  environment: "development" | "preview" | "production"
) => {
  if (environment === "production") {
    return {
      name: APP_NAME,
      bundleIdentifier: BUNDLE_IDENTIFIER,
      packageName: PACKAGE_NAME,
      icon: ICON,
      adaptiveIcon: ADAPTIVE_ICON,
      scheme: SCHEME,
    };
  }

  if (environment === "preview") {
    return {
      name: `${APP_NAME} Preview`,
      bundleIdentifier: `${BUNDLE_IDENTIFIER}.preview`,
      packageName: `${PACKAGE_NAME}.preview`,
      icon: ICON,
      adaptiveIcon: ADAPTIVE_ICON,
      scheme: `${SCHEME}-preview`,
    };
  }

  return {
    name: `${APP_NAME} Development`,
    bundleIdentifier: `${BUNDLE_IDENTIFIER}.dev`,
    packageName: `${PACKAGE_NAME}.dev`,
    icon: ICON,
    adaptiveIcon: ADAPTIVE_ICON,
    scheme: `${SCHEME}-dev`,
  };
};
