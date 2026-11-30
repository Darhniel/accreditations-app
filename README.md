# Welcome to your Expo app 👋

This is an [Expo](https://expo.dev) project created with [`create-expo-app`](https://www.npmjs.com/package/create-expo-app).

## Get started

1. Install dependencies

   ```bash
   npm install
   ```

2. Start the app

   ```bash
   npx expo start
   ```

In the output, you'll find options to open the app in a

- [development build](https://docs.expo.dev/develop/development-builds/introduction/)
- [Android emulator](https://docs.expo.dev/workflow/android-studio-emulator/)
- [iOS simulator](https://docs.expo.dev/workflow/ios-simulator/)
- [Expo Go](https://expo.dev/go), a limited sandbox for trying out app development with Expo

## Accreditation API

The app continues to use `EXPO_PUBLIC_API_URL` for sign-in and the assigned
event list. Guest search, QR accreditation, gift collection, and the offline
guest roster use the organizer's API instead. Set
`EXPO_PUBLIC_ORGANIZER_API_URL` to the organizer's site origin or its `/api`
URL; it defaults to `https://flyingfishsurprisinglygoodsets.com`.

The organizer API documentation currently describes these endpoints as
unauthenticated. Do not treat the public mobile app as API access control; the
API owner should secure guest data and write operations before production use.

### Prepare for offline check-in

While online, sign in and open the event screen so the organizer's guest roster
can be downloaded and cached on the device. Refresh the roster before going
offline or before the event starts. The app only queues an offline check-in
after the scanned code matches a guest in that cached roster, and prevents a
second local check-in while the first is pending. Queued check-ins are posted to
the organizer API when connectivity returns. A device that has never cached the
roster cannot verify QR codes offline.

You can start developing by editing the files inside the **app** directory. This project uses [file-based routing](https://docs.expo.dev/router/introduction).

## Deploying to the App Store and Google Play

The app is built and submitted with Expo Application Services (EAS). The
project is already linked to `@darhniel/accreditations`.

### 1. Fill in the store-compliance values

`app/(main)/settings.tsx` reads these `EXPO_PUBLIC_*` variables. Set them in
`.env` for local builds and in the `env` blocks in **eas.json** (or the Expo
dashboard) for EAS builds:

| Variable | Purpose |
| --- | --- |
| `EXPO_PUBLIC_PRIVACY_POLICY_URL` | Public privacy policy (required by both stores) |
| `EXPO_PUBLIC_SUPPORT_EMAIL` | Support contact shown in Settings and in the stores |
| `EXPO_PUBLIC_ACCOUNT_DELETION_ENDPOINT` | API path that deletes the signed-in account, for example `/auth/account/`. The app sends `DELETE { "password": "..." }` |
| `EXPO_PUBLIC_ACCOUNT_DELETION_URL` | Optional web deletion form used when no API endpoint exists |

The app asks for the current password and sends
`DELETE /auth/account/ { "password": "..." }`. The backend refuses to delete
the last active admin or an account that owns events, and the app shows that
error inline.

If `EXPO_PUBLIC_ACCOUNT_DELETION_ENDPOINT` is empty, **Delete account** falls
back to the deletion URL or a pre-filled support email. Both stores require
users to be able to initiate account deletion; an in-app endpoint is the
strongest option.

Copy `.env.example` to `.env` to get started. Never commit `.env`.

### 2. Create the store listings

- **Apple App Store Connect**: create the app with bundle ID `vip.accredit.app`.
  Add a privacy policy URL, support URL, screenshots (6.9" iPhone), description,
  keywords, age rating, and **review credentials** (the app requires sign-in).
- **Google Play Console**: create the app with package `vip.accredit.app`.
  Complete the Data safety form, content rating, privacy policy, store listing,
  phone screenshots, a 512×512 icon, and a 1024×500 feature graphic.

Declare the data the app handles: staff account email, and guest name, email,
and phone number. Data is transmitted over HTTPS and cached on the device for
offline check-in.

> New personal Google Play developer accounts must run a closed test with at
> least 12 testers for 14 days before production access is granted.

### 3. Build

```bash
# Development build for testing on a device
eas build --profile development --platform android

# Production binaries (AAB for Play, IPA for App Store)
eas build --profile production --platform all
```

The production profile uses remote versioning with `autoIncrement`, so
`versionCode`/`buildNumber` increment automatically. Update `version` in
**app.json** for each user-facing release.

### 4. Submit

```bash
eas submit --platform android --latest
eas submit --platform ios --latest
```

EAS prompts for the Google Play service-account JSON and Apple ID / App Store
Connect credentials the first time. For CI, store them with
`eas credentials` and add the paths/IDs to the `submit.production` block in
**eas.json**.

### Pre-submission checks

```bash
npx tsc --noEmit
npx expo lint
npx expo-doctor
npx expo export --platform web   # also regenerates typed routes
```

> **Security note:** the organizer API is documented as unauthenticated. Do
> not ship guest data or write endpoints publicly without API-side
> authentication and authorization; the mobile app is not an access-control
> boundary.

## Get a fresh project

When you're ready, run:

```bash
npm run reset-project
```

This command will move the starter code to the **app-example** directory and create a blank **app** directory where you can start developing.

### Other setup steps

- To set up ESLint for linting, run `npx expo lint`, or follow our guide on ["Using ESLint and Prettier"](https://docs.expo.dev/guides/using-eslint/)
- If you'd like to set up unit testing, follow our guide on ["Unit Testing with Jest"](https://docs.expo.dev/develop/unit-testing/)
- Learn more about the TypeScript setup in this template in our guide on ["Using TypeScript"](https://docs.expo.dev/guides/typescript/)

## Learn more

To learn more about developing your project with Expo, look at the following resources:

- [Expo documentation](https://docs.expo.dev/): Learn fundamentals, or go into advanced topics with our [guides](https://docs.expo.dev/guides).
- [Learn Expo tutorial](https://docs.expo.dev/tutorial/introduction/): Follow a step-by-step tutorial where you'll create a project that runs on Android, iOS, and the web.

## Join the community

Join our community of developers creating universal apps.

- [Expo on GitHub](https://github.com/expo/expo): View our open source platform and contribute.
- [Discord community](https://chat.expo.dev): Chat with Expo users and ask questions.
