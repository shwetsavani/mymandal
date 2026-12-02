// app.json stays the source of truth for the production app.
// APP_VARIANT=development → separate .dev package (Metro / EAS dev client).
// APP_VARIANT=preview → standalone APK with its own package, so it can be
// installed next to the old production app without replacing it or its data.
module.exports = ({ config }) => {
    if (process.env.APP_VARIANT === "development") {
        return {
            ...config,
            name: `${config.name} (dev)`,
            scheme: "my-mandal-dev",
            android: { ...config.android, package: "com.savani.mymandal.dev" },
            ios: { ...config.ios, bundleIdentifier: "com.savani.mymandal.dev" },
            extra: { ...config.extra, appVariant: "development" },
        };
    }
    if (process.env.APP_VARIANT === "preview") {
        return {
            ...config,
            name: "My Mandal",
            scheme: "my-mandal-preview",
            android: { ...config.android, package: "com.savani.mymandal.preview" },
            ios: { ...config.ios, bundleIdentifier: "com.savani.mymandal.preview" },
            // Not "development": cloud backup is allowed in this release build.
            extra: { ...config.extra, appVariant: "preview" },
        };
    }
    return { ...config, extra: { ...config.extra, appVariant: "production" } };
};
