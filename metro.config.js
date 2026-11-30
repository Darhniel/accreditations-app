const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// expo-sqlite on web loads a WASM worker module. Metro must treat `.wasm`
// as both a source extension (for resolution) and an asset extension (for
// bundling), otherwise static typegen / web bundling fails with
// "Unable to resolve ... wa-sqlite.wasm".
config.resolver.sourceExts.push('wasm');
config.resolver.assetExts.push('wasm');

module.exports = config;
