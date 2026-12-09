const sharp = require("sharp");
const path = require("node:path");
const root = path.resolve(__dirname, "../../apps/ios/GrowingHome");
const icon = path.join(root, "Assets.xcassets/AppIcon.appiconset/AppIcon.png");

sharp(icon)
  .resize(384, 384)
  .png()
  .toFile(path.join(root, "WelcomeMark.png"))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
