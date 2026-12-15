const path = require('path');
const fs = require('fs');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const mobileSdkRoot = path.resolve(projectRoot, '../../../packages/flint-mobile-sdk');
const mobileSdkEntry = path.join(mobileSdkRoot, 'src', 'index.ts');

const config = getDefaultConfig(projectRoot);

// Watch the sibling @flint/mobile-sdk TypeScript source without pulling the root pnpm workspace
config.watchFolders = [mobileSdkRoot];

// Always resolve packages from src/apps/mobile/node_modules to avoid pnpm symlink conflicts
config.resolver.nodeModulesPaths = [path.resolve(projectRoot, 'node_modules')];
config.resolver.disableHierarchicalLookup = true;

config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  '@flint/mobile-sdk': mobileSdkRoot,
};

const defaultResolveRequest = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@flint/mobile-sdk') {
    return {
      filePath: mobileSdkEntry,
      type: 'sourceFile',
    };
  }

  // Handle TypeScript ESM relative `.js` imports inside packages/flint-mobile-sdk/src
  if (
    moduleName.startsWith('.') &&
    moduleName.endsWith('.js') &&
    context.originModulePath &&
    context.originModulePath.startsWith(mobileSdkRoot)
  ) {
    const candidate = path.resolve(
      path.dirname(context.originModulePath),
      moduleName.replace(/\.js$/, '.ts'),
    );
    if (fs.existsSync(candidate)) {
      return {
        filePath: candidate,
        type: 'sourceFile',
      };
    }
  }

  if (defaultResolveRequest) {
    return defaultResolveRequest(context, moduleName, platform);
  }
  return context.resolveRequest(context, moduleName, platform);
};

module.exports = config;
